import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_IMAGES, appImageRef, thirdPartyImages } from './save-images.mjs';

test('app image references follow ghcr.io/<owner>/dms-<name>:<version>', () => {
  assert.equal(appImageRef('ghcr.io/badrey77', 'api', '1.2.3'), 'ghcr.io/badrey77/dms-api:1.2.3');
  assert.deepEqual(APP_IMAGES.map((i) => i.name), ['api', 'worker', 'web', 'console', 'imaging']);
});

test('third-party images are read from devms.sh', () => {
  const imgs = thirdPartyImages('IMG_A="x/y:1"\nIMG_B="z:2"\nother="q"\n');
  assert.deepEqual(imgs, ['x/y:1', 'z:2']);
  assert.ok(thirdPartyImages().length >= 6);
});

test('offline: newest WSL rootfs is picked per architecture', async () => {
  const { selectRootfs } = await import('./save-images.mjs');
  const h = (c) => c.repeat(64);
  const sums = [`${h('a')} *ubuntu-24.04-wsl-amd64.wsl`, `${h('b')} *ubuntu-24.04.5-wsl-amd64.wsl`, `${h('c')} *ubuntu-24.04.10-wsl-amd64.wsl`, `${h('d')} *ubuntu-24.04.9-wsl-arm64.wsl`, `${h('e')} *ubuntu-24.04.4-live-server-amd64.iso`].join('\n');
  assert.deepEqual(selectRootfs(sums, 'amd64'), { name: 'ubuntu-24.04.10-wsl-amd64.wsl', sha256: h('c') });
  assert.equal(selectRootfs(sums, 'arm64').name, 'ubuntu-24.04.9-wsl-arm64.wsl');
  assert.equal(selectRootfs('', 'amd64'), null);
});

test('offline: deb versions and manifest layout', async () => {
  const { debVersion, renderManifest, DEB_TARGETS } = await import('./save-images.mjs');
  const files = ['docker-ce-cli_5%3a29.0.1-1~ubuntu.24.04~noble_amd64.deb', 'docker-ce_5%3a29.0.1-1~ubuntu.24.04~noble_amd64.deb'];
  assert.equal(debVersion(files, 'docker-ce'), '5:29.0.1-1~ubuntu.24.04~noble');
  assert.equal(debVersion(files, 'containerd.io'), '');
  const m = renderManifest({ 'devms-version': '1.0.0', arch: 'amd64' }, [['images/devms-images.tar', 'f'.repeat(64)]]);
  assert.match(m, /^devms-offline-bundle: 1\ndevms-version: 1\.0\.0\narch: amd64\n/);
  assert.match(m, new RegExp(`\\n${'f'.repeat(64)}  images/devms-images.tar\\n$`));
  assert.deepEqual(DEB_TARGETS.map((t) => t.key), ['ubuntu-24.04', 'debian-12']);
});

test('offline: the WSL installer of the right architecture is picked from a release', async () => {
  const { selectWslMsi } = await import('./save-images.mjs');
  const asset = (name, digest) => ({ name, digest, browser_download_url: `https://example.invalid/${name}` });
  const release = {
    tag_name: '3.0.5',
    assets: [
      asset('Microsoft.WSL_3.0.5.0_x64_ARM64.msixbundle'),
      asset('wsl.3.0.5.0.arm64.msi', `sha256:${'B'.repeat(64)}`),
      asset('wsl.3.0.5.0.x64.msi', `sha256:${'a'.repeat(64)}`),
    ],
  };
  assert.deepEqual(selectWslMsi(release, 'amd64'), { name: 'wsl.3.0.5.0.x64.msi', url: 'https://example.invalid/wsl.3.0.5.0.x64.msi', sha256: 'a'.repeat(64) });
  assert.equal(selectWslMsi(release, 'arm64').name, 'wsl.3.0.5.0.arm64.msi');
  assert.equal(selectWslMsi(release, 'arm64').sha256, 'b'.repeat(64));
  assert.equal(selectWslMsi({ assets: [asset('wsl.2.6.1.0.x64.msi')] }, 'amd64').sha256, '');
  assert.equal(selectWslMsi({ assets: [asset('Microsoft.WSL.Containers.3.0.5.nupkg')] }, 'amd64'), null);
  assert.equal(selectWslMsi({}, 'amd64'), null);
});

test('offline: the tessdata_best files cover every language of the imaging image and devms.sh', async () => {
  const { OCR_LANGS, tessdataBestFiles } = await import('./save-images.mjs');
  const { readFileSync } = await import('node:fs');
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const image = [...read('services/imaging/Dockerfile').matchAll(/tesseract-ocr-([a-z]{3})\b/g)].map((m) => m[1]);
  assert.deepEqual([...OCR_LANGS].sort(), [...new Set(image)].sort());
  assert.equal(read('deploy/devms/devms.sh').match(/^OCR_LANGS=\((.*)\)$/m)[1], OCR_LANGS.join(' '));
  const files = tessdataBestFiles();
  assert.equal(files.length, 6);
  assert.deepEqual(files[1], { lang: 'ara', name: 'ara.traineddata', url: 'https://github.com/tesseract-ocr/tessdata_best/raw/main/ara.traineddata' });
});
