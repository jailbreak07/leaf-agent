import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildIsolatedCliProbeEnv,
  probeOfficialCliAuthStatus,
  probeOfficialCliAuthStatusAsync,
  resolveCliAuthProbeHomeCandidates,
  type CliAuthStatusProbeRequest,
} from '../src/index.ts';
import { makeTmpDir, writeExecutable, writeFile } from './helpers/tmp.ts';

describe('CLI auth probe runtime-pool & seed-home discovery', () => {
  it('resolves candidate homes with runner precedence: LEAF_SLOT_POOLS_FILE > ACCOUNTS_JSON > SEED_HOME > LEAF_DEVIN_HOME > host + LEAF_DATA_DIR/<cli>-home', () => {
    const tmp = makeTmpDir('leaf-pool-homes-');
    try {
      const hostHome = path.join(tmp, 'host-home');
      const poolPrimary = path.join(tmp, 'pool-primary');
      const poolSecondary = path.join(tmp, 'pool-secondary');
      const poolDisabled = path.join(tmp, 'pool-disabled');
      const acctSlot1 = path.join(tmp, 'acct-slot-1');
      const acctSlot2 = path.join(tmp, 'acct-slot-2');
      const seedHome = path.join(tmp, 'seed-home');
      const devinHome = path.join(tmp, 'devin-explicit');
      const dataDir = path.join(tmp, 'data-dir');
      const dataDirDevin = path.join(dataDir, 'devin-home');
      for (const dir of [
        hostHome,
        poolPrimary,
        poolSecondary,
        poolDisabled,
        acctSlot1,
        acctSlot2,
        seedHome,
        devinHome,
        dataDirDevin,
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const poolsFile = path.join(tmp, 'slot-pools.json');
      writeFile(
        poolsFile,
        JSON.stringify({
          pools: {
            agy: {
              defaultGroups: ['primary', 'overflow'],
              slots: [
                { id: 'ovf-1', group: 'overflow', seedHomeDir: poolSecondary },
                { id: 'dis-1', group: 'primary', enabled: false, seedHomeDir: poolDisabled },
                { id: 'pri-1', group: 'primary', seedHomeDir: poolPrimary, upstreamProxyUrl: ' http://primary:80 ' },
                { id: 'missing-1', group: 'primary', seedHomeDir: path.join(tmp, 'does-not-exist') },
              ],
            },
          },
        }),
      );

      // 1. LEAF_SLOT_POOLS_FILE wins over ACCOUNTS_JSON and SEED_HOME, respects defaultGroups & enabled
      const fromPoolsFile = resolveCliAuthProbeHomeCandidates(
        'agy',
        {
          HOME: hostHome,
          LEAF_SLOT_POOLS_FILE: poolsFile,
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'a1', seedHomeDir: acctSlot1 }]),
          LEAF_DELEGATE_AGY_SEED_HOME: seedHome,
        },
        { defaultHomeDir: hostHome, platform: 'linux' },
      );
      assert.deepEqual(
        fromPoolsFile.map((c) => [c.homeDir, c.source, c.isolated]),
        [
          [poolPrimary, 'pool_slot', true],
          [poolSecondary, 'pool_slot', true],
        ],
      );

      const host = { HTTP_PROXY: 'http://host', https_proxy: 'http://host', No_Proxy: '*' };
      const primary = buildIsolatedCliProbeEnv(host, fromPoolsFile[0]!);
      for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
        assert.equal(primary[key], 'http://primary:80');
      }
      assert.equal(primary.No_Proxy, undefined);
      assert.equal(primary.NO_PROXY, '127.0.0.1,localhost');
      assert.equal(primary.no_proxy, primary.NO_PROXY);
      assert.equal(buildIsolatedCliProbeEnv(host, fromPoolsFile[1]!).HTTP_PROXY, 'http://host');
      assert.equal(host.No_Proxy, '*');

      // 2. LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON wins over SEED_HOME when pools file is unset
      const fromAccounts = resolveCliAuthProbeHomeCandidates(
        'codex',
        {
          HOME: hostHome,
          LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([
            { id: 'disabled', enabled: false, seedHomeDir: poolDisabled },
            { id: 's1', seedHomeDir: acctSlot1 },
            { id: 's2', seedHomeDir: acctSlot2 },
          ]),
          LEAF_DELEGATE_CODEX_SEED_HOME: seedHome,
        },
        { defaultHomeDir: hostHome, platform: 'linux' },
      );
      assert.deepEqual(
        fromAccounts.map((c) => [c.homeDir, c.source, c.isolated]),
        [
          [acctSlot1, 'pool_slot', true],
          [acctSlot2, 'pool_slot', true],
        ],
      );

      // 3. LEAF_DELEGATE_<CLI>_SEED_HOME works when no pool JSON is configured
      const fromSeed = resolveCliAuthProbeHomeCandidates(
        'claude',
        { HOME: hostHome, LEAF_DELEGATE_CLAUDE_SEED_HOME: seedHome, LEAF_DELEGATE_CLAUDE_UPSTREAM_PROXY_URL: 'http://seed' },
        { defaultHomeDir: hostHome, platform: 'linux' },
      );
      assert.deepEqual(
        fromSeed.map((c) => [c.homeDir, c.source, c.isolated]),
        [[seedHome, 'seed_home', true]],
      );

      assert.equal(buildIsolatedCliProbeEnv({}, fromSeed[0]!).HTTPS_PROXY, 'http://seed');

      // 4. LEAF_DEVIN_HOME works explicitly for devin
      const fromLeafDevin = resolveCliAuthProbeHomeCandidates(
        'devin',
        { HOME: hostHome, LEAF_DEVIN_HOME: devinHome, LEAF_DATA_DIR: dataDir },
        { defaultHomeDir: hostHome, platform: 'linux' },
      );
      assert.deepEqual(
        fromLeafDevin.map((c) => [c.homeDir, c.source, c.isolated]),
        [[devinHome, 'seed_home', true]],
      );

      // 5. Fallback: host HOME + <LEAF_DATA_DIR>/<cli>-home when no explicit pool/seed is set
      const fromDataDir = resolveCliAuthProbeHomeCandidates(
        'devin',
        { HOME: hostHome, LEAF_DATA_DIR: dataDir },
        { defaultHomeDir: hostHome, platform: 'linux' },
      );
      assert.deepEqual(
        fromDataDir.map((c) => [c.homeDir, c.source, c.isolated]),
        [
          [hostHome, 'host_home', false],
          [dataDirDevin, 'data_dir_home', true],
        ],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('probes configured pool slots in order, stops at first authenticated slot, and never leaks host paths or inherited CODEX_HOME', async () => {
    const tmp = makeTmpDir('leaf-pool-probe-order-');
    try {
      const hostHome = path.join(tmp, 'host-home');
      const slot1 = path.join(tmp, 'slot-1-logged-out');
      const slot2 = path.join(tmp, 'slot-2-logged-in');
      const slot3 = path.join(tmp, 'slot-3-unreached');
      for (const dir of [hostHome, slot1, slot2, slot3]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const env: NodeJS.ProcessEnv = {
        HOME: hostHome,
        CODEX_HOME: '/stale/inherited/codex-home',
        LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([
          { id: 's1', seedHomeDir: slot1, upstreamProxyUrl: 'http://slot1' },
          { id: 's2', seedHomeDir: slot2, upstreamProxyUrl: 'socks5://slot2' },
          { id: 's3', seedHomeDir: slot3 },
        ]),
        LEAF_SESSION_SECRET: 'super-secret-must-be-scrubbed',
      };

      const seenRequests: CliAuthStatusProbeRequest[] = [];
      const mockProbe = (req: CliAuthStatusProbeRequest) => {
        seenRequests.push(req);
        assert.equal(req.env.CODEX_HOME, undefined, 'isolated pool probe must strip inherited CODEX_HOME');
        assert.equal(req.env.LEAF_SESSION_SECRET, undefined, 'probe env must scrub LEAF_* secrets');
        assert.equal(req.env.LEAF_DELEGATE_CODEX_ACCOUNTS_JSON, undefined, 'probe env must scrub pool JSON');
        if (req.env.HOME === slot2) {
          return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
      };

      const syncRes = probeOfficialCliAuthStatus('codex', '/usr/bin/codex', {
        homeDir: hostHome,
        env,
        platform: 'linux',
        cliAuthProbe: mockProbe,
      });
      assert.deepEqual(seenRequests.map(r => r.env.https_proxy), ['http://slot1', 'socks5://slot2']);
      assert.equal(syncRes.status, 'authenticated');
      assert.equal(syncRes.locator, 'official CLI (codex login status, runtime pool)');
      assert.equal(syncRes.locator?.includes(slot2), false, 'locator must never leak host seedHomeDir');
      assert.deepEqual(
        seenRequests.map((r) => r.env.HOME),
        [slot1, slot2],
        'must stop immediately after slot2 authenticates without probing slot3',
      );

      seenRequests.length = 0;
      const asyncRes = await probeOfficialCliAuthStatusAsync('codex', '/usr/bin/codex', {
        homeDir: hostHome,
        env,
        platform: 'linux',
        cliAuthProbe: mockProbe,
      });
      assert.deepEqual(seenRequests.map(r => r.env.ALL_PROXY), ['http://slot1', 'socks5://slot2']);
      assert.equal(asyncRes.status, 'authenticated');
      assert.deepEqual(
        seenRequests.map((r) => r.env.HOME),
        [slot1, slot2],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports unauthenticated only when all pool slots are unauthenticated, and unknown when any slot times out', async () => {
    const tmp = makeTmpDir('leaf-pool-probe-agg-');
    try {
      const hostHome = path.join(tmp, 'host-home');
      const slot1 = path.join(tmp, 'slot-1');
      const slot2 = path.join(tmp, 'slot-2');
      for (const dir of [hostHome, slot1, slot2]) fs.mkdirSync(dir, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        HOME: hostHome,
        LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
          { id: 's1', seedHomeDir: slot1 },
          { id: 's2', seedHomeDir: slot2 },
        ]),
      };

      // All slots unauthenticated -> unauthenticated (even if hostHome were logged in, explicit pool governs)
      const allLoggedOut = await probeOfficialCliAuthStatusAsync('agy', '/usr/local/bin/agy', {
        homeDir: hostHome,
        env,
        platform: 'linux',
        cliAuthProbe: (req) => {
          if (req.env.HOME === hostHome) {
            return { exitCode: 0, stdout: 'gemini-4-neon\tGemini Neon\n', stderr: '' };
          }
          return { exitCode: 0, stdout: 'Error: Please sign in to view available models.\n', stderr: '' };
        },
      });
      assert.equal(allLoggedOut.status, 'unauthenticated');

      // One slot unauthenticated + one slot timed out -> unknown (never falsely claim needs_sign_in)
      const mixedTimeout = await probeOfficialCliAuthStatusAsync('agy', '/usr/local/bin/agy', {
        homeDir: hostHome,
        env,
        platform: 'linux',
        cliAuthProbe: (req) => {
          if (req.env.HOME === slot1) {
            return { exitCode: 0, stdout: 'Error: Please sign in to view available models.\n', stderr: '' };
          }
          return { exitCode: null, stdout: '', stderr: '', timedOut: true };
        },
      });
      assert.equal(mixedTimeout.status, 'unknown');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes real POSIX shims against isolated pool HOME and XDG_DATA_HOME', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const tmp = makeTmpDir('leaf-pool-real-shim-');
    try {
      const hostHome = path.join(tmp, 'host');
      const dataDir = path.join(tmp, 'data');
      const devinDataHome = path.join(dataDir, 'devin-home');
      fs.mkdirSync(hostHome, { recursive: true });
      fs.mkdirSync(devinDataHome, { recursive: true });

      const shim = path.join(tmp, 'bin', 'devin');
      writeExecutable(
        shim,
        `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$HOME" = "${devinDataHome}" ] && [ "$XDG_DATA_HOME" = "${path.join(devinDataHome, '.local', 'share')}" ]; then
    echo "Logged in (via Devin)."
    exit 0
  fi
  echo "Not logged in."
  exit 0
fi
exit 1
`,
      );

      const res = await probeOfficialCliAuthStatusAsync('devin', shim, {
        homeDir: hostHome,
        env: {
          PATH: `${path.dirname(shim)}:${process.env.PATH ?? ''}`,
          HOME: hostHome,
          XDG_DATA_HOME: '/stale/xdg/data',
          LEAF_DATA_DIR: dataDir,
        },
        platform: process.platform,
      });
      assert.equal(res.status, 'authenticated');
      assert.equal(res.locator, 'official CLI (devin auth status, runtime pool)');

      const isolated = buildIsolatedCliProbeEnv(
        { HOME: hostHome, CODEX_HOME: '/bad', PATH: '/usr/bin' },
        { homeDir: devinDataHome, source: 'data_dir_home', isolated: true },
        'linux',
      );
      assert.equal(isolated.HOME, devinDataHome);
      assert.equal(isolated.CODEX_HOME, undefined);
      assert.equal(isolated.XDG_DATA_HOME, path.join(devinDataHome, '.local', 'share'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('does not run agy models against another account when ACP selects a custom GEMINI_HOME', async () => {
  const homeDir = '/Users/李 雷';
  let calls = 0;
  const opts = {
    platform: 'darwin' as const, homeDir,
    env: { HOME: homeDir, GEMINI_HOME: homeDir + '/Work Login' },
    cliAuthProbe: () => {
      calls++;
      return { exitCode: 0, stdout: 'gemini-3-pro', stderr: '' };
    },
  };
  assert.equal(probeOfficialCliAuthStatus('agy', 'agy', opts).status, 'unknown');
  assert.equal((await probeOfficialCliAuthStatusAsync('agy', 'agy', opts)).status, 'unknown');
  assert.equal(calls, 0);
  opts.env.GEMINI_HOME = homeDir + '/.gemini';
  assert.equal(probeOfficialCliAuthStatus('agy', 'agy', opts).status, 'authenticated');
  for (const home of ['slot A', 'slot B']) {
    const isolated = buildIsolatedCliProbeEnv({ ...opts.env, Gemini_Home: 'other' },
      { isolated: true, source: 'pool_slot', homeDir: home }, 'win32');
    assert.equal(isolated.USERPROFILE, path.resolve(home));
    assert.equal(isolated.GEMINI_HOME, undefined);
    assert.equal(isolated.Gemini_Home, undefined);
  }
});
