import { makeTempDirSync, writeCrossPlatformClaudeStub, writeExecutable } from './helpers/tmp.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { ensureShortPrivateSocketDir } from '../../../packages/platform/src/index.ts';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildExecutionPlan,
  packWorkspaceArchive,
  parseCliArgs,
} from '../../../scripts/ci-desktop-remote.mjs';
import { bundleDesktopSidecar } from '../scripts/bundle-sidecar.mjs';
import {
  pruneStagedRuntime,
  stageLocalRuntime,
  verifyStagedRuntimeDependencies,
} from '../scripts/stage-local-runtime.mjs';
import {
  DesktopIpcClient,
  REDACTION_MARK,
  redactOutboundPayload,
  resolveDesktopIpcEndpoint,
} from '../src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const SRC_TAURI_DIR = path.join(DESKTOP_ROOT, 'src-tauri');

describe('Desktop standalone runtime: pure-local leaf up bundle, Rust launcher invariants & truthful sidecar gateway probe', () => {
  it('redacts token fields without altering the node identifier or artifact digest', () => {
    const nodeId = 'node-1';
    const sha256 = 'a'.repeat(64);
    const { value, redactions } = redactOutboundPayload({
      nodeId,
      sha256,
      token: 'tid_' + 'a'.repeat(24),
      nested: { authToken: 'example' },
    });
    assert.equal(redactions, 2);
    assert.deepEqual(value, { nodeId, sha256, token: REDACTION_MARK, nested: { authToken: REDACTION_MARK } });
  });

  it('declares resources/runtime/ bundle, loopback remote capability & pre-build staging script', () => {
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'tauri.conf.json'), 'utf8'),
    ) as {
      bundle: { resources: string[] };
    };
    assert.ok(tauriConf.bundle.resources.includes('resources/sidecar/*'));
    assert.ok(tauriConf.bundle.resources.includes('resources/runtime/'));
    assert.equal(
      fs.existsSync(path.join(SRC_TAURI_DIR, 'resources', 'runtime', '.gitkeep')),
      true,
      'resources/runtime/.gitkeep must exist for cargo check before staging',
    );
    assert.equal(
      fs.existsSync(path.join(SRC_TAURI_DIR, 'resources', 'runtime', '.gitignore')),
      true,
    );

    const cap = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'capabilities', 'default.json'), 'utf8'),
    ) as {
      remote?: { urls?: string[] };
      permissions: string[];
    };
    assert.ok(cap.remote?.urls?.includes('http://127.0.0.1:*/*'));
    assert.ok(cap.remote?.urls?.includes('http://localhost:*/*'));
    assert.equal(
      cap.remote?.urls?.some((u) => u.includes('[::1]')),
      false,
      'IPv6 [::1] breaks Tauri v2 URLPattern tokenizer in tauri::generate_context!()',
    );
    for (const forbidden of ['shell:allow-execute', 'fs:allow-write', 'http:default']) {
      assert.equal(cap.permissions.includes(forbidden), false);
    }

    const prepareScriptPath = path.join(DESKTOP_ROOT, 'scripts', 'prepare-tauri-build.mjs');
    assert.equal(fs.existsSync(prepareScriptPath), true, 'prepare-tauri-build.mjs must exist');
    execFileSync(process.execPath, ['--check', prepareScriptPath], { encoding: 'utf8' });
  });

  it('preserves resources/runtime/node_modules in remote CI workspace archive and always schedules stage:runtime unless --skip-runtime', async () => {
    const planWithSkipUiDist = buildExecutionPlan(parseCliArgs(['--dry-run', '--skip-ui', '--skip-dist']));
    const stage1WithSkips = planWithSkipUiDist.stages.find((s) => s.id === 'stage-1-ui-and-dist');
    assert.ok(
      stage1WithSkips?.commands?.some(
        (c) => c.bin === 'npm' && c.args.join(' ') === '--prefix apps/desktop run stage:runtime',
      ),
      'Stage 1 must still run stage:runtime when --skip-ui and --skip-dist are passed',
    );

    const planWithSkipRuntime = buildExecutionPlan(parseCliArgs(['--dry-run', '--skip-runtime']));
    const stage1SkipRuntime = planWithSkipRuntime.stages.find((s) => s.id === 'stage-1-ui-and-dist');
    assert.equal(
      stage1SkipRuntime?.commands?.some((c) => c.args.includes('stage:runtime')),
      false,
      'Stage 1 should omit stage:runtime only when explicit --skip-runtime is passed',
    );

    const tmpFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-standalone-tar-fixture-'));
    const archivePath = path.join(tmpFixture, 'workspace.tar.gz');
    const wsDir = path.join(tmpFixture, 'ws');
    try {
      const writeFile = (rel: string, content = '{}') => {
        const full = path.join(wsDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      };
      writeFile('package.json', '{"name":"fixture"}');
      writeFile('node_modules/root-only/package.json');
      writeFile('apps/desktop/node_modules/app-only/package.json');
      writeFile('packages/cli/node_modules/pkg-only/package.json');
      writeFile('apps/desktop/src-tauri/resources/runtime/node_modules/@botiverse/oar/package.json');
      writeFile('apps/desktop/src-tauri/resources/runtime/node_modules/@earendil-works/pi-ai/package.json');

      writeFile('.gitignore', 'tmp-verify-shots/\n.worker-cache/\nother-cache/\nnode_modules/\n');
      writeFile('tmp-verify-shots/screenshot.png');
      writeFile('.worker-cache/blob');
      writeFile('other-cache/ignored');
      writeFile('apps/desktop/src-tauri/resources/runtime/node/bin/node');
      writeFile('apps/desktop/boot/index.html');
      writeFile('apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs', 'import "./chunk-alpha-1111.mjs";\n');
      writeFile('apps/desktop/src-tauri/resources/sidecar/chunk-alpha-1111.mjs', 'export const alpha = 1;\n');
      writeFile('apps/desktop/src-tauri/resources/sidecar/chunk-beta-2222.mjs', 'export const beta = 2;\n');
      execFileSync('git', ['init', '-q'], { cwd: wsDir });
      execFileSync('git', ['add', 'package.json', '.gitignore'], { cwd: wsDir });
      await packWorkspaceArchive(archivePath, wsDir);
      const listing = execFileSync('tar', ['-tzf', path.basename(archivePath)], { cwd: tmpFixture, encoding: 'utf8' })
        .split('\n')
        .map((l) => l.replace(/^\.\//, ''));

      assert.ok(
        listing.includes('apps/desktop/src-tauri/resources/runtime/node_modules/@botiverse/oar/package.json'),
        'workspace.tar.gz must preserve staged @botiverse/oar',
      );
      assert.ok(
        listing.includes('apps/desktop/src-tauri/resources/runtime/node_modules/@earendil-works/pi-ai/package.json'),
        'workspace.tar.gz must preserve staged @earendil-works/pi-ai',
      );
      assert.ok(listing.includes('package.json'));
      assert.ok(listing.includes('apps/desktop/boot/index.html'));
      assert.ok(listing.includes('apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs'));
      assert.ok(
        listing.includes('apps/desktop/src-tauri/resources/sidecar/chunk-alpha-1111.mjs'),
        'workspace.tar.gz must include all sidecar splitting chunks alongside ipc-transport.mjs',
      );
      assert.ok(
        listing.includes('apps/desktop/src-tauri/resources/sidecar/chunk-beta-2222.mjs'),
        'workspace.tar.gz must include all sidecar splitting chunks alongside ipc-transport.mjs',
      );
      assert.ok(!listing.some((l) => /tmp-verify-shots|worker-cache|other-cache|runtime\/node\//.test(l)));
      assert.equal(listing.some((l) => l.startsWith('node_modules/')), false);
      assert.equal(listing.some((l) => l.startsWith('apps/desktop/node_modules/')), false);
      assert.equal(listing.some((l) => l.startsWith('packages/cli/node_modules/')), false);
    } finally {
      fs.rmSync(tmpFixture, { recursive: true, force: true });
    }
  });

  it('stages a standalone runtime, recovers from transient Unix IPC contention, and serves Console and /healthz', { timeout: 180_000 }, async (t) => {
    const tmpRoot = makeTempDirSync('leaf-standalone-runtime-');
    const stagedRuntimeDir = path.join(tmpRoot, 'runtime');
    const dataDir = path.join(tmpRoot, 'data');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    let child: ReturnType<typeof spawn> | null = null;
    let ipcClient: DesktopIpcClient | null = null;

    try {
      const staged = stageLocalRuntime(stagedRuntimeDir);
      assert.ok(staged.packageCount >= 4, `Expected >=4 staged packages, got ${staged.packageCount}`);
      assert.ok(staged.prunedFiles > 1_000, `Expected runtime pruning to strip >1000 non-runtime files, got ${staged.prunedFiles}`);
      assert.ok(staged.prunedBytes > 20 * 1024 * 1024, `Expected runtime pruning to save >20 MB, got ${staged.prunedBytes}`);
      assert.equal(fs.existsSync(path.join(stagedRuntimeDir, 'node_modules', '@types')), false);
      assert.equal(fs.existsSync(path.join(stagedRuntimeDir, 'packages', 'cli', 'src')), false);
      assert.equal(
        fs.existsSync(path.join(stagedRuntimeDir, 'node_modules', '@botiverse', 'oar', 'package.json')),
        true,
        'Isolated runtime must ship @botiverse/oar in node_modules',
      );
      assert.equal(
        fs.existsSync(path.join(stagedRuntimeDir, 'node_modules', '@earendil-works', 'pi-ai', 'package.json')),
        true,
        'Isolated runtime must ship @earendil-works/pi-ai in node_modules',
      );

      // Verify both @earendil-works/pi-ai (via staged resolvePiAiEntrypoint) AND @botiverse/oar
      // (via staged tryLoadExternalOar) load strictly from the isolated /tmp runtime copy.
      const realIsoRuntime = fs.realpathSync(stagedRuntimeDir);
      const expectedNmPrefix = `${path.join(realIsoRuntime, 'node_modules')}${path.sep}`;
      const depEntries = verifyStagedRuntimeDependencies(stagedRuntimeDir);
      assert.ok(depEntries['@botiverse/oar'].startsWith(expectedNmPrefix));
      assert.ok(depEntries['@earendil-works/pi-ai'].startsWith(expectedNmPrefix));

      const piLoaderMod = (await import(
        pathToFileURL(path.join(realIsoRuntime, 'packages', 'runner', 'dist', 'pi-core', 'pi-ai-loader.js')).href
      )) as { resolvePiAiEntrypoint: (env?: NodeJS.ProcessEnv, cwd?: string) => string | null };
      const piAiResolved = piLoaderMod.resolvePiAiEntrypoint({}, realIsoRuntime);
      assert.ok(
        piAiResolved !== null && fs.realpathSync(piAiResolved).startsWith(expectedNmPrefix),
        `Expected staged resolvePiAiEntrypoint to resolve inside isolated /tmp runtime, got ${String(piAiResolved)}`,
      );

      const oarBridgeMod = (await import(
        pathToFileURL(path.join(realIsoRuntime, 'packages', 'harness', 'dist', 'oar', 'external-bridge.js')).href
      )) as { tryLoadExternalOar: () => Promise<Record<string, unknown> | null> };
      const oarMod = await oarBridgeMod.tryLoadExternalOar();
      assert.ok(
        oarMod && typeof oarMod === 'object',
        'Expected staged tryLoadExternalOar() to load @botiverse/oar from isolated /tmp runtime',
      );

      // Verify staged @leaf/harness static OAR envelope launcher shims resolve inside isolated /tmp runtime
      const envelopeLauncherMod = (await import(
        pathToFileURL(path.join(realIsoRuntime, 'packages', 'harness', 'dist', 'oar', 'envelope-launcher.js')).href
      )) as { resolveStaticLauncherShimPath: (platform?: NodeJS.Platform) => string };
      assert.equal(
        fs.realpathSync(envelopeLauncherMod.resolveStaticLauncherShimPath('linux')),
        path.join(realIsoRuntime, 'packages', 'harness', 'bin', 'leaf-oar-launcher'),
      );
      assert.equal(
        fs.realpathSync(envelopeLauncherMod.resolveStaticLauncherShimPath('win32')),
        path.join(realIsoRuntime, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd'),
      );

      // A tool shell may retain PATH but discard every Leaf and Codex marker.
      const unbound = spawnSync(process.execPath, [path.join(stagedRuntimeDir, 'bin', 'ctx.mjs'), 'status'], {
        cwd: homeDir,
        env: { HOME: homeDir, USERPROFILE: homeDir, PATH: path.dirname(process.execPath) },
        encoding: 'utf8',
      });
      assert.equal(unbound.status, 1, unbound.stderr);
      assert.match(unbound.stderr, /Missing Leaf instance routing/);

      const leafEntry = path.join(stagedRuntimeDir, 'bin', 'desktop-runtime.mjs');
      const ipcEntry = path.join(tmpRoot, 'sidecar', 'ipc-transport.mjs');
      await bundleDesktopSidecar(ipcEntry);
      const endpoint = resolveDesktopIpcEndpoint({ explicit: path.join(tmpRoot, 'standalone.sock'), homeDir, role: 'sidecar' });
      const sock = endpoint.address;
      const authToken = randomBytes(32).toString('hex');
      const consoleDist = path.join(stagedRuntimeDir, 'apps', 'console', 'dist');
      const stderrLines: string[] = [];

      writeCrossPlatformClaudeStub(homeDir);

      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      childEnv.LEAF_STATE_DB = path.join(dataDir, 'state.db');
      childEnv.LEAF_TRACES_DIR = path.join(dataDir, 'traces');
      childEnv.LEAF_KERNEL_SOCK = path.join(dataDir, 'kernel.sock');
      childEnv.LEAF_KERNEL_SOCKET = childEnv.LEAF_KERNEL_SOCK;
      delete childEnv.LEAF_CTX_PROXY_SOCK;
      delete childEnv.LEAF_GATEWAY_PORT;
      delete childEnv.LEAF_GATEWAY_HOST;
      delete childEnv.LEAF_GATEWAY_URL;
      delete childEnv.LEAF_AUTH_PASSPHRASE;
      delete childEnv.LEAF_EDITOR_TOKEN;
      delete childEnv.LEAF_REQUIRE_AUTH;

      const profileBin = path.join(tmpRoot, 'profile-bin');
      if (process.platform !== 'win32') {
        // The packaged worker can only learn this location from the inline shell probe.
        writeExecutable(path.join(profileBin, 'codex'));
        fs.writeFileSync(path.join(homeDir, '.bash_profile'), 'export PATH="$HOME/../profile-bin:$PATH"\n');
        childEnv.SHELL = '/bin/bash';
        childEnv.LEAF_NODE_BIN = process.execPath;
        childEnv.LEAF_NODE_SOURCE = 'bundled';
        childEnv.PATH = [process.env.PATH, process.env.PATH].join(':');
        delete childEnv.LEAF_ENV_HYDRATED;
        delete childEnv.LEAF_SKIP_SHELL_ENV_HYDRATE;
        delete childEnv.LEAF_SKIP_SHELL_ENV_HYDRATION;
      }

      // Release the live endpoint only after the Worker's liveness probe connected.
      // Starting this clock at spawn would also measure the unrelated CLI cold start.
      let releasedAt = 0;
      let ipcReadyAt = 0;
      if (process.platform !== 'win32') {
        // This peer binds directly, before the worker can create the shortened socket directory.
        if (endpoint.shortenedFrom) ensureShortPrivateSocketDir(path.dirname(sock));
        const peer = net.createServer(socket => {
          socket.once('end', () => {
            peer.close();
            releasedAt = performance.now();
          });
          socket.resume();
        });
        peer.listen(sock);
        await once(peer, 'listening');
        t.after(() => { if (peer.listening) peer.close(); });
      }
      child = spawn(
        process.execPath,
        [leafEntry, 'up', '--mode', 'local', '--process-model', 'inline', '--host', '127.0.0.1', '--port', '0', '--json'],
        {
          cwd: stagedRuntimeDir,
          env: {
            ...childEnv,
            HOME: homeDir,
            USERPROFILE: homeDir,
            LEAF_MODE: 'local',
            LEAF_RUNTIME_ROOT: stagedRuntimeDir,
            LEAF_DESKTOP_IPC_ENTRY: ipcEntry,
            LEAF_DESKTOP_SIDECAR_SOCK: sock,
            LEAF_DESKTOP_SIDECAR_READY_STDOUT: '1',
            LEAF_SHUTDOWN_ON_STDIN_EOF: '1',
            LEAF_DESKTOP_DISABLE_WSS: '1',
            LEAF_DATA_DIR: dataDir,
            LEAF_CONSOLE_DIST_DIR: consoleDist,
            LEAF_RUNNER_AUTO_DISPATCH: '0',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );

      child.stdin!.write(authToken + '\n');
      child.stderr?.on('data', (chunk) => stderrLines.push(chunk.toString('utf8')));

      const readyUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for runtime (Gateway=${!!url}, IPC=${!!ipcReadyAt}); stderr=${stderrLines.join('')}`));
        }, 15_000);
        timer.unref?.();

        let url: string | undefined;
        const rl = readline.createInterface({ input: child!.stdout! });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;
          try {
            const parsed = JSON.parse(trimmed) as { event?: string; gateway?: { url?: string } };
            if (parsed.event === 'sidecar.ready') ipcReadyAt = performance.now();
            if (parsed.event === 'leaf.ready' && typeof parsed.gateway?.url === 'string') {
              url = parsed.gateway.url.replace(/\/+$/, '');
            }
            if (url && ipcReadyAt) {
              clearTimeout(timer);
              rl.close();
              resolve(url);
            }
          } catch {
            // ignore non-JSON lines
          }
        });
        child!.once('exit', (code, signal) => {
          clearTimeout(timer);
          rl.close();
          reject(new Error(`Staged leaf up exited early (code=${code}, signal=${signal}): ${stderrLines.join('')}`));
        });
      });

      assert.match(readyUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      if (process.platform !== 'win32') {
        const recoveryMs = ipcReadyAt - releasedAt;
        t.diagnostic(`IPC ready ${Math.round(recoveryMs)}ms after peer release`);
        assert.ok(releasedAt > 0 && recoveryMs >= 0 && recoveryMs < 500);
        assert.doesNotMatch(stderrLines.join(''), /Fatal startup error|Desktop IPC worker exited/);
      }

      // 1. Verify /healthz returns JSON { ok: true }
      const healthRes = await fetch(`${readyUrl}/healthz`, { headers: { accept: 'application/json' } });
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { ok?: boolean };
      assert.equal(healthBody.ok, true);

      // 2. Verify root "/" serves real apps/console/dist/index.html (not fallback stub)
      const htmlRes = await fetch(`${readyUrl}/`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('<!doctype html>') || htmlText.includes('<!DOCTYPE html>'));
      assert.ok(htmlText.includes('/assets/'), 'Expected bundled apps/console Vite assets in served index.html');

      // 2b. Verify bundled offline Chart.js asset is served from staged packages/gateway/assets/
      const expectedChartBytes = fs.readFileSync(
        path.join(REPO_ROOT, 'packages', 'gateway', 'assets', 'chart.umd.js'),
      );
      const chartHeadRes = await fetch(`${readyUrl}/artifact-libs/chart.umd.js`, { method: 'HEAD' });
      assert.equal(chartHeadRes.status, 200);
      const chartGetRes = await fetch(`${readyUrl}/artifact-libs/chart.umd.js`);
      assert.equal(chartGetRes.status, 200);
      const servedChartBytes = Buffer.from(await chartGetRes.arrayBuffer());
      assert.ok(servedChartBytes.length > 0, 'Served /artifact-libs/chart.umd.js must be non-empty');
      assert.equal(
        Buffer.compare(servedChartBytes, expectedChartBytes),
        0,
        'Served /artifact-libs/chart.umd.js must match packages/gateway/assets/chart.umd.js byte-for-byte',
      );

      // The staged IPC worker must authenticate in the Gateway process itself.
      ipcClient = new DesktopIpcClient({ socketPath: sock, authToken, requestTimeoutMs: 5_000 });
      await ipcClient.connect();
      const ping = (await ipcClient.call('sidecar.ping')) as { pid: number };
      assert.equal(ping.pid, child.pid);
      const setRes = (await ipcClient.call('sidecar.set_gateway_url', { url: readyUrl })) as {
        ok: boolean;
        gatewayUrl: string;
      };
      assert.equal(setRes.ok, true);
      assert.equal(setRes.gatewayUrl, readyUrl);
      // Retry on a new loopback ephemeral port with generation=2 must update & echo generation,
      // while stale generation=1 must be rejected without clobbering gatewayUrl
      const retryUrl = 'http://127.0.0.1:49999';
      const retrySetRes = (await ipcClient.call('sidecar.set_gateway_url', { url: retryUrl, generation: 2 })) as {
        ok: boolean;
        gatewayUrl: string;
        generation?: number;
      };
      assert.equal(retrySetRes.ok, true);
      assert.equal(retrySetRes.gatewayUrl, retryUrl);
      assert.equal(retrySetRes.generation, 2);
      const staleSetRes = (await ipcClient.call('sidecar.set_gateway_url', { url: 'http://127.0.0.1:41111', generation: 1 })) as {
        ok: boolean;
        stale?: boolean;
        gatewayUrl: string;
        generation?: number;
      };
      assert.equal(staleSetRes.ok, false);
      assert.equal(staleSetRes.stale, true);
      assert.equal(staleSetRes.gatewayUrl, retryUrl);
      assert.equal(staleSetRes.generation, 2);
      // Restore live readyUrl with generation=3 for connectivity probe
      const restoredRes = (await ipcClient.call('sidecar.set_gateway_url', { url: readyUrl, generation: 3 })) as {
        ok: boolean;
        gatewayUrl: string;
        generation?: number;
      };
      assert.equal(restoredRes.ok, true);
      assert.equal(restoredRes.generation, 3);

      const bridge = ipcClient.createHostBridge('tauri');
      if (process.platform !== 'win32') {
        const scan = await bridge.scanLocalTools({ quick: true });
        assert.ok(scan.codingClis.some(c => path.resolve(c.binaryPath) === path.join(profileBin, 'codex')));
      }
      assert.equal((await bridge.getNodeStatus()).paused, false);
      assert.equal((await bridge.pauseNode({ paused: true })).paused, true);
      await ipcClient.close();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Desktop runtime did not exit on EOF')), 12_000);
        child!.once('exit', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(stderrLines.join('')));
        });
        child!.stdin!.end();
      });
      if (process.platform !== 'win32') assert.equal(fs.existsSync(sock), false);
    } finally {
      if (ipcClient) await ipcClient.close().catch(() => {});
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try {
              child?.kill('SIGKILL');
            } catch {
              // already exited
            }
            resolve();
          }, 3_000);
          t.unref?.();
          child!.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('pruneStagedRuntime strips sourcemaps, @types, declarations, docs, and non-runtime .ts while preserving LICENSE/NOTICE and runtime-referenced .ts', () => {
    const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-standalone-prune-'));
    try {
      const write = (rel: string, content = 'x'.repeat(128)) => {
        const full = path.join(tmpRuntime, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      };

      // Non-node_modules sourcemaps + runtime JS
      write('packages/cli/dist/leaf.js', 'export const ok = 1;');
      write('packages/cli/dist/leaf.js.map', '{"version":3}');
      write('apps/console/dist/index.html', '<html></html>');
      write('apps/console/dist/assets/app.js.map', '{"version":3}');

      // @types package
      write('node_modules/@types/node/index.d.ts', 'declare module "fs" {}');
      write('node_modules/@types/node/package.json', '{"name":"@types/node"}');

      // Typical SDK package with src/*.ts referenced ONLY under compile-time conditions (types / @zod/source)
      write(
        'node_modules/fake-sdk/package.json',
        JSON.stringify({
          name: 'fake-sdk',
          main: './dist/index.js',
          exports: {
            '.': {
              '@fake/source': './src/index.ts',
              types: './dist/index.d.ts',
              import: './dist/index.mjs',
            },
          },
          imports: {
            '#state': {
              types: './src/state.cts',
              default: './dist/state.js',
            },
          },
        }),
      );
      write('node_modules/fake-sdk/dist/index.js', 'module.exports = 1;');
      write('node_modules/fake-sdk/dist/index.mjs', 'export default 1;');
      write('node_modules/fake-sdk/dist/index.mjs.map', '{"version":3}');
      write('node_modules/fake-sdk/dist/index.d.ts', 'export default 1;');
      write('node_modules/fake-sdk/dist/index.d.mts', 'export default 1;');
      write('node_modules/fake-sdk/dist/index.d.cts', 'export default 1;');
      write('node_modules/fake-sdk/tsconfig.tsbuildinfo', '{}');
      write('node_modules/fake-sdk/src/index.ts', 'export const x: number = 1;');
      write('node_modules/fake-sdk/src/state.cts', 'export const s: number = 1;');
      write('node_modules/fake-sdk/README.md', '# Fake SDK');
      write('node_modules/fake-sdk/CHANGELOG.md', '## 1.0.0');
      write('node_modules/fake-sdk/HISTORY.txt', 'v1');
      write('node_modules/fake-sdk/CONTRIBUTING', 'PRs welcome');
      write('node_modules/fake-sdk/docs/guide.md', '# Guide');
      write('node_modules/fake-sdk/LICENSE', 'MIT');
      write('node_modules/fake-sdk/LICENSE.md', 'MIT License');
      write('node_modules/fake-sdk/NOTICE', 'Notice');

      // Package whose runtime export genuinely points to a .ts file (must be preserved)
      write(
        'node_modules/ts-runtime-pkg/package.json',
        JSON.stringify({
          name: 'ts-runtime-pkg',
          exports: {
            '.': { import: './entry.ts' },
            './sub/*': './sub/*.mts',
          },
        }),
      );
      write('node_modules/ts-runtime-pkg/entry.ts', 'export const alive = true;');
      write('node_modules/ts-runtime-pkg/sub/helper.mts', 'export const h = 1;');
      write('node_modules/ts-runtime-pkg/unused.ts', 'export const dead = true;');

      const stats = pruneStagedRuntime(tmpRuntime);
      assert.ok(stats.prunedFiles >= 14, `Expected >=14 pruned files, got ${stats.prunedFiles}`);
      assert.ok(stats.prunedBytes > 0);

      // Deleted
      for (const gone of [
        'packages/cli/dist/leaf.js.map',
        'apps/console/dist/assets/app.js.map',
        'node_modules/@types',
        'node_modules/fake-sdk/dist/index.mjs.map',
        'node_modules/fake-sdk/dist/index.d.ts',
        'node_modules/fake-sdk/dist/index.d.mts',
        'node_modules/fake-sdk/dist/index.d.cts',
        'node_modules/fake-sdk/tsconfig.tsbuildinfo',
        'node_modules/fake-sdk/src',
        'node_modules/fake-sdk/README.md',
        'node_modules/fake-sdk/CHANGELOG.md',
        'node_modules/fake-sdk/HISTORY.txt',
        'node_modules/fake-sdk/CONTRIBUTING',
        'node_modules/fake-sdk/docs',
        'node_modules/ts-runtime-pkg/unused.ts',
      ]) {
        assert.equal(fs.existsSync(path.join(tmpRuntime, gone)), false, `Expected pruned path to be removed: ${gone}`);
      }

      // Preserved
      for (const kept of [
        'packages/cli/dist/leaf.js',
        'apps/console/dist/index.html',
        'node_modules/fake-sdk/dist/index.js',
        'node_modules/fake-sdk/dist/index.mjs',
        'node_modules/fake-sdk/LICENSE',
        'node_modules/fake-sdk/LICENSE.md',
        'node_modules/fake-sdk/NOTICE',
        'node_modules/ts-runtime-pkg/entry.ts',
        'node_modules/ts-runtime-pkg/sub/helper.mts',
      ]) {
        assert.equal(fs.existsSync(path.join(tmpRuntime, kept)), true, `Expected runtime/compliance path to be preserved: ${kept}`);
      }
    } finally {
      fs.rmSync(tmpRuntime, { recursive: true, force: true });
    }
  });

  it('bundleDesktopSidecar resolves @leaf/source exports directly without prebuilt workspace dist files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-source-cond-'));
    try {
      const pkgDir = path.join(tmpDir, 'node_modules', '@leaf', 'synthetic-source-only');
      fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({
          name: '@leaf/synthetic-source-only',
          type: 'module',
          exports: {
            '.': {
              '@leaf/source': './src/index.ts',
              default: './dist/never-built.js',
            },
          },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(pkgDir, 'src', 'index.ts'),
        'export const SIDECAR_SOURCE_CONDITION_SENTINEL = "leaf-source-resolved";\n',
        'utf8',
      );
      const entryTs = path.join(tmpDir, 'entry.ts');
      fs.writeFileSync(
        entryTs,
        'import { SIDECAR_SOURCE_CONDITION_SENTINEL } from "@leaf/synthetic-source-only";\nexport const out = SIDECAR_SOURCE_CONDITION_SENTINEL;\n',
        'utf8',
      );
      const outFile = path.join(tmpDir, 'out', 'ipc-transport.mjs');
      const res = await bundleDesktopSidecar(outFile, { entryPoint: entryTs, cleanAll: false });
      assert.ok(res.bytes > 0);
      const bundledCode = fs.readFileSync(outFile, 'utf8');
      assert.match(bundledCode, /leaf-source-resolved/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
