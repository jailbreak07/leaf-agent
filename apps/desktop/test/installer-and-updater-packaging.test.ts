import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkDesktopUpdate,
  isDebianFamilyOsRelease,
  normalizeSha256Digest,
  parseUpdateManifestWithReason,
  resolveLinuxPackagePreference,
} from '../../../packages/gateway/src/routes/desktop-update.ts';
import { macosBundleLines } from '../scripts/macos-bundle.mjs';
import { bundleDesktopSidecar, cleanSidecarOutDir } from '../scripts/bundle-sidecar.mjs';
import { SUPPORTED_NODE_TARGETS } from '../scripts/node-target.mjs';
import { runNpm as prepareNpm } from '../scripts/prepare-tauri-build.mjs';
import { runNpm as runStageNpm } from '../scripts/stage-local-runtime.mjs';
import {
  extractCargoPackageVersion,
  parseReleaseTagVersion,
  resolveReleaseTag,
  verifyDesktopVersionParity,
} from '../scripts/verify-desktop-version.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const TAURI_ROOT = path.join(DESKTOP_ROOT, 'src-tauri');

// The JS helper's default null hides its environment override from TS inference.
const runPrepareNpm = prepareNpm as (
  cwd: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv | null,
  options: Parameters<typeof prepareNpm>[3],
) => void;

function buildIsolatedNonLeafEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(LEAF_|MAGPIE_|PI_PLUS_|FEISHU_)/.test(k)) {
      env[k] = v;
    }
  }
  return { ...env, ...extra };
}

describe('Cross-platform packaging, updater manifest validation & release-tag parity', () => {
  it('NSIS installer-hooks.nsh waits for leaf-desktop.exe AND polls exclusive file-lock release on $INSTDIR node.exe & leaf-proc.exe with balanced stack', () => {
    const hooksRaw = fs.readFileSync(
      path.join(TAURI_ROOT, 'windows', 'installer-hooks.nsh'),
      'utf8',
    );
    const winSpec = SUPPORTED_NODE_TARGETS['win-x64'];
    const expectedNodeWinRel = `resources\\runtime\\${winSpec.stagedRelPath.replaceAll('/', '\\')}`;
    const expectedLeafProcWinRel = `resources\\runtime\\${winSpec.leafProcRelPath.replaceAll('/', '\\')}`;
    assert.equal(expectedNodeWinRel, 'resources\\runtime\\node\\node.exe');
    assert.equal(expectedLeafProcWinRel, 'resources\\runtime\\bin\\leaf-proc.exe');

    // Bounded file-unlock poll budget (>= 6,000ms at 100ms per poll)
    const pollMsMatch = /^!define\s+LEAF_SHUTDOWN_POLL_MS\s+(\d+)\s*$/m.exec(hooksRaw);
    const unlockPollsMatch = /^!define\s+LEAF_FILE_UNLOCK_POLLS\s+(\d+)\s*$/m.exec(hooksRaw);
    assert.ok(pollMsMatch && unlockPollsMatch, 'expected LEAF_SHUTDOWN_POLL_MS and LEAF_FILE_UNLOCK_POLLS');
    const totalUnlockBudgetMs = Number(pollMsMatch[1]) * Number(unlockPollsMatch[1]);
    assert.ok(
      totalUnlockBudgetMs >= 6_000 && totalUnlockBudgetMs <= 30_000,
      `expected bounded file-unlock wait in [6000ms, 30000ms], got ${totalUnlockBudgetMs}ms`,
    );

    // LeafProbeFileWritable must use non-destructive CreateFileW (GENERIC_WRITE=0x40000000, dwShareMode=0, OPEN_EXISTING=3)
    const probeMacroStart = hooksRaw.indexOf('!macro LeafProbeFileWritable');
    assert.ok(probeMacroStart >= 0, 'missing !macro LeafProbeFileWritable');
    const probeMacroEnd = hooksRaw.indexOf('!macroend', probeMacroStart);
    const probeMacro = hooksRaw.slice(probeMacroStart, probeMacroEnd);
    assert.ok(
      probeMacro.includes('kernel32::CreateFileW(w "${FILEPATH}", i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p.r7 ?e'),
      'LeafProbeFileWritable must probe exclusive write access via CreateFileW OPEN_EXISTING (3)',
    );
    assert.ok(
      probeMacro.includes('Pop $8'),
      'LeafProbeFileWritable must immediately Pop GetLastError() pushed by ?e',
    );
    assert.ok(
      probeMacro.includes('kernel32::CloseHandle(p r7)'),
      'LeafProbeFileWritable must close the probed file handle immediately when unlocked',
    );
    assert.ok(probeMacro.includes('$8 == 32'), 'must treat ERROR_SHARING_VIOLATION (32) as locked');
    assert.ok(probeMacro.includes('$8 == 33'), 'must treat ERROR_LOCK_VIOLATION (33) as locked');

    // LeafShutdownBeforeReplace must probe main binary, bundled node.exe, and bundled leaf-proc.exe AFTER process exit & cancel aborts
    const shutdownStart = hooksRaw.indexOf('!macro LeafShutdownBeforeReplace');
    const shutdownEnd = hooksRaw.indexOf('!macroend', shutdownStart);
    const shutdownBody = hooksRaw.slice(shutdownStart, shutdownEnd);

    const findProcIdx = shutdownBody.indexOf('FindProcessCurrentUser "${MAINBINARYNAME}.exe"');
    const cancelAbortIdx = shutdownBody.indexOf('Abort "Installation deferred');
    const probeMainIdx = shutdownBody.indexOf(
      '!insertmacro LeafProbeFileWritable "$INSTDIR\\${MAINBINARYNAME}.exe"',
    );
    const probeNodeIdx = shutdownBody.indexOf(
      `!insertmacro LeafProbeFileWritable "$INSTDIR\\${expectedNodeWinRel}"`,
    );
    const probeLeafProcIdx = shutdownBody.indexOf(
      `!insertmacro LeafProbeFileWritable "$INSTDIR\\${expectedLeafProcWinRel}"`,
    );

    assert.ok(findProcIdx > 0, 'must poll FindProcessCurrentUser for main binary first');
    assert.ok(cancelAbortIdx > findProcIdx, 'must abort on cancelled/deferred upgrade before probing file locks');
    assert.ok(probeMainIdx > cancelAbortIdx, 'must probe main binary file lock after cancel/defer aborts');
    assert.ok(probeNodeIdx > cancelAbortIdx, 'must probe $INSTDIR\\resources\\runtime\\node\\node.exe file lock');
    assert.ok(probeLeafProcIdx > cancelAbortIdx, 'must probe $INSTDIR\\resources\\runtime\\bin\\leaf-proc.exe file lock');

    // Must NOT call FindProcessCurrentUser on bare "node.exe", which would collide with unrelated user Node processes
    assert.equal(
      hooksRaw.includes('FindProcessCurrentUser "node.exe"'),
      false,
      'must scope node.exe lock check to $INSTDIR rather than session-wide FindProcessCurrentUser "node.exe"',
    );

    // Verify Push / Pop register symmetry ($0..$8)
    const pushes = [...shutdownBody.matchAll(/^\s*Push\s+(\$\d+)\s*$/gm)].map((m) => m[1]);
    const popMacroStart = hooksRaw.indexOf('!macro _LeafPopShutdownRegs');
    const popMacroEnd = hooksRaw.indexOf('!macroend', popMacroStart);
    const pops = [...hooksRaw.slice(popMacroStart, popMacroEnd).matchAll(/^\s*Pop\s+(\$\d+)\s*$/gm)].map(
      (m) => m[1],
    );
    assert.deepEqual(pushes, ['$0', '$1', '$2', '$3', '$4', '$5', '$6', '$7', '$8']);
    assert.deepEqual(pops, [...pushes].reverse(), '_LeafPopShutdownRegs must pop registers in exact reverse order');
  });

  it('desktop-update.ts preserves and validates latest.json sha256 from GitHub Releases and fails closed on malformed digests', async () => {
    const payloads = {
      mac: Buffer.from('dmg-payload-sample'),
      win: Buffer.from('nsis-exe-payload-sample'),
      appimg: Buffer.from('appimage-payload-sample'),
      deb: Buffer.from('deb-payload-sample'),
    };
    const shaOf = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

    const asset = (name: string, bytes: Buffer) => ({
      url: `https://github.com/jailbreak07/leaf-agent/releases/download/v0.1.5/Leaf-Agent-0.1.5-abcd1234-${name}`,
      sha256: shaOf(bytes),
      sizeBytes: bytes.byteLength,
    });
    const latestJson = {
      version: '0.1.5',
      platforms: {
        'macos-arm64': asset('macos-arm64.dmg', payloads.mac),
        'windows-x64': asset('windows-x64-setup.exe', payloads.win),
        'linux-x64-appimage': asset('linux-x64.AppImage', payloads.appimg),
        'linux-x64-deb': asset('linux-x64.deb', payloads.deb),
      },
    };

    const fakeStore = {} as never;
    const mkCtx = (manifestPayload: unknown) =>
      ({
        store: fakeStore,
        config: { buildId: '0.1.4+11112222' },
        env: { LEAF_APP_VERSION: '0.1.4' },
        fetchImpl: async () => Response.json(manifestPayload),
      }) as never;

    const macCheck = await checkDesktopUpdate(mkCtx(latestJson), {
      force: true,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(macCheck.status, 'update_available');
    assert.equal(macCheck.sha256, shaOf(payloads.mac));
    assert.equal(macCheck.sizeBytes, payloads.mac.byteLength);

    const winCheck = await checkDesktopUpdate(mkCtx(latestJson), {
      force: true,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(winCheck.sha256, shaOf(payloads.win));
    assert.equal(winCheck.sizeBytes, payloads.win.byteLength);

    // Uppercase and sha256:-prefixed digests normalize cleanly
    const upperSha = shaOf(payloads.win).toUpperCase();
    assert.equal(normalizeSha256Digest(`  sha256:${upperSha} `), shaOf(payloads.win));
    const parsedPrefixed = parseUpdateManifestWithReason(
      {
        version: '0.1.5',
        platforms: {
          'windows-x64': {
            url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-windows-x64-setup.exe',
            sha256: `SHA256:${upperSha}`,
          },
        },
      },
      { platform: 'win32', arch: 'x64' },
    ).manifest;
    assert.equal(parsedPrefixed?.sha256, shaOf(payloads.win));

    // Unsafe platform URL in non-empty platforms map must NOT fall back to portal homepage or attach orphaned sha256
    const fallbackPortal = parseUpdateManifestWithReason(
      {
        version: '0.1.5',
        downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
        platforms: {
          'windows-x64': {
            url: 'javascript:alert(1)',
            sha256: shaOf(payloads.win),
          },
        },
      },
      { platform: 'win32', arch: 'x64' },
    ).manifest;
    assert.equal(fallbackPortal?.downloadUrl, null);
    assert.equal(fallbackPortal?.platformSupported, false);
    assert.equal(fallbackPortal?.sha256, null);

    // Malformed sha256 (platform or top-level) MUST fail closed
    for (const badSha of ['not-hex', 'deadbeef', '', 12345, 'g'.repeat(64)]) {
      assert.deepEqual(
        parseUpdateManifestWithReason(
          {
            version: '0.1.5',
            platforms: {
              'windows-x64': {
                url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/setup.exe',
                sha256: badSha,
              },
            },
          },
          { platform: 'win32', arch: 'x64' },
        ),
        { manifest: null, invalidSha256: true },
        `expected malformed platform sha256=${String(badSha)} to fail closed`,
      );

      const badCheck = await checkDesktopUpdate(
        mkCtx({
          version: '0.1.5',
          platforms: {
            'windows-x64': {
              url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/setup.exe',
              sha256: badSha,
            },
          },
        }),
        { force: true, platform: 'win32', arch: 'x64' },
      );
      assert.equal(badCheck.status, 'error');
      assert.equal(badCheck.updateAvailable, false);
      assert.equal(badCheck.sha256, null);
      assert.match(badCheck.message ?? '', /SHA-256/);
    }
  });

  it('desktop-update.ts distinguishes Linux .AppImage vs .deb across non-Debian distros, --appimage-extract, and Debian/Ubuntu', async () => {
    const appImgSha = 'a'.repeat(64);
    const debSha = 'd'.repeat(64);
    const dualLinuxManifest = {
      version: '0.1.5',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.AppImage',
          buildSha: 'aa111111',
          sha256: appImgSha,
        },
        'linux-x64-deb': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.deb',
          buildSha: 'dd222222',
          sha256: debSha,
        },
      },
    };

    assert.equal(isDebianFamilyOsRelease('ID=ubuntu\nID_LIKE=debian\n'), true);
    assert.equal(isDebianFamilyOsRelease('ID=linuxmint\nID_LIKE="ubuntu debian"\n'), true);
    assert.equal(isDebianFamilyOsRelease('ID=fedora\nPLATFORM_ID="platform:f41"\n'), false);
    assert.equal(isDebianFamilyOsRelease('ID=arch\n'), false);
    assert.equal(isDebianFamilyOsRelease('ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n'), false);

    // 1. Non-Debian distros (Fedora, Arch, openSUSE, NixOS) with NO APPIMAGE env MUST get .AppImage, never .deb
    for (const osReleaseContent of [
      'NAME="Fedora Linux"\nID=fedora\n',
      'NAME="Arch Linux"\nID=arch\n',
      'NAME="Red Hat Enterprise Linux"\nID="rhel"\nID_LIKE="fedora"\n',
      'NAME="NixOS"\nID=nixos\n',
    ]) {
      const pref = resolveLinuxPackagePreference({
        env: {},
        osReleaseContent,
        debianVersionExists: false,
        dpkgExists: true, // even if optional `dpkg` build tool is installed on Fedora/Arch!
      });
      assert.deepEqual(pref, { format: 'appimage', allowDebFallback: false });

      const parsed = parseUpdateManifestWithReason(dualLinuxManifest, {
        platform: 'linux',
        arch: 'x64',
        env: {},
        osReleaseContent,
        debianVersionExists: false,
      }).manifest;
      assert.equal(
        parsed?.downloadUrl,
        'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.AppImage',
      );
      assert.equal(parsed?.sha256, appImgSha);
      assert.equal(parsed?.buildSha, 'aa111111');
    }

    // 2. If latest.json only has linux-x64-deb, non-Debian Linux reports no compatible platform artifact (never serving unusable .deb or false update_available)
    const debOnlyManifest = {
      version: '0.1.5',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'linux-x64-deb': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.deb',
          sha256: debSha,
        },
      },
    };
    const fedoraDebOnly = parseUpdateManifestWithReason(debOnlyManifest, {
      platform: 'linux',
      arch: 'x64',
      env: {},
      osReleaseContent: 'ID=fedora\n',
      debianVersionExists: false,
    }).manifest;
    assert.equal(fedoraDebOnly?.downloadUrl, null);
    assert.equal(fedoraDebOnly?.platformSupported, false);
    assert.equal(fedoraDebOnly?.sha256, null);

    // 3. Debian/Ubuntu host without dpkg binary falls back to .AppImage
    assert.equal(
      resolveLinuxPackagePreference({
        env: {},
        osReleaseContent: 'ID=ubuntu\n',
        debianVersionExists: true,
        dpkgExists: false,
      }).format,
      'appimage',
    );

    // 4. Debian/Ubuntu running extracted AppImage (`--appimage-extract` -> squashfs-root) or APPDIR gets .AppImage
    const extractedUbuntu = parseUpdateManifestWithReason(dualLinuxManifest, {
      platform: 'linux',
      arch: 'x64',
      env: {},
      execPath: '/home/dev/Downloads/squashfs-root/usr/lib/Leaf Agent/resources/runtime/node/bin/node',
      osReleaseContent: 'ID=ubuntu\nID_LIKE=debian\n',
      debianVersionExists: true,
      dpkgExists: true,
    }).manifest;
    assert.equal(
      extractedUbuntu?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.AppImage',
    );
    assert.equal(extractedUbuntu?.sha256, appImgSha);

    // 5. Debian/Ubuntu standard .deb install gets .deb, and checkDesktopUpdate isolates cache keys across distros
    const sharedStore = {} as never;
    const mkLinuxCtx = () =>
      ({
        store: sharedStore,
        config: { buildId: '0.1.4+11111111' },
        env: { LEAF_APP_VERSION: '0.1.4' },
        fetchImpl: async () => Response.json(dualLinuxManifest),
      }) as never;

    const ubuntuRes = await checkDesktopUpdate(mkLinuxCtx(), {
      platform: 'linux',
      arch: 'x64',
      execPath: '/usr/lib/Leaf Agent/resources/runtime/node/bin/node',
      osReleaseContent: 'ID=ubuntu\nID_LIKE=debian\n',
      debianVersionExists: true,
      dpkgExists: true,
    });
    assert.equal(
      ubuntuRes.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.deb',
    );
    assert.equal(ubuntuRes.sha256, debSha);

    const fedoraRes = await checkDesktopUpdate(mkLinuxCtx(), {
      platform: 'linux',
      arch: 'x64',
      execPath: '/opt/leaf/node',
      osReleaseContent: 'ID=fedora\n',
      debianVersionExists: false,
      dpkgExists: false,
    });
    assert.equal(
      fedoraRes.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-abcd1234-linux-x64.AppImage',
    );
    assert.equal(fedoraRes.sha256, appImgSha);
    assert.equal(fedoraRes.cached, false);
  });

  it('root .gitignore ignores resources/runtime/* and non-.gitkeep resources/sidecar/*, and bundle-sidecar.mjs purges stale/sensitive files', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitignore-sidecar-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Verify root .gitignore in a clean isolated git repo WITHOUT nested resources/runtime/.gitignore
    //    (matching `rm -f resources/runtime/.gitignore` during Tauri builds).
    const gitRepo = path.join(tmp, 'git-check');
    fs.mkdirSync(gitRepo, { recursive: true });
    const gitEnv = buildIsolatedNonLeafEnv();
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: gitRepo, env: gitEnv }).status, 0);
    fs.copyFileSync(path.join(REPO_ROOT, '.gitignore'), path.join(gitRepo, '.gitignore'));

    const ignoredRelPaths = [
      'apps/desktop/src-tauri/resources/runtime/package.json',
      'apps/desktop/src-tauri/resources/runtime/.env',
      'apps/desktop/src-tauri/resources/runtime/node/node.exe',
      'apps/desktop/src-tauri/resources/runtime/node/bin/node',
      'apps/desktop/src-tauri/resources/runtime/bin/leaf-proc',
      'apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs',
      'apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs.map',
      'apps/desktop/src-tauri/resources/sidecar/.env',
      'apps/desktop/src-tauri/resources/sidecar/state.db',
      'apps/desktop/src-tauri/resources/sidecar/_chunks/old.mjs',
    ];
    for (const rel of ignoredRelPaths) {
      const check = spawnSync('git', ['check-ignore', '-q', rel], { cwd: gitRepo, env: gitEnv });
      assert.equal(check.status, 0, `Expected root .gitignore to ignore ${rel}`);
    }

    const trackedMarkers = [
      'apps/desktop/src-tauri/resources/sidecar/.gitkeep',
      'apps/desktop/src-tauri/resources/runtime/.gitkeep',
      'apps/desktop/src-tauri/resources/runtime/.gitignore',
    ];
    for (const rel of trackedMarkers) {
      const check = spawnSync('git', ['check-ignore', '-q', rel], { cwd: gitRepo, env: gitEnv });
      assert.equal(check.status, 1, `Expected root .gitignore NOT to ignore tracked placeholder ${rel}`);
    }

    // 2. Verify bundleDesktopSidecar cleans all non-.gitkeep leftovers (.env, .map, state.db, stray dirs, old chunks)
    const sidecarDir = path.join(tmp, 'apps', 'desktop', 'src-tauri', 'resources', 'sidecar');
    fs.mkdirSync(path.join(sidecarDir, '_chunks'), { recursive: true });
    fs.mkdirSync(path.join(sidecarDir, 'stray-debug-dir'), { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, '.gitkeep'), '', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, '.env'), 'SECRET_KEY=do-not-ship\n', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, 'ipc-transport.mjs.map'), '{}', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, 'state.db'), 'sqlite-bytes', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, '._ipc-transport.mjs'), 'appledouble', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, '.DS_Store'), 'ds', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, 'chunk-legacy-OLD000.mjs'), 'export default 0;\n', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, '_chunks', 'stale.mjs'), 'export default 1;\n', 'utf8');
    fs.writeFileSync(path.join(sidecarDir, 'stray-debug-dir', 'notes.txt'), 'debug\n', 'utf8');

    const outEntry = path.join(sidecarDir, 'ipc-transport.mjs');
    const bundled = await bundleDesktopSidecar(outEntry);
    assert.ok(bundled.bytes > 10_000);
    assert.equal(fs.existsSync(path.join(sidecarDir, '.gitkeep')), true, 'must preserve .gitkeep');

    const remaining = fs.readdirSync(sidecarDir);
    for (const name of remaining) {
      assert.ok(
        name === '.gitkeep' || name === 'ipc-transport.mjs' || /^chunk-.*\.mjs$/.test(name),
        `Unexpected residual entry in resources/sidecar after bundleDesktopSidecar: ${name}`,
      );
    }
    assert.equal(remaining.includes('chunk-legacy-OLD000.mjs'), false);
    assert.equal(fs.existsSync(path.join(sidecarDir, '.env')), false);
    assert.equal(fs.existsSync(path.join(sidecarDir, 'ipc-transport.mjs.map')), false);
    assert.equal(fs.existsSync(path.join(sidecarDir, 'state.db')), false);
    assert.equal(fs.existsSync(path.join(sidecarDir, '_chunks')), false);
    assert.equal(fs.existsSync(path.join(sidecarDir, 'stray-debug-dir')), false);

    // Also verify cleanSidecarOutDir handles non-existent directory safely
    assert.deepEqual(cleanSidecarOutDir(path.join(tmp, 'nonexistent-dir')), []);
  });

  it('verify-desktop-version.mjs & desktop-cross-platform.yml enforce strict v* Git Tag <-> tauri.conf.json / Cargo.toml parity offline', (t) => {
    // 1. Live repo parity check (with and without matching v* tag)
    const live = verifyDesktopVersionParity({
      repoRoot: REPO_ROOT,
      requireAllManifests: true,
      env: {},
    });
    assert.equal(live.ok, true);
    assert.equal(live.tag, null);

    const liveTagged = verifyDesktopVersionParity({
      repoRoot: REPO_ROOT,
      requireAllManifests: true,
      requireTag: true,
      env: {
        GITHUB_REF: `refs/tags/v${live.version}`,
        GITHUB_REF_NAME: `v${live.version}`,
        GITHUB_REF_TYPE: 'tag',
      },
    });
    assert.equal(liveTagged.ok, true);
    assert.equal(liveTagged.tag, `v${live.version}`);
    assert.equal(liveTagged.tagVersion, live.version);

    // 2. Unit checks on Cargo.toml [package].version parser & tag parsers
    assert.equal(
      extractCargoPackageVersion(
        [
          '# version = "9.9.9"',
          '[dependencies]',
          'version = "8.8.8"',
          '[package]',
          'name = "leaf-desktop"',
          'version = "0.1.4" # inline comment',
          '[dev-dependencies]',
          'semver = { version = "1" }',
        ].join('\n'),
      ),
      '0.1.4',
    );
    assert.equal(parseReleaseTagVersion('v0.2.0-rc.1'), '0.2.0-rc.1');
    for (const badTag of ['', '0.1.4', 'V0.1.4', 'v01.2.3', 'v0.1', 'v0.1.4+20261222']) {
      assert.throws(() => parseReleaseTagVersion(badTag), `expected bad tag "${badTag}" to fail`);
    }
    assert.equal(
      resolveReleaseTag({ env: { GITHUB_REF: 'refs/heads/main', GITHUB_REF_TYPE: 'branch' } }),
      null,
    );
    assert.equal(
      resolveReleaseTag({ env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.1.9' } }),
      'v0.1.9',
    );

    // 3. Synthetic repo offline fail-closed matrix (programmatic + isolated CLI subprocess)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-version-gate-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const writeRepoFixture = (versions: {
      tauri?: string;
      cargo?: string;
      desktopPkg?: string;
    }) => {
      const root = fs.mkdtempSync(path.join(tmp, 'repo-'));
      fs.mkdirSync(path.join(root, 'apps', 'desktop', 'src-tauri'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'),
        JSON.stringify({ version: versions.tauri ?? '0.1.4' }),
      );
      fs.writeFileSync(
        path.join(root, 'apps', 'desktop', 'src-tauri', 'Cargo.toml'),
        `[package]\nname = "leaf-desktop"\nversion = "${versions.cargo ?? '0.1.4'}"\n`,
      );
      fs.writeFileSync(
        path.join(root, 'apps', 'desktop', 'package.json'),
        JSON.stringify({ name: '@leaf/desktop', version: versions.desktopPkg ?? '0.1.4' }),
      );
      return root;
    };

    // Prerelease tag matching all manifests succeeds
    const rcRepo = writeRepoFixture({
      tauri: '0.2.0-beta.1',
      cargo: '0.2.0-beta.1',
      desktopPkg: '0.2.0-beta.1',
    });
    assert.equal(
      verifyDesktopVersionParity({
        repoRoot: rcRepo,
        tag: 'v0.2.0-beta.1',
        requireTag: true,
        requireAllManifests: true,
      }).version,
      '0.2.0-beta.1',
    );

    // Every single manifest drift or tag mismatch must fail closed
    const syncedRepo = writeRepoFixture({});
    assert.throws(
      () =>
        verifyDesktopVersionParity({
          repoRoot: syncedRepo,
          env: { GITHUB_REF: 'refs/tags/v0.1.5' },
          requireAllManifests: true,
        }),
      /Release tag version mismatch: Git tag "v0\.1\.5" expects "0\.1\.5"/,
    );
    assert.throws(
      () =>
        verifyDesktopVersionParity({
          repoRoot: syncedRepo,
          env: { GITHUB_REF: 'refs/heads/main' },
          requireTag: true,
        }),
      /Missing required Git release tag/,
    );
    assert.throws(
      () => verifyDesktopVersionParity({ repoRoot: writeRepoFixture({ cargo: '0.1.5' }) }),
      /Desktop manifest version mismatch.*Cargo\.toml="0\.1\.5"/,
    );
    assert.throws(
      () => verifyDesktopVersionParity({ repoRoot: writeRepoFixture({ desktopPkg: '0.1.5' }) }),
      /Desktop manifest version mismatch.*apps\/desktop\/package\.json="0\.1\.5"/,
    );

    // CLI subprocess verification with stripped LEAF_* environment
    const scriptPath = path.join(DESKTOP_ROOT, 'scripts', 'verify-desktop-version.mjs');
    const cliOk = spawnSync(
      process.execPath,
      [scriptPath, '--repo-root', syncedRepo, '--require-tag', '--json'],
      {
        encoding: 'utf8',
        env: buildIsolatedNonLeafEnv({
          GITHUB_REF: 'refs/tags/v0.1.4',
          GITHUB_REF_NAME: 'v0.1.4',
          GITHUB_REF_TYPE: 'tag',
        }),
      },
    );
    assert.equal(cliOk.status, 0, cliOk.stderr);
    assert.equal(JSON.parse(cliOk.stdout).version, '0.1.4');

    const cliMismatch = spawnSync(
      process.execPath,
      [scriptPath, '--repo-root', syncedRepo, '--require-tag'],
      {
        encoding: 'utf8',
        env: buildIsolatedNonLeafEnv({
          GITHUB_REF: 'refs/tags/v0.1.5',
          GITHUB_REF_NAME: 'v0.1.5',
          GITHUB_REF_TYPE: 'tag',
        }),
      },
    );
    assert.equal(cliMismatch.status, 1);
    assert.match(cliMismatch.stderr, /Release tag version mismatch/);

    // 4. Workflow wiring: desktop-cross-platform.yml runs verify-desktop-version.mjs before npm ci & cargo tauri build
    const wfText = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'desktop-cross-platform.yml'),
      'utf8',
    );
    const gateIdx = wfText.indexOf('node apps/desktop/scripts/verify-desktop-version.mjs --require-tag');
    const npmCiIdx = wfText.indexOf('npm ci --no-audit --no-fund');
    const tauriBuildIdx = wfText.indexOf('cargo tauri build');
    assert.ok(gateIdx > 0, 'desktop-cross-platform.yml must invoke verify-desktop-version.mjs --require-tag on tag builds');
    assert.ok(
      gateIdx < npmCiIdx && npmCiIdx < tauriBuildIdx,
      'version parity gate must fail fast before npm ci and cargo tauri build',
    );
    assert.ok(wfText.includes('GITHUB_REF: ${{ github.ref }}'));
    assert.ok(wfText.includes('GITHUB_REF_NAME: ${{ github.ref_name }}'));
    assert.ok(wfText.includes('GITHUB_REF_TYPE: ${{ github.ref_type }}'));
  });
});

describe('Cross-platform installer lock handling, macOS signing, WebView2/WebKitGTK fallback, and sidecar stdin-EOF exit', () => {
  it('NSIS unlock timeout aborts/prompts retry before touching $INSTDIR and Rust reaps verified Windows node.exe orphans', () => {
    const nsh = fs.readFileSync(path.join(TAURI_ROOT, 'windows', 'installer-hooks.nsh'), 'utf8');
    // Verify symmetric register push/pop ($0..$8) so NSIS stack is never corrupted on normal or Abort exit
    assert.match(
      nsh,
      /!macro _LeafPopShutdownRegs[\s\S]*?Pop \$8[\s\S]*?Pop \$0[\s\S]*?!macroend/,
    );
    assert.match(
      nsh,
      /!macro LeafShutdownBeforeReplace[\s\S]*?Push \$0[\s\S]*?Push \$8/,
    );
    assert.match(
      nsh,
      /\$\{If\} \$1 <= 0\s*\$\{AndIf\} \$0 != 0/,
    );
    assert.match(
      nsh,
      /\$\{If\} \$\{Silent\}[\s\S]*?!insertmacro _LeafPopShutdownRegs[\s\S]*?Abort "Installation aborted because Leaf Agent runtime binaries under \$INSTDIR are still locked \(\$3\)\."/,
    );
    assert.match(
      nsh,
      /\$\{ElseIf\} \$\{Cmd\} 'MessageBox MB_RETRYCANCEL\|MB_ICONEXCLAMATION[\s\S]*?\/SD IDCANCEL IDRETRY'[\s\S]*?StrCpy \$1 \$\{LEAF_FILE_UNLOCK_POLLS\}[\s\S]*?\$\{Else\}[\s\S]*?!insertmacro _LeafPopShutdownRegs[\s\S]*?Abort "Installation aborted because Leaf Agent runtime binaries under \$INSTDIR are still locked \(\$3\)\."/,
    );

    const winRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'platform_windows.rs'), 'utf8');
    assert.match(winRs, /pub\(crate\) fn reap_verified_windows_node_orphan\(/);
    assert.match(winRs, /owner_exe == "leaf-desktop\.exe"/);
    assert.match(winRs, /child_exe != "node\.exe"/);
    assert.match(winRs, /query_process_creation_time\(child_pid\)/);

    const sidecarRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'sidecar.rs'), 'utf8');
    assert.match(sidecarRs, /#\[cfg\(windows\)\]\s*pub\(crate\) async fn cleanup_stale_sidecar_pid\(/);
    assert.match(sidecarRs, /#\[cfg\(any\(unix, windows\)\)\]\s*cleanup_stale_sidecar_pid\(/);

    const localRuntimeRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'local_runtime.rs'), 'utf8');
    assert.match(localRuntimeRs, /#\[cfg\(windows\)\]\s*pub\(crate\) async fn cleanup_stale_local_runtime_pid\(/);
    assert.match(
      localRuntimeRs,
      /#\[cfg\(any\(unix, windows\)\)\]\s*\{\s*let _ = cleanup_stale_local_runtime_pid\(/,
    );
  });

  it('macOS packaging uses V8 JIT entitlements, bottom-up Hardened Runtime signing without --deep clobbering, and outer DMG notarization/stapling', () => {
    const nodeEntitlements = fs.readFileSync(path.join(TAURI_ROOT, 'entitlements.node.plist'), 'utf8');
    for (const key of [
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.disable-library-validation',
    ]) {
      assert.ok(nodeEntitlements.includes(`<key>${key}</key>`), `missing ${key} in entitlements.node.plist`);
    }

    const appEntitlements = fs.readFileSync(path.join(TAURI_ROOT, 'entitlements.app.plist'), 'utf8');
    assert.ok(appEntitlements.includes('<key>com.apple.security.network.client</key>'));
    assert.ok(appEntitlements.includes('<key>com.apple.security.network.server</key>'));

    const tauriConf = JSON.parse(fs.readFileSync(path.join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'));
    assert.equal(tauriConf.bundle?.macOS?.entitlements, 'entitlements.app.plist');

    const lines = macosBundleLines('0.1.4', '{"build":{"beforeBuildCommand":""}}').join('\n');
    assert.ok(lines.includes("cargo tauri build --no-sign --target aarch64-apple-darwin --config '"));
    assert.ok(lines.includes('--bundles app -- --locked'));
    assert.ok(
      lines.includes(
        'codesign --force --options runtime --timestamp --entitlements entitlements.node.plist --sign "$APPLE_SIGNING_IDENTITY" "$APP_BUNDLE/Contents/Resources/resources/runtime/node/bin/node"',
      ),
    );
    assert.ok(
      lines.includes(
        'codesign --force --options runtime --timestamp --entitlements entitlements.app.plist --sign "$APPLE_SIGNING_IDENTITY" "$APP_BUNDLE"',
      ),
    );
    assert.equal(
      lines.includes('--deep --options runtime'),
      false,
      'must not use --deep with Developer ID signing which clobbers child V8 JIT entitlements',
    );
    assert.ok(lines.includes('xcrun notarytool submit "$DMG_PATH"'));
    assert.ok(lines.includes('xcrun stapler staple "$DMG_PATH"'));
    assert.ok(lines.includes('xcrun stapler staple "$APP_BUNDLE"'));

    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'desktop-cross-platform.yml'),
      'utf8',
    );
    assert.ok(workflow.includes("const configJson = readFileSync('.tauri-ci-config.json', 'utf8');"));
    assert.ok(workflow.includes('macosBundleLines(version, configJson)'));
  });

  it('tauri.conf.json embeds WebView2 bootstrapper, enables https: media-src + deb gstreamer/xdg-utils, registers leaf://, and wires Linux WebKitGTK fallback', () => {
    const tauriConf = JSON.parse(fs.readFileSync(path.join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'));

    // Embedded WebView2 bootstrapper + Windows fatal boot dialog & boot-fatal.log
    assert.deepEqual(tauriConf.bundle?.windows?.webviewInstallMode, { type: 'embedBootstrapper' });

    // Video deliverable playback + Linux .deb dependencies & StartupWMClass
    const csp: string = tauriConf.app?.security?.csp ?? '';
    assert.ok(
      csp.includes("media-src 'self' http://127.0.0.1:* http://localhost:* blob: data: http://[::1]:* https:;"),
      `expected media-src to allow https: while preserving loopback/blob prefix, got: ${csp}`,
    );
    assert.equal(tauriConf.bundle?.linux?.deb?.desktopTemplate, 'linux/leaf-desktop.desktop');
    assert.deepEqual(tauriConf.bundle?.linux?.deb?.depends, [
      'xdg-utils',
      'gstreamer1.0-plugins-good',
      'gstreamer1.0-libav',
    ]);
    assert.deepEqual(tauriConf.bundle?.linux?.deb?.recommends, [
      'libayatana-appindicator3-1 | libappindicator3-1',
    ]);

    const desktopEntry = fs.readFileSync(path.join(TAURI_ROOT, 'linux', 'leaf-desktop.desktop'), 'utf8');
    assert.match(desktopEntry, /^StartupWMClass=leaf-desktop$/m);
    assert.match(desktopEntry, /^MimeType=x-scheme-handler\/leaf;$/m);
    assert.match(desktopEntry, /^Exec=\{\{exec\}\} %U$/m);

    const infoPlist = fs.readFileSync(path.join(TAURI_ROOT, 'Info.plist'), 'utf8');
    assert.match(infoPlist, /<key>CFBundleURLSchemes<\/key>[\s\S]*?<string>leaf<\/string>/);

    const nsh = fs.readFileSync(path.join(TAURI_ROOT, 'windows', 'installer-hooks.nsh'), 'utf8');
    assert.match(nsh, /!macro NSIS_HOOK_POSTINSTALL[\s\S]*?Software\\Classes\\leaf\\shell\\open\\command/);
    assert.match(nsh, /!macro NSIS_HOOK_POSTUNINSTALL[\s\S]*?DeleteRegKey SHCTX "Software\\Classes\\leaf"/);

    // Rust host fatal boot & Linux WebKitGTK fallback wiring
    const mainRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'main.rs'), 'utf8');
    assert.match(mainRs, /leaf_desktop_lib::prepare_host_environment\(\);\s*leaf_desktop_lib::run\(\);/);

    const libRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'lib.rs'), 'utf8');
    assert.equal(
      libRs.includes('.expect("failed to build Leaf Agent Tauri v2 desktop host")'),
      false,
      'lib.rs must replace silent .expect panic with boot-fatal.log + MessageBoxW handler',
    );
    assert.match(libRs, /handle_fatal_boot_failure\("tauri_host_build"/);
    assert.match(libRs, /decide_linux_webkit_dmabuf_fallback\(/);
    assert.match(libRs, /WEBKIT_DISABLE_DMABUF_RENDERER/);
    assert.match(libRs, /webview-boot-inflight/);
    assert.match(libRs, /parse_and_validate_leaf_deep_link\(/);
    assert.match(libRs, /dispatch_validated_deep_links_from_args\(app, &args, "single_instance"\)/);
  });

  it('live sidecar process exits within bounded 3s timeout on stdin EOF even when socket close hangs', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-eof-exit-'));
    try {
      const preloadPath = path.join(tmpDir, 'hang-host-close.mjs');
      const hostModUrl = pathToFileURL(path.join(DESKTOP_ROOT, 'src', 'sidecar-host.ts')).href;
      fs.writeFileSync(
        preloadPath,
        [
          `import { DesktopSidecarHost } from ${JSON.stringify(hostModUrl)};`,
          'DesktopSidecarHost.prototype.close = function () {',
          '  // Simulate a hung bridge teardown holding an active handle during host SIGKILL',
          '  setInterval(() => {}, 60_000);',
          '  return new Promise(() => {});',
          '};',
        ].join('\n'),
        'utf8',
      );
      const sockPath = path.join(tmpDir, 's.sock');
      const homeDir = path.join(tmpDir, 'home');
      fs.mkdirSync(homeDir, { recursive: true });
      const entryPath = path.join(DESKTOP_ROOT, 'src', 'ipc-transport.ts');

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          entryPath,
          '--socket',
          sockPath,
          '--auth-stdin',
        ],
        {
          cwd: tmpDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH ?? '',
            HOME: homeDir,
            TMPDIR: tmpDir,
            LEAF_DATA_DIR: path.join(tmpDir, 'data'),
            LEAF_DESKTOP_EXIT_ON_STDIN_EOF: '1',
            LEAF_DESKTOP_SIDECAR_READY_STDOUT: '1',
            LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
            LEAF_SKIP_CLI_AUTH_PROBE: '1',
            LEAF_DESKTOP_DISABLE_WSS: '1',
          },
        },
      );

      try {
        let stdoutBuf = '';
        let stderrBuf = '';
        const readyPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for sidecar.ready; stdout=${stdoutBuf} stderr=${stderrBuf}`));
          }, 10_000);
          child.stdout.on('data', (chunk: Buffer) => {
            stdoutBuf += chunk.toString('utf8');
            if (stdoutBuf.includes('"event":"sidecar.ready"')) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.stderr.on('data', (chunk: Buffer) => {
            stderrBuf += chunk.toString('utf8');
          });
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            reject(
              new Error(`Sidecar exited prematurely before ready: code=${code} signal=${signal} stderr=${stderrBuf}`),
            );
          });
        });

        child.stdin.write('0123456789abcdef0123456789abcdef\n');
        await readyPromise;

        const eofStart = Date.now();
        const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('sidecar hung past 6s after stdin EOF'));
          }, 6_500);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });

        // Closing stdin simulates Tauri host SIGKILL / .app replacement EOF
        child.stdin.end();
        const { code, signal } = await exitPromise;
        const elapsedMs = Date.now() - eofStart;
        assert.equal(code, 0, `expected clean forced exit(0), got code=${code} signal=${signal} stderr=${stderrBuf}`);
        assert.equal(signal, null);
        assert.ok(
          elapsedMs >= 2_500 && elapsedMs < 6_000,
          `expected 3s forceExitTimer to reap hung close within [2.5s, 6.0s), elapsed=${elapsedMs}ms`,
        );
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Cross-platform npm invocation with spaces in package paths', () => {
  it('keeps the package path in cwd and passes npm arguments as an intact argv list on every platform', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf repo with spaces-'));
    const packageDir = path.join(tempRoot, 'First Last', 'console');
    fs.mkdirSync(packageDir, { recursive: true });

    try {
      const calls: Array<{
        command: string;
        args: string[];
        options: { cwd: string; shell: boolean; env?: Record<string, string>; windowsHide?: boolean };
      }> = [];
      const npmProbe = (command: string, args: string[], options: Record<string, unknown>) => {
        calls.push({
          command,
          args: [...args],
          options: options as {
            cwd: string;
            shell: boolean;
            env?: Record<string, string>;
            windowsHide?: boolean;
          },
        });
        return { status: 0 };
      };

      for (const platform of ['linux', 'darwin', 'win32']) {
        runPrepareNpm(
          packageDir,
          ['ci'],
          { LEAF_REQUIRE_CTX_BUNDLE: '1' },
          {
            platform,
            env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
            spawnSyncImpl: npmProbe,
          },
        );
        runStageNpm(['run', 'build'], packageDir, {
          platform,
          env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
          spawnSyncImpl: npmProbe,
        });
      }

      assert.equal(calls.length, 6);
      for (const [index, call] of calls.entries()) {
        assert.equal(call.options.cwd, packageDir, `call ${index} must use the space-containing package cwd`);
        assert.equal(call.options.shell, false, `call ${index} must avoid shell:true/DEP0190`);
        assert.equal(call.args.includes('--prefix'), false, `call ${index} must not pass --prefix`);
        assert.equal(call.args.some((arg) => arg === packageDir), false, `call ${index} must not pass cwd as an argv item`);

        if (index % 2 === 0) {
          assert.equal(call.options.env?.LEAF_REQUIRE_CTX_BUNDLE, '1');
        }

        const platform = index < 2 ? 'linux' : index < 4 ? 'darwin' : 'win32';
        if (platform === 'win32') {
          assert.equal(call.command, 'C:\\Windows\\System32\\cmd.exe');
          assert.deepEqual(call.args.slice(0, 3), ['/d', '/s', '/c']);
          assert.equal(call.args[3], index === 4 ? 'npm.cmd ci' : 'npm.cmd run build');
          assert.equal(call.options.windowsHide, true);
        } else {
          assert.equal(call.command, 'npm');
          assert.deepEqual(call.args, index % 2 === 0 ? ['ci'] : ['run', 'build']);
          assert.equal(call.options.windowsHide, undefined);
        }
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
