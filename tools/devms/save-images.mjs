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
 *
 * FULLY OFFLINE BUNDLE
 *   node tools/devms/save-images.mjs --offline [--version 1.0.0] [--arch amd64] [--with-clamav-db] [--keep-dir] [--no-build]
 * writes <out>/devms-offline-<version>.tar: the images tar, the deploy/devms bundle, Docker Engine + compose plugin +
 * containerd + buildx .deb files WITH their dependencies for Ubuntu 24.04 and Debian 12 (fetched inside throwaway
 * ubuntu:24.04 / debian:12 containers, see fetch-debs.sh), the Ubuntu 24.04 WSL root filesystem + SHA256 (Windows), the
 * latest WSL installer (wsl.<version>.<x64|arm64>.msi from github.com/microsoft/WSL, for machines without WSL), the
 * tessdata_best OCR models (ocr/tessdata_best/, used with DEVMS_OCR_MODELS=best), an
 * optional ClamAV signature snapshot, and MANIFEST.txt (versions and SHA256 of every file). See deploy/devms/README.md.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

/** docker pull with retries: registry downloads fail transiently ("httpReadSeeker: failed open"). */
function pull(image, platform) {
  for (let n = 1; ; n++) {
    const r = spawnSync('docker', ['pull', ...(platform ? ['--platform', platform] : []), image], { stdio: 'inherit', cwd: ROOT });
    if (r.status === 0) return;
    if (n >= 3) throw new Error(`docker pull ${image} failed ${n} times`);
    console.log(`   pull failed, retrying (${n}/3)`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000); // 10 s
  }
}

/** OS targets of the offline debs: id passed to fetch-debs.sh, container image, folder prefix. */
export const DEB_TARGETS = [
  { id: 'ubuntu', image: 'ubuntu:24.04', key: 'ubuntu-24.04' },
  { id: 'debian', image: 'debian:12', key: 'debian-12' },
];

/** Newest Ubuntu 24.04 WSL root filesystem listed in a SHA256SUMS text: { name, sha256 } or null. */
export function selectRootfs(sumsText, arch) {
  let best = null;
  let bestN = -1;
  for (const line of sumsText.split(/\r?\n/)) {
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(ubuntu-24\.04(?:\.(\d+))?-wsl-([a-z0-9]+)\.wsl)\s*$/);
    if (!m || m[4] !== arch) continue;
    const n = m[3] ? Number(m[3]) : 0;
    if (n > bestN) { bestN = n; best = { name: m[2], sha256: m[1].toLowerCase() }; }
  }
  return best;
}

export function rootfsBase(arch) {
  return arch === 'arm64' ? 'https://cdimage.ubuntu.com/releases/noble/release' : 'https://releases.ubuntu.com/noble';
}

/** The tessdata_best OCR models a bundle carries: the languages of the imaging image (see OCR_LANGS in devms.sh). */
export const OCR_LANGS = ['eng', 'ara', 'fas', 'urd', 'fra', 'osd'];

export function tessdataBestFiles() {
  return OCR_LANGS.map((lang) => ({ lang, name: `${lang}.traineddata`, url: `https://github.com/tesseract-ocr/tessdata_best/raw/main/${lang}.traineddata` }));
}

export const WSL_RELEASE_API = 'https://api.github.com/repos/microsoft/WSL/releases/latest';

/**
 * The WSL installer of one architecture among the assets of a GitHub release (API JSON):
 * { name, url, sha256 } (sha256 '' when GitHub gives no digest) or null.
 */
export function selectWslMsi(release, arch) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const re = new RegExp(`^wsl\\.\\d+(\\.\\d+)+\\.${a}\\.msi$`, 'i');
  const asset = (release?.assets ?? []).find((x) => re.test(x.name ?? ''));
  if (!asset?.browser_download_url) return null;
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '');
  return { name: asset.name, url: asset.browser_download_url, sha256: digest ? digest[1].toLowerCase() : '' };
}

/** Version of the Docker Engine .deb among a list of file names (docker-ce_5%3a29.0.1-1~ubuntu.24.04~noble_amd64.deb), or ''. */
export function debVersion(files, pkg) {
  const f = files.find((n) => n.startsWith(`${pkg}_`));
  if (!f) return '';
  return decodeURIComponent(f.slice(pkg.length + 1).replace(/_[a-z0-9]+\.deb$/, ''));
}

export async function sha256File(path) {
  const h = createHash('sha256');
  await pipeline(createReadStream(path), h);
  return h.digest('hex');
}

/** All files under dir (relative, forward slashes), sorted. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p).split('\\').join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** MANIFEST.txt text: "key: value" header lines (read by devms.sh) then "sha256  path" lines (sha256sum -c compatible). */
export function renderManifest(header, sums) {
  const lines = ['devms-offline-bundle: 1', ...Object.entries(header).map(([k, v]) => `${k}: ${v}`), '', '# sha256  path (verify: grep -E "^[0-9a-f]{64}  " MANIFEST.txt | sha256sum -c)'];
  for (const [path, sha] of sums) lines.push(`${sha}  ${path}`);
  return `${lines.join('\n')}\n`;
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download of ${url} failed (${res.status})`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

/** Put the latest WSL MSI and its .sha256 into <windowsDir> (cached in <out>/cache); returns the file name. */
async function addWslMsi(arch, out, windowsDir) {
  console.log(`\n== WSL installer (${WSL_RELEASE_API})`);
  const res = await fetch(WSL_RELEASE_API, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'devms-bundle-builder' } });
  if (!res.ok) throw new Error(`cannot list the WSL releases (${res.status}): GitHub limits anonymous requests, try again later`);
  const msi = selectWslMsi(await res.json(), arch);
  if (!msi) throw new Error(`no wsl.<version>.${arch === 'arm64' ? 'arm64' : 'x64'}.msi in the latest WSL release`);
  const cached = join(out, 'cache', msi.name);
  mkdirSync(dirname(cached), { recursive: true });
  // A release file never changes under one name: without a published digest a cached copy is reused as is.
  if (!existsSync(cached) || (msi.sha256 && (await sha256File(cached)) !== msi.sha256)) {
    await download(msi.url, `${cached}.part`);
    renameSync(`${cached}.part`, cached);
  } else console.log(`   reusing ${cached}`);
  const got = await sha256File(cached);
  if (msi.sha256 && got !== msi.sha256) throw new Error(`checksum mismatch for ${msi.name}: got ${got}, expected ${msi.sha256}`);
  cpSync(cached, join(windowsDir, msi.name));
  writeFileSync(join(windowsDir, `${msi.name}.sha256`), `${got}  ${msi.name}\n`);
  return msi.name;
}

/** Put the tessdata_best models into <dest> (cached in <out>/cache/tessdata_best); returns the language list. */
async function addTessdataBest(out, dest) {
  console.log('\n== tessdata_best OCR models');
  const cache = join(out, 'cache', 'tessdata_best');
  mkdirSync(cache, { recursive: true });
  for (const f of tessdataBestFiles()) {
    const cached = join(cache, f.name);
    for (let n = 1; !existsSync(cached); n++) {
      try {
        await download(f.url, `${cached}.part`);
        renameSync(`${cached}.part`, cached);
      } catch (e) {
        if (n >= 3) throw e;
        console.log(`   ${f.name}: ${e.message}, retrying (${n}/3)`);
      }
    }
    cpSync(cached, join(dest, f.name));
  }
  return OCR_LANGS.join(' ');
}

/** Copy deploy/devms (without tests) and the assets devms.sh looks for next to itself into <dest>. */
function stageDeploy(dest) {
  rmSync(dest, { recursive: true, force: true });
  cpSync(join(ROOT, 'deploy/devms'), dest, { recursive: true, filter: (p) => basename(p) !== 'tests' });
  for (const [from, to] of [
    ['infra/minio', 'assets/minio'],
    ['infra/keycloak/themes/dms', 'assets/keycloak-theme/dms'],
  ]) {
    if (!existsSync(join(ROOT, from))) throw new Error(`${from} is missing`);
    cpSync(join(ROOT, from), join(dest, to), { recursive: true });
  }
}

function dockerHas(image) { return spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0; }

function buildApps(values, apps) {
  if (values['no-build']) return;
  APP_IMAGES.forEach((i, n) => {
    console.log(`\n== build ${apps[n]}`);
    sh('docker', ['build', '-f', i.file, '-t', apps[n], i.context]);
  });
}

async function buildOffline(values) {
  const arch = values.arch;
  const out = resolve(ROOT, values.out);
  const name = `devms-offline-${values.version}`;
  const dir = join(out, name);
  rmSync(dir, { recursive: true, force: true });
  for (const d of ['images', 'debs', 'windows', 'clamav-db', 'ocr/tessdata_best']) mkdirSync(join(dir, d), { recursive: true });
  const apps = APP_IMAGES.map((i) => appImageRef(values.registry, i.name, values.version));
  const third = thirdPartyImages();
  const header = { 'devms-version': values.version, arch, built: new Date().toISOString(), registry: values.registry };

  buildApps(values, apps);
  for (const img of third) if (!dockerHas(img)) { console.log(`\n== pull ${img}`); pull(img, `linux/${arch}`); }
  console.log('\n== docker save');
  sh('docker', ['save', '-o', join(dir, 'images/devms-images.tar'), ...apps, ...third]);
  stageDeploy(join(dir, 'devms'));

  // Docker Engine and its dependencies, per OS, from throwaway containers (removed on exit: --rm).
  const script = join(ROOT, 'tools/devms/fetch-debs.sh');
  for (const t of DEB_TARGETS) {
    const dest = join(dir, 'debs', `${t.key}-${arch}`);
    mkdirSync(dest, { recursive: true });
    const had = dockerHas(t.image);
    console.log(`\n== Docker debs for ${t.key} (${arch}) in a throwaway ${t.image} container`);
    if (!had) pull(t.image, `linux/${arch}`);
    sh('docker', ['run', '--rm', '--platform', `linux/${arch}`, '-v', `${dest}:/out`, '-v', `${script}:/fetch-debs.sh:ro`, t.image, 'bash', '/fetch-debs.sh', t.id]);
    if (!had) spawnSync('docker', ['rmi', t.image], { stdio: 'ignore' });
    const files = readdirSync(dest);
    for (const p of ['docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-compose-plugin']) if (!debVersion(files, p)) throw new Error(`${p} is missing from the ${t.key} debs`);
    header[`docker-ce (${t.key})`] = debVersion(files, 'docker-ce');
    header[`docker-compose-plugin (${t.key})`] = debVersion(files, 'docker-compose-plugin');
  }

  // Windows: the Ubuntu 24.04 WSL root filesystem, SHA256-verified against Canonical's SHA256SUMS.
  const base = rootfsBase(arch);
  console.log(`\n== Ubuntu 24.04 WSL root filesystem (${base})`);
  const sums = await (await fetch(`${base}/SHA256SUMS`)).text();
  const rootfs = selectRootfs(sums, arch);
  if (!rootfs) throw new Error(`no ubuntu-24.04 WSL image for ${arch} in ${base}/SHA256SUMS`);
  const rootfsPath = join(dir, 'windows', rootfs.name);
  // Cached in <out>/cache/ (about 370 MB, slow mirrors): a rebuild reuses it when its SHA256 still matches.
  const cached = join(out, 'cache', rootfs.name);
  mkdirSync(dirname(cached), { recursive: true });
  if (!existsSync(cached) || (await sha256File(cached)) !== rootfs.sha256) {
    await download(`${base}/${rootfs.name}`, `${cached}.part`);
    renameSync(`${cached}.part`, cached);
  } else console.log(`   reusing ${cached}`);
  cpSync(cached, rootfsPath);
  const got = await sha256File(rootfsPath);
  if (got !== rootfs.sha256) throw new Error(`checksum mismatch for ${rootfs.name}: got ${got}, expected ${rootfs.sha256}`);
  writeFileSync(`${rootfsPath}.sha256`, `${got}  ${rootfs.name}\n`);
  header['windows-rootfs'] = rootfs.name;
  header['windows-wsl-msi'] = await addWslMsi(arch, out, join(dir, 'windows'));
  header['ocr-tessdata-best'] = await addTessdataBest(out, join(dir, 'ocr/tessdata_best'));

  if (values['with-clamav-db']) {
    const clam = third.find((i) => i.includes('clamav'));
    console.log(`\n== ClamAV signature snapshot (${clam})`);
    sh('docker', ['run', '--rm', '--platform', `linux/${arch}`, '--user', 'root', '--entrypoint', 'sh', '-v', `${join(dir, 'clamav-db')}:/out`, clam, '-c',
      'freshclam --quiet && cp /var/lib/clamav/*.c[lv]d /out/']);
    header['clamav-db'] = new Date().toISOString().slice(0, 10);
  } else { rmSync(join(dir, 'clamav-db'), { recursive: true, force: true }); header['clamav-db'] = 'none'; }
  header.images = [...apps, ...third].join(' ');

  console.log('\n== MANIFEST.txt (SHA256 of every file)');
  const sumsList = [];
  for (const f of listFiles(dir)) sumsList.push([f, await sha256File(join(dir, f))]);
  writeFileSync(join(dir, 'MANIFEST.txt'), renderManifest(header, sumsList));

  const tar = join(out, `${name}.tar`);
  console.log(`\n== tar -> ${tar}`);
  rmSync(tar, { force: true });
  sh('tar', ['-cf', `${name}.tar`, '-C', '.', name], { cwd: out });
  if (!values['keep-dir']) rmSync(dir, { recursive: true, force: true });
  console.log(`\nDone: ${tar} (${(statSync(tar).size / 1e9).toFixed(2)} GB)${values['keep-dir'] ? `\n      and the folder ${dir}` : ''}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: '.tmp/devms' },
      version: { type: 'string', default: 'latest' },
      registry: { type: 'string', default: 'ghcr.io/badrey77' },
      'no-third-party': { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
      'print-images': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      arch: { type: 'string', default: 'amd64' },
      'with-clamav-db': { type: 'boolean', default: false },
      'keep-dir': { type: 'boolean', default: false },
    },
  });
  if (values.offline) { await buildOffline(values); return; }
  const apps = APP_IMAGES.map((i) => appImageRef(values.registry, i.name, values.version));
  const third = values['no-third-party'] ? [] : thirdPartyImages();
  if (values['print-images']) {
    console.log([...apps, ...third].join('\n'));
    return;
  }
  const out = resolve(ROOT, values.out);
  mkdirSync(out, { recursive: true });

  buildApps(values, apps);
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
  stageDeploy(join(stage, 'devms'));
  const bundle = join(out, 'devms-bundle.tar.gz');
  // Relative paths from `out`: GNU tar (Git for Windows) reads "D:\..." as a remote host:path.
  sh('tar', ['-czf', 'devms-bundle.tar.gz', '-C', 'bundle', 'devms'], { cwd: out });
  rmSync(stage, { recursive: true, force: true });
  console.log(`\nDone:\n  ${tar}\n  ${bundle}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
