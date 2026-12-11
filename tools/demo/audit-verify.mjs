#!/usr/bin/env node
/**
 * `pnpm audit:verify [<slug>...]` (T2.07): runs the API's `audit-verify` CLI in the running stack: seals what is
 * pending, recomputes every tenant's audit hash chain and prints OK / BROKEN (exit 1 when broken).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const COMPOSE = ['compose', '-f', fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url)), '--profile', 'app'];
const r = spawnSync('docker', [...COMPOSE, 'exec', '-T', 'api', 'node', 'dist/cli/audit-verify.js', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
