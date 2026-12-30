import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  findMacosClaudeDesktopCliDirs,
  findWindowsCodexDesktopBinDirs,
  lookupBinaryOnPath,
  resolvePlatformScanEnv,
  resolvePosixStandardCliDirs,
  resolveWindowsStandardCliDirs,
  scanCodingClis,
} from '../src/index.ts';
import {
  findWindowsCodexMsixBinDirs,
  isWindowsAppsPath,
  isWindowsExecutableFile,
  type WindowsExecutableFsOps,
} from '../src/scan/index.ts';
import { findNvmBinDirs } from '../src/scan/platform-paths.ts';
import { makeTmpDir, writeExecutable, writeFile } from './helpers/tmp.ts';

describe('Node CLI binary discovery, standard paths & desktop-bundle separation', () => {
  it('bounds missing Windows CLI lookups to one PATH pass per name and stops at the scan deadline', () => {
    const dirs = Array.from({ length: 70 }, (_, i) => `C:\\Tools${i}`);
    let reads = 0;
    const windowsFsOps: WindowsExecutableFsOps = {
      readdirSync: () => { reads++; return []; },
      statSync: () => ({ isFile: () => false }),
      lstatSync: () => assert.fail('no aliases'),
    };
    const opts = {
      platform: 'win32' as const, includeSystemDirs: false, skipCliAuthProbe: true,
      env: { Path: dirs.join(';'), PATHEXT: '.EXE;.CMD' }, windowsFsOps,
    };
    const missing = scanCodingClis(opts);
    assert.ok(missing.every(cli => !cli.found));
    // Seven canonical names, the kimi-code fallback and the Gemini detection hint.
    assert.ok(reads > 0 && reads <= dirs.length * 9, `unexpected directory reads: ${reads}`);
    reads = 0;
    const expired = scanCodingClis({ ...opts, cliScanDeadlineMs: 0 });
    assert.equal(reads, 0);
    assert.deepEqual(expired.map(cli => cli.id), missing.map(cli => cli.id));
    assert.ok(expired.every(cli => cli.authStatus === 'unknown'));
  });

  it('discovers canonical 7 CLIs, drops gemini/opencli, preserves clean POSIX symlinks, and never reads agy/opencode credentials', () => {
    const tmp = makeTmpDir('leaf-cli-discovery-');
    try {
      const binDir = path.join(tmp, 'bin');
      const customAgyHome = path.join(tmp, 'custom-agy-home');
      for (const name of ['claude', 'codex', 'agy', 'opencode', 'devin', 'gemini', 'opencli']) {
        writeExecutable(path.join(binDir, name));
      }

      writeFile(path.join(tmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'oauth-token-bytes', 0o600);
      writeFile(path.join(customAgyHome, 'antigravity-oauth-token'), 'oauth-token-bytes', 0o600);
      writeFile(
        path.join(tmp, 'Library', 'Application Support', 'opencode', 'auth.json'),
        JSON.stringify({ openai: { type: 'api', key: 'test-opencode-key-placeholder' } }),
        0o600,
      );
      writeFile(path.join(tmp, '.gemini', 'google_accounts.json'), '{"active":"user@example.com"}', 0o600);
      writeFile(path.join(tmp, 'Library', 'Application Support', 'opencli', 'auth.json'), '{"ok":true}', 0o600);

      const discovered = scanCodingClis({
        homeDir: tmp,
        platform: 'darwin',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: { HOME: tmp, PATH: binDir, AGY_HOME: customAgyHome, OPENCODE_API_KEY: 'placeholder-env-key' },
      });
      assert.deepEqual(
        discovered.map((c) => c.id),
        ['claude', 'codex', 'agy', 'opencode', 'devin', 'kimi', 'pi'],
      );
      const agy = discovered.find((c) => c.id === 'agy')!;
      assert.equal(agy.found, true);
      assert.equal(agy.hasCredentialFile, false);
      assert.equal(agy.authStatus, 'unknown');
      assert.equal(agy.tier, 'tier1Safe');

      const opencode = discovered.find((c) => c.id === 'opencode')!;
      assert.equal(opencode.hasCredentialFile, false);
      assert.equal(opencode.credentialKind, undefined);
      assert.equal(opencode.credentialLocator, undefined);
      assert.equal(discovered.find((c) => (c.id as string) === 'gemini'), undefined);
      assert.equal(discovered.find((c) => (c.id as string) === 'opencli'), undefined);

      // Preserves clean POSIX PATH symlink when npm claude shim points to a .exe target
      const pkgBin = path.join(tmp, 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      const symlinkBinDir = path.join(tmp, 'symlink-bin');
      const claudeLink = path.join(symlinkBinDir, 'claude');
      writeExecutable(pkgBin);
      fs.mkdirSync(symlinkBinDir, { recursive: true });
      fs.symlinkSync(pkgBin, claudeLink);

      const resolved = lookupBinaryOnPath('claude', { PATH: symlinkBinDir }, 'darwin');
      assert.equal(resolved, claudeLink);
      assert.ok(!resolved?.endsWith('.exe'), `expected clean symlink without .exe, got ${resolved}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never reads jetski_state.pbtxt and keeps Antigravity IDE Electron files strictly separate from standalone agy CLI auth', () => {
    const tmp1 = makeTmpDir('leaf-agy-jetski-');
    const tmp2 = makeTmpDir('leaf-agy-ide-electron-');
    const tmp3 = makeTmpDir('leaf-agy-ide-only-win-');
    try {
      const binDir1 = path.join(tmp1, 'bin');
      writeExecutable(path.join(binDir1, 'agy'));
      writeFile(path.join(tmp1, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt'), 'active_user: "test"', 0o600);

      const agy1 = scanCodingClis({
        homeDir: tmp1,
        platform: 'darwin',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: { HOME: tmp1, PATH: binDir1 },
      }).find((c) => c.id === 'agy')!;
      assert.equal(agy1.found, true);
      assert.equal(agy1.hasCredentialFile, false, 'must never read jetski_state.pbtxt to infer agy auth');
      assert.equal(agy1.authStatus, 'unknown');
      assert.equal(agy1.tier, 'tier1Safe');

      // Co-installed unauthenticated agy CLI + Antigravity IDE Electron files on macOS MUST NOT report ready
      const binDir2 = path.join(tmp2, 'bin');
      writeExecutable(path.join(binDir2, 'agy'));
      writeFile(
        path.join(tmp2, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
        'sqlite-state-marker',
        0o600,
      );
      writeFile(
        path.join(tmp2, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'storage.json'),
        '{}',
        0o600,
      );
      writeFile(path.join(tmp2, 'Library', 'Application Support', 'Antigravity', 'Preferences'), '{}', 0o600);
      writeFile(path.join(tmp2, 'Library', 'Application Support', 'Antigravity', 'Local State'), '{}', 0o600);

      const agy2 = scanCodingClis({
        homeDir: tmp2,
        platform: 'darwin',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: { HOME: tmp2, PATH: binDir2 },
      }).find((c) => c.id === 'agy')!;
      assert.equal(agy2.found, true);
      assert.equal(agy2.hasCredentialFile, false, 'IDE Electron files must NEVER mark agy CLI authenticated');
      assert.equal(agy2.tier, 'tier1Safe');
      assert.equal(agy2.ideDetected, true);
      assert.equal(agy2.ideInstallPath, path.join(tmp2, 'Library', 'Application Support', 'Antigravity'));
      assert.ok(agy2.detectionNote?.includes('Antigravity IDE'));

      // Pure Windows Antigravity IDE install (no agy.exe) MUST NOT silently vanish or mark found/ready
      const winUser = path.join(tmp3, 'Users', 'Ada');
      const winAppData = path.join(winUser, 'AppData', 'Roaming');
      const winLocalAppData = path.join(winUser, 'AppData', 'Local');
      const ideExe = path.join(winLocalAppData, 'Programs', 'Antigravity', 'Antigravity.exe');
      writeFile(ideExe, 'MZ', 0o600);
      writeFile(path.join(winAppData, 'Antigravity', 'Local State'), '{"os_crypt":{}}', 0o600);
      writeFile(path.join(winAppData, 'Antigravity', 'Preferences'), '{"profile":{}}', 0o600);

      const winEnv = resolvePlatformScanEnv(
        { PATH: '', USERPROFILE: winUser, APPDATA: winAppData, LOCALAPPDATA: winLocalAppData },
        winUser,
        'win32',
      );
      const agy3 = scanCodingClis({
        homeDir: winUser,
        platform: 'win32',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: winEnv,
      }).find((c) => c.id === 'agy')!;
      assert.equal(agy3.found, false);
      assert.equal(agy3.binaryPath, null);
      assert.equal(agy3.hasCredentialFile, false);
      assert.equal(agy3.tier, 'tier1Safe');
      assert.equal(agy3.ideDetected, true);
      assert.equal(agy3.ideInstallPath, ideExe);
      assert.ok(agy3.detectionNote?.includes('standalone agy CLI was not found'));
    } finally {
      fs.rmSync(tmp1, { recursive: true, force: true });
      fs.rmSync(tmp2, { recursive: true, force: true });
      fs.rmSync(tmp3, { recursive: true, force: true });
    }
  });

  it('emits canonical Windows & POSIX standard CLI directories (including Kimi & Pi) after user PATH', () => {
    const winEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\CustomTools\\bin',
      USERPROFILE: 'C:\\Users\\Ada',
      APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    };
    const dirs = resolveWindowsStandardCliDirs(winEnv, 'C:\\Users\\Ada');
    assert.deepEqual(dirs, [
      'C:\\Users\\Ada\\AppData\\Roaming\\npm',
      'C:\\Users\\Ada\\AppData\\Roaming\\pnpm',
      'C:\\Users\\Ada\\AppData\\Roaming\\fnm\\aliases\\default',
      'C:\\Users\\Ada\\AppData\\Local\\agy\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\devin\\cli\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\claude',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\codex',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\OpenAI\\Codex\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\agy',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\nodejs',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\Git\\cmd',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\Ollama',
      'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WinGet\\Links',
      'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps',
      'C:\\Users\\Ada\\AppData\\Local\\pnpm',
      'C:\\Users\\Ada\\AppData\\Local\\Yarn\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Volta\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\fnm\\aliases\\default',
      'C:\\Users\\Ada\\AppData\\Local\\mise\\shims',
      'C:\\Program Files\\Ollama',
      'C:\\Program Files\\nodejs',
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Antigravity\\bin',
      'C:\\Program Files\\Antigravity\\resources\\app\\bin',
      'C:\\Program Files (x86)\\Ollama',
      'C:\\Program Files (x86)\\Git\\cmd',
      'C:\\Program Files (x86)\\Antigravity\\bin',
      'C:\\Program Files (x86)\\Antigravity\\resources\\app\\bin',
      'C:\\Users\\Ada\\.local\\bin',
      'C:\\Users\\Ada\\.gemini\\bin',
      'C:\\Users\\Ada\\.claude\\bin',
      'C:\\Users\\Ada\\.claude\\local',
      'C:\\Users\\Ada\\.opencode\\bin',
      'C:\\Users\\Ada\\.kimi-code\\bin',
      'C:\\Users\\Ada\\.antigravity\\bin',
      'C:\\Users\\Ada\\.antigravity\\antigravity\\bin',
      'C:\\Users\\Ada\\.pi\\agent\\install',
      'C:\\Users\\Ada\\.pi\\agent\\install\\bin',
      'C:\\Users\\Ada\\.volta\\bin',
      'C:\\Users\\Ada\\.fnm\\aliases\\default',
      'C:\\Users\\Ada\\.bun\\bin',
      'C:\\Users\\Ada\\.cargo\\bin',
      'C:\\Users\\Ada\\scoop\\shims',
      'C:\\nvm4w\\nodejs',
      'C:\\ProgramData\\chocolatey\\bin',
      'C:\\ProgramData\\scoop\\shims',
    ]);

    const augmented = resolvePlatformScanEnv(
      { ...winEnv, Path: winEnv.PATH, Pathext: '.EXE;.CMD', PATH: undefined },
      'C:\\Users\\Ada',
      'win32',
    );
    assert.equal('Path' in augmented, false, 'duplicate case-variant Path key must be removed');
    assert.equal('Pathext' in augmented, false, 'duplicate case-variant Pathext key must be removed');
    assert.equal(augmented.PATHEXT, '.EXE;.CMD;.PS1');
    const parts = (augmented.PATH ?? '').split(';');
    assert.equal(parts[0], 'C:\\CustomTools\\bin');
    for (const d of dirs) {
      assert.ok(parts.indexOf(d) > 0, `expected ${d} appended after user PATH`);
    }

    // Custom Kimi & Pi install dirs on POSIX and Windows
    const posixDirs = resolvePosixStandardCliDirs(
      { HOME: '/home/tester', KIMI_INSTALL_DIR: '/opt/kimi-custom', OAR_PI_AGENT_DIR: '/home/tester/.custom-pi' },
      '/home/tester',
      'linux',
      { includeSystemDirs: false },
    );
    assert.ok(posixDirs.includes('/home/tester/.kimi-code/bin'));
    assert.ok(posixDirs.includes('/opt/kimi-custom/bin'));
    assert.ok(posixDirs.includes('/home/tester/.local/bin'));
    assert.ok(posixDirs.includes('/home/tester/.custom-pi/install'));
    assert.ok(posixDirs.includes('/home/tester/.custom-pi/install/bin'));

    const customWinDirs = resolveWindowsStandardCliDirs(
      {
        USERPROFILE: 'C:\\Users\\Tester',
        KIMI_INSTALL_DIR: 'D:\\Tools\\Kimi',
        PI_CODING_AGENT_DIR: 'C:\\Users\\Tester\\.pi\\agent',
      },
      'C:\\Users\\Tester',
    );
    assert.ok(customWinDirs.includes('C:\\Users\\Tester\\.kimi-code\\bin'));
    assert.ok(customWinDirs.includes('D:\\Tools\\Kimi\\bin'));
    assert.ok(customWinDirs.includes('C:\\Users\\Tester\\.pi\\agent\\install'));
    assert.ok(customWinDirs.includes('C:\\Users\\Tester\\.pi\\agent\\install\\bin'));
  });

  it('discovers kimi in ~/.kimi-code/bin and pi in ~/.pi/agent/install/bin with L0 config & auth probes', () => {
    const tmp = makeTmpDir('leaf-kimi-pi-scan-');
    try {
      const kimiBin = path.join(tmp, '.kimi-code', 'bin', 'kimi');
      const piBin = path.join(tmp, '.pi', 'agent', 'install', 'bin', 'pi');
      writeExecutable(kimiBin);
      writeExecutable(piBin);

      writeFile(path.join(tmp, '.kimi-code', 'config.toml'), 'default_model = "kimi-k2-thinking"\n');
      writeFile(
        path.join(tmp, '.pi', 'agent', 'settings.json'),
        JSON.stringify({ defaultModel: 'anthropic/claude-sonnet-4-5' }),
      );

      const scanEnv = resolvePlatformScanEnv({ HOME: tmp, PATH: '' }, tmp, 'linux', { includeSystemDirs: false });
      const clis = scanCodingClis({
        homeDir: tmp,
        env: scanEnv,
        platform: 'linux',
        includeSystemDirs: false,
        cliAuthProbe: (req) => {
          if (req.cliId === 'kimi') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                providers: { 'managed:kimi-code': { type: 'kimi', oauth: { key: 'oauth/kimi-code' } } },
              }),
              stderr: '',
            };
          }
          if (req.cliId === 'pi') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ provider: 'google-ultra', status: 'ready', authType: 'oauth' }),
              stderr: '',
            };
          }
          return null;
        },
      });

      const kimi = clis.find((c) => c.id === 'kimi')!;
      assert.equal(kimi.found, true);
      assert.equal(kimi.binaryPath, fs.realpathSync(kimiBin));
      assert.equal(kimi.authStatus, 'authenticated');
      assert.equal(kimi.hasCredentialFile, true);
      assert.equal(kimi.configuredModel, 'kimi-k2-thinking');

      const pi = clis.find((c) => c.id === 'pi')!;
      assert.equal(pi.found, true);
      assert.equal(pi.binaryPath, fs.realpathSync(piBin));
      assert.equal(pi.authStatus, 'authenticated');
      assert.equal(pi.hasCredentialFile, true);
      assert.equal(pi.configuredModel, 'anthropic/claude-sonnet-4-5');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers macOS Claude Desktop versioned CLI dirs newest-first without overshadowing standalone installs', () => {
    const tmp = makeTmpDir('leaf-mac-claude-desktop-');
    try {
      const oldDir = path.join(
        tmp, 'Library', 'Application Support', 'Claude', 'claude-code', '1.0.4', '100', 'claude.app', 'Contents', 'MacOS',
      );
      const newDir = path.join(
        tmp, 'Library', 'Application Support', 'Claude', 'claude-code', '1.2.10', '205', 'claude.app', 'Contents', 'MacOS',
      );
      writeExecutable(path.join(oldDir, 'claude'), '#!/bin/sh\necho old\n');
      writeExecutable(path.join(newDir, 'claude'), '#!/bin/sh\necho new\n');

      assert.deepEqual(findMacosClaudeDesktopCliDirs(tmp), [newDir, oldDir]);

      const darwinDirs = resolvePosixStandardCliDirs({ HOME: tmp }, tmp, 'darwin', { includeSystemDirs: false });
      assert.ok(darwinDirs.includes(newDir));
      assert.ok(darwinDirs.indexOf(path.join(tmp, '.local', 'bin')) < darwinDirs.indexOf(newDir));

      const scanEnv = resolvePlatformScanEnv({ HOME: tmp, PATH: '' }, tmp, 'darwin', { includeSystemDirs: false });
      const clis = scanCodingClis({
        homeDir: tmp,
        env: scanEnv,
        platform: 'darwin',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
      });
      assert.equal(clis.find((c) => c.id === 'claude')?.found, true);
      assert.equal(clis.find((c) => c.id === 'claude')?.binaryPath, fs.realpathSync(path.join(newDir, 'claude')));

      // Standalone ~/.local/bin/claude takes precedence over Claude Desktop bundle
      const standaloneBin = path.join(tmp, '.local', 'bin');
      writeExecutable(path.join(standaloneBin, 'claude'), '#!/bin/sh\necho standalone\n');
      const clisWithStandalone = scanCodingClis({
        homeDir: tmp,
        env: scanEnv,
        platform: 'darwin',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
      });
      assert.equal(clisWithStandalone.find((c) => c.id === 'claude')?.binaryPath, fs.realpathSync(path.join(standaloneBin, 'claude')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers Windows Codex Desktop build-hash subdirs under Programs\\OpenAI\\Codex\\bin and OpenAI\\Codex\\bin', () => {
    const tmp = makeTmpDir('leaf-win-codex-desktop-');
    try {
      const localAppData = path.join(tmp, 'AppData', 'Local');
      const progHashDir = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'a1b2c3d4');
      const userHashDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin', 'z9y8x7w6');
      writeFile(path.join(progHashDir, 'codex.exe'), 'MZ', 0o755);
      writeFile(path.join(userHashDir, 'codex.exe'), 'MZ', 0o755);

      const foundDirs = findWindowsCodexDesktopBinDirs(localAppData);
      assert.equal(foundDirs.length, 2);
      assert.ok(foundDirs.includes(progHashDir));
      assert.ok(foundDirs.includes(userHashDir));

      const winDirs = resolveWindowsStandardCliDirs({ USERPROFILE: tmp, LOCALAPPDATA: localAppData }, tmp);
      assert.ok(winDirs.includes(path.join(localAppData, 'OpenAI', 'Codex', 'bin')));
      assert.ok(winDirs.includes(progHashDir));
      assert.ok(winDirs.includes(userHashDir));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers $NVM_DIR and $XDG_CONFIG_HOME/nvm over ~/.nvm in findNvmBinDirs and POSIX CLI discovery', () => {
    const tmp = makeTmpDir('leaf-nvm-dir-');
    try {
      const customNvmBin20 = path.join(tmp, 'custom-nvm', 'versions', 'node', 'v20.11.0', 'bin');
      const customNvmBin22 = path.join(tmp, 'custom-nvm', 'versions', 'node', 'v22.5.0', 'bin');
      const xdgConfigHome = path.join(tmp, 'xdg-config');
      const xdgNvmBin = path.join(xdgConfigHome, 'nvm', 'versions', 'node', 'v21.7.0', 'bin');
      const defaultHomeNvmBin = path.join(tmp, '.nvm', 'versions', 'node', 'v24.0.0', 'bin');
      const defaultXdgNvmBin = path.join(tmp, '.config', 'nvm', 'versions', 'node', 'v18.20.0', 'bin');

      fs.mkdirSync(customNvmBin20, { recursive: true });
      fs.mkdirSync(customNvmBin22, { recursive: true });
      fs.mkdirSync(xdgNvmBin, { recursive: true });
      fs.mkdirSync(defaultHomeNvmBin, { recursive: true });
      fs.mkdirSync(defaultXdgNvmBin, { recursive: true });

      // Priority order: $NVM_DIR (semver desc) -> $XDG_CONFIG_HOME/nvm -> ~/.nvm -> ~/.config/nvm
      const allFound = findNvmBinDirs(tmp, {
        NVM_DIR: `${path.join(tmp, 'custom-nvm')}/`,
        XDG_CONFIG_HOME: xdgConfigHome,
      });
      assert.deepEqual(allFound, [
        customNvmBin22,
        customNvmBin20,
        xdgNvmBin,
        defaultHomeNvmBin,
        defaultXdgNvmBin,
      ]);

      // Relative / non-absolute NVM_DIR and XDG_CONFIG_HOME are ignored; falls back to ~/.nvm then ~/.config/nvm
      const fallbackFound = findNvmBinDirs(tmp, {
        NVM_DIR: 'relative/nvm',
        XDG_CONFIG_HOME: './xdg',
      });
      assert.deepEqual(fallbackFound, [defaultHomeNvmBin, defaultXdgNvmBin]);

      // Deduplicates when NVM_DIR points to ~/.nvm
      const deduped = findNvmBinDirs(tmp, {
        NVM_DIR: path.join(tmp, '.nvm'),
      });
      assert.deepEqual(deduped, [defaultHomeNvmBin, defaultXdgNvmBin]);

      // Works even when homeDir is empty if NVM_DIR or XDG_CONFIG_HOME is provided
      const noHomeFound = findNvmBinDirs('', {
        NVM_DIR: path.join(tmp, 'custom-nvm'),
        XDG_CONFIG_HOME: xdgConfigHome,
      });
      assert.deepEqual(noHomeFound, [customNvmBin22, customNvmBin20, xdgNvmBin]);

      // End-to-end POSIX discovery finds CLIs installed under custom $NVM_DIR and $XDG_CONFIG_HOME/nvm
      writeExecutable(path.join(customNvmBin22, 'claude'), '#!/bin/sh\necho custom-nvm\n');
      writeExecutable(path.join(defaultHomeNvmBin, 'claude'), '#!/bin/sh\necho home-nvm\n');
      writeExecutable(path.join(xdgNvmBin, 'codex'), '#!/bin/sh\necho xdg-nvm\n');

      const scanEnv = resolvePlatformScanEnv(
        {
          HOME: tmp,
          PATH: '',
          NVM_DIR: path.join(tmp, 'custom-nvm'),
          XDG_CONFIG_HOME: xdgConfigHome,
        },
        tmp,
        'linux',
        { includeSystemDirs: false },
      );
      const clis = scanCodingClis({
        homeDir: tmp,
        env: scanEnv,
        platform: 'linux',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
      });
      assert.equal(clis.find((c) => c.id === 'claude')?.binaryPath, fs.realpathSync(path.join(customNvmBin22, 'claude')));
      assert.equal(clis.find((c) => c.id === 'codex')?.binaryPath, fs.realpathSync(path.join(xdgNvmBin, 'codex')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function writeWinFile(filePath: string, content = 'MZ'): void {
  writeFile(filePath, content);
}

function makeErrno(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('cross-platform CLI install paths & WindowsApps reparse point resolution (compliant)', () => {
  it('includes ~/.gemini/bin, Windows Programs\\OpenAI\\Codex\\bin, Windows fnm (no bin subdir), Yarn, Volta, nodejs, WindowsApps, Linux snap/linuxbrew/Nix, and macOS MacPorts/Codex.app/ChatGPT.app', () => {
    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: 'C:\\Users\\Ada',
      APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      FNM_DIR: 'D:\\Tools\\fnm',
    };
    const winDirs = resolveWindowsStandardCliDirs(winEnv, 'C:\\Users\\Ada');
    for (const expected of [
      'C:\\Users\\Ada\\.gemini\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
      'C:\\Users\\Ada\\AppData\\Roaming\\fnm\\aliases\\default',
      'C:\\Users\\Ada\\.fnm\\aliases\\default',
      'D:\\Tools\\fnm\\aliases\\default',
      'C:\\Users\\Ada\\AppData\\Local\\Yarn\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Volta\\bin',
      'C:\\Users\\Ada\\AppData\\Local\\Programs\\nodejs',
      'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps',
    ]) {
      assert.ok(winDirs.includes(expected), `missing Windows CLI dir: ${expected}`);
    }
    // Windows fnm default alias must NOT append a spurious \bin subdirectory
    assert.equal(winDirs.includes('C:\\Users\\Ada\\AppData\\Roaming\\fnm\\aliases\\default\\bin'), false);
    assert.equal(winDirs.includes('C:\\Users\\Ada\\.fnm\\aliases\\default\\bin'), false);

    const linuxDirs = resolvePosixStandardCliDirs(
      { HOME: '/home/ada', FNM_DIR: '/opt/custom-fnm', XDG_DATA_HOME: '/home/ada/.xdg-data' },
      '/home/ada',
      'linux',
    );
    for (const expected of [
      '/home/ada/.gemini/bin',
      '/home/ada/.gemini/antigravity-cli/bin',
      '/home/ada/.claude/bin',
      '/home/ada/go/bin',
      '/home/ada/.fnm/aliases/default/bin',
      '/home/ada/.nix-profile/bin',
      '/opt/custom-fnm/aliases/default/bin',
      '/home/ada/.xdg-data/fnm/aliases/default/bin',
      '/usr/local/bin',
      '/snap/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/nix/var/nix/profiles/default/bin',
    ]) {
      assert.ok(linuxDirs.includes(expected), `missing Linux CLI dir: ${expected}`);
    }
    // Linux must not include macOS-only paths
    assert.equal(linuxDirs.includes('/opt/local/bin'), false);
    assert.equal(linuxDirs.includes('/Applications/Codex.app/Contents/Resources/codex-cli/bin'), false);

    const macDirs = resolvePosixStandardCliDirs(
      { HOME: '/Users/ada' },
      '/Users/ada',
      'darwin',
    );
    for (const expected of [
      '/Users/ada/.gemini/bin',
      '/Users/ada/.gemini/antigravity-cli/bin',
      '/Users/ada/.claude/bin',
      '/Users/ada/go/bin',
      '/Users/ada/.fnm/aliases/default/bin',
      '/Users/ada/.nix-profile/bin',
      '/opt/local/bin',
      '/nix/var/nix/profiles/default/bin',
      '/Users/ada/Applications/Codex.app/Contents/Resources/codex-cli/bin',
      '/Users/ada/Applications/Codex.app/Contents/Resources',
      '/Users/ada/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
      '/Users/ada/Applications/ChatGPT.app/Contents/Resources',
      '/Applications/Codex.app/Contents/Resources/codex-cli/bin',
      '/Applications/Codex.app/Contents/Resources',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
      '/Applications/ChatGPT.app/Contents/Resources',
    ]) {
      assert.ok(macDirs.includes(expected), `missing macOS CLI dir: ${expected}`);
    }
    // Standalone Homebrew & /usr/local/bin must precede bundled Codex.app/ChatGPT.app fallbacks
    assert.ok(
      macDirs.indexOf('/opt/homebrew/bin') <
        macDirs.indexOf('/Users/ada/Applications/Codex.app/Contents/Resources/codex-cli/bin'),
      'Homebrew standalone installs must take precedence over bundled Codex.app fallback',
    );
    assert.ok(
      macDirs.indexOf('/Users/ada/Applications/Codex.app/Contents/Resources/codex-cli/bin') <
        macDirs.indexOf('/Applications/Codex.app/Contents/Resources/codex-cli/bin'),
      'user ~/Applications/Codex.app must precede system /Applications/Codex.app',
    );
    // macOS must not include Linux-only snap/linuxbrew paths
    assert.equal(macDirs.includes('/snap/bin'), false);
    assert.equal(macDirs.includes('/home/linuxbrew/.linuxbrew/bin'), false);
  });

  it(
    'discovers agy in ~/.gemini/bin and codex in ~/Applications/Codex.app fallback without overshadowing standalone installs',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX executable permissions & colon PATH' : false },
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3835-posix-discovery-'));
      try {
        const home = path.join(tmp, 'home');
        const geminiBin = path.join(home, '.gemini', 'bin');
        const codexAppBin = path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex-cli', 'bin');
        writeExecutable(path.join(geminiBin, 'agy'));
        writeExecutable(path.join(codexAppBin, 'codex'));

        const scanEnv = resolvePlatformScanEnv(
          { HOME: home, PATH: '' },
          home,
          'darwin',
          { includeSystemDirs: false },
        );
        const clis = scanCodingClis({
          homeDir: home,
          platform: 'darwin',
          includeSystemDirs: false,
          skipCliAuthProbe: true,
          env: scanEnv,
        });
        assert.equal(clis.find((c) => c.id === 'agy')?.binaryPath, fs.realpathSync(path.join(geminiBin, 'agy')));
        assert.equal(clis.find((c) => c.id === 'codex')?.binaryPath, fs.realpathSync(path.join(codexAppBin, 'codex')));

        // Once standalone ~/.local/bin/codex is installed, it must win over Codex.app fallback
        const standaloneCodex = path.join(home, '.local', 'bin', 'codex');
        writeExecutable(standaloneCodex);
        const clisWithStandalone = scanCodingClis({
          homeDir: home,
          platform: 'darwin',
          includeSystemDirs: false,
          skipCliAuthProbe: true,
          env: scanEnv,
        });
        assert.equal(clisWithStandalone.find((c) => c.id === 'codex')?.binaryPath, fs.realpathSync(standaloneCodex));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    'discovers agy in the Antigravity CLI runtime bin directory',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX executable permissions & colon PATH' : false },
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-antigravity-cli-discovery-'));
      try {
        const home = path.join(tmp, 'home');
        const agyBin = path.join(home, '.gemini', 'antigravity-cli', 'bin');
        const agy = path.join(agyBin, 'agy');
        writeExecutable(agy);
        const env = resolvePlatformScanEnv(
          { HOME: home, PATH: '' },
          home,
          'darwin',
          { includeSystemDirs: false },
        );
        const clis = scanCodingClis({
          homeDir: home,
          platform: 'darwin',
          includeSystemDirs: false,
          skipCliAuthProbe: true,
          env,
        });
        assert.equal(clis.find((c) => c.id === 'agy')?.binaryPath, fs.realpathSync(agy));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('discovers Windows MSIX OpenAI.Codex_* / OpenAI.ChatGPT-Desktop_* packages sorted newest-version & arch first (including via alias symlink)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3835-msix-'));
    try {
      const userProfile = path.join(tmp, 'Users', 'Ada');
      const localAppData = path.join(userProfile, 'AppData', 'Local');
      const programFiles = path.join(tmp, 'Program Files');
      const pfWindowsApps = path.join(programFiles, 'WindowsApps');

      const oldCodexPkg = path.join(pfWindowsApps, 'OpenAI.Codex_1.2.0.0_x64__2p2nqsd0c76g0');
      const newCodexPkg = path.join(pfWindowsApps, 'OpenAI.Codex_1.5.1.0_x64__2p2nqsd0c76g0');
      const chatgptPkg = path.join(pfWindowsApps, 'OpenAI.ChatGPT-Desktop_2.0.0.0_x64__2p2nqsd0c76g0');

      const oldBin = path.join(oldCodexPkg, 'app', 'resources', 'codex-cli', 'bin');
      const newBin = path.join(newCodexPkg, 'app', 'resources', 'codex-cli', 'bin');
      const chatgptResources = path.join(chatgptPkg, 'app', 'resources');

      writeWinFile(path.join(oldBin, 'codex.exe'));
      writeWinFile(path.join(newBin, 'codex.exe'));
      writeWinFile(path.join(chatgptResources, 'codex.exe'));

      const env: NodeJS.ProcessEnv = {
        USERPROFILE: userProfile,
        LOCALAPPDATA: localAppData,
        ProgramFiles: programFiles,
        PROCESSOR_ARCHITECTURE: 'AMD64',
        PATH: '',
      };

      const msixDirs = findWindowsCodexMsixBinDirs(localAppData, [programFiles], env);
      assert.equal(msixDirs[0], newBin, 'newest OpenAI.Codex MSIX version must be prioritized first');
      assert.ok(msixDirs.indexOf(oldBin) > msixDirs.indexOf(newBin));
      assert.ok(msixDirs.indexOf(chatgptResources) > msixDirs.indexOf(oldBin));

      // Verify end-to-end scanCodingClis finds newest MSIX codex.exe via resolvePlatformScanEnv
      const scanEnv = resolvePlatformScanEnv(env, userProfile, 'win32');
      const clis = scanCodingClis({
        homeDir: userProfile,
        platform: 'win32',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: scanEnv,
      });
      assert.equal(clis.find((c) => c.id === 'codex')?.binaryPath, path.join(newBin, 'codex.exe'));

      // Also verify alias symlink discovery when ProgramFiles\WindowsApps is not passed directly
      if (process.platform !== 'win32') {
        const aliasFamilyDir = path.join(localAppData, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0');
        fs.mkdirSync(aliasFamilyDir, { recursive: true });
        fs.symlinkSync(path.join(newBin, 'codex.exe'), path.join(aliasFamilyDir, 'codex.exe'));
        const aliasOnlyDirs = findWindowsCodexMsixBinDirs(localAppData, [], env);
        assert.equal(aliasOnlyDirs[0], newBin);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recognizes WindowsApps App Execution Alias reparse points when statSync throws EACCES/EINVAL/EPERM or returns size === 0', () => {
    assert.equal(isWindowsAppsPath('C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe'), true);
    assert.equal(isWindowsAppsPath('/tmp/WindowsApps/claude.exe'), true);
    assert.equal(isWindowsAppsPath('C:\\Users\\Ada\\bin\\codex.exe'), false);

    // 1. EACCES / EINVAL / EPERM reparse point error -> lstatSync fallback recognizes non-directory alias
    for (const errCode of ['EACCES', 'EINVAL', 'EPERM', 'UNKNOWN']) {
      const aliasFs: WindowsExecutableFsOps = {
        statSync: () => {
          throw makeErrno(errCode);
        },
        lstatSync: () => ({ isDirectory: () => false }),
      };
      assert.equal(
        isWindowsExecutableFile('C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe', aliasFs),
        true,
        `expected ${errCode} reparse point alias to be accepted`,
      );
    }

    // 2. Directory masquerading as codex.exe must still be rejected even when statSync throws
    const dirAliasFs: WindowsExecutableFsOps = {
      statSync: () => {
        throw makeErrno('EACCES');
      },
      lstatSync: () => ({ isDirectory: () => true }),
    };
    assert.equal(
      isWindowsExecutableFile('C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe', dirAliasFs),
      false,
    );

    // 3. Real 0-byte file in WindowsApps must NOT be rejected for size === 0
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3835-winapps-'));
    try {
      const winAppsDir = path.join(tmp, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
      const fallbackDir = path.join(tmp, 'fallback');
      const zeroByteExe = path.join(winAppsDir, 'claude.exe');
      writeWinFile(zeroByteExe, ''); // size === 0
      assert.equal(fs.statSync(zeroByteExe).size, 0);
      assert.equal(isWindowsExecutableFile(zeroByteExe), true);

      // 4. Dangling reparse-point symlink inside WindowsApps is accepted, while dangling symlink OUTSIDE WindowsApps is rejected
      if (process.platform !== 'win32') {
        const winAppsAlias = path.join(winAppsDir, 'codex.exe');
        fs.symlinkSync(path.join(tmp, 'nonexistent-msix-target', 'codex.exe'), winAppsAlias);
        assert.equal(isWindowsExecutableFile(winAppsAlias), true);

        const outsideDangling = path.join(fallbackDir, 'broken.exe');
        fs.mkdirSync(fallbackDir, { recursive: true });
        fs.symlinkSync(path.join(tmp, 'nonexistent-target.exe'), outsideDangling);
        assert.equal(isWindowsExecutableFile(outsideDangling), false);

        // 5. PATH priority: earlier WindowsApps reparse point MUST win over regular fallback exe later in PATH
        writeWinFile(path.join(fallbackDir, 'codex.exe'), 'MZ-fallback');
        const resolved = lookupBinaryOnPath(
          'codex',
          { PATH: `${winAppsDir};${fallbackDir}`, PATHEXT: '.EXE;.CMD' },
          'win32',
        );
        assert.equal(resolved, winAppsAlias);
      }

      // 6. End-to-end scanCodingClis with mocked EACCES WindowsApps reparse points (zero credential reads)
      const mockedAliasPath = 'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps\\agy.exe';
      const mockedFs: WindowsExecutableFsOps = {
        readdirSync: (dir) =>
          dir.toLowerCase().endsWith('windowsapps') ? ['agy.exe'] : [],
        statSync: (p) => {
          if (p.toLowerCase() === mockedAliasPath.toLowerCase()) {
            throw makeErrno('EACCES');
          }
          throw makeErrno('ENOENT');
        },
        lstatSync: (p) => {
          if (p.toLowerCase() === mockedAliasPath.toLowerCase()) {
            return { isDirectory: () => false };
          }
          throw makeErrno('ENOENT');
        },
      };
      const scanned = scanCodingClis({
        homeDir: 'C:\\Users\\Ada',
        platform: 'win32',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: {
          USERPROFILE: 'C:\\Users\\Ada',
          PATH: 'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps',
          PATHEXT: '.EXE;.CMD',
        },
        windowsFsOps: mockedFs,
      });
      const agy = scanned.find((c) => c.id === 'agy');
      assert.equal(agy?.found, true);
      assert.equal(agy?.binaryPath, mockedAliasPath);
      // Strict compliance: binary discovery alone must NEVER claim authenticated without official probe/env var
      assert.equal(agy?.authStatus, 'unknown');
      assert.equal(agy?.hasCredentialFile, false);
      assert.equal(agy?.tier, 'tier1Safe');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves Windows PATHEXT precedence and exact on-disk casing on both case-sensitive and case-insensitive filesystems', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pathext-case-'));
    try {
      writeWinFile(path.join(tmp, 'CODEX.PS1'), 'Write-Host "ps1"\r\n');
      writeWinFile(path.join(tmp, 'codex.cmd'), '@echo off\r\n');

      const resolved = lookupBinaryOnPath(
        'codex',
        { PATH: tmp, PATHEXT: '.PS1;.CMD' },
        'win32',
      );
      assert.equal(resolved, path.join(tmp, 'CODEX.PS1'));

      // Simulate a case-insensitive filesystem (e.g. macOS APFS / Windows NTFS) where statSync
      // matches synthetic lowercase `codex.ps1` / `codex.exe` directly: lookupBinaryOnPath must
      // still return the exact on-disk directory entry casing from readdirSync.
      const ciFsOps: WindowsExecutableFsOps = {
        readdirSync: () => ['CODEX.PS1', 'codex.cmd', 'CodeX.EXE'],
        statSync: (p) => {
          const base = path.win32.basename(p).toLowerCase();
          return { isFile: () => base === 'codex.ps1' || base === 'codex.cmd' || base === 'codex.exe' };
        },
        lstatSync: () => ({ isDirectory: () => false }),
      };
      assert.equal(
        lookupBinaryOnPath('codex', { PATH: 'C:\\Tools', PATHEXT: '.PS1;.CMD' }, 'win32', ciFsOps),
        'C:\\Tools\\CODEX.PS1',
      );
      assert.equal(
        lookupBinaryOnPath('codex', { PATH: 'C:\\Tools', PATHEXT: '.EXE;.PS1' }, 'win32', ciFsOps),
        'C:\\Tools\\CodeX.EXE',
      );
      assert.equal(
        lookupBinaryOnPath('C:\\Tools\\codex', { PATHEXT: '.PS1;.CMD' }, 'win32', ciFsOps),
        'C:\\Tools\\CODEX.PS1',
      );
      assert.equal(
        lookupBinaryOnPath('/opt/tools/codex', { PATHEXT: '.EXE;.PS1' }, 'win32', ciFsOps),
        '/opt/tools/CodeX.EXE',
      );

      // POSIX / macOS APFS: resolveCanonicalBinPath & lookupBinaryOnPath(..., 'darwin') must use
      // fs.realpathSync.native so exact on-disk casing (e.g. `CoDeX`) is preserved when queried
      // as lowercase `codex` on case-insensitive APFS.
      if (process.platform !== 'win32') {
        const darwinBinDir = path.join(tmp, 'darwin-apfs-bin');
        const mixedBin = path.join(darwinBinDir, 'CoDeX');
        const lowerQuery = path.join(darwinBinDir, 'codex');
        writeExecutable(mixedBin, '#!/bin/sh\necho codex\n');

        if (fs.existsSync(lowerQuery)) {
          // Real case-insensitive filesystem (e.g. macOS APFS): verify end-to-end without mocks
          const found = lookupBinaryOnPath('codex', { PATH: darwinBinDir }, 'darwin');
          assert.ok(found, 'expected darwin APFS lookup to find CoDeX via lowercase codex');
          assert.equal(path.basename(found), 'CoDeX');
        } else {
          // Case-sensitive host (e.g. Linux ext4): simulate APFS realpathSync vs realpathSync.native divergence
          const realBin = path.join(darwinBinDir, 'codex');
          writeExecutable(realBin, '#!/bin/sh\necho codex\n');
          const origNative = fs.realpathSync.native;
          const nativeCasedDir = path.join(fs.realpathSync(darwinBinDir), 'CoDeX');
          (fs.realpathSync as typeof fs.realpathSync & { native: typeof fs.realpathSync.native }).native = ((
            p: fs.PathLike,
            opts?: fs.BufferEncodingOption | fs.EncodingOption,
          ) => {
            const out = origNative(p, opts as never);
            if (typeof out === 'string' && path.basename(out) === 'codex') {
              return nativeCasedDir;
            }
            return out;
          }) as typeof fs.realpathSync.native;
          try {
            const found = lookupBinaryOnPath('codex', { PATH: darwinBinDir }, 'darwin');
            assert.equal(found, nativeCasedDir);
            assert.equal(path.basename(found ?? ''), 'CoDeX');
          } finally {
            (fs.realpathSync as typeof fs.realpathSync & { native: typeof fs.realpathSync.native }).native = origNative;
          }
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F-09: discovers Windows default mise/fnm versioned directories and custom SCOOP / SCOOP_GLOBAL shims', async () => {
    const {
      findWindowsFnmVersionedBinDirs,
      findWindowsMiseNodeBinDirs,
    } = await import('../src/scan/platform-paths.ts');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5222-win-mgrs-'));
    try {
      const localAppData = path.join(tmp, 'Local');
      const fnmV22 = path.join(localAppData, 'fnm', 'node-versions', 'v22.14.0', 'installation');
      const fnmV24 = path.join(localAppData, 'fnm', 'node-versions', 'v24.9.0', 'installation');
      const miseV22 = path.join(localAppData, 'mise', 'installs', 'node', '22.11.0', 'bin');
      const miseV24 = path.join(localAppData, 'mise', 'installs', 'node', '24.8.0');
      for (const dir of [fnmV22, fnmV24, miseV22, miseV24]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      assert.deepEqual(
        findWindowsFnmVersionedBinDirs([path.join(localAppData, 'fnm')]),
        [fnmV24, fnmV22],
      );
      assert.deepEqual(
        findWindowsMiseNodeBinDirs([path.join(localAppData, 'mise')]),
        [miseV24, miseV22, path.dirname(miseV22)],
      );

      const dirs = resolveWindowsStandardCliDirs(
        {
          USERPROFILE: 'C:\\Users\\Ada',
          LOCALAPPDATA: localAppData,
          SCOOP: 'D:\\scoop',
          SCOOP_GLOBAL: 'E:\\scoop-global',
          VOLTA_HOME: 'D:\\Volta',
          PNPM_HOME: 'D:\\pnpm',
          BUN_INSTALL: 'D:\\bun',
        },
        'C:\\Users\\Ada',
      );
      assert.ok(dirs.includes('D:\\scoop\\shims'));
      assert.ok(dirs.includes('E:\\scoop-global\\shims'));
      assert.ok(dirs.includes('D:\\Volta\\bin'));
      assert.ok(dirs.includes('D:\\pnpm'));
      assert.ok(dirs.includes('D:\\bun\\bin'));
      assert.ok(dirs.includes(fnmV24));
      assert.ok(dirs.includes(miseV24));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scanCodingClis discovers user-prefix npm installs (~/.npm-global/bin, custom NPM_CONFIG_PREFIX, and Windows %APPDATA%\\npm) even on minimal GUI PATH', () => {
    const tmp = makeTmpDir('leaf-i5284-probe-');
    try {
      if (process.platform !== 'win32') {
        const homeDir = path.join(tmp, 'posix-home');
        const userNpmGlobalBin = path.join(homeDir, '.npm-global', 'bin');
        const customPrefix = path.join(tmp, 'custom-npm-prefix');
        const customPrefixBin = path.join(customPrefix, 'bin');
        writeExecutable(path.join(userNpmGlobalBin, 'codex'), '#!/bin/sh\nexit 0\n');
        writeExecutable(path.join(customPrefixBin, 'devin'), '#!/bin/sh\nexit 0\n');

        // Raw env omits ~/.npm-global/bin and customPrefix/bin from PATH
        const discovered = scanCodingClis({
          homeDir,
          platform: 'darwin',
          includeSystemDirs: false,
          skipCliAuthProbe: true,
          env: {
            HOME: homeDir,
            PATH: '/usr/bin:/bin',
            NPM_CONFIG_PREFIX: customPrefix,
          },
        });
        assert.equal(discovered.find((c) => c.id === 'codex')?.found, true);
        assert.equal(
          discovered.find((c) => c.id === 'codex')?.binaryPath,
          fs.realpathSync(path.join(userNpmGlobalBin, 'codex')),
        );
        assert.equal(discovered.find((c) => c.id === 'devin')?.found, true);
        assert.equal(
          discovered.find((c) => c.id === 'devin')?.binaryPath,
          fs.realpathSync(path.join(customPrefixBin, 'devin')),
        );
      }

      // Windows: discovers `%APPDATA%\npm\codex.cmd` (flat Windows npm layout, no `\bin` subdir) even when omitted from raw PATH
      const winAppData = path.join(tmp, 'WinRoaming');
      const winNpmDir = path.join(winAppData, 'npm');
      writeFile(path.join(winNpmDir, 'codex.cmd'), '@ECHO OFF\r\n');
      const winDiscovered = scanCodingClis({
        platform: 'win32',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: {
          APPDATA: winAppData,
          PATH: path.join(tmp, 'empty-win-path'),
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
        },
      });
      assert.equal(winDiscovered.find((c) => c.id === 'codex')?.found, true);
      assert.match(winDiscovered.find((c) => c.id === 'codex')?.binaryPath ?? '', /codex\.cmd$/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
