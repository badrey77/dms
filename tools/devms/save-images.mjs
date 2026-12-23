#!/usr/bin/env node
/**
 * Build the devMS application images locally and write the files an offline / test install needs.
 *
 *   node tools/devms/save-images.mjs [--out .tmp/devms] [--version latest] [--registry ghcr.io/badrey77] [--no-third-party] [--no-build]
 *
 * Writes <out>/devms-images.tar (docker save of dms-{api,worker,web,console,imaging} and, unless --no-third-party, the
 * pinned third-party images) and <out>/devms-bundle.tar.gz (deploy/devms + the Keycloak theme and MinIO bootstrap files:
 * everything devms.sh needs next to it). Then, on the server:
 *   tar xzf devms-bundle.tar.gz && cd devms && cp devms.conf.example devms.conf && edit &&
 *   sudo bash devms.sh install --images ../devms-images.tar
 * `--print-images` lists the image references and exits (used by tests).
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const APP_IMAGES = [
  { name: 'api', context: '.', file: 'apps/api/Dockerfile' },
  { name: 'worker', context: '.', file: 'apps/worker/Dockerfile' },
  { name: 'web', context: '.', file: 'apps/web/Dockerfile' },
  { name: 'console', context: '.', file: 'apps/console/Dockerfile' },
  { name: 'imaging', context: 'services/imaging', file: 'services/imaging/Dockerfile' },
];

/** Third-party images pinned in devms.sh (IMG_*): single source of truth is the script. */
export function thirdPartyImages(script = readFileSync(join(ROOT, 'deploy/devms/devms.sh'), 'utf8')) {
  return [...script.matchAll(/^IMG_[A-Z]+="([^"]+)"$/gm)].map((m) => m[1]);
}

export function appImageRef(registry, name, version) {
  return `${registry}/dms-${name}:${version}`;
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status})`);
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: '.tmp/devms' },
      version: { type: 'string', default: 'latest' },
      registry: { type: 'string', default: 'ghcr.io/badrey77' },
      'no-third-party': { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
      'print-images': { type: 'boolean', default: false },
    },
  });
  const apps = APP_IMAGES.map((i) => appImageRef(values.registry, i.name, values.version));
  const third = values['no-third-party'] ? [] : thirdPartyImages();
  if (values['print-images']) {
    console.log([...apps, ...third].join('\n'));
    return;
  }
  const out = resolve(ROOT, values.out);
  mkdirSync(out, { recursive: true });

  if (!values['no-build']) {
    for (const i of APP_IMAGES) {
      console.log(`\n== build ${appImageRef(values.registry, i.name, values.version)}`);
      sh('docker', ['build', '-f', i.file, '-t', appImageRef(values.registry, i.name, values.version), i.context]);
    }
  }
  for (const img of third) {
    if (spawnSync('docker', ['image', 'inspect', img], { stdio: 'ignore' }).status !== 0) {
      console.log(`\n== pull ${img}`);
      sh('docker', ['pull', img]);
    }
  }
  const tar = join(out, 'devms-images.tar');
  console.log(`\n== docker save -> ${tar}`);
  sh('docker', ['save', '-o', tar, ...apps, ...third]);

  // Bundle: deploy/devms with the assets devms.sh looks for next to itself (assets/minio, assets/keycloak-theme/dms).
  const stage = join(out, 'bundle');
  rmSync(stage, { recursive: true, force: true });
  const dest = join(stage, 'devms');
  cpSync(join(ROOT, 'deploy/devms'), dest, { recursive: true, filter: (p) => basename(p) !== 'tests' });
  for (const [from, to] of [
    ['infra/minio', 'assets/minio'],
    ['infra/keycloak/themes/dms', 'assets/keycloak-theme/dms'],
  ]) {
    if (!existsSync(join(ROOT, from))) throw new Error(`${from} is missing`);
    cpSync(join(ROOT, from), join(dest, to), { recursive: true });
  }
  const bundle = join(out, 'devms-bundle.tar.gz');
  // Relative paths from `out`: GNU tar (Git for Windows) reads "D:\..." as a remote host:path.
  sh('tar', ['-czf', 'devms-bundle.tar.gz', '-C', 'bundle', 'devms'], { cwd: out });
  rmSync(stage, { recursive: true, force: true });
  console.log(`\nDone:\n  ${tar}\n  ${bundle}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
