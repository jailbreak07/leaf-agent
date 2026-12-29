// Auto-discovered by `scripts/run-ratchets.mjs` (`npm run check:arch`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONSOLE_DIR = path.join(REPO_ROOT, 'apps', 'console');
const CONSOLE_CHECK_ARCH_SCRIPT = path.join(CONSOLE_DIR, 'scripts', 'check-arch.mjs');

describe('Console architecture guardrails (apps/console/scripts/check-arch.mjs)', () => {
  it('passes all mechanical console architecture gates from the root check:arch suite', () => {
    assert.ok(
      fs.existsSync(CONSOLE_CHECK_ARCH_SCRIPT),
      `Missing console check-arch script: ${CONSOLE_CHECK_ARCH_SCRIPT}`,
    );

    const res = spawnSync(process.execPath, [CONSOLE_CHECK_ARCH_SCRIPT, CONSOLE_DIR], {
      cwd: CONSOLE_DIR,
      env: process.env,
      encoding: 'utf8',
    });

    if (res.error) {
      throw res.error;
    }

    const combinedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    assert.equal(
      res.status,
      0,
      `apps/console/scripts/check-arch.mjs failed (exit ${res.status}):\n${combinedOutput}`,
    );
    assert.match(combinedOutput, /check:arch PASSED \(0 violations\)\./);
  });
});
