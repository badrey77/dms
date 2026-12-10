import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** Default location of the forward-only SQL migrations (packages/db/migrations). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
/** Arbitrary but stable key for pg_advisory_lock: one migrator at a time per database. */
const LOCK_KEY = 72_105_001;

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export interface MigrateOptions {
  /** Must be the schema owner (dms_owner). */
  connectionString: string;
  dir?: string;
  log?: (msg: string) => void;
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

/** sha256 of the file with line endings normalized, so Windows checkouts produce the same checksum. */
export function checksum(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const seen = new Set<number>();
  const out: Migration[] = [];
  for (const file of files) {
    const m = FILE_RE.exec(file);
    if (!m) throw new MigrationError(`Bad migration file name "${file}" (expected NNNN_snake_name.sql)`);
    const version = Number(m[1]);
    if (seen.has(version)) throw new MigrationError(`Duplicate migration version ${m[1]}`);
    seen.add(version);
    const sql = await readFile(join(dir, file), 'utf8');
    out.push({ version, name: m[2]!, file, sql, checksum: checksum(sql) });
  }
  return out;
}

/**
 * Apply pending migrations in order, each in its own transaction, under an advisory lock.
 * Already-applied migrations must keep their checksum (forward-only: never edit an applied file).
 */
export async function migrate(opts: MigrateOptions): Promise<{ applied: string[] }> {
  const log = opts.log ?? (() => undefined);
  const migrations = await loadMigrations(opts.dir);
  const client = new pg.Client({ connectionString: opts.connectionString, application_name: 'dms-migrate' });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    int PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: number; name: string; checksum: string }>(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    );
    const done = new Map(rows.map((r) => [r.version, r]));
    const known = new Set(migrations.map((m) => m.version));
    for (const r of rows) {
      if (!known.has(r.version)) throw new MigrationError(`Database has migration ${r.version}_${r.name} that is not on disk`);
    }
    for (const m of migrations) {
      const prev = done.get(m.version);
      if (prev) {
        if (prev.checksum !== m.checksum) {
          throw new MigrationError(`Checksum mismatch for applied migration ${m.file}: migrations are forward-only`);
        }
        continue;
      }
      log(`applying ${m.file}`);
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          m.version,
          m.name,
          m.checksum,
        ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new MigrationError(`Migration ${m.file} failed: ${(e as Error).message}`);
      }
      applied.push(m.file);
    }
    return { applied };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}
