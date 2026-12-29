import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadCtxEnv } from '../src/ctx/env.ts';

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-ctx-'));
}

describe('remote-cas ctx isolation', () => {
  it('rejects every marked remote CLI before local fallback or explicit data-dir routing', () => {
    const home = makeTempHome();
    const explicitDir = path.join(home, 'explicit');
    try {
      for (const env of [
        { HOME: home, LEAF_REMOTE_CAS_WORKER: '1' },
        { HOME: home, LEAF_REMOTE_CAS_WORKER: '1', LEAF_DELIVERABLES_DIR: path.join(home, 'deliverables') },
        { HOME: home, LEAF_REMOTE_CAS_WORKER: '1', LEAF_DATA_DIR: explicitDir },
      ]) {
        assert.throws(
          () => loadCtxEnv(env, home, { dataDir: explicitDir }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /remote-cas node/);
            assert.match(err.message, /Stop retrying ctx/);
            assert.match(err.message, /final response/);
            assert.doesNotMatch(err.message, /Pass --data-dir|LEAF_DATA_DIR/);
            return true;
          },
        );
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects a managed deliverables binding with no capability proxy even when no remote marker survived', () => {
    const home = makeTempHome();
    try {
      assert.throws(
        () =>
          loadCtxEnv(
            {
              HOME: home,
              LEAF_ACTOR_ID: 'worker-a',
              LEAF_DELIVERABLES_DIR: path.join(home, 'deliverables'),
              LEAF_DATA_DIR: path.join(home, 'operator-data'),
            },
            home,
            { dataDir: path.join(home, 'other-data') },
          ),
        /remote-cas node.*Stop retrying ctx/s,
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not fall back to the operator database for an unproxied managed turn', () => {
    const home = makeTempHome();
    try {
      assert.throws(
        () =>
          loadCtxEnv(
            { HOME: home, LEAF_ACTOR_ID: 'worker-a', LEAF_TURN_ID: 'turn-a' },
            home,
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Missing Leaf instance routing/);
          return true;
        },
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
