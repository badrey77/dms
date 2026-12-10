export interface TestS3 {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  stop(): Promise<void>;
}

/** MinIO for storage contract tests (T0.10, used by @dms/storage). Buckets are created by the caller. */
export async function startMinio(): Promise<TestS3> {
  const { MinioContainer } = await import('@testcontainers/minio');
  const c = await new MinioContainer('minio/minio:latest').withUsername('minioadmin').withPassword('minioadmin').start();
  return {
    endpoint: c.getConnectionUrl(),
    accessKeyId: 'minioadmin',
    secretAccessKey: 'minioadmin',
    stop: async () => {
      await c.stop();
    },
  };
}
