export interface TestClamd {
  host: string;
  port: number;
  stop(): Promise<void>;
}

/** Image of the compose stack (infra/compose), so tests reuse the local copy instead of pulling another one. */
export const CLAMAV_IMAGE = process.env.CLAMAV_TEST_IMAGE ?? 'clamav/clamav:1.5';

/**
 * clamd for malware-scan tests (PIPE T1.24). Loading the signature database takes 30-90 s; set
 * `SKIP_CLAMAV_IT=1` to skip these tests (see {@link clamavTestsEnabled}).
 */
export async function startClamd(): Promise<TestClamd> {
  const { GenericContainer, Wait } = await import('testcontainers');
  const c = await new GenericContainer(CLAMAV_IMAGE)
    .withExposedPorts(3310)
    .withWaitStrategy(Wait.forLogMessage(/socket found, clamd started|Listening daemon: PID/i))
    .withStartupTimeout(240_000)
    .start();
  return {
    host: c.getHost(),
    port: c.getMappedPort(3310),
    stop: async () => {
      await c.stop();
    },
  };
}

export const clamavTestsEnabled = (): boolean => process.env.SKIP_CLAMAV_IT !== '1';
