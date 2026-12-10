#!/usr/bin/env node
/** `pnpm db:migrate`: apply pending migrations as dms_owner (DATABASE_URL_OWNER). */
import { loadConfig } from '@dms/config';
import { migrate } from '../migrate.js';

const env = loadConfig();
const url = process.argv[2] ?? env.DATABASE_URL_OWNER;
const { applied } = await migrate({ connectionString: url, log: (m) => console.log(`[db:migrate] ${m}`) });
console.log(`[db:migrate] ${applied.length ? `applied ${applied.length} migration(s)` : 'up to date'}`);
