import { pino, type Logger, type LoggerOptions } from 'pino';

/**
 * Paths never written to logs. Tokens, cookies, secrets and passwords are censored wherever they appear
 * in request logs or structured context.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.secret',
  '*.clientSecret',
  '*.client_secret',
  '*.accessToken',
  '*.access_token',
  '*.refreshToken',
  '*.refresh_token',
  '*.idToken',
  '*.id_token',
  '*.token',
  'password',
  'secret',
  'token',
];

export interface LoggerConfig {
  service: string;
  level?: string;
  pretty?: boolean;
  base?: Record<string, unknown>;
}

/** Root pino logger with the redaction rules. Request-scoped children add `tenantId` and `requestId`. */
export function createLogger(cfg: LoggerConfig, destination?: pino.DestinationStream): Logger {
  const options: LoggerOptions = {
    level: cfg.level ?? 'info',
    base: { service: cfg.service, ...cfg.base },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  };
  return destination ? pino(options, destination) : pino(options);
}

/** The fields every request-scoped log line carries. */
export interface LogContext {
  requestId?: string;
  tenantId?: string;
  tenantSlug?: string;
  userId?: string;
  traceId?: string;
}

export function withContext(logger: Logger, ctx: LogContext): Logger {
  const bindings = Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined));
  return logger.child(bindings);
}

export type { Logger };
