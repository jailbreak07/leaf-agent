import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readLocalImageSafely } from '../src/pi-core/local-image-reader.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('local-image-reader attachment root resolution without private host paths', () => {
  it('reads images from LEAF_ATTACHMENTS_DIR, LEAF_DATA_DIR/attachments, ~/.leaf/attachments, and tmpdir/leaf-attachments fallback', (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-img-roots-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const explicitAttDir = path.join(base, 'explicit-att');
    const explicitDataDir = path.join(base, 'explicit-data');
    const dbOnlyDir = path.join(base, 'db-only');
    const homeDir = path.join(base, 'home');
    const tmpRoot = path.join(base, 'tmp');

    const homeAttDir = path.join(homeDir, '.leaf', 'attachments');
    const dataAttDir = path.join(explicitDataDir, 'attachments');
    const dbAttDir = path.join(dbOnlyDir, 'attachments');
    const tmpFallbackDir = path.join(tmpRoot, 'leaf-attachments');
    const unrelatedDir = path.join(base, 'outside');

    for (const d of [explicitAttDir, dataAttDir, dbAttDir, homeAttDir, tmpFallbackDir, unrelatedDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const explicitPng = path.join(explicitAttDir, 'explicit.png');
    const dataPng = path.join(dataAttDir, 'data.png');
    const dbPng = path.join(dbAttDir, 'db.png');
    const homePng = path.join(homeAttDir, 'home.png');
    const tmpPng = path.join(tmpFallbackDir, 'tmp-fallback.png');
    const outsidePng = path.join(unrelatedDir, 'outside.png');

    for (const f of [explicitPng, dataPng, dbPng, homePng, tmpPng, outsidePng]) {
      fs.writeFileSync(f, SAMPLE_PNG);
    }

    // 1. Default unconfigured env (only HOME + TMPDIR): allows ~/.leaf/attachments and <TMPDIR>/leaf-attachments, blocks outside
    const defaultEnv: NodeJS.ProcessEnv = { HOME: homeDir, TMPDIR: tmpRoot };
    assert.equal(readLocalImageSafely(homePng, { env: defaultEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(tmpPng, { env: defaultEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(outsidePng, { env: defaultEnv }), null);

    // 2. LEAF_STATE_DB without explicit LEAF_ATTACHMENTS_DIR / LEAF_DATA_DIR: allows dbDir/attachments AND tmp/home fallbacks
    const stateDbOnlyEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      TMPDIR: tmpRoot,
      LEAF_STATE_DB: path.join(dbOnlyDir, 'state.db'),
    };
    assert.equal(readLocalImageSafely(dbPng, { env: stateDbOnlyEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(homePng, { env: stateDbOnlyEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(tmpPng, { env: stateDbOnlyEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(outsidePng, { env: stateDbOnlyEnv }), null);

    // 3. Explicit LEAF_DATA_DIR isolates strictly to <LEAF_DATA_DIR>/{attachments,uploads} (blocks tmp/home fallbacks)
    const dataDirEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      TMPDIR: tmpRoot,
      LEAF_DATA_DIR: explicitDataDir,
    };
    assert.equal(readLocalImageSafely(dataPng, { env: dataDirEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(tmpPng, { env: dataDirEnv }), null);
    assert.equal(readLocalImageSafely(homePng, { env: dataDirEnv }), null);

    // 4. Explicit LEAF_ATTACHMENTS_DIR isolates strictly to LEAF_ATTACHMENTS_DIR (blocks tmp/home fallbacks)
    const attDirEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      TMPDIR: tmpRoot,
      LEAF_ATTACHMENTS_DIR: explicitAttDir,
    };
    assert.equal(readLocalImageSafely(explicitPng, { env: attDirEnv })?.mimeType, 'image/png');
    assert.equal(readLocalImageSafely(tmpPng, { env: attDirEnv }), null);
    assert.equal(readLocalImageSafely(homePng, { env: attDirEnv }), null);
  });
});
