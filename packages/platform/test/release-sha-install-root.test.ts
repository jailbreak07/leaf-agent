import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveCurrentReleaseSha } from '../src/index.ts';

describe('resolveCurrentReleaseSha dynamic install root resolution', () => {
  it('resolves release SHA from LEAF_INSTALL_ROOT (direct release dir, current symlink, or parent prefix) and falls back to dev', (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rel-sha-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const releaseDir = path.join(base, 'install-prefix', 'releases', '20261225-feedface');
    fs.mkdirSync(path.join(releaseDir, 'packages'), { recursive: true });
    fs.writeFileSync(path.join(releaseDir, 'package.json'), '{"name":"leaf-agent"}\n');
    const currentLink = path.join(base, 'install-prefix', 'current');
    fs.symlinkSync(releaseDir, currentLink, 'dir');

    // 1. LEAF_INSTALL_ROOT pointing to `<prefix>/current` symlink
    assert.equal(
      resolveCurrentReleaseSha({ LEAF_INSTALL_ROOT: currentLink }),
      '20261225-feedface',
    );

    // 2. LEAF_INSTALL_ROOT pointing to `<prefix>` containing `current -> releases/<sha>`
    assert.equal(
      resolveCurrentReleaseSha({ LEAF_INSTALL_ROOT: path.join(base, 'install-prefix') }),
      '20261225-feedface',
    );

    // 3. LEAF_RUNTIME_ROOT pointing inside `releases/<sha>`
    assert.equal(
      resolveCurrentReleaseSha({ LEAF_RUNTIME_ROOT: releaseDir }),
      '20261225-feedface',
    );

    // 4. Explicit `cwd` outside `/releases/<sha>` never misattributes to LEAF_INSTALL_ROOT
    const devCheckout = path.join(base, 'dev-checkout');
    fs.mkdirSync(devCheckout, { recursive: true });
    assert.equal(
      resolveCurrentReleaseSha({ LEAF_INSTALL_ROOT: currentLink }, devCheckout),
      'dev',
    );
  });
});
