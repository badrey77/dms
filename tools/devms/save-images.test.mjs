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
