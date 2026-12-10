import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { S3BlobStore, createS3Client } from './s3-blob-store.js';
import { blobStoreContract, fetchPresigned } from './testing/blob-store-contract.js';

/**
 * S3 adapter against a real MinIO (only the S3 API is used).
 * Uses S3_TEST_ENDPOINT (+ S3_TEST_ACCESS_KEY / S3_TEST_SECRET_KEY) if set, e.g. the compose MinIO,
 * otherwise starts a MinIO container with Testcontainers.
 */
const MINIO_IMAGE = process.env['MINIO_IMAGE'] ?? 'minio/minio:RELEASE.2025-09-07T16-13-09Z';

blobStoreContract('S3BlobStore (MinIO)', async () => {
  let container: StartedTestContainer | undefined;
  let endpoint = process.env['S3_TEST_ENDPOINT'];
  let accessKeyId = process.env['S3_TEST_ACCESS_KEY'] ?? 'minioadmin';
  let secretAccessKey = process.env['S3_TEST_SECRET_KEY'] ?? 'minioadmin';
  if (!endpoint) {
    container = await new GenericContainer(MINIO_IMAGE)
      .withCommand(['server', '/data'])
      .withEnvironment({ MINIO_ROOT_USER: 'minioadmin', MINIO_ROOT_PASSWORD: 'minioadmin' })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/ready', 9000))
      .start();
    endpoint = `http://${container.getHost()}:${container.getMappedPort(9000)}`;
    accessKeyId = 'minioadmin';
    secretAccessKey = 'minioadmin';
  }
  const client = createS3Client({ endpoint, accessKeyId, secretAccessKey });
  const suffix = Date.now().toString(36);
  const bucket = `contract-a-${suffix}`;
  const otherBucket = `contract-b-${suffix}`;
  for (const b of [bucket, otherBucket]) await client.send(new CreateBucketCommand({ Bucket: b }));
  return {
    store: new S3BlobStore({ client, partSize: 5 * 1024 * 1024 }),
    bucket,
    otherBucket,
    send: fetchPresigned,
    teardown: async () => {
      client.destroy();
      await container?.stop();
    },
  };
});
