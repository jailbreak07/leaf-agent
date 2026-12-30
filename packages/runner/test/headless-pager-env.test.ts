import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS } from '../../platform/src/index.ts';
import { buildDelegateRuntimeEnv, prepareAgyChildEnv } from '../src/harness-child-env.ts';
import { applyWorkerEnvHygiene, buildToolRuntimeEnv } from '../src/host-turn-runtime-env.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('runner headless non-interactive pager environment defaults', () => {
  it('prepareAgyChildEnv, buildDelegateRuntimeEnv, applyWorkerEnvHygiene, and buildToolRuntimeEnv enforce non-interactive pager defaults without clobbering toolchain vars or host .gitconfig', async () => {
    const tmp = makeTmpDir('leaf-runner-pager-');
    try {
      const fakeHostHome = path.join(tmp, 'host-home');
      const seedHome = path.join(tmp, 'seed-home');
      const dataDir = path.join(tmp, 'data');
      const dbPath = path.join(dataDir, 'state.db');
      const tracesDir = path.join(dataDir, 'traces');
      fs.mkdirSync(fakeHostHome, { recursive: true });
      fs.mkdirSync(seedHome, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(fakeHostHome, '.gitconfig'), '[core]\n\tpager = less\n', 'utf8');
      fs.writeFileSync(path.join(seedHome, '.gitconfig'), '[user]\n\tname = Slot User\n', 'utf8');

      const hostileHostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: fakeHostHome,
        CARGO_HOME: path.join(tmp, 'cargo'),
        XDG_CACHE_HOME: path.join(tmp, 'xdg-cache'),
        PAGER: 'less -R',
        GIT_PAGER: '/usr/bin/pager',
        GH_PAGER: 'more',
        MANPAGER: 'less',
        SYSTEMD_PAGER: 'less',
      };

      const actor = {
        id: 'worker-pager-1',
        kind: 'worker',
        projectId: null,
      } as never;

      const agyPrepared = await prepareAgyChildEnv({
        actor,
        client: { socketPath: path.join(dataDir, 'kernel.sock') } as never,
        store: { dbPath } as never,
        tracesDir,
        turnId: 'turn-pager-1',
        cwd: tmp,
        baseEnv: hostileHostEnv,
        dbPath,
        engine: 'agy',
        runtime: { id: 'slot-pager', seedHomeDir: seedHome } as never,
      });
      try {
        for (const [k, v] of Object.entries(HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS)) {
          assert.equal(agyPrepared.env[k], v, `prepareAgyChildEnv must set ${k}=${v}`);
        }
        assert.equal(agyPrepared.env.CARGO_HOME, hostileHostEnv.CARGO_HOME);
        assert.ok(agyPrepared.homeDir, 'expected isolated homeDir');
        // Isolated delegate-home .gitconfig merges core.pager = cat while preserving seed user.name.
        const isolatedCfg = fs.readFileSync(path.join(agyPrepared.homeDir!, '.gitconfig'), 'utf8');
        assert.ok(isolatedCfg.includes('name = Slot User'));
        assert.ok(isolatedCfg.includes('pager = cat'));
        // Host ~/.gitconfig remains untouched.
        assert.equal(fs.readFileSync(path.join(fakeHostHome, '.gitconfig'), 'utf8'), '[core]\n\tpager = less\n');
      } finally {
        await agyPrepared.cleanup();
      }

      const delegateEnv = buildDelegateRuntimeEnv(
        {
          actor,
          client: { socketPath: path.join(dataDir, 'kernel.sock') } as never,
          store: { dbPath } as never,
          tracesDir,
          turnId: 'turn-pager-2',
          runtimeEnv: { PAGER: 'less', GIT_PAGER: '/usr/bin/pager' },
          dbPath,
        },
        tmp,
        hostileHostEnv,
      );
      for (const [k, v] of Object.entries(HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS)) {
        assert.equal(delegateEnv[k], v, `buildDelegateRuntimeEnv must set ${k}=${v}`);
      }

      const hygienic = applyWorkerEnvHygiene(hostileHostEnv, {
        actorId: 'worker-pager-1',
        baseTmpDir: path.join(tmp, 'worker-tmp'),
      });
      for (const [k, v] of Object.entries(HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS)) {
        assert.equal(hygienic[k], v, `applyWorkerEnvHygiene must set ${k}=${v}`);
      }
      assert.equal(hygienic.CARGO_HOME, hostileHostEnv.CARGO_HOME);

      const toolEnv = buildToolRuntimeEnv({
        dbPath,
        tracesDir,
        socketPath: path.join(dataDir, 'kernel.sock'),
        actorId: 'worker-pager-1',
        worktreeRoot: tmp,
        env: hostileHostEnv,
      });
      for (const [k, v] of Object.entries(HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS)) {
        assert.equal(toolEnv[k], v, `buildToolRuntimeEnv must set ${k}=${v}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
