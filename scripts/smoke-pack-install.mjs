#!/usr/bin/env node
// Cross-platform clean-install tarball smoke test (macOS / Windows / Linux):
// 1. `npm pack` into a clean temp dir (optionally skipping `prepack` when dist already exists via --ignore-scripts).
// 2. Installs tarball in an isolated temp dir with zero extra deps.
// 3. Verifies `leaf --help` and `ctx --help` via installed `.bin` wrappers (including `.cmd` on Windows).
// 4. Starts `leaf up --mode local --port 0 --data-dir <tmp> --json`, probes `/healthz` (200) and `/` HTML,
//    then sends graceful shutdown (stdin JSON + POSIX SIGTERM) and verifies exit code 0 within 5s.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';

function runChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: IS_WIN && cmd.endsWith('.cmd'),
    ...opts,
  });
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${res.stdout ?? ''}\nSTDERR:\n${res.stderr ?? ''}`,
    );
  }
  return res;
}

const skipPrepack = process.argv.includes('--ignore-scripts');
const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pack-'));
const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-install-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-smoke-data-'));

try {
  const packArgs = ['pack', '--pack-destination', packDir];
  if (skipPrepack) packArgs.push('--ignore-scripts');
  const packRes = runChecked(NPM_BIN, packArgs, { cwd: REPO_ROOT });
  const tarballName = packRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.endsWith('.tgz'))
    .at(-1);
  if (!tarballName) {
    throw new Error(`npm pack did not report a .tgz filename:\n${packRes.stdout}`);
  }
  const tarballPath = path.join(packDir, tarballName);

  runChecked(NPM_BIN, ['init', '-y'], { cwd: installDir });
  runChecked(NPM_BIN, ['install', '--omit=optional', '--ignore-scripts', tarballPath], {
    cwd: installDir,
  });

  const installedPkgRoot = path.join(installDir, 'node_modules', 'leaf-agent');
  for (const docEntry of [
    'README.md',
    'docs/README.en.md',
    'docs/THIRD_PARTY_NOTICES.md',
    'docs/distribution.md',
    'docs/self-hosting.md',
    'docs/install-skill.md',
    'docs/install-skill.en.md',
    'docs/welcome.md',
    'docs/quickstart.zh.md',
    'docs/quickstart.en.md',
    'docs/multi-node.zh.md',
    'docs/multi-node.en.md',
    'docs/console-api-contract.md',
  ]) {
    if (!fs.existsSync(path.join(installedPkgRoot, docEntry))) {
      throw new Error(`Installed tarball is missing packaged documentation file: ${docEntry}`);
    }
  }
  if (process.argv.includes('--require-full-build')) {
    for (const entry of ['apps/console/dist/index.html', 'packages/cli/dist/ctx-bundle/index.js']) {
      if (!fs.existsSync(path.join(installedPkgRoot, entry))) {
        throw new Error(`Installed tarball is missing ${entry}`);
      }
    }
  }
  const leafMjs = path.join(installedPkgRoot, 'packages/cli/bin', 'leaf.mjs');
  const leafAgentMjs = path.join(installedPkgRoot, 'packages/cli/bin', 'leaf-agent.mjs');
  const ctxMjs = path.join(installedPkgRoot, 'packages/cli/bin', 'ctx.mjs');
  if (!fs.existsSync(leafMjs) || !fs.existsSync(leafAgentMjs) || !fs.existsSync(ctxMjs)) {
    throw new Error(`Missing installed bin/*.mjs in ${installedPkgRoot}`);
  }

  // Verify `.bin/leaf`, `.bin/leaf-agent`, and `.bin/ctx` wrappers (`.cmd` on Windows)
  const binLeaf = path.join(installDir, 'node_modules', '.bin', IS_WIN ? 'leaf.cmd' : 'leaf');
  const binLeafAgent = path.join(installDir, 'node_modules', '.bin', IS_WIN ? 'leaf-agent.cmd' : 'leaf-agent');
  const binCtx = path.join(installDir, 'node_modules', '.bin', IS_WIN ? 'ctx.cmd' : 'ctx');
  const helpLeaf = runChecked(binLeaf, ['--help'], { cwd: installDir });
  if (!/Leaf Agent/i.test(helpLeaf.stdout)) {
    throw new Error(`Unexpected leaf --help output:\n${helpLeaf.stdout}`);
  }
  const helpLeafAgent = runChecked(binLeafAgent, ['--help'], { cwd: installDir });
  if (!/Leaf Agent/i.test(helpLeafAgent.stdout)) {
    throw new Error(`Unexpected leaf-agent --help output:\n${helpLeafAgent.stdout}`);
  }
  const helpCtx = runChecked(binCtx, ['--help'], { cwd: installDir });
  if (!/ctx - Leaf Agent CLI/i.test(helpCtx.stdout)) {
    throw new Error(`Unexpected ctx --help output:\n${helpCtx.stdout}`);
  }

  // Boot `leaf up --mode local --port 0 --data-dir <tmp> --json` from installed tarball
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (/^(LEAF_|FEISHU_)/.test(k)) delete cleanEnv[k];
  }

  // Verify installed bundles externalize WASM image codecs and run screen-image worker without ENOENT
  const installedCtxBundleDir = path.join(installedPkgRoot, 'packages', 'cli', 'dist', 'ctx-bundle');
  const installedSharedChunksDir = path.join(installedPkgRoot, 'packages', 'cli', 'dist', '_chunks');
  for (const chunkDir of [path.join(installedCtxBundleDir, 'chunks'), installedSharedChunksDir]) {
    if (!fs.existsSync(chunkDir)) continue;
    const leakedWasmWrappers = fs
      .readdirSync(chunkDir)
      .filter((name) => /^(?:photon_rs|webp_enc)-.*\.js$/.test(name));
    if (leakedWasmWrappers.length > 0) {
      throw new Error(
        `Bundled non-externalized WASM wrapper chunk(s) in ${path.relative(installedPkgRoot, chunkDir)} that fail with ENOENT at runtime: ${leakedWasmWrappers.join(', ')}`,
      );
    }
  }
  const screenImageWorkerEntry = path.join(installedPkgRoot, 'packages', 'platform', 'dist', 'screen-image-worker.js');
  const candidateFiles = [
    ...(fs.existsSync(screenImageWorkerEntry) ? [screenImageWorkerEntry] : []),
    ...(fs.existsSync(installedSharedChunksDir)
      ? fs
          .readdirSync(installedSharedChunksDir)
          .filter((n) => n.endsWith('.js'))
          .map((n) => path.join(installedSharedChunksDir, n))
      : []),
    ...(fs.existsSync(path.join(installedCtxBundleDir, 'index.js'))
      ? [
          path.join(installedCtxBundleDir, 'index.js'),
          ...(fs.existsSync(path.join(installedCtxBundleDir, 'chunks'))
            ? fs
                .readdirSync(path.join(installedCtxBundleDir, 'chunks'))
                .filter((n) => n.endsWith('.js'))
                .map((n) => path.join(installedCtxBundleDir, 'chunks', n))
            : []),
        ]
      : []),
  ];
  const imageChunkPath = candidateFiles.find((filePath) =>
    fs.readFileSync(filePath, 'utf8').includes('screen-image'),
  );
  if (!imageChunkPath) {
    throw new Error(`Expected installed dist to contain screen-image worker module under ${installedPkgRoot}`);
  }
  {
    const imageChunkProbeScript = `
      import { Worker } from 'node:worker_threads';
      const chunkUrl = ${JSON.stringify(pathToFileURL(imageChunkPath).href)};
      await import(chunkUrl);
      const magick = await import('@imagemagick/magick-wasm');
      await magick.initializeImageMagick((await import('node:fs')).readFileSync(new URL(import.meta.resolve('@imagemagick/magick-wasm/magick.wasm'))));
      const photon = await import('@silvia-odwyer/photon-node');
      await import('@jsquash/webp/codec/enc/webp_enc.js');
      const width = 1800;
      const height = 1200;
      const raw = new Uint8Array(width * height * 4);
      for (let i = 0; i < raw.length; i += 4) {
        raw[i] = (i * 17) & 255;
        raw[i + 1] = (i * 31) & 255;
        raw[i + 2] = (i * 47) & 255;
        raw[i + 3] = 255;
      }
      const img = new photon.PhotonImage(raw, width, height);
      const pngBytes = Buffer.from(img.get_bytes());
      img.free();
      const worker = new Worker(new URL(chunkUrl), {
        workerData: {
          kind: 'screen-image',
          bytes: pngBytes,
          mimeType: 'image/png',
          maxEdge: 512,
          maxBytes: 500 * 1024,
          profile: 'screen-v2',
        },
        execArgv: [],
      });
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          void worker.terminate();
          reject(new Error('Timed out waiting for screen-image worker'));
        }, 15000);
        worker.once('message', (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        worker.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        worker.once('exit', (code) => {
          clearTimeout(timer);
          if (code !== 0) reject(new Error('screen-image worker exited with ' + code));
        });
      });
      await worker.terminate();
      if (!result || typeof result.data !== 'string' || result.mimeType !== 'image/webp') {
        throw new Error('screen-image worker failed (likely WASM ENOENT): ' + JSON.stringify(result));
      }
    `;
    runChecked(process.execPath, ['--input-type=module', '-e', imageChunkProbeScript], {
      cwd: installDir,
      env: cleanEnv,
    });
  }
  const child = spawn(
    process.execPath,
    [leafMjs, 'up', '--mode', 'local', '--port', '0', '--data-dir', dataDir, '--json'],
    {
      cwd: installDir,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out waiting for leaf.ready\nSTDERR:\n${stderrBuf}`));
    }, 15_000);

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.event === 'leaf.ready') {
          clearTimeout(timer);
          rl.close();
          resolve(msg);
        }
      } catch {
        // ignore non-json
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`leaf up exited prematurely (code=${code}, signal=${signal})\nSTDERR:\n${stderrBuf}`));
    });
  });

  const baseUrl = ready.gateway?.url;
  if (!baseUrl) {
    throw new Error(`leaf.ready missing gateway.url: ${JSON.stringify(ready)}`);
  }

  const healthRes = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(3_000) });
  if (!healthRes.ok) {
    throw new Error(`/healthz returned HTTP ${healthRes.status}`);
  }
  const healthJson = await healthRes.json();
  if (!healthJson.ok) {
    throw new Error(`/healthz body not ok: ${JSON.stringify(healthJson)}`);
  }

  const hasBuiltConsole = fs.existsSync(path.join(installedPkgRoot, 'apps', 'console', 'dist', 'index.html'));
  const indexRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(3_000) });
  if (hasBuiltConsole && !indexRes.ok) {
    throw new Error(`GET / returned HTTP ${indexRes.status}`);
  }
  if (!hasBuiltConsole && indexRes.status !== 503) {
    throw new Error(`GET / without built Console dist returned HTTP ${indexRes.status} (expected 503 diagnostic page)`);
  }
  const html = await indexRes.text();
  if (!/<html/i.test(html)) {
    throw new Error(`GET / did not return HTML`);
  }
  if (hasBuiltConsole && !/<script\b/i.test(html)) {
    throw new Error(`Built Console dist exists in tarball, but GET / lacks <script tag`);
  }
  if (!hasBuiltConsole && !/build:console/i.test(html)) {
    throw new Error(`Missing Console dist diagnostic HTML lacks build:console instructions`);
  }

  // Graceful shutdown via cross-platform stdin command (+ SIGTERM on POSIX)
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.write(`${JSON.stringify({ cmd: 'shutdown', reason: 'smoke_test' })}\n`);
  child.stdin.end();
  if (!IS_WIN) child.kill('SIGTERM');

  const exitOutcome = await Promise.race([
    exitPromise,
    new Promise((_, reject) =>
      setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('leaf up did not exit gracefully within 5s'));
      }, 5_000),
    ),
  ]);

  if (exitOutcome.code !== 0) {
    throw new Error(`leaf up exited with non-zero code=${exitOutcome.code} signal=${exitOutcome.signal}\nSTDERR:\n${stderrBuf}`);
  }

  console.log(
    `smoke-pack-install PASS: tarball=${tarballName}, url=${baseUrl}, builtConsole=${hasBuiltConsole}, cleanExit=0`,
  );
} finally {
  fs.rmSync(packDir, { recursive: true, force: true });
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}
