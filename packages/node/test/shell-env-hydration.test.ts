import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearShellEnvHydrationCacheForTests,
  ensureWindowsPathextWithPs1,
  expandWindowsEnvVars,
  hydrateProcessEnvIfNeeded,
  hydrateUserEnvironment,
  lookupBinaryOnPath,
  mergeHydratedEnvironment,
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  parseWindowsRegQueryOutput,
  probeOfficialCliAuthStatus,
  resolvePlatformScanEnv,
  resolvePosixStandardCliDirs,
  resolveWindowsStandardCliDirs,
  sanitizeCliProbeEnv,
  scanCodingClis,
} from '../src/scan/index.ts';
import {
  buildWindowsPowerShellProfileCaptureArgs,
  combineWindowsCapturedEnvs,
  CRITICAL_HYDRATED_ENV_KEYS,
  getShellEnvHydrationCacheSnapshotForTests,
  onShellEnvHydrated,
  parseFramedEnvJson,
  readMacosPathHelperDirs,
  resolveMacosFallbackPath,
  restoreMacosZshenvPathPriority,
  runFallbackPosixShellCapture,
  stopBackgroundShellEnvRetries,
  type HydratedEnvironmentResult,
} from '../src/scan/shell-env.ts';
import { sleep } from './helpers/async.ts';
import { writeExecutable, writeFile as writeTestFile } from './helpers/tmp.ts';

// GBK (CP936) bytes for "张三"
const GBK_ZHANGSAN = Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]);

function writeFile(filePath: string, content: string): void {
  writeTestFile(filePath, content, 0o600);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

describe('(A-P0-2, A-P0-3, A-P0-4): Official CLI paths, Shell/Registry env hydration, Keyring & credential accuracy', () => {
  it('A-P0-2: includes OAR-verified Windows agy/devin/CODEX_INSTALL_DIR paths and removes hasSystemPath false-skip on minimal POSIX GUI PATH', () => {
    const winDirs = resolveWindowsStandardCliDirs(
      {
        USERPROFILE: 'C:\\Users\\Ada',
        APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
        CODEX_INSTALL_DIR: 'C:\\Tools\\Codex',
        NVM_SYMLINK: 'C:\\Program Files\\nodejs-nvm',
      },
      'C:\\Users\\Ada',
    );
    assert.ok(winDirs.includes('C:\\Users\\Ada\\AppData\\Local\\agy\\bin'));
    assert.ok(winDirs.includes('C:\\Users\\Ada\\AppData\\Local\\devin\\cli\\bin'));
    assert.ok(winDirs.includes('C:\\Tools\\Codex'));
    assert.ok(winDirs.includes('C:\\Program Files\\nodejs-nvm'));

    // Minimal macOS GUI PATH missing /usr/bin and /bin must STILL append Homebrew, /usr/local/bin, Antigravity.app
    const macMinimal = resolvePlatformScanEnv({ HOME: '/Users/ada', PATH: '/usr/sbin:/sbin' }, '/Users/ada', 'darwin');
    const macParts = (macMinimal.PATH ?? '').split(':');
    assert.ok(macParts.includes('/opt/homebrew/bin'));
    assert.ok(macParts.includes('/usr/local/bin'));
    assert.ok(macParts.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'));

    // Explicit includeSystemDirs: false provides deterministic test isolation without a brittle heuristic
    const isolatedMac = resolvePlatformScanEnv(
      { HOME: '/Users/ada', PATH: '/usr/bin:/bin' },
      '/Users/ada',
      'darwin',
      { includeSystemDirs: false },
    );
    const isolatedParts = (isolatedMac.PATH ?? '').split(':');
    assert.equal(isolatedParts.includes('/opt/homebrew/bin'), false);
    assert.equal(isolatedParts.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'), false);

    // POSIX resolves CODEX_INSTALL_DIR as well
    const linuxDirs = resolvePosixStandardCliDirs(
      { HOME: '/home/ada', CODEX_INSTALL_DIR: '/opt/codex-bin' },
      '/home/ada',
      'linux',
      { includeSystemDirs: false },
    );
    assert.ok(linuxDirs.includes('/opt/codex-bin'));
  });

  it('A-P0-2: detects Linux Antigravity IDE from user-local bin, AppImage, and Flatpak directories', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3762-linux-ide-'));
    try {
      const home = path.join(tmp, 'home');
      const xdgData = path.join(tmp, 'xdg-data');
      const flatpakDir = path.join(xdgData, 'flatpak', 'app', 'com.google.Antigravity');
      fs.mkdirSync(flatpakDir, { recursive: true });

      const scan = scanCodingClis({
        homeDir: home,
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: home, PATH: '', XDG_DATA_HOME: xdgData },
      });
      const agy = scan.find((c) => c.id === 'agy');
      assert.equal(agy?.found, false);
      assert.equal(agy?.ideDetected, true);
      assert.equal(agy?.ideInstallPath, flatpakDir);

      // AppImage takes precedence over Flatpak when present
      const appImagePath = path.join(home, 'Applications', 'Antigravity.AppImage');
      writeFile(appImagePath, 'elf-stub');
      const scanAppImage = scanCodingClis({
        homeDir: home,
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: home, PATH: '', XDG_DATA_HOME: xdgData },
      });
      assert.equal(scanAppImage.find((c) => c.id === 'agy')?.ideInstallPath, appImagePath);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('A-P0-3: hydrates POSIX environment via OAR shell capture, falls back to launchctl on macOS, and enforces Hydrated > Inherited PATH priority', async () => {
    clearShellEnvHydrationCacheForTests();
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: '/Users/ada',
      PATH: '/usr/bin:/bin',
      HTTP_PROXY: 'http://explicit-override:8080',
    };

    const viaOar = await hydrateUserEnvironment({
      baseEnv,
      platform: 'darwin',
      oarShellCapture: async () => ({
        env: {
          PATH: '/opt/homebrew/bin:/Users/ada/.local/bin:/mnt/c/Windows/System32:/usr/bin',
          HTTP_PROXY: 'http://shell-proxy:9999',
          HTTPS_PROXY: 'http://shell-https-proxy:7890',
          SSL_CERT_FILE: '/etc/ssl/corp-ca.pem',
          NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-extra.pem',
          CLAUDE_CONFIG_DIR: '/Users/ada/.claude-work',
          CODEX_HOME: '/Users/ada/.codex-work',
          AGY_HOME: '/Users/ada/.agy-work',
        },
      }),
    });

    assert.equal(viaOar.hydrated, true);
    assert.equal(viaOar.source, 'oar_shell');
    const pathParts = (viaOar.env.PATH ?? '').split(':');
    assert.equal(pathParts[0], '/opt/homebrew/bin');
    assert.equal(pathParts[1], '/Users/ada/.local/bin');
    // WSL /mnt/c/... stripped from hydrated PATH
    assert.equal(pathParts.some((p) => p.startsWith('/mnt/c')), false);
    // Explicit override in baseEnv is preserved while missing critical vars are hydrated
    assert.equal(viaOar.env.HTTP_PROXY, 'http://explicit-override:8080');
    assert.equal(viaOar.env.HTTPS_PROXY, 'http://shell-https-proxy:7890');
    assert.equal(viaOar.env.SSL_CERT_FILE, '/etc/ssl/corp-ca.pem');
    assert.equal(viaOar.env.NODE_EXTRA_CA_CERTS, '/etc/ssl/corp-extra.pem');
    assert.equal(viaOar.env.CLAUDE_CONFIG_DIR, '/Users/ada/.claude-work');
    assert.equal(viaOar.env.CODEX_HOME, '/Users/ada/.codex-work');
    assert.equal(viaOar.env.AGY_HOME, '/Users/ada/.agy-work');
    // macOS UTF-8 locale fallback applied when LANG & LC_CTYPE are both absent
    assert.equal(viaOar.env.LC_CTYPE, 'en_US.UTF-8');

    // macOS launchctl fallback when both OAR and POSIX shell capture fail
    const viaLaunchctl = await hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/ada', PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      oarShellCapture: async () => {
        throw new Error('timed_out');
      },
      posixShellCapture: async () => null,
      launchctlPathProbe: async () => '/opt/homebrew/bin:/usr/local/bin',
    });
    assert.equal(viaLaunchctl.hydrated, true);
    assert.equal(viaLaunchctl.source, 'macos_launchctl');
    assert.deepEqual((viaLaunchctl.env.PATH ?? '').split(':').slice(0, 2), [
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ]);
  });

  it('A-P0-3: parses Windows Registry HKLM/HKCU reg.exe output, expands %VAR%, filters WSL mounts, and hydrates proxy/cert/CLI env vars', async () => {
    const hklmOut = [
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\nodejs',
      '    SSL_CERT_FILE    REG_SZ    C:\\Corp\\ca-bundle.crt',
      '    HTTPS_PROXY    REG_SZ    http://hklm-proxy:8080',
    ].join('\r\n');
    const hkcuOut = [
      'HKEY_CURRENT_USER\\Environment',
      '    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\agy\\bin;%USERPROFILE%\\.local\\bin;/mnt/c/bogus',
      '    HTTPS_PROXY    REG_SZ    http://hkcu-proxy:7890',
      '    CLAUDE_CONFIG_DIR    REG_EXPAND_SZ    %USERPROFILE%\\.claude-corp',
      '    CODEX_HOME    REG_EXPAND_SZ    %USERPROFILE%\\.codex-corp',
      '    AGY_HOME    REG_EXPAND_SZ    %LOCALAPPDATA%\\agy-home',
    ].join('\r\n');

    const parsed = parseWindowsRegQueryOutput(hkcuOut);
    assert.equal(parsed.HTTPS_PROXY, 'http://hkcu-proxy:7890');
    assert.equal(
      expandWindowsEnvVars('%LOCALAPPDATA%\\agy\\bin', { LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local' }),
      'C:\\Users\\Ada\\AppData\\Local\\agy\\bin',
    );

    const hydrated = await hydrateUserEnvironment({
      baseEnv: {
        USERPROFILE: 'C:\\Users\\Ada',
        LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      regQueryRunner: async (keyPath) => (keyPath.startsWith('HKLM') ? hklmOut : hkcuOut),
    });

    assert.equal(hydrated.hydrated, true);
    assert.equal(hydrated.source, 'windows_registry');
    assert.equal('Path' in hydrated.env, false);
    const parts = (hydrated.env.PATH ?? '').split(';');
    assert.equal(parts[0], 'C:\\Users\\Ada\\AppData\\Local\\agy\\bin');
    assert.equal(parts[1], 'C:\\Users\\Ada\\.local\\bin');
    assert.ok(parts.includes('C:\\Program Files\\nodejs'));
    assert.equal(parts.some((p) => p.includes('/mnt/c')), false);
    assert.equal(hydrated.env.HTTPS_PROXY, 'http://hkcu-proxy:7890');
    assert.equal(hydrated.env.SSL_CERT_FILE, 'C:\\Corp\\ca-bundle.crt');
    assert.equal(hydrated.env.CLAUDE_CONFIG_DIR, 'C:\\Users\\Ada\\.claude-corp');
    assert.equal(hydrated.env.CODEX_HOME, 'C:\\Users\\Ada\\.codex-corp');
    assert.equal(hydrated.env.AGY_HOME, 'C:\\Users\\Ada\\AppData\\Local\\agy-home');

    // Verify mergeHydratedEnvironment never mutates baseEnv
    const original = { PATH: '/usr/bin' };
    const merged = mergeHydratedEnvironment(original, { PATH: '/opt/bin:/usr/bin', AGY_HOME: '/tmp/agy' }, 'linux');
    assert.equal(original.PATH, '/usr/bin');
    assert.equal(merged.env.PATH, '/opt/bin:/usr/bin');
    assert.equal(merged.env.AGY_HOME, '/tmp/agy');
  });

  it('P0-4: enforces a single shared deadline across OAR, fallback POSIX shell, and macOS launchctl without serial timeout stacking', async () => {
    clearShellEnvHydrationCacheForTests();

    // 1. Real wall-clock bound: OAR hangs forever -> skips second login shell, falls back to macOS launchctl within <= timeoutMs
    let posixCalls = 0;
    let launchctlReceivedBudget = 0;
    const t0 = Date.now();
    const macRecovered = await hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/hung', PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      timeoutMs: 250,
      oarShellCapture: () => new Promise(() => {}),
      posixShellCapture: async () => {
        posixCalls += 1;
        return { PATH: '/should/not/run' };
      },
      launchctlPathProbe: async (budgetMs) => {
        launchctlReceivedBudget = budgetMs;
        return '/opt/homebrew/bin:/usr/local/bin';
      },
    });
    const elapsedMac = Date.now() - t0;
    assert.equal(posixCalls, 0, 'hung OAR login shell must not trigger a second interactive login shell');
    assert.equal(macRecovered.hydrated, true);
    assert.equal(macRecovered.source, 'macos_launchctl');
    assert.ok(launchctlReceivedBudget > 0 && launchctlReceivedBudget <= 250);
    assert.ok(elapsedMac < 700, `expected bounded wall-clock completion within shared deadline, got ${elapsedMac}ms`);

    // 2. Real wall-clock bound when BOTH OAR and launchctl hang: hard ceiling strictly bounded by timeoutMs
    const t1 = Date.now();
    const allHung = await hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/hung-all', PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      timeoutMs: 200,
      oarShellCapture: () => new Promise(() => {}),
      posixShellCapture: () => new Promise(() => {}),
      launchctlPathProbe: () => new Promise(() => {}),
    });
    const elapsedAllHung = Date.now() - t1;
    assert.equal(allHung.hydrated, false);
    assert.equal(allHung.source, 'fallback');
    assert.ok(elapsedAllHung < 600, `expected all-hung hydration to finish within shared deadline, got ${elapsedAllHung}ms`);

    // 3. Synthetic clock verifies strict remaining-budget handoff across all 3 stages
    let fakeNow = 10_000;
    const seenBudgets: Array<{ stage: string; budget: number }> = [];
    const staged = await hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/staged', PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      timeoutMs: 4_000,
      now: () => fakeNow,
      oarShellCapture: async ({ timeoutMs }) => {
        seenBudgets.push({ stage: 'oar', budget: timeoutMs });
        fakeNow += 1_500;
        throw new Error('oar module missing');
      },
      posixShellCapture: async ({ timeoutMs }) => {
        seenBudgets.push({ stage: 'posix', budget: timeoutMs });
        fakeNow += 1_800;
        return null;
      },
      launchctlPathProbe: async (timeoutMs) => {
        seenBudgets.push({ stage: 'launchctl', budget: timeoutMs });
        return '/opt/homebrew/bin';
      },
    });
    assert.equal(staged.source, 'macos_launchctl');
    assert.deepEqual(seenBudgets, [
      { stage: 'oar', budget: 3_500 },
      { stage: 'posix', budget: 2_000 },
      { stage: 'launchctl', budget: 700 },
    ]);
  });

  it('captures a slow 4s login profile completely within the desktop 8s hydration budget', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-shell-slow-profile-'));
    try {
      const apiKey = ['anthropic', 'profile', 'key'].join('-');
      writeFile(
        path.join(tmp, '.bash_profile'),
        [
          '/bin/sleep 4',
          'export PATH="/opt/profile/bin:/usr/bin:/bin"',
          `export CLAUDE_CONFIG_DIR=${JSON.stringify(path.join(tmp, 'claude'))}`,
          `export CODEX_HOME=${JSON.stringify(path.join(tmp, 'codex'))}`,
          `export ANTHROPIC_API_KEY=${JSON.stringify(apiKey)}`,
          'export HTTPS_PROXY="http://profile-proxy:7890"',
        ].join('\n') + '\n',
      );
      const started = Date.now();
      const captured = await runFallbackPosixShellCapture({
        shell: '/bin/bash',
        env: { HOME: tmp, PATH: '/usr/bin:/bin', SHELL: '/bin/bash' },
        timeoutMs: 8_000,
        platform: 'linux',
      });
      assert.ok(captured, 'expected delayed login profile to complete before the 8s deadline');
      assert.ok(Date.now() - started >= 3_500);
      assert.ok(captured!.PATH?.startsWith('/opt/profile/bin:'));
      assert.equal(captured!.CLAUDE_CONFIG_DIR, path.join(tmp, 'claude'));
      assert.equal(captured!.CODEX_HOME, path.join(tmp, 'codex'));
      assert.equal(captured!.ANTHROPIC_API_KEY, apiKey);
      assert.equal(captured!.HTTPS_PROXY, 'http://profile-proxy:7890');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-4 & P1-4: deduplicates concurrent hydration via singleflight, caches negative failures, and retains only PATH + critical keys in cache', async () => {
    clearShellEnvHydrationCacheForTests();

    // 1. Singleflight + minimal cached key subset (no unrelated API secrets retained)
    let probeCount = 0;
    let releaseProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let fakeNow = 50_000;

    const p1 = hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/sf', SHELL: '/bin/zsh', PATH: '/usr/bin', HTTP_PROXY: 'http://caller1:1111' },
      platform: 'darwin',
      bypassCache: false,
      now: () => fakeNow,
      oarShellCapture: async () => {
        probeCount += 1;
        await gate;
        return {
          env: {
            PATH: '/opt/homebrew/bin:/usr/bin',
            HTTP_PROXY: 'http://shell-proxy:9999',
            HTTPS_PROXY: 'http://shell-https:7890',
            OPENAI_API_KEY: 'sk-must-not-be-cached',
            AWS_SECRET_ACCESS_KEY: 'aws-must-not-be-cached',
            UNRELATED_SECRET: 'secret-value',
          },
        };
      },
    });
    const p2 = hydrateUserEnvironment({
      baseEnv: { HOME: '/Users/sf', SHELL: '/bin/zsh', PATH: '/usr/bin' },
      platform: 'darwin',
      bypassCache: false,
      now: () => fakeNow,
      oarShellCapture: async () => {
        probeCount += 1;
        return { env: { PATH: '/should/never/run' } };
      },
    });

    releaseProbe();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(probeCount, 1, 'concurrent callers sharing cacheKey must coalesce into a single probe');
    assert.equal(r1.hydrated, true);
    assert.equal(r2.hydrated, true);
    // Caller 1 keeps its explicit HTTP_PROXY override while Caller 2 inherits shell HTTP_PROXY
    assert.equal(r1.env.HTTP_PROXY, 'http://caller1:1111');
    assert.equal(r2.env.HTTP_PROXY, 'http://shell-proxy:9999');
    assert.equal(r1.env.HTTPS_PROXY, 'http://shell-https:7890');
    assert.equal(r2.env.HTTPS_PROXY, 'http://shell-https:7890');
    // Credentials exported by the user's login profile must reach the live startup
    // environment. They are still excluded from the retained cache snapshot below.
    assert.equal(r1.env.OPENAI_API_KEY, 'sk-must-not-be-cached');

    // Inspect cache snapshot: only PATH + critical keys are stored, never unrelated host secrets
    const snapshot = getShellEnvHydrationCacheSnapshotForTests();
    assert.equal(snapshot.length, 1);
    assert.equal(snapshot[0]!.negative, false);
    assert.deepEqual([...snapshot[0]!.keys].sort(), ['HTTPS_PROXY', 'HTTP_PROXY', 'PATH']);

    // 2. Negative cache prevents repeated shell hangs until negativeCacheTtlMs expires
    clearShellEnvHydrationCacheForTests();
    let failedProbeCount = 0;
    let shouldSucceed = false;
    const negClock = { now: 100_000 };
    const runWithNegCache = () =>
      hydrateUserEnvironment({
        baseEnv: { HOME: '/Users/neg', SHELL: '/bin/zsh', PATH: '/usr/bin' },
        platform: 'linux',
        bypassCache: false,
        negativeCacheTtlMs: 15_000,
        now: () => negClock.now,
        oarShellCapture: async () => {
          failedProbeCount += 1;
          if (!shouldSucceed) throw new Error('timed_out');
          return { env: { PATH: '/recovered/bin:/usr/bin' } };
        },
        posixShellCapture: async () => null,
      });

    const firstFail = await runWithNegCache();
    assert.equal(firstFail.hydrated, false);
    assert.equal(firstFail.source, 'fallback');
    assert.equal(failedProbeCount, 1);

    // Second call 5s later hits negative cache -> 0 new probes
    negClock.now += 5_000;
    const cachedFail = await runWithNegCache();
    assert.equal(cachedFail.hydrated, false);
    assert.equal(cachedFail.source, 'fallback');
    assert.equal(failedProbeCount, 1);

    // After 15s negative TTL expires -> retries and recovers
    negClock.now += 11_000;
    shouldSucceed = true;
    const recovered = await runWithNegCache();
    assert.equal(recovered.hydrated, true);
    assert.equal(recovered.source, 'oar_shell');
    assert.equal(failedProbeCount, 2);
    assert.equal((recovered.env.PATH ?? '').split(':')[0], '/recovered/bin');
  });

  it('P1-4: Windows Registry expansion and merge preserve HKCU > HKLM precedence across mixed-case keys', async () => {
    const hklmOut = [
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32',
      '    CUSTOM_ROOT    REG_SZ    C:\\SysRoot',
      '    SSL_CERT_FILE    REG_SZ    C:\\Sys\\ca-bundle.crt',
    ].join('\r\n');
    const hkcuOut = [
      'HKEY_CURRENT_USER\\Environment',
      '    Path    REG_EXPAND_SZ    %CUSTOM_ROOT%\\bin',
      '    custom_root    REG_SZ    C:\\UserRoot',
      '    ssl_cert_file    REG_SZ    C:\\User\\ca-bundle.crt',
      '    NODE_EXTRA_CA_CERTS    REG_EXPAND_SZ    %SSL_CERT_FILE%',
    ].join('\r\n');

    // baseEnv has lowercase `custom_root` and `ssl_cert_file` (empty) to reproduce JS object key-order trap
    const hydrated = await hydrateUserEnvironment({
      baseEnv: {
        USERPROFILE: 'C:\\Users\\Ada',
        SystemRoot: 'C:\\Windows',
        custom_root: 'C:\\BaseRoot',
        ssl_cert_file: '',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      regQueryRunner: async (keyPath) => (keyPath.startsWith('HKLM') ? hklmOut : hkcuOut),
    });

    assert.equal(hydrated.hydrated, true);
    assert.equal(hydrated.source, 'windows_registry');
    assert.equal(hydrated.env.SSL_CERT_FILE, 'C:\\User\\ca-bundle.crt');
    assert.equal(hydrated.env.NODE_EXTRA_CA_CERTS, 'C:\\User\\ca-bundle.crt');
    const pathParts = (hydrated.env.PATH ?? '').split(';');
    assert.equal(pathParts[0], 'C:\\UserRoot\\bin');
    assert.equal(pathParts.includes('C:\\SysRoot\\bin'), false);
  });

  it('A-P0-4 + never reads third-party credential files or macOS Keychain, and uses official CLI status probes / env names only', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3762-creds-'));
    try {
      const home = path.join(tmp, 'home');
      const binDir = path.join(tmp, 'bin');
      const claudeCfgDir = path.join(tmp, 'custom-claude-cfg');
      writeExecutable(path.join(binDir, 'agy'));
      writeExecutable(path.join(binDir, 'claude'));
      writeFile(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), 'placeholder-token');
      writeFile(
        path.join(claudeCfgDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'placeholder-claude-token' } }),
      );

      // 1. Third-party credential files on disk must NEVER be read or mark CLIs ready passively
      const fileOnlyScan = scanCodingClis({
        homeDir: home,
        platform: 'darwin',
        includeSystemDirs: false,
        env: { HOME: home, PATH: binDir, CLAUDE_CONFIG_DIR: claudeCfgDir },
        skipCliAuthProbe: true,
      });
      assert.equal(fileOnlyScan.find((c) => c.id === 'agy')?.found, true);
      assert.equal(fileOnlyScan.find((c) => c.id === 'agy')?.hasCredentialFile, false);
      assert.equal(fileOnlyScan.find((c) => c.id === 'agy')?.authStatus, 'unknown');
      assert.equal(fileOnlyScan.find((c) => c.id === 'claude')?.found, true);
      assert.equal(fileOnlyScan.find((c) => c.id === 'claude')?.hasCredentialFile, false);
      assert.equal(fileOnlyScan.find((c) => c.id === 'claude')?.authStatus, 'unknown');

      // 2. Official CLI status subcommand probe marks claude authenticated while agy stays honestly `unknown`
      const queried: Array<{ cliId: string; args: readonly string[] }> = [];
      const probedScan = scanCodingClis({
        homeDir: home,
        platform: 'darwin',
        includeSystemDirs: false,
        env: { HOME: home, PATH: binDir, CLAUDE_CONFIG_DIR: claudeCfgDir },
        cliAuthProbe: (req) => {
          queried.push({ cliId: req.cliId, args: req.args });
          if (req.cliId === 'claude') {
            return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' };
          }
          return null;
        },
      });
      const agyRes = probedScan.find((c) => c.id === 'agy');
      const claudeRes = probedScan.find((c) => c.id === 'claude');
      assert.equal(agyRes?.hasCredentialFile, false);
      assert.equal(agyRes?.authStatus, 'unknown');
      assert.equal(claudeRes?.hasCredentialFile, true);
      assert.equal(claudeRes?.authStatus, 'authenticated');
      assert.equal(claudeRes?.credentialKind, 'cli_probe');
      assert.equal(claudeRes?.credentialLocator, 'official CLI (claude auth status)');
      assert.deepEqual(queried, [
        { cliId: 'claude', args: ['auth', 'status', '--json'] },
        { cliId: 'agy', args: ['models'] },
      ]);

      // 3. LEAF_SKIP_CLI_AUTH_PROBE=1 disables official CLI subprocess probing cleanly
      assert.deepEqual(
        probeOfficialCliAuthStatus('claude', path.join(binDir, 'claude'), {
          homeDir: home,
          platform: 'darwin',
          env: { HOME: home, LEAF_SKIP_CLI_AUTH_PROBE: '1' },
          cliAuthProbe: () => ({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' }),
        }),
        { status: 'unknown', locator: null },
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Shell/Registry env hydration regressions', () => {
  it('decodes Chinese Windows GBK (CP936) reg.exe Buffer output without corrupting CJK user paths', async () => {
    clearShellEnvHydrationCacheForTests();
    const hklmBuf = Buffer.from(
      [
        'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
        '    Path    REG_EXPAND_SZ    100%;%SystemRoot%\\system32;C:\\Program Files\\nodejs',
        '    SSL_CERT_FILE    REG_SZ    C:\\Corp\\root-ca.pem',
      ].join('\r\n'),
      'ascii',
    );
    const hkcuBuf = Buffer.concat([
      Buffer.from('HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Users\\', 'ascii'),
      GBK_ZHANGSAN,
      Buffer.from('\\AppData\\Local\\agy\\bin;%USERPROFILE%\\.local\\bin\r\n    AGY_HOME    REG_SZ    C:\\Users\\', 'ascii'),
      GBK_ZHANGSAN,
      Buffer.from('\\.agy\r\n', 'ascii'),
    ]);

    assert.equal(
      expandWindowsEnvVars('100%;%SystemRoot%\\System32', { SystemRoot: 'C:\\Windows' }),
      '100%;C:\\Windows\\System32',
    );

    const hydrated = await hydrateUserEnvironment({
      baseEnv: {
        USERPROFILE: 'C:\\Users\\张三',
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      oemCodePage: '936',
      regQueryRunner: async (keyPath) => (keyPath.startsWith('HKLM') ? hklmBuf : hkcuBuf),
    });

    assert.equal(hydrated.hydrated, true);
    assert.equal(hydrated.source, 'windows_registry');
    const parts = (hydrated.env.PATH ?? '').split(';');
    assert.equal(parts[0], 'C:\\Users\\张三\\AppData\\Local\\agy\\bin');
    assert.equal(parts[1], 'C:\\Users\\张三\\.local\\bin');
    assert.ok(parts.includes('C:\\Windows\\system32'));
    assert.ok(parts.includes('C:\\Program Files\\nodejs'));
    assert.equal(hydrated.env.AGY_HOME, 'C:\\Users\\张三\\.agy');
    assert.equal(hydrated.env.SSL_CERT_FILE, 'C:\\Corp\\root-ca.pem');
    assert.equal((hydrated.env.PATH ?? '').includes('\uFFFD'), false);
  });

  it('(Windows): restores PowerShell $PROFILE (fnm/mise/conda) + Git Bash (cygpath -wp) ahead of Registry PATH', async () => {
    clearShellEnvHydrationCacheForTests();
    const hklmOut = [
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      '    Path    REG_EXPAND_SZ    C:\\Windows\\System32;C:\\Program Files\\nodejs',
      '    HTTPS_PROXY    REG_SZ    http://hklm-proxy:8080',
    ].join('\r\n');
    const hkcuOut = [
      'HKEY_CURRENT_USER\\Environment',
      '    Path    REG_EXPAND_SZ    C:\\Users\\张三\\AppData\\Local\\agy\\bin',
    ].join('\r\n');

    const hydrated = await hydrateUserEnvironment({
      baseEnv: {
        USERPROFILE: 'C:\\Users\\张三',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      regQueryRunner: async (keyPath) => (keyPath.startsWith('HKLM') ? hklmOut : hkcuOut),
      windowsPowerShellCapture: async () => ({
        PATH: 'C:\\Users\\张三\\AppData\\Local\\fnm_multishells\\1234;C:\\Users\\张三\\AppData\\Local\\mise\\shims;C:\\Users\\张三\\miniconda3\\Scripts',
        FNM_DIR: 'C:\\Users\\张三\\AppData\\Roaming\\fnm',
        FNM_MULTISHELL_PATH: 'C:\\Users\\张三\\AppData\\Local\\fnm_multishells\\1234',
        MISE_DATA_DIR: 'C:\\Users\\张三\\AppData\\Local\\mise',
        CONDA_PREFIX: 'C:\\Users\\张三\\miniconda3',
        HTTPS_PROXY: 'http://profile-proxy:7890',
      }),
      windowsGitBashCapture: async () => [
        'C:\\Users\\张三\\.nvm\\versions\\node\\v22.0.0\\bin',
        'C:\\Users\\张三\\AppData\\Local\\agy\\bin',
      ],
    });

    assert.equal(hydrated.hydrated, true);
    assert.equal(hydrated.source, 'windows_profile');
    const parts = (hydrated.env.PATH ?? '').split(';');
    assert.equal(parts[0], 'C:\\Users\\张三\\AppData\\Local\\fnm_multishells\\1234');
    assert.equal(parts[1], 'C:\\Users\\张三\\AppData\\Local\\mise\\shims');
    assert.equal(parts[2], 'C:\\Users\\张三\\miniconda3\\Scripts');
    assert.equal(parts[3], 'C:\\Users\\张三\\.nvm\\versions\\node\\v22.0.0\\bin');
    assert.equal(parts[4], 'C:\\Users\\张三\\AppData\\Local\\agy\\bin');
    assert.ok(parts.includes('C:\\Program Files\\nodejs'));
    // Deduplicated across Git Bash & Registry
    assert.equal(
      parts.filter((p) => p.toLowerCase() === 'c:\\users\\张三\\appdata\\local\\agy\\bin').length,
      1,
    );
    assert.equal(hydrated.env.FNM_DIR, 'C:\\Users\\张三\\AppData\\Roaming\\fnm');
    assert.equal(hydrated.env.FNM_MULTISHELL_PATH, 'C:\\Users\\张三\\AppData\\Local\\fnm_multishells\\1234');
    assert.equal(hydrated.env.MISE_DATA_DIR, 'C:\\Users\\张三\\AppData\\Local\\mise');
    assert.equal(hydrated.env.CONDA_PREFIX, 'C:\\Users\\张三\\miniconda3');
    assert.equal(hydrated.env.HTTPS_PROXY, 'http://profile-proxy:7890');

    // Graceful degradation back to windows_registry when PowerShell & Git Bash fail
    const regOnly = await hydrateUserEnvironment({
      baseEnv: { USERPROFILE: 'C:\\Users\\张三', Path: 'C:\\Windows\\System32' },
      platform: 'win32',
      regQueryRunner: async (keyPath) => (keyPath.startsWith('HKLM') ? hklmOut : hkcuOut),
      windowsPowerShellCapture: async () => null,
      windowsGitBashCapture: async () => null,
    });
    assert.equal(regOnly.hydrated, true);
    assert.equal(regOnly.source, 'windows_registry');
    assert.equal(regOnly.env.HTTPS_PROXY, 'http://hklm-proxy:8080');
  });

  it('(POSIX): strips ANSI escapes and survives DEBUG-trap noise in parseFramedEnvJson and real bash', async (t) => {
    const marker = '__LEAF_ENV_FRAME_TEST__';
    const payload = JSON.stringify({ PATH: '/opt/homebrew/bin:/usr/bin', HTTPS_PROXY: 'http://proxy:7890' });
    // Simulate a DEBUG trap echoing the marker once in non-JSON text plus ANSI color codes around the real payload
    const noisyStdout =
      `\u001b]0;bash title\u0007` +
      `DEBUG: node -e '${marker} + JSON.stringify(process.env) + ${marker}'\n` +
      `\u001b[32m${marker}\u001b[0m${payload}\u001b[32m${marker}\u001b[0m\n`;

    const parsed = parseFramedEnvJson(noisyStdout, marker);
    assert.deepEqual(parsed, {
      PATH: '/opt/homebrew/bin:/usr/bin',
      HTTPS_PROXY: 'http://proxy:7890',
    });

    // Reject frames containing null bytes or invalid keys
    const badFrame = `${marker}${JSON.stringify({ 'BAD=KEY': 'val' })}${marker}`;
    assert.equal(parseFramedEnvJson(badFrame, marker), null);

    await t.test('real /bin/bash ANSI banner and DEBUG trap capture', async (st) => {
      if (process.platform === 'win32') {
        st.skip('[PLATFORM_ONLY] POSIX real /bin/bash capture requires POSIX');
        return;
      }
      const bashPath = fs.existsSync('/bin/bash') ? '/bin/bash' : null;
      if (!bashPath) {
        st.skip('[CAPABILITY_SKIP] /bin/bash unavailable in test environment');
        return;
      }

      // Real bash invocation with a noisy ANSI banner + DEBUG trap loaded via HOME/.bash_profile
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3834-bash-'));
      try {
        fs.writeFileSync(
          path.join(tmp, '.bash_profile'),
          [
            'printf "\\033[1;35mCOLORED BANNER\\033[0m\\n"',
            'export PATH="/opt/leaf-bash-test/bin:$PATH"',
            'trap \'printf "\\033[31mTRAP:%s\\033[0m\\n" "$BASH_COMMAND"\' DEBUG',
          ].join('\n'),
        );
        fs.writeFileSync(
          path.join(tmp, '.bashrc'),
          'export PATH="/opt/leaf-bash-test/bin:$PATH"\n',
        );
        const captured = await runFallbackPosixShellCapture({
          shell: bashPath,
          env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
          timeoutMs: 5_000,
        });
        assert.ok(captured !== null, 'expected real bash with ANSI banner + DEBUG trap to succeed');
        assert.ok((captured!.PATH ?? '').includes('/opt/leaf-bash-test/bin'));
        assert.equal('LEAF_SHELL_PATH_PROBE' in captured!, false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  it('(POSIX): sends SIGTERM with grace before SIGKILL so pyenv-style exit traps release locks, and escalates to SIGKILL if ignored', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX SIGTERM/SIGKILL shell capture escalation test requires POSIX');
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3834-sigterm-'));
    try {
      // 1. Shell that holds a lockfile and removes it in a SIGTERM trap (like pyenv rehash)
      const lockFile = path.join(tmp, 'pyenv.lock');
      const cleanedFlag = path.join(tmp, 'cleaned.flag');
      const pyenvFakeShell = path.join(tmp, 'pyenv-shell');
      fs.writeFileSync(
        pyenvFakeShell,
        [
          '#!/bin/sh',
          'if [ "$1" = "--warmup" ]; then exit 0; fi',
          `trap 'echo cleaning >&2; rm -f ${JSON.stringify(lockFile)}; echo ok > ${JSON.stringify(cleanedFlag)}; exit 0' TERM`,
          `touch ${JSON.stringify(lockFile)}`,
          'sleep 10 &',
          'wait $!',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.chmodSync(pyenvFakeShell, 0o755);
      execFileSync(pyenvFakeShell, ['--warmup'], { stdio: 'ignore' });

      const t0 = Date.now();
      const timedOut = await runFallbackPosixShellCapture({
        shell: pyenvFakeShell,
        env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
        timeoutMs: 600,
        terminateGraceMs: 1_500,
      });
      const elapsed = Date.now() - t0;

      assert.equal(timedOut, null);
      assert.ok(elapsed < 1_800, `caller deadline must not block for grace window, took ${elapsed}ms`);

      // Wait briefly for the shell's SIGTERM trap to complete lock cleanup.
      const cleaned = await waitForCondition(
        () => fs.existsSync(cleanedFlag) && !fs.existsSync(lockFile),
        2_500,
      );
      assert.equal(cleaned, true, 'expected SIGTERM grace window to let shell release pyenv.lock before SIGKILL');

      // 2. Stubborn shell that ignores SIGTERM must still be killed after graceMs via SIGKILL.
      const pidFile = path.join(tmp, 'stubborn.pid');
      const stubbornShell = path.join(tmp, 'stubborn-shell');
      fs.writeFileSync(
        stubbornShell,
        [
          '#!/bin/sh',
          'if [ "$1" = "--warmup" ]; then exit 0; fi',
          'trap "" TERM',
          `echo $$ > ${JSON.stringify(pidFile)}`,
          'exec sleep 30',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.chmodSync(stubbornShell, 0o755);
      execFileSync(stubbornShell, ['--warmup'], { stdio: 'ignore' });

      const stubbornRes = await runFallbackPosixShellCapture({
        shell: stubbornShell,
        env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
        timeoutMs: 300,
        terminateGraceMs: 150,
      });
      assert.equal(stubbornRes, null);

      const pidAppeared = await waitForCondition(() => fs.existsSync(pidFile), 1_000);
      if (pidAppeared) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) {
          const dead = await waitForCondition(() => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          }, 2_500);
          assert.equal(dead, true, `expected SIGKILL escalation to terminate SIGTERM-ignoring pid ${pid}`);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('(POSIX): supports Nushell (nu) in runFallbackPosixShellCapture', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX Nushell fallback capture test requires POSIX');
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3834-nu-fallback-'));
    try {
      const fakeNu = path.join(tmp, 'nu');
      fs.writeFileSync(
        fakeNu,
        [
          '#!/bin/sh',
          'if [ "$1" = "--warmup" ]; then exit 0; fi',
          'export PATH="/opt/nushell-user/bin:$PATH"',
          'export HTTPS_PROXY="http://nu-fallback-proxy:7890"',
          'cmd=""',
          'while [ "$#" -gt 0 ]; do',
          '  if [ "$1" = "-c" ]; then cmd="$2"; break; fi',
          '  shift',
          'done',
          'case "$cmd" in',
          '  *"path expand --no-symlink"*"; ^\\""*) ;;',
          '  *) exit 11 ;;',
          'esac',
          'exec_part="${cmd#*; ^}"',
          'eval "exec $exec_part"',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.chmodSync(fakeNu, 0o755);
      execFileSync(fakeNu, ['--warmup'], { stdio: 'ignore' });

      const captured = await runFallbackPosixShellCapture({
        shell: fakeNu,
        env: { HOME: tmp, PATH: '/usr/bin:/bin' },
        timeoutMs: 5_000,
      });
      assert.ok(captured !== null, 'expected Nushell fallback capture to succeed');
      assert.ok((captured!.PATH ?? '').startsWith('/opt/nushell-user/bin:'));
      assert.equal(captured!.HTTPS_PROXY, 'http://nu-fallback-proxy:7890');
      assert.equal('LEAF_SHELL_PATH_PROBE' in captured!, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('(POSIX): self-heals slow profiles via background retry, upgrades cache rank, and notifies listeners', async () => {
    clearShellEnvHydrationCacheForTests();
    try {
      let attempt = 0;
      const receivedGraceMs: number[] = [];
      const receivedTimeouts: number[] = [];
      const callbackResults: HydratedEnvironmentResult[] = [];
      const globalResults: HydratedEnvironmentResult[] = [];
      const unsub = onShellEnvHydrated((res) => globalResults.push(res));

      const baseEnv: NodeJS.ProcessEnv = {
        HOME: '/Users/slow-pyenv',
        SHELL: '/bin/zsh',
        PATH: '/usr/bin:/bin',
      };

      const initial = await hydrateUserEnvironment({
        baseEnv,
        platform: 'darwin',
        bypassCache: false,
        timeoutMs: 300,
        terminateGraceMs: 200,
        oarShellCapture: async () => {
          throw new Error('oar unavailable');
        },
        posixShellCapture: async ({ timeoutMs, terminateGraceMs }) => {
          attempt += 1;
          receivedTimeouts.push(timeoutMs);
          receivedGraceMs.push(terminateGraceMs);
          // Fail initial startup + first background retry, recover on second background retry
          if (attempt < 3) return null;
          return {
            PATH: '/Users/slow-pyenv/.pyenv/shims:/opt/homebrew/bin:/usr/bin',
            HTTPS_PROXY: 'http://recovered-proxy:7890',
          };
        },
        launchctlPathProbe: async () => '/opt/homebrew/bin:/usr/bin',
        backgroundRetry: {
          delayMs: 25,
          maxAttempts: 5,
          timeoutMs: 60_000,
          terminateGraceMs: 10_000,
          onHydrated: (res) => callbackResults.push(res),
        },
      });

      // Initial startup degrades quickly to macOS launchctl (rank 1)
      assert.equal(initial.hydrated, true);
      assert.equal(initial.source, 'macos_launchctl');

      // Background retry recovers rank-2 full login shell automatically
      const recovered = await waitForCondition(() => callbackResults.length === 1, 2_000);
      unsub();

      assert.equal(recovered, true, 'expected background self-healing retry to recover full shell env');
      assert.equal(attempt, 3);
      assert.equal(receivedGraceMs[0], 200);
      assert.equal(receivedGraceMs[1], 10_000);
      assert.ok(
        receivedTimeouts[1]! >= 58_000 && receivedTimeouts[1]! <= 59_500,
        `expected retry timeout ~59_500ms (60_000 minus 500ms launchctl reserve), got ${receivedTimeouts[1]}`,
      );
      assert.equal(callbackResults[0]!.source, 'posix_shell');
      assert.ok((callbackResults[0]!.env.PATH ?? '').startsWith('/Users/slow-pyenv/.pyenv/shims:'));
      assert.equal(globalResults.length, 1);
      assert.equal(globalResults[0]!.env.HTTPS_PROXY, 'http://recovered-proxy:7890');

      // Cache has been upgraded to rank-2 recovered env (no extra probe needed)
      const fromCache = await hydrateUserEnvironment({
        baseEnv,
        platform: 'darwin',
        bypassCache: false,
        oarShellCapture: async () => {
          throw new Error('must not run while valid rank-2 cache is present');
        },
      });
      assert.equal(fromCache.source, 'cache');
      assert.ok((fromCache.env.PATH ?? '').startsWith('/Users/slow-pyenv/.pyenv/shims:'));
      assert.equal(fromCache.env.HTTPS_PROXY, 'http://recovered-proxy:7890');
    } finally {
      stopBackgroundShellEnvRetries();
      clearShellEnvHydrationCacheForTests();
    }
  });

  it('Mac P0-2: never poisons LEAF_ENV_HYDRATED=1 when macOS login shell times out and only default LC_CTYPE is applied', async () => {
    clearShellEnvHydrationCacheForTests();
    try {
      const guiBaseEnv: NodeJS.ProcessEnv = {
        HOME: '/Users/gui-timeout-test',
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        SHELL: '/bin/zsh',
      };

      // 1. Login shell times out and launchctl returns null -> only LC_CTYPE='en_US.UTF-8' is filled
      const timedOutEnv = await hydrateProcessEnvIfNeeded(guiBaseEnv, {
        platform: 'darwin',
        timeoutMs: 120,
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => {
          await sleep(400);
          return { env: { PATH: '/never-reached' } };
        },
        launchctlPathProbe: async () => null,
      });

      assert.equal(timedOutEnv.LC_CTYPE, 'en_US.UTF-8');
      assert.equal(
        timedOutEnv.LEAF_ENV_HYDRATED,
        undefined,
        'LC_CTYPE-only fallback must NEVER set LEAF_ENV_HYDRATED=1',
      );

      // 2. Degraded launchctl PATH-only fallback also leaves LEAF_ENV_HYDRATED unset
      const launchctlEnv = await hydrateProcessEnvIfNeeded(guiBaseEnv, {
        platform: 'darwin',
        timeoutMs: 120,
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => ({ env: {} }),
        posixShellCapture: async () => null,
        launchctlPathProbe: async () => '/opt/homebrew/bin:/usr/bin',
      });
      assert.ok((launchctlEnv.PATH ?? '').startsWith('/opt/homebrew/bin:'));
      assert.equal(
        launchctlEnv.LEAF_ENV_HYDRATED,
        undefined,
        'degraded macos_launchctl fallback must not permanently short-circuit future full shell hydration',
      );

      // 3. Subsequent retry with working login shell succeeds (not short-circuited) and sets LEAF_ENV_HYDRATED=1
      const recoveredEnv = await hydrateProcessEnvIfNeeded(timedOutEnv, {
        platform: 'darwin',
        timeoutMs: 500,
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => ({
          env: {
            PATH: '/opt/homebrew/bin:/Users/gui-timeout-test/.local/bin:/usr/bin',
            HTTPS_PROXY: 'http://127.0.0.1:7890',
          },
        }),
      });
      assert.equal(recoveredEnv.LEAF_ENV_HYDRATED, '1');
      assert.ok((recoveredEnv.PATH ?? '').startsWith('/opt/homebrew/bin:'));
      assert.equal(recoveredEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
    } finally {
      stopBackgroundShellEnvRetries();
      clearShellEnvHydrationCacheForTests();
    }
  });

  it('Mac P1-1 & Win P1-3/P0-2: discovers fnm/mise/asdf versioned node dirs, hydrated tool env dirs, Windows Git/nvm4w/choco/scoop/.claude\\bin, and appends.PS1 to PATHEXT', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-paths-'));
    try {
      const home = path.join(tmp, 'home');
      // Create versioned fnm, mise, and asdf node bin directories
      const fnm20 = path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions', 'v20.11.0', 'installation', 'bin');
      const fnm22 = path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions', 'v22.14.0', 'installation', 'bin');
      const mise22 = path.join(home, '.local', 'share', 'mise', 'installs', 'node', '22.5.0', 'bin');
      const asdf20 = path.join(home, '.asdf', 'installs', 'nodejs', '20.18.0', 'bin');
      for (const dir of [fnm20, fnm22, mise22, asdf20]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const macDirs = resolvePosixStandardCliDirs(
        {
          HOME: home,
          MISE_DATA_DIR: '/opt/custom-mise',
          VOLTA_HOME: '/opt/custom-volta',
          PNPM_HOME: '/opt/custom-pnpm',
          BUN_INSTALL: '/opt/custom-bun',
          HOMEBREW_PREFIX: '/opt/custom-brew',
        },
        home,
        'darwin',
        { includeSystemDirs: false },
      );

      assert.ok(macDirs.includes(fnm22), 'missing macOS fnm v22 versioned bin');
      assert.ok(macDirs.includes(fnm20), 'missing macOS fnm v20 versioned bin');
      assert.ok(macDirs.indexOf(fnm22) < macDirs.indexOf(fnm20), 'fnm versions must be sorted semver-descending');
      assert.ok(macDirs.includes(mise22), 'missing mise versioned node bin');
      assert.ok(macDirs.includes(asdf20), 'missing asdf versioned nodejs bin');
      assert.ok(macDirs.includes('/opt/custom-mise/shims'));
      assert.ok(macDirs.includes('/opt/custom-volta/bin'));
      assert.ok(macDirs.includes('/opt/custom-pnpm'));
      assert.ok(macDirs.includes('/opt/custom-bun/bin'));
      assert.ok(macDirs.includes('/opt/custom-brew/bin'));

      // Windows standard CLI / Git / nvm4w / Chocolatey / Scoop / .claude\bin dirs
      const winDirs = resolveWindowsStandardCliDirs(
        {
          USERPROFILE: 'C:\\Users\\Ada',
          LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        },
        'C:\\Users\\Ada',
      );
      assert.ok(winDirs.includes('C:\\nvm4w\\nodejs'));
      assert.ok(winDirs.includes('C:\\Program Files\\Git\\cmd'));
      assert.ok(winDirs.includes('C:\\Users\\Ada\\AppData\\Local\\Programs\\Git\\cmd'));
      assert.ok(winDirs.includes('C:\\Users\\Ada\\.claude\\bin'));
      assert.ok(winDirs.includes('C:\\ProgramData\\chocolatey\\bin'));
      assert.ok(winDirs.includes('C:\\ProgramData\\scoop\\shims'));

      // Real Windows 11 PATHEXT omits .PS1 -> must append .PS1 as fallback
      assert.equal(
        ensureWindowsPathextWithPs1('.COM;.EXE;.BAT;.CMD'),
        '.COM;.EXE;.BAT;.CMD;.PS1',
      );
      const winScanEnv = resolvePlatformScanEnv(
        { USERPROFILE: 'C:\\Users\\Ada', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        'C:\\Users\\Ada',
        'win32',
      );
      assert.ok((winScanEnv.PATHEXT ?? '').toUpperCase().includes('.PS1'));

      // lookupBinaryOnPath discovers .ps1-only shim even when PATHEXT omits .PS1
      const ps1Dir = path.join(tmp, 'win-ps1-bin');
      fs.mkdirSync(ps1Dir, { recursive: true });
      const ps1Shim = path.join(ps1Dir, 'codex.ps1');
      writeFile(ps1Shim, '# shim');
      const foundPs1 = lookupBinaryOnPath(
        'codex',
        { PATH: ps1Dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        'win32',
      );
      assert.equal(foundPs1, ps1Shim);

      // Cold-start probe timeouts and cli-probe-env allowlist
      assert.equal(OFFICIAL_CLI_AUTH_STATUS_COMMANDS.claude?.defaultTimeoutMs, 6_000);
      assert.equal(OFFICIAL_CLI_AUTH_STATUS_COMMANDS.codex?.defaultTimeoutMs, 6_000);
      assert.equal(OFFICIAL_CLI_AUTH_STATUS_COMMANDS.agy?.defaultTimeoutMs, 8_000);
      const sanitizedProbeEnv = sanitizeCliProbeEnv({
        ASDF_DIR: '/opt/asdf',
        ASDF_DATA_DIR: '/opt/asdf-data',
        GEMINI_HOME: '/Users/ada/.gemini',
        CONDA_PREFIX: '/opt/conda',
        ZDOTDIR: '/Users/ada/.zsh',
        OPENAI_API_KEY: 'sk-must-be-stripped',
      });
      assert.equal(sanitizedProbeEnv.ASDF_DIR, '/opt/asdf');
      assert.equal(sanitizedProbeEnv.ASDF_DATA_DIR, '/opt/asdf-data');
      assert.equal(sanitizedProbeEnv.GEMINI_HOME, '/Users/ada/.gemini');
      assert.equal(sanitizedProbeEnv.CONDA_PREFIX, '/opt/conda');
      assert.equal(sanitizedProbeEnv.ZDOTDIR, '/Users/ada/.zsh');
      assert.equal(sanitizedProbeEnv.OPENAI_API_KEY, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('default POSIX shell hydration uses built-in posix_shell capture directly without importing @botiverse/oar', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX login shell test');
      return;
    }
    const source = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/scan/shell-env.ts'),
      'utf8',
    );
    assert.equal(
      source.includes("'@botiverse/oar'") || source.includes('"@botiverse/oar"'),
      false,
      'shell-env.ts must not dynamically import @botiverse/oar top-level entry on cold start',
    );

    clearShellEnvHydrationCacheForTests();
    const res = await hydrateUserEnvironment({
      baseEnv: process.env,
      platform: process.platform,
      bypassCache: true,
      timeoutMs: 5_000,
    });
    assert.equal(res.hydrated, true);
    assert.equal(res.source, 'posix_shell');
  });

  it('mergeHydratedEnvironment and resolvePlatformScanEnv never drop Windows Path when hydrated PATH equals inherited Path or inputs mix Path/PATH', () => {
    const winSystemPath =
      'C:\\Users\\leaf\\AppData\\Local\\Leaf Agent\\resources\\runtime\\bin;' +
      'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem;' +
      'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\';

    // Exact desktop 0.1.2 failure mode: baseEnv has `Path` (from Windows/Rust Command::env),
    // and hydration captures the identical PATH string (`mergedPath === inheritedPathRaw`).
    // Previously `delete nextEnv['Path']` ran before the `mergedPath !== inheritedPathRaw` guard,
    // wiping PATH to undefined!
    const identical = mergeHydratedEnvironment(
      { Path: winSystemPath, USERPROFILE: 'C:\\Users\\leaf' },
      { PATH: winSystemPath },
      'win32',
    );
    assert.equal('Path' in identical.env, false, 'alternate-case Path twin must be removed');
    assert.equal(identical.env.PATH, winSystemPath, 'identical hydrated PATH must preserve Windows system dirs');
    assert.equal(identical.appliedKeys.includes('PATH'), false, 'unchanged PATH should not falsely report mutation');

    // Mixed-case Path + PATH in baseEnv must merge both rather than losing Path
    const mixedMerge = mergeHydratedEnvironment(
      { Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS', PATH: 'C:\\Custom\\Bin' },
      { Path: 'C:\\Hydrated\\Bin' },
      'win32',
    );
    assert.equal('Path' in mixedMerge.env, false);
    const mixedParts = (mixedMerge.env.PATH ?? '').split(';');
    assert.ok(mixedParts.includes('C:\\Hydrated\\Bin'));
    assert.ok(mixedParts.includes('C:\\Custom\\Bin'));
    assert.ok(mixedParts.includes('C:\\WINDOWS\\system32'));
    assert.ok(mixedParts.includes('C:\\WINDOWS'));

    // resolvePlatformScanEnv must preserve Path even when PATH is empty or paired with Path
    const scanFromEmptyUpper = resolvePlatformScanEnv(
      { USERPROFILE: 'C:\\Users\\leaf', PATH: '', Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS' },
      'C:\\Users\\leaf',
      'win32',
    );
    assert.equal('Path' in scanFromEmptyUpper, false);
    const scanParts = (scanFromEmptyUpper.PATH ?? '').split(';');
    assert.ok(scanParts.includes('C:\\WINDOWS\\system32'));
    assert.ok(scanParts.includes('C:\\WINDOWS'));

    // POSIX behavior stays strictly case-sensitive on PATH
    const posixMerge = mergeHydratedEnvironment(
      { Path: '/should-stay-untouched', PATH: '/usr/bin:/bin' },
      { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
      'linux',
    );
    assert.equal(posixMerge.env.Path, '/should-stay-untouched');
    assert.equal(posixMerge.env.PATH, '/opt/homebrew/bin:/usr/bin:/bin');
  });

  it('F-08 & F-10: PowerShell profile capture passes -ExecutionPolicy Bypass, expands newly added REG_EXPAND_SZ %VAR% segments, and retains all 11 CLI directory keys', () => {
    const psArgs = buildWindowsPowerShellProfileCaptureArgs('Write-Output 1');
    assert.deepEqual(psArgs, [
      '-NoLogo',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'Write-Output 1',
    ]);

    const combined = combineWindowsCapturedEnvs(
      null,
      null,
      {
        VOLTA_HOME: 'C:\\Users\\Ada\\AppData\\Local\\Volta',
        SCOOP: 'D:\\scoop',
        PATH: '%VOLTA_HOME%\\bin;%SCOOP%\\shims;C:\\Windows\\System32',
      },
      { SystemRoot: 'C:\\Windows' },
    );
    assert.equal(combined.source, 'windows_registry');
    assert.equal(
      combined.captured?.PATH,
      'C:\\Users\\Ada\\AppData\\Local\\Volta\\bin;D:\\scoop\\shims;C:\\Windows\\System32',
    );

    const requiredKeys = [
      'NVM_DIR',
      'ASDF_DIR',
      'ASDF_DATA_DIR',
      'SCOOP',
      'SCOOP_GLOBAL',
      'KIMI_INSTALL_DIR',
      'KIMI_CODE_HOME',
      'OPENCODE_CONFIG_DIR',
      'OAR_PI_AGENT_DIR',
      'PI_CODING_AGENT_DIR',
      'GEMINI_CLI_HOME',
    ];
    for (const key of requiredKeys) {
      assert.ok(
        (CRITICAL_HYDRATED_ENV_KEYS as readonly string[]).includes(key),
        `expected CRITICAL_HYDRATED_ENV_KEYS to include ${key}`,
      );
    }
  });

  it('hydrateProcessEnvIfNeeded runs real shell hydration even under LEAF_TEST_FAST_SQLITE=1 and skips only on explicit flags', async () => {
    clearShellEnvHydrationCacheForTests();
    try {
      let captureCalls = 0;
      const fastSqliteEnv: NodeJS.ProcessEnv = {
        HOME: '/Users/fast-sqlite-test',
        PATH: '/usr/bin:/bin',
        SHELL: '/bin/zsh',
        LEAF_TEST_FAST_SQLITE: '1',
        NODE_TEST_CONTEXT: '1',
      };

      const hydrated = await hydrateProcessEnvIfNeeded(fastSqliteEnv, {
        platform: 'darwin',
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => {
          captureCalls += 1;
          return {
            env: {
              PATH: '/opt/homebrew/bin:/usr/bin:/bin',
            },
          };
        },
      });
      assert.equal(captureCalls, 1, 'LEAF_TEST_FAST_SQLITE=1 must not short-circuit shell hydration');
      assert.equal(hydrated.LEAF_ENV_HYDRATED, '1');
      assert.ok((hydrated.PATH ?? '').startsWith('/opt/homebrew/bin:'));

      const skippedByOption = await hydrateProcessEnvIfNeeded(fastSqliteEnv, {
        skip: true,
        platform: 'darwin',
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => {
          captureCalls += 1;
          return { env: { PATH: '/should-not-run' } };
        },
      });
      assert.equal(skippedByOption, fastSqliteEnv);
      assert.equal(captureCalls, 1);

      const skippedByEnvHydrate = await hydrateProcessEnvIfNeeded(
        { ...fastSqliteEnv, LEAF_SKIP_SHELL_ENV_HYDRATE: '1' },
        {
          platform: 'darwin',
          bypassCache: true,
          backgroundRetry: false,
          oarShellCapture: async () => {
            captureCalls += 1;
            return { env: { PATH: '/should-not-run' } };
          },
        },
      );
      assert.equal(skippedByEnvHydrate.LEAF_ENV_HYDRATED, undefined);
      assert.equal(captureCalls, 1);

      const skippedByEnvHydration = await hydrateProcessEnvIfNeeded(
        { ...fastSqliteEnv, LEAF_SKIP_SHELL_ENV_HYDRATION: '1' },
        {
          platform: 'darwin',
          bypassCache: true,
          backgroundRetry: false,
          oarShellCapture: async () => {
            captureCalls += 1;
            return { env: { PATH: '/should-not-run' } };
          },
        },
      );
      assert.equal(skippedByEnvHydration.LEAF_ENV_HYDRATED, undefined);
      assert.equal(captureCalls, 1);
    } finally {
      stopBackgroundShellEnvRetries();
      clearShellEnvHydrationCacheForTests();
    }
  });

  it('preserves macOS ~/.zshenv PATH priority ahead of /etc/zprofile path_helper and hardens empty launchctl getenv PATH fallback', async (t) => {
    clearShellEnvHydrationCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5328-macos-zsh-'));
    try {
      const etcPathsFile = path.join(tmp, 'etc-paths');
      const etcPathsDir = path.join(tmp, 'etc-paths.d');
      fs.mkdirSync(etcPathsDir, { recursive: true });
      writeFile(
        etcPathsFile,
        [
          '/usr/local/bin',
          '/System/Cryptexes/App/usr/bin',
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
        ].join('\n'),
      );
      writeFile(path.join(etcPathsDir, '20-tex'), '/Library/TeX/texbin\n');
      writeFile(path.join(etcPathsDir, '10-apple'), '/Library/Apple/usr/bin\n');
      writeFile(path.join(etcPathsDir, '.DS_Store'), '/must/ignore/dotfile\n');

      assert.deepEqual(readMacosPathHelperDirs({ etcPathsFile, etcPathsDir }), [
        '/usr/local/bin',
        '/System/Cryptexes/App/usr/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
        '/Library/Apple/usr/bin',
        '/Library/TeX/texbin',
      ]);

      // Unit algebra check: ~/.zshrc > ~/.zprofile > ~/.zshenv (prepended) > path_helper > ~/.zshenv (appended)
      const reordered = restoreMacosZshenvPathPriority({
        initialPath: '/usr/bin:/bin:/usr/sbin:/sbin',
        zshenvPath:
          '/Users/ada/.cargo/bin:/Users/ada/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Users/ada/after-bin',
        loginPath:
          '/Users/ada/.nvm/versions/node/v24.21.0/bin:/opt/homebrew/bin:/usr/local/bin:/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin:/Library/TeX/texbin:/Users/ada/.cargo/bin:/Users/ada/.local/bin:/Users/ada/after-bin',
        macosPathFiles: { etcPathsFile, etcPathsDir },
      });
      assert.deepEqual(reordered.split(':'), [
        '/Users/ada/.nvm/versions/node/v24.21.0/bin',
        '/opt/homebrew/bin',
        '/Users/ada/.cargo/bin',
        '/Users/ada/.local/bin',
        '/usr/local/bin',
        '/System/Cryptexes/App/usr/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
        '/Library/Apple/usr/bin',
        '/Library/TeX/texbin',
        '/Users/ada/after-bin',
      ]);

      // 1. Subprocess end-to-end test simulating real macOS /bin/zsh + /etc/zprofile (path_helper -s)
      if (process.platform !== 'win32') {
        const home = path.join(tmp, 'home');
        const zdot = path.join(tmp, 'custom-zdotdir');
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(zdot, { recursive: true });

        const cargoBin = path.join(home, '.cargo', 'bin');
        const localBin = path.join(home, '.local', 'bin');
        const nvmBin = path.join(home, '.nvm', 'versions', 'node', 'v24.21.0', 'bin');
        for (const dir of [cargoBin, localBin, nvmBin]) {
          fs.mkdirSync(dir, { recursive: true });
        }

        // User puts idempotent cargo/env + ~/.local/bin in ~/.zshenv, brew in ~/.zprofile, nvm in ~/.zshrc
        writeFile(
          path.join(home, '.zshenv'),
          [
            `case ":\${PATH}:" in *":${cargoBin}:"*) ;; *) export PATH="${cargoBin}:$PATH" ;; esac`,
            `export PATH="${localBin}:$PATH:${home}/after-sys"`,
            'export VOLTA_HOME="/Users/ada/.volta"',
          ].join('\n'),
        );
        writeFile(
          path.join(home, '.zprofile'),
          'export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"\n',
        );
        writeFile(
          path.join(home, '.zshrc'),
          `export PATH="${nvmBin}:$PATH"\n`,
        );
        writeFile(
          path.join(zdot, '.zshenv'),
          `export PATH="${zdot}/bin:$PATH"\n`,
        );

        const fakeZsh = path.join(tmp, 'zsh');
        fs.writeFileSync(
          fakeZsh,
          [
            '#!/bin/sh',
            'is_login=0',
            'is_interactive=0',
            'cmd=""',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -l) is_login=1 ;;',
            '    -i) is_interactive=1 ;;',
            '    -c) shift; cmd="$1"; break ;;',
            '  esac',
            '  shift',
            'done',
            'zdir="${ZDOTDIR:-$HOME}"',
            '[ -f "$zdir/.zshenv" ] && . "$zdir/.zshenv"',
            'if [ "$is_login" = "1" ]; then',
            '  # Simulate macOS /etc/zprofile -> eval `/usr/libexec/path_helper -s`',
            '  sys_paths="/usr/local/bin:/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin:/Library/TeX/texbin"',
            '  new_path="$sys_paths"',
            '  OLD_IFS="$IFS"; IFS=":"',
            '  for seg in $PATH; do',
            '    [ -z "$seg" ] && continue',
            '    case ":$new_path:" in',
            '      *":$seg:"*) ;;',
            '      *) new_path="$new_path:$seg" ;;',
            '    esac',
            '  done',
            '  IFS="$OLD_IFS"',
            '  export PATH="$new_path"',
            '  [ -f "$zdir/.zprofile" ] && . "$zdir/.zprofile"',
            'fi',
            'if [ "$is_interactive" = "1" ] && [ -f "$zdir/.zshrc" ]; then',
            '  . "$zdir/.zshrc"',
            'fi',
            'eval "$cmd"',
          ].join('\n'),
          { mode: 0o755 },
        );
        fs.chmodSync(fakeZsh, 0o755);

        const hydrated = await hydrateUserEnvironment({
          baseEnv: {
            HOME: home,
            SHELL: fakeZsh,
            PATH: `${cargoBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
          },
          platform: 'darwin',
          bypassCache: true,
          backgroundRetry: false,
          macosPathFiles: { etcPathsFile, etcPathsDir, includeSystemDirs: false },
        });
        assert.equal(hydrated.hydrated, true);
        assert.equal(hydrated.source, 'posix_shell');
        assert.equal(hydrated.env.VOLTA_HOME, '/Users/ada/.volta');
        const hydratedParts = (hydrated.env.PATH ?? '').split(':');
        const idxNvm = hydratedParts.indexOf(nvmBin);
        const idxBrew = hydratedParts.indexOf('/opt/homebrew/bin');
        const idxLocal = hydratedParts.indexOf(localBin);
        const idxCargo = hydratedParts.indexOf(cargoBin);
        const idxUsrLocal = hydratedParts.indexOf('/usr/local/bin');
        const idxUsrBin = hydratedParts.indexOf('/usr/bin');
        const idxAfter = hydratedParts.indexOf(`${home}/after-sys`);
        assert.ok(idxNvm >= 0 && idxBrew > idxNvm, `expected nvm < brew in ${hydrated.env.PATH}`);
        assert.ok(idxLocal > idxBrew && idxCargo > idxLocal, `expected localBin < cargoBin after brew in ${hydrated.env.PATH}`);
        assert.ok(idxCargo < idxUsrLocal && idxUsrLocal < idxUsrBin, `expected ~/.zshenv dirs ahead of /usr/local/bin and /usr/bin, got ${hydrated.env.PATH}`);
        assert.ok(idxAfter > idxUsrBin, `expected appended ~/.zshenv dir after /usr/bin, got ${hydrated.env.PATH}`);

        // Custom ZDOTDIR/.zshenv is also preserved ahead of /usr/local/bin
        const zdotCaptured = await runFallbackPosixShellCapture({
          shell: fakeZsh,
          env: { HOME: home, ZDOTDIR: zdot, PATH: '/usr/bin:/bin' },
          timeoutMs: 5_000,
          platform: 'darwin',
          macosPathFiles: { etcPathsFile, etcPathsDir },
        });
        assert.ok(zdotCaptured);
        const zdotParts = (zdotCaptured.PATH ?? '').split(':');
        assert.equal(zdotParts[0], `${zdot}/bin`);
        assert.ok(zdotParts.indexOf(`${zdot}/bin`) < zdotParts.indexOf('/usr/local/bin'));
      } else {
        t.diagnostic('Skipped POSIX fake-zsh subprocess portion on win32');
      }

      // 2. Modern macOS fallback when login shell fails AND `/bin/launchctl getenv PATH` returns empty ""
      const fallbackHome = path.join(tmp, 'fallback-home');
      const fbLocalBin = path.join(fallbackHome, '.local', 'bin');
      const fbCargoBin = path.join(fallbackHome, '.cargo', 'bin');
      const fbNvmBin = path.join(fallbackHome, '.nvm', 'versions', 'node', 'v24.21.0', 'bin');
      for (const dir of [fbLocalBin, fbCargoBin, fbNvmBin]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const directFallback = resolveMacosFallbackPath(
        { HOME: fallbackHome, PATH: '/usr/bin:/bin' },
        { etcPathsFile, etcPathsDir, includeSystemDirs: false },
      );
      assert.ok(directFallback);
      const fbDirectParts = directFallback.split(':');
      assert.ok(fbDirectParts.indexOf(fbLocalBin) >= 0);
      assert.ok(fbDirectParts.indexOf(fbCargoBin) >= 0);
      assert.ok(fbDirectParts.indexOf(fbNvmBin) >= 0);
      assert.ok(fbDirectParts.indexOf(fbNvmBin) < fbDirectParts.indexOf('/usr/local/bin'));
      assert.ok(fbDirectParts.includes('/Library/Apple/usr/bin'));
      assert.equal(fbDirectParts.includes('/must/ignore/dotfile'), false);

      // Both empty launchctlPathProbe ("") and default launchctl fallback recover `macos_launchctl` PATH
      // without poisoning LEAF_ENV_HYDRATED=1
      for (const useEmptyLaunchctlSeam of [true, false]) {
        const degraded = await hydrateProcessEnvIfNeeded(
          { HOME: fallbackHome, PATH: '/usr/bin:/bin', SHELL: '/bin/zsh' },
          {
            platform: 'darwin',
            bypassCache: true,
            backgroundRetry: false,
            posixShellCapture: async () => null,
            ...(useEmptyLaunchctlSeam ? { launchctlPathProbe: async () => '' } : {}),
            macosPathFiles: { etcPathsFile, etcPathsDir, includeSystemDirs: false },
          },
        );
        const degradedParts = (degraded.PATH ?? '').split(':');
        assert.ok(
          degradedParts.indexOf(fbLocalBin) >= 0 &&
            degradedParts.indexOf(fbLocalBin) < degradedParts.indexOf('/usr/local/bin'),
          `expected user ~/.local/bin ahead of /usr/local/bin (seam=${useEmptyLaunchctlSeam}), got ${degraded.PATH}`,
        );
        assert.ok(degradedParts.includes('/System/Cryptexes/App/usr/bin'));
        assert.equal(
          degraded.LEAF_ENV_HYDRATED,
          undefined,
          'degraded Stage-3 fallback must leave LEAF_ENV_HYDRATED unset so background full-shell retry stays armed',
        );
      }
    } finally {
      stopBackgroundShellEnvRetries();
      clearShellEnvHydrationCacheForTests();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves non-sensitive developer toolchain, XDG, cache, CA, SSH, and Leaf dir vars while blocking secrets and volatile shell state', async () => {
    clearShellEnvHydrationCacheForTests();
    const capturedFromLoginShell: Record<string, string> = {
      PATH: '/opt/homebrew/bin:/usr/bin',
      XDG_DATA_HOME: '/Users/dev/.local/share',
      XDG_CONFIG_HOME: '/Users/dev/.config',
      XDG_CACHE_HOME: '/Users/dev/.cache',
      XDG_STATE_HOME: '/Users/dev/.local/state',
      CARGO_HOME: '/Volumes/fast/cargo',
      CARGO_TARGET_DIR: '/Volumes/fast/cargo-target',
      RUSTUP_HOME: '/Volumes/fast/rustup',
      GOPATH: '/Volumes/fast/go',
      GOMODCACHE: '/Volumes/fast/go/pkg/mod',
      GOCACHE: '/Volumes/fast/gocache',
      UV_CACHE_DIR: '/Volumes/fast/uv-cache',
      UV_PYTHON_INSTALL_DIR: '/Volumes/fast/uv-python',
      PIP_CACHE_DIR: '/Volumes/fast/pip-cache',
      VIRTUAL_ENV: '/Users/dev/proj/.venv',
      PNPM_STORE_DIR: '/Volumes/fast/pnpm-store',
      NPM_CONFIG_CACHE: '/Volumes/fast/npm-cache',
      YARN_CACHE_FOLDER: '/Volumes/fast/yarn-cache',
      NODE_COMPILE_CACHE: '/Volumes/fast/node-v8',
      TMPDIR: '/Volumes/fast/tmp',
      GIT_CONFIG_GLOBAL: '/Users/dev/.config/git/config',
      GIT_SSH_COMMAND: 'ssh -i /Users/dev/.ssh/work_ed25519',
      GNUPGHOME: '/Users/dev/.config/gnupg',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      SSL_CERT_FILE: '/etc/ssl/corp-ca.pem',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
      REQUESTS_CA_BUNDLE: '/etc/ssl/corp-ca.pem',
      CURL_CA_BUNDLE: '/etc/ssl/corp-ca.pem',
      DOCKER_HOST: 'unix:///Users/dev/.colima/docker.sock',
      KUBECONFIG: '/Users/dev/.config/kube/config',
      LEAF_DATA_DIR: '/Users/dev/.local/share/leaf',
      LEAF_WORKTREE_BASE_DIR: '/Volumes/fast/worktrees',
      CUSTOM_DEV_TOOL_HOME: '/opt/my-custom-tool',
      // Secrets & volatile shell state that MUST be excluded
      OPENAI_API_KEY: 'sk-must-never-hydrate',
      ANTHROPIC_API_KEY: 'sk-ant-' + 'must-never-hydrate',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-must-never-hydrate',
      GITHUB_TOKEN: 'ghp_' + 'mustneverhydrate123456',
      LEAF_ROOT_TOKEN: 'v1.root.token.must.drop',
      LEAF_ROOT_TOKEN_SECRET: 'hmac-secret-must-drop',
      LEAF_AUTH_PASSPHRASE: 'passphrase-must-drop',
      PWD: '/Users/dev/other',
      OLDPWD: '/Users/dev/prev',
      SHLVL: '3',
      PS1: '$ ',
      PROMPT: '%~ %# ',
      _: '/usr/bin/env',
      TERM_SESSION_ID: 'term-session-123',
      ITERM_SESSION_ID: 'w0t0p0:abc',
      CLAUDECODE: '1',
      CLAUDE_CODE_SSE_PORT: '9999',
      'BASH_FUNC_myfn%%': '() { echo hi; }',
    };

    try {
      const res = await hydrateUserEnvironment({
        baseEnv: {
          HOME: '/Users/dev',
          SHELL: '/bin/zsh',
          PATH: '/usr/bin',
          CARGO_TARGET_DIR: '/explicit/caller/target',
        },
        platform: 'darwin',
        bypassCache: false,
        oarShellCapture: async () => ({ env: capturedFromLoginShell }),
      });
      assert.equal(res.hydrated, true);
      // Explicit baseEnv override is never clobbered
      assert.equal(res.env.CARGO_TARGET_DIR, '/explicit/caller/target');
      // All non-sensitive developer vars are hydrated
      for (const key of [
        'XDG_DATA_HOME',
        'XDG_CONFIG_HOME',
        'XDG_CACHE_HOME',
        'XDG_STATE_HOME',
        'CARGO_HOME',
        'RUSTUP_HOME',
        'GOPATH',
        'GOMODCACHE',
        'GOCACHE',
        'UV_CACHE_DIR',
        'UV_PYTHON_INSTALL_DIR',
        'PIP_CACHE_DIR',
        'VIRTUAL_ENV',
        'PNPM_STORE_DIR',
        'NPM_CONFIG_CACHE',
        'YARN_CACHE_FOLDER',
        'NODE_COMPILE_CACHE',
        'TMPDIR',
        'GIT_CONFIG_GLOBAL',
        'GIT_SSH_COMMAND',
        'GNUPGHOME',
        'SSH_AUTH_SOCK',
        'SSL_CERT_FILE',
        'NODE_EXTRA_CA_CERTS',
        'REQUESTS_CA_BUNDLE',
        'CURL_CA_BUNDLE',
        'DOCKER_HOST',
        'KUBECONFIG',
        'LEAF_DATA_DIR',
        'LEAF_WORKTREE_BASE_DIR',
        'CUSTOM_DEV_TOOL_HOME',
      ]) {
        assert.equal(res.env[key], capturedFromLoginShell[key], `expected ${key} to hydrate`);
      }
      // Profile credentials reach the live process for CLI authentication, while secrets
      // and volatile shell state remain excluded from the retained hydration cache.
      const snapshot = getShellEnvHydrationCacheSnapshotForTests();
      const cachedKeys = new Set(snapshot[0]?.keys ?? []);
      for (const secret of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
        assert.equal(res.env[secret], capturedFromLoginShell[secret], `expected ${secret} to hydrate`);
        assert.equal(cachedKeys.has(secret), false, `expected ${secret} blocked from hydration cache`);
      }
      for (const blocked of [
        'LEAF_ROOT_TOKEN',
        'LEAF_ROOT_TOKEN_SECRET',
        'LEAF_AUTH_PASSPHRASE',
        'PWD',
        'OLDPWD',
        'SHLVL',
        'PS1',
        'PROMPT',
        '_',
        'TERM_SESSION_ID',
        'ITERM_SESSION_ID',
        'CLAUDECODE',
        'CLAUDE_CODE_SSE_PORT',
        'BASH_FUNC_myfn%%',
      ]) {
        assert.equal(res.env[blocked], undefined, `expected ${blocked} blocked from hydrated env`);
        assert.equal(cachedKeys.has(blocked), false, `expected ${blocked} blocked from hydration cache`);
      }

      // Expanded Windows PowerShell capture list includes key XDG/cache/toolchain/Leaf overrides
      for (const key of [
        'XDG_CACHE_HOME',
        'XDG_STATE_HOME',
        'CARGO_TARGET_DIR',
        'GOMODCACHE',
        'UV_CACHE_DIR',
        'PNPM_STORE_DIR',
        'TMPDIR',
        'REQUESTS_CA_BUNDLE',
        'CURL_CA_BUNDLE',
        'LEAF_DATA_DIR',
        'LEAF_WORKTREE_BASE_DIR',
      ]) {
        assert.ok(
          (CRITICAL_HYDRATED_ENV_KEYS as readonly string[]).includes(key),
          `expected CRITICAL_HYDRATED_ENV_KEYS to include ${key}`,
        );
      }
    } finally {
      clearShellEnvHydrationCacheForTests();
    }
  });

  it('(POSIX): resolves login shell and macOS zshenv env probes promptly when profile spawns a background child inheriting stdout', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX background stdout inheritance test requires POSIX');
      return;
    }
    const bashPath = fs.existsSync('/bin/bash') ? '/bin/bash' : null;
    if (!bashPath) {
      t.skip('[CAPABILITY_SKIP] /bin/bash unavailable in test environment');
      return;
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bg-stdout-probe-'));
    const bgPidFiles: string[] = [];
    t.after(() => {
      for (const pidFile of bgPidFiles) {
        try {
          if (fs.existsSync(pidFile)) {
            for (const line of fs.readFileSync(pidFile, 'utf8').split('\n')) {
              const pid = Number(line.trim());
              if (Number.isInteger(pid) && pid > 0) {
                try {
                  process.kill(pid, 'SIGKILL');
                } catch {
                  // Already exited
                }
              }
            }
          }
        } catch {
          // Ignore cleanup errors
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // 1. Real /bin/bash login profile spawning `(exec sleep 10) &` inheriting stdout must resolve in <150ms (not timeout at 600ms)
    const bashBgPid = path.join(tmp, 'bash-bg.pid');
    bgPidFiles.push(bashBgPid);
    const rcContent = [
      'export PATH="/opt/nvm-bg-test/bin:/opt/homebrew/bin:$PATH"',
      `(exec sleep 10) &`,
      `echo $! >> ${JSON.stringify(bashBgPid)}`,
    ].join('\n');
    fs.writeFileSync(path.join(tmp, '.bash_profile'), `${rcContent}\n`);
    fs.writeFileSync(path.join(tmp, '.bashrc'), `${rcContent}\n`);

    // Warm up binary/page cache once so timing measures probe resolution rather than cold fork
    const warmup = await runFallbackPosixShellCapture({
      shell: bashPath,
      env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 600,
    });
    assert.ok(warmup !== null, 'expected warmup capture with background child to succeed');

    const t0 = Date.now();
    const captured = await runFallbackPosixShellCapture({
      shell: bashPath,
      env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 600,
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(captured !== null, 'expected login shell capture to succeed despite background child holding stdout');
    assert.ok(
      (captured!.PATH ?? '').includes('/opt/nvm-bg-test/bin'),
      `expected hydrated PATH to include /opt/nvm-bg-test/bin, got ${captured!.PATH}`,
    );
    assert.ok(
      elapsedMs < 150,
      `expected login shell probe to resolve in <150ms instead of hanging until 600ms timeout, took ${elapsedMs}ms`,
    );

    // 2. macOS zsh + startMacosZshenvPathProbe with background `(sleep 10) &` in `.zshenv` also resolves in <150ms
    const zshBgPid = path.join(tmp, 'zsh-bg.pid');
    bgPidFiles.push(zshBgPid);
    const fakeZsh = path.join(tmp, 'zsh');
    fs.writeFileSync(
      fakeZsh,
      [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        'export PATH="/opt/zshenv-bg-test/bin:$PATH"',
        `(exec sleep 10) &`,
        `echo $! >> ${JSON.stringify(zshBgPid)}`,
        'cmd=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-c" ]; then cmd="$2"; break; fi',
        '  shift',
        'done',
        'eval "$cmd"',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.chmodSync(fakeZsh, 0o755);
    execFileSync(fakeZsh, ['--warmup'], { stdio: 'ignore' });

    const t1 = Date.now();
    const zshCaptured = await runFallbackPosixShellCapture({
      shell: fakeZsh,
      env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 600,
      platform: 'darwin',
    });
    const zshElapsedMs = Date.now() - t1;
    assert.ok(zshCaptured !== null, 'expected darwin zsh + zshenv probe with background child to succeed');
    assert.ok((zshCaptured!.PATH ?? '').includes('/opt/zshenv-bg-test/bin'));
    assert.ok(
      zshElapsedMs < 150,
      `expected darwin zsh + zshenv probe to resolve in <150ms instead of timing out at 600ms, took ${zshElapsedMs}ms`,
    );

    // Clean up any multi-line PIDs recorded by fakeZsh
    if (fs.existsSync(zshBgPid)) {
      for (const line of fs.readFileSync(zshBgPid, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }

    // 3. Shell that exits non-zero while a background child holds stdout must resolve null promptly (not hang until 600ms)
    const failBgPid = path.join(tmp, 'fail-bg.pid');
    bgPidFiles.push(failBgPid);
    const failingShell = path.join(tmp, 'failing-bg-shell');
    fs.writeFileSync(
      failingShell,
      [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        '(exec sleep 10) &',
        `echo $! >> ${JSON.stringify(failBgPid)}`,
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.chmodSync(failingShell, 0o755);
    execFileSync(failingShell, ['--warmup'], { stdio: 'ignore' });

    const t2 = Date.now();
    const failedRes = await runFallbackPosixShellCapture({
      shell: failingShell,
      env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: 600,
    });
    const failElapsedMs = Date.now() - t2;
    assert.equal(failedRes, null);
    assert.ok(
      failElapsedMs < 150,
      `expected non-zero shell exit with background child to settle in <150ms, took ${failElapsedMs}ms`,
    );
  });
});
