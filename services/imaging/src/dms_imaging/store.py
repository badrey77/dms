"""Object storage access for the sidecar: read sources, write content-addressed outputs (S3 API only)."""

from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
from dataclasses import dataclass
from typing import Protocol


class SourceNotFound(Exception):
    pass


class StorageUnavailable(Exception):
    pass


class ObjectStore(Protocol):
    def download(self, bucket: str, key: str, dest_path: str, max_bytes: int) -> int:
        """Writes the object to `dest_path`; returns its size. Raises SourceNotFound / StorageUnavailable."""

    def put(self, bucket: str, key: str, data: bytes, content_type: str) -> None: ...

    def exists(self, bucket: str, key: str) -> bool: ...


def cas_key(prefix: str, sha256: str) -> str:
    """`<prefix>/sha256/ab/cd/<sha>`, identical to @dms/storage `TenantKeys.blob`."""
    return f"{prefix}/sha256/{sha256[:2]}/{sha256[2:4]}/{sha256}"


@dataclass(frozen=True)
class StoredObject:
    key: str
    sha256: str
    bytes: int


def put_cas(store: ObjectStore, bucket: str, prefix: str, data: bytes, content_type: str) -> StoredObject:
    """Content-addressed write: skipped when the object already exists (idempotent, deterministic key)."""
    sha = hashlib.sha256(data).hexdigest()
    key = cas_key(prefix, sha)
    if not store.exists(bucket, key):
        store.put(bucket, key, data, content_type)
    return StoredObject(key=key, sha256=sha, bytes=len(data))


class MemoryStore:
    """In-memory store for tests."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], tuple[bytes, str]] = {}
        self.puts = 0

    def add(self, bucket: str, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        self.objects[(bucket, key)] = (data, content_type)

    def download(self, bucket: str, key: str, dest_path: str, max_bytes: int) -> int:
        obj = self.objects.get((bucket, key))
        if obj is None:
            raise SourceNotFound(f"{bucket}/{key}")
        if len(obj[0]) > max_bytes:
            raise ValueError("source too large")
        with open(dest_path, "wb") as f:
            f.write(obj[0])
        return len(obj[0])

    def put(self, bucket: str, key: str, data: bytes, content_type: str) -> None:
        self.puts += 1
        self.objects[(bucket, key)] = (data, content_type)

    def exists(self, bucket: str, key: str) -> bool:
        return (bucket, key) in self.objects

    def get(self, bucket: str, key: str) -> bytes:
        return self.objects[(bucket, key)][0]


class S3Store:
    """boto3 adapter. Credentials come from the environment (`S3_ENDPOINT`, `S3_ACCESS_KEY`, ...)."""

    def __init__(self, endpoint: str | None, access_key: str, secret_key: str, region: str) -> None:
        import boto3
        from botocore.config import Config

        self._client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name=region,
            config=Config(
                s3={"addressing_style": "path"},
                retries={"max_attempts": 3, "mode": "standard"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    @classmethod
    def from_env(cls) -> "S3Store":
        return cls(
            endpoint=os.environ.get("S3_ENDPOINT") or None,
            access_key=os.environ.get("S3_ACCESS_KEY", "dms-app"),
            secret_key=os.environ.get("S3_SECRET_KEY", "dms-app-secret"),
            region=os.environ.get("S3_REGION", "us-east-1"),
        )

    def _code(self, err: Exception) -> str:
        return str(getattr(err, "response", {}).get("Error", {}).get("Code", ""))

    def download(self, bucket: str, key: str, dest_path: str, max_bytes: int) -> int:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            res = self._client.get_object(Bucket=bucket, Key=key)
        except ClientError as e:
            # The dms-app user has no ListBucket: a missing key answers 403 (D-36).
            if self._code(e) in ("NoSuchKey", "404", "403", "AccessDenied"):
                raise SourceNotFound(f"{bucket}/{key}") from e
            raise StorageUnavailable(str(e)) from e
        except BotoCoreError as e:
            raise StorageUnavailable(str(e)) from e
        size = int(res.get("ContentLength") or 0)
        if size > max_bytes:
            res["Body"].close()
            raise ValueError("source too large")
        with open(dest_path, "wb") as f:
            shutil.copyfileobj(res["Body"], f, length=1024 * 1024)
        return size

    def put(self, bucket: str, key: str, data: bytes, content_type: str) -> None:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            self._client.put_object(Bucket=bucket, Key=key, Body=data, ContentType=content_type)
        except (ClientError, BotoCoreError) as e:
            raise StorageUnavailable(str(e)) from e

    def exists(self, bucket: str, key: str) -> bool:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            self._client.head_object(Bucket=bucket, Key=key)
            return True
        except ClientError as e:
            if self._code(e) in ("404", "NoSuchKey", "NotFound", "403", "AccessDenied"):
                return False
            raise StorageUnavailable(str(e)) from e
        except BotoCoreError as e:
            raise StorageUnavailable(str(e)) from e


class TempSource:
    """Downloads a source object to a private temp file ($TMPDIR, a tmpfs in the container)."""

    def __init__(self, store: ObjectStore, bucket: str, key: str, max_bytes: int) -> None:
        self._store, self._bucket, self._key, self._max = store, bucket, key, max_bytes
        self.path = ""

    def __enter__(self) -> "TempSource":
        if self.path:
            return self
        fd, self.path = tempfile.mkstemp(prefix="dms-imaging-")
        os.close(fd)
        try:
            self._store.download(self._bucket, self._key, self.path, self._max)
        except BaseException:
            self.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        if self.path:
            try:
                os.remove(self.path)
            except OSError:
                pass
