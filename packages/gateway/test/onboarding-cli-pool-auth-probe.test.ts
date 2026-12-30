import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readCliProbeDiskCache,
  writeCliProbeDiskCache,
} from '../../node/src/index.ts';
import {
  clearCliModelsCacheForTests,
  probeOarCliModels,
  resolveCliModelsCatalog,
  warmCliCatalogs,
  type CliModelsProbeResult,
} from '../src/routes/onboarding-cli-models.ts';
import { scanGatewayLocalTools } from '../src/routes/onboarding-local-tools.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function writeExec(filePath: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, { mode: 0o755 });
}

describe('Gateway onboarding CLI auth & model probes with runtime pools / seed homes', () => {
  it('honors the system scan opt-out before probing macOS apps and allows an explicit override', async t => {
    const home = makeTmpDir('leaf-scan-macos-');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const bundle = '/Applications/Antigravity.app';
    const stat = fs.statSync;
    let probes = 0;
    t.mock.method(fs, 'statSync', (file: fs.PathLike, ...args: unknown[]) => {
      if (file === bundle) {
        probes++;
        return stat(home);
      }
      return Reflect.apply(stat, fs, [file, ...args]);
    });
    const scan = (skip: string, includeSystemDirs?: boolean) => scanGatewayLocalTools({
      env: { HOME: home, PATH: home, LEAF_SCAN_SKIP_SYSTEM_DIRS: skip },
      platform: 'darwin', includeSystemDirs, skipCliAuthProbe: true, skipLocalModels: true,
    });
    for (const flag of ['1', ' True ', 'YES', 'on']) {
      assert.equal((await scan(flag)).codingClis.some(cli => cli.id === 'cli-antigravity'), false);
    }
    await scan('0', false);
    assert.equal(probes, 0);
    const override = await scan('1', true);
    assert.ok(override.codingClis.some(cli => cli.id === 'cli-antigravity'));
    assert.ok(probes > 0);
  });

  it('defers model probes only for blank profiles and still checks on refresh', async t => {
    if (process.platform !== 'linux') return t.skip('[PLATFORM_ONLY] Linux without a desktop credential store');
    const dir = makeTmpDir('leaf-quick-inventory-');
    const home = path.join(dir, 'home');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(home);
    const env = { HOME: home, PATH: bin, LEAF_DATA_DIR: dir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
    for (const name of ['codex', 'claude', 'agy', 'devin']) {
      writeExec(path.join(bin, name), `#!/bin/sh
echo called >> "${dir}/calls"
echo "Not logged in" >&2
exit 1
`);
    }
    await warmCliCatalogs({ env });
    assert.equal(fs.existsSync(path.join(dir, 'calls')), false);
    const stack = await startGatewayStack({ dir, gatewayOptions: {
      env, scanLocalOnboardingTools: opts => scanGatewayLocalTools({ ...opts, includeSystemDirs: false, skipLocalModels: true }),
    } });
    t.after(stack.cleanup);
    const endpoint = stack.baseUrl + '/api/onboarding/local-tools';
    const blank = await (await fetch(endpoint + '?quick=1')).json();
    assert.deepEqual(blank.codingClis.map((cli: { readiness: string }) => cli.readiness), Array(4).fill('needs_sign_in'));
    assert.equal(fs.existsSync(path.join(dir, 'calls')), false);

    fs.mkdirSync(path.join(home, '.codex'));
    const pool = path.join(dir, 'agy-home');
    fs.mkdirSync(pool);
    fs.mkdirSync(path.join(home, '.devin'));
    const configured = await scanGatewayLocalTools({
      env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'present' }, includeSystemDirs: false,
      skipCliAuthProbe: true, deferBlankProfiles: true, skipLocalModels: true,
    });
    assert.deepEqual(configured.codingClis.map(cli => cli.readiness), Array(4).fill('unknown'));
    assert.equal(fs.existsSync(path.join(dir, 'calls')), false);
    assert.equal((await fetch(endpoint + '?refresh=1')).status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'calls')), true);
  });

  it('GET /api/onboarding/local-tools reports ready for agy/codex/devin when host HOME is logged out but pool/data-dir homes are logged in', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-pool-local-tools-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const hostHome = path.join(tmp, 'host-home');
      const agySlot1 = path.join(tmp, 'agy-homes', 'slot-expired');
      const agySlot2 = path.join(tmp, 'agy-homes', 'slot-active');
      const codexSlot = path.join(tmp, 'codex-homes', 'example-user');
      const dataDir = path.join(tmp, 'data');
      const devinDataHome = path.join(dataDir, 'devin-home');
      for (const dir of [binDir, hostHome, agySlot1, agySlot2, codexSlot, devinDataHome]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      writeExec(
        path.join(binDir, 'agy'),
        `#!/bin/sh
if [ "$1" = "models" ]; then
  if [ "$HOME" = "${agySlot2}" ]; then
    printf "gemini-4-neon\\tGemini Neon\\n"
    exit 0
  fi
  echo "Error: Please sign in to view available models."
  exit 0
fi
exit 1
`,
      );

      writeExec(
        path.join(binDir, 'codex'),
        `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  if [ "$HOME" = "${codexSlot}" ] && [ -z "$CODEX_HOME" ]; then
    echo "Logged in using ChatGPT"
    exit 0
  fi
  echo "Not logged in" >&2
  exit 1
fi
exit 1
`,
      );

      writeExec(
        path.join(binDir, 'devin'),
        `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$HOME" = "${devinDataHome}" ]; then
    echo "Logged in (via Devin)."
    exit 0
  fi
  echo "Not logged in."
  exit 0
fi
exit 1
`,
      );

      const env: NodeJS.ProcessEnv = {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: hostHome,
        CODEX_HOME: '/stale/codex/home',
        LEAF_DATA_DIR: dataDir,
        LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
          { id: 'slot-expired', seedHomeDir: agySlot1 },
          { id: 'slot-active', seedHomeDir: agySlot2 },
        ]),
        LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([
          { id: 'example-user', seedHomeDir: codexSlot },
        ]),
      };

      const scan = await scanGatewayLocalTools({
        env,
        platform: process.platform,
        includeSystemDirs: false,
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      });

      const byId = new Map(scan.codingClis.map((entry) => [entry.id, entry]));
      for (const id of ['cli-antigravity', 'cli-codex', 'cli-devin'] as const) {
        const entry = byId.get(id);
        assert.ok(entry, `expected ${id} in local-tools scan`);
        assert.equal(entry.readiness, 'ready', `expected ${id} readiness=ready, got ${entry.readiness}`);
        assert.ok(entry.credential?.locator.includes('运行池已登录'), `expected pool locator for ${id}`);
        assert.equal(entry.credential?.locator.includes(tmp), false, `locator must not leak host path for ${id}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GET /api/onboarding/local-tools still reports needs_sign_in when all configured pool slots are logged out', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-pool-logged-out-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const hostHome = path.join(tmp, 'host-home');
      const codexSlot = path.join(tmp, 'codex-homes', 'expired');
      for (const dir of [binDir, hostHome, codexSlot]) fs.mkdirSync(dir, { recursive: true });

      writeExec(
        path.join(binDir, 'codex'),
        `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "Not logged in" >&2
  exit 1
fi
exit 1
`,
      );

      const scan = await scanGatewayLocalTools({
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HOME: hostHome,
          LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([{ id: 'expired', seedHomeDir: codexSlot }]),
        },
        platform: process.platform,
        includeSystemDirs: false,
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      });

      const codex = scan.codingClis.find((c) => c.id === 'cli-codex');
      assert.ok(codex);
      assert.equal(codex.readiness, 'needs_sign_in');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveCliModelsCatalog verifies auth against configured pool seedHomeDir while scrubbing LEAF_* secrets', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-pool-cli-models-'));
    try {
      const binDir = path.join(tmp, 'bin');
      const hostHome = path.join(tmp, 'host-home');
      const codexSlot = path.join(tmp, 'codex-homes', 'example-user');
      for (const dir of [binDir, hostHome, codexSlot]) fs.mkdirSync(dir, { recursive: true });

      const codexBin = path.join(binDir, 'codex');
      writeExec(
        codexBin,
        `#!/bin/sh
if [ -n "$LEAF_SESSION_SECRET" ] || [ -n "$LEAF_DELEGATE_CODEX_ACCOUNTS_JSON" ]; then
  echo "SECRET_LEAKED" >&2
  exit 99
fi
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.120.0"
  exit 0
fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  if [ "$HOME" = "${codexSlot}" ]; then
    echo "Logged in using ChatGPT"
    exit 0
  fi
  echo "Not logged in" >&2
  exit 1
fi
exit 1
`,
      );

      clearCliModelsCacheForTests();
      const result = await resolveCliModelsCatalog({
        cliId: 'cli-codex',
        binaryPath: codexBin,
        refresh: true,
        useDiskCache: false,
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HOME: hostHome,
          LEAF_SESSION_SECRET: 'must-never-leak',
          LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([{ id: 'example-user', seedHomeDir: codexSlot }]),
        },
        platform: process.platform,
        timeoutMs: 8_000,
      });

      assert.equal(result.authState, 'authenticated', `expected authenticated, got ${JSON.stringify(result)}`);
    } finally {
      clearCliModelsCacheForTests();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('GET /api/onboarding/local-tools distinguishes unknown auth probe from needs_sign_in', () => {
  it('passes a bounded full scan budget over HTTP and returns even when loopback probes ignore abort', async t => {
    const signals: AbortSignal[] = [];
    const stack = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, USERPROFILE: dir, PATH: '' },
        scanLocalOnboardingTools: opts => {
          const limit = process.platform === 'win32' ? 10_000 : 15_000;
          assert.ok(opts.cliScanDeadlineMs && opts.cliScanDeadlineMs <= limit);
          return scanGatewayLocalTools({
            ...opts, includeSystemDirs: false, cliScanDeadlineMs: 100, localModelTimeoutMs: 5_000,
            fetchImpl: async (url, init) => {
              signals.push(init!.signal!);
              if (String(url).endsWith('/api/tags')) return new Promise<Response>(() => {});
              const response = Response.json({});
              response.json = () => new Promise(() => {});
              return response;
            },
          });
        },
      }),
    });
    t.after(stack.cleanup);
    const res = await fetch(stack.baseUrl + '/api/onboarding/local-tools', { signal: AbortSignal.timeout(2_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.localModels.map((m: { reachable: boolean }) => m.reachable), [false, false]);
    assert.equal(signals.length, 2);
    assert.ok(signals.every(signal => signal.aborted));
  });

  it('keeps fast results and reaps a 60s auth probe at the shared 200ms deadline', async t => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX shell and signals');
    const home = makeTmpDir('leaf-gw-auth-deadline-');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const bin = path.join(home, 'bin');
    const claudeBin = path.join(bin, 'claude');
    const codexBin = path.join(bin, 'codex');
    writeExec(claudeBin, `#!/bin/sh
if [ "$1" = "--warmup" ]; then exit 0; fi
echo '{"loggedIn":true}'
`);
    writeExec(codexBin, `#!/bin/sh
if [ "$1" = "--warmup" ]; then exit 0; fi
trap '' TERM
echo "$$" > "$HOME/probe.pid"
exec /bin/sleep 60
`);
    execFileSync(claudeBin, ['--warmup'], { stdio: 'ignore' });
    execFileSync(codexBin, ['--warmup'], { stdio: 'ignore' });
    const started = performance.now();
    const result = await scanGatewayLocalTools({
      env: { HOME: home, PATH: bin }, includeSystemDirs: false, skipLocalModels: true,
      cliScanDeadlineMs: 200,
    });
    const elapsed = performance.now() - started;
    const pid = Number(fs.readFileSync(path.join(home, 'probe.pid'), 'utf8'));
    assert.ok(elapsed < 500, `scan took ${elapsed}ms`);
    assert.equal(result.codingClis.find(c => c.id === 'cli-claude-code')?.readiness, 'ready');
    const codex = result.codingClis.find(c => c.id === 'cli-codex');
    assert.equal(codex?.readiness, 'unknown');
    assert.equal(codex.credential, null);
    assert.equal(codex.version, null);
    // Escalation to SIGKILL happens after the response, even for a child ignoring SIGTERM.
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch (err) {
        assert.equal((err as NodeJS.ErrnoException).code, 'ESRCH');
        return;
      }
      await delay(10);
    }
    assert.fail('auth probe survived cancellation');
  });

  it('returns the subscription from the live authenticated scan without exposing account details', async t => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX executable fixture');
    const tmp = makeTmpDir('leaf-gw-cli-plan-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const bin = path.join(tmp, 'bin');
    writeExec(path.join(bin, 'claude'), `#!${process.execPath}
console.log(JSON.stringify({ loggedIn: true, subscriptionType: 'pro', email: 'private@example.invalid' }));
`);
    const result = await scanGatewayLocalTools({
      env: { HOME: tmp, PATH: bin }, includeSystemDirs: false, skipLocalModels: true,
    });
    assert.equal(result.codingClis.find(c => c.id === 'cli-claude-code')?.subscriptionType, 'pro');
    assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
  });

  it('returns readiness="unknown" (not needs_sign_in) when live auth probe times out without fresh authenticated cache', async () => {
    const tmp = makeTmpDir('leaf-r55-unknown-timeout-');
    try {
      const binDir = path.join(tmp, 'bin');
      const fakeAgy = path.join(binDir, 'agy');
      writeExec(
        fakeAgy,
        `#!${process.execPath}
if (process.argv[2] === '--warmup') process.exit(0);
setTimeout(() => {
  console.log('authenticated');
  process.exit(0);
}, 5000);
`,
      );
      if (process.platform !== 'win32') {
        execFileSync(fakeAgy, ['--warmup'], { stdio: 'ignore' });
      }

      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        PATH: binDir,
        LEAF_CLI_PROBE_CACHE_PATH: path.join(tmp, 'cli-probe-cache.json'),
      };

      const res = await scanGatewayLocalTools({
        env,
        includeSystemDirs: false,
        cliAuthProbeTimeoutMs: 120,
      });
      const agy = res.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agy, 'expected agy to be discovered');
      assert.equal(agy.readiness, 'unknown');
      assert.equal(agy.credential, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('emits Chinese unknown note (never English detectionNote) when agy CLI and Antigravity IDE coexist under quick/unknown scan', async () => {
    const tmp = makeTmpDir('leaf-i4882-agy-ide-quick-');
    try {
      const binDir = path.join(tmp, 'bin');
      writeExec(
        path.join(binDir, 'agy'),
        `#!${process.execPath}
process.exit(0);
`,
      );
      // Seed companion Antigravity IDE profile directory for Linux/macOS
      const ideDir =
        process.platform === 'darwin'
          ? path.join(tmp, 'Library', 'Application Support', 'Antigravity')
          : path.join(tmp, '.config', 'Antigravity');
      fs.mkdirSync(ideDir, { recursive: true });
      fs.writeFileSync(path.join(ideDir, 'Local State'), '{}', 'utf8');

      const res = await scanGatewayLocalTools({
        env: { HOME: tmp, PATH: binDir, XDG_CONFIG_HOME: path.join(tmp, '.config') },
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        skipLocalModels: true,
      });
      const agy = res.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agy, 'expected agy CLI to be discovered');
      assert.equal(agy.readiness, 'unknown');
      assert.equal(agy.ideDetected, true);
      assert.ok(agy.note?.includes('Antigravity IDE'), `expected Chinese Antigravity IDE note, got: ${agy.note}`);
      assert.ok(agy.note?.includes('暂未确认'), `expected Chinese unknown guidance, got: ${agy.note}`);
      assert.ok(!agy.note?.includes('Detected Antigravity IDE'), `must never leak English detectionNote: ${agy.note}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reuses fresh authenticated disk cache as readiness="ready" when live auth probe returns unknown (timeout)', async () => {
    const tmp = makeTmpDir('leaf-r55-unknown-fresh-cache-');
    try {
      const binDir = path.join(tmp, 'bin');
      const fakeAgy = path.join(binDir, 'agy');
      writeExec(
        fakeAgy,
        `#!${process.execPath}
if (process.argv[2] === '--warmup') process.exit(0);
setTimeout(() => {
  console.log('authenticated');
  process.exit(0);
}, 5000);
`,
      );
      if (process.platform !== 'win32') {
        execFileSync(fakeAgy, ['--warmup'], { stdio: 'ignore' });
      }

      const cachePath = path.join(tmp, 'cli-probe-cache.json');
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        PATH: binDir,
        LEAF_CLI_PROBE_CACHE_PATH: cachePath,
      };

      const cachedPayload: CliModelsProbeResult = {
        ok: true,
        cliId: 'cli-antigravity',
        source: 'live',
        authState: 'authenticated',
        version: '1.2.3',
        binaryPath: fakeAgy,
        defaultModel: 'gemini-pro',
        models: [{ id: 'gemini-pro', isDefault: true, source: 'live' }],
        cached: false,
        latencyMs: 100,
      };
      const written = writeCliProbeDiskCache({
        cliId: 'cli-antigravity',
        cwd: tmp,
        binaryPath: fakeAgy,
        data: cachedPayload,
        cachePath,
        env,
      });
      assert.equal(written.written, true);

      const res = await scanGatewayLocalTools({
        env,
        includeSystemDirs: false,
        cliAuthProbeTimeoutMs: 120,
      });
      const agy = res.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agy, 'expected agy to be discovered');
      assert.equal(agy.readiness, 'ready');
      assert.equal(agy.version, '1.2.3');
      assert.ok(agy.credential);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('still reports needs_sign_in and invalidates cache when live auth probe explicitly returns unauthenticated', async () => {
    const tmp = makeTmpDir('leaf-r55-unauth-explicit-');
    try {
      const binDir = path.join(tmp, 'bin');
      const fakeAgy = path.join(binDir, 'agy');
      writeExec(
        fakeAgy,
        `#!${process.execPath}
console.error('Not logged in');
process.exit(1);
`,
      );

      const cachePath = path.join(tmp, 'cli-probe-cache.json');
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        PATH: binDir,
        LEAF_CLI_PROBE_CACHE_PATH: cachePath,
      };

      writeCliProbeDiskCache({
        cliId: 'cli-antigravity',
        cwd: tmp,
        binaryPath: fakeAgy,
        data: {
          ok: true,
          cliId: 'cli-antigravity',
          source: 'live',
          authState: 'authenticated',
          version: '1.2.3',
          binaryPath: fakeAgy,
          defaultModel: 'gemini-pro',
          models: [{ id: 'gemini-pro', isDefault: true, source: 'live' }],
          cached: false,
          latencyMs: 50,
        } satisfies CliModelsProbeResult,
        cachePath,
        env,
      });

      const res = await scanGatewayLocalTools({
        env,
        includeSystemDirs: false,
      });
      const agy = res.codingClis.find((c) => c.id === 'cli-antigravity');
      assert.ok(agy);
      assert.equal(agy.readiness, 'needs_sign_in');
      assert.equal(agy.credential, null);

      const diskAfter = readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: 'cli-antigravity',
        cwd: tmp,
        binaryPath: fakeAgy,
        cachePath,
        env,
      });
      assert.equal(diskAfter.hit, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('uses each slot proxy in the live ACP model probe without exposing pool configuration', async (t) => {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const home = makeTmpDir('leaf-model-proxy-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const slots = ['a', 'b'].map(id => ({
    id, seedHomeDir: path.join(home, id), upstreamProxyUrl: `http://slot-${id}:8080`,
  }));
  for (const slot of slots) fs.mkdirSync(slot.seedHomeDir);
  const seen: unknown[] = [];
  t.mock.method(defaultRuntimes.get('antigravity')!, 'listModels', async (_installation: unknown, { env }: { env: Record<string, string | null> }) => {
    seen.push([env.HOME, env.HTTPS_PROXY, env.all_proxy, env.NO_PROXY, env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON]);
    return { kind: 'unauthenticated' };
  });
  const result = await probeOarCliModels({
    cliId: 'cli-antigravity', binaryPath: path.join(home, 'agy'),
    env: { HOME: home, PATH: '', NO_PROXY: '*', LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify(slots) },
  });
  assert.deepEqual(seen, slots.map(s => [
    s.seedHomeDir, s.upstreamProxyUrl, s.upstreamProxyUrl, '127.0.0.1,localhost', undefined,
  ]));
  assert.doesNotMatch(JSON.stringify(result), /slot-[ab]:8080/);
});
