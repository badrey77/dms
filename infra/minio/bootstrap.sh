#!/bin/sh
# Idempotent MinIO/Silo bootstrap for the local stack (T0.20). Runs once per `compose up` in the
# minio-bootstrap container, using the admin client bundled in the server image (`mcli`).
# Infrastructure only: application code talks to the S3 API exclusively.
set -eu

ALIAS=dms
MC="mcli --quiet --no-color"
ENDPOINT="${S3_ENDPOINT:-http://minio:9000}"
BUCKETS="dms-staging dms-primary dms-derived dms-quarantine dms-audit-archive"

echo "bootstrap: waiting for ${ENDPOINT}"
i=0
until $MC alias set "$ALIAS" "$ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "bootstrap: MinIO not reachable" >&2; exit 1; }
  sleep 2
done

for b in $BUCKETS; do
  if [ "$b" = "dms-audit-archive" ]; then
    # Object Lock can only be enabled at creation; audit anchors may need WORM later (D-37).
    $MC mb --ignore-existing --with-lock "$ALIAS/$b"
  else
    $MC mb --ignore-existing "$ALIAS/$b"
  fi
  # SSE-S3 by default on every bucket (D-36; per-tenant SSE-KMS keys come with the `kms` profile).
  $MC encrypt set sse-s3 "$ALIAS/$b"
  $MC anonymous set none "$ALIAS/$b"
done

# Abandoned uploads: staging objects expire after 7 days (upload.expire handles the rows).
$MC ilm rule ls "$ALIAS/dms-staging" >/dev/null 2>&1 || $MC ilm rule add --expire-days 7 "$ALIAS/dms-staging"

# Browser CORS for presigned PUT/GET from tenant subdomains. The server-wide setting
# (MINIO_API_CORS_ALLOW_ORIGIN in compose) is authoritative; per-bucket CORS is applied when the
# server supports it.
for b in dms-staging dms-primary dms-derived; do
  $MC cors set "$ALIAS/$b" /bootstrap/cors.xml >/dev/null 2>&1 || true
done

# Application user: object read/write/multipart on the DMS buckets, no ListBucket (D-36 defense in
# depth) except the capture inbox area of the staging bucket (tenants/*/inbox/*, T10.21). Note: without ListBucket, S3 answers 403 (not 404) for missing keys.
$MC admin policy create "$ALIAS" dms-app /bootstrap/dms-app-policy.json
if ! $MC admin user info "$ALIAS" "$DMS_S3_ACCESS_KEY" >/dev/null 2>&1; then
  $MC admin user add "$ALIAS" "$DMS_S3_ACCESS_KEY" "$DMS_S3_SECRET_KEY"
fi
$MC admin policy attach "$ALIAS" dms-app --user "$DMS_S3_ACCESS_KEY" >/dev/null 2>&1 || true

echo "bootstrap: buckets ready: $BUCKETS"
