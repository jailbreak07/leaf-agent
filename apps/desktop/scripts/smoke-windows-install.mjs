// Called by smoke-windows-install.ps1. Only manifest verification runs on host Node.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { validateBundledNodeVersion } from './node-target.mjs';

const { version } = JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const installer = `Leaf Agent_${version}_x64-setup.exe`;
const buildSha = process.env.LEAF_DESKTOP_BUILD_SHA;

export function verifyInstaller(dir, sha) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.match(sha, /^[a-f0-9]{8}$/);
  assert.equal(manifest.buildSha, sha);
  assert.equal(manifest.version, version);
  assert.equal(manifest.platform, 'windows');
  const entries = manifest.artifacts.filter(a => /\.exe$/i.test(a.name));
  assert.deepEqual(entries.map(a => a.name), [installer]);
  assert.deepEqual(fs.readdirSync(dir).filter(name => /\.exe$/i.test(name)), [installer]);
  const [entry] = entries;
  assert.equal(entry.kind, 'file');
  const exe = path.join(dir, installer);
  const stat = fs.lstatSync(exe);
  assert(stat.isFile() && stat.size > 0, 'Installer missing or empty');
  assert.equal(entry.sizeBytes, stat.size);
  assert.equal(entry.sha256, createHash('sha256').update(fs.readFileSync(exe)).digest('hex'));
  return exe;
}

async function probeRuntime(root) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  validateBundledNodeVersion(process.versions.node);
  const { DatabaseSync } = await import('node:sqlite');
  new DatabaseSync(':memory:').close();

  // Use the installed OAR resolver with host Node still on PATH. Reject even a
  // working bare "node" and execute the selected shim with non-shell-safe args.
  const load = file => import(pathToFileURL(path.join(root, file)).href);
  const { resolveLeafProcBinary } = await load('packages/platform/dist/process-envelope.js');
  const leafProcBin = resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: root });
  assert.equal(
    leafProcBin,
    path.join(root, 'bin', 'leaf-proc.exe'),
    `Expected bundled bin/leaf-proc.exe, got ${String(leafProcBin)}`,
  );
  const leafProcProbe = spawnSync(leafProcBin, ['--probe'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(leafProcProbe.status, 0, leafProcProbe.stderr);
  assert.equal(JSON.parse(leafProcProbe.stdout).os, 'windows');

  const { createLauncherControlDir } = await load('packages/harness/dist/oar/envelope-launcher.js');
  const { windowsSpawnTarget } = await load('node_modules/@botiverse/oar/dist/shared/executable/windows-shim.js');
  const ctrl = await createLauncherControlDir({
    spec: { targetBin: process.execPath, prefixArgs: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))'], cwd: root },
  });
  try {
    const args = ['叶子\n& %PATH%', 'x'.repeat(9001)];
    const target = windowsSpawnTarget(ctrl.shimPath, args);
    assert.equal(path.relative(process.execPath, target.command), '', 'OAR must use the bundled node.exe');
    const probe = spawnSync(target.command, target.args, {
      env: { ...process.env, LEAF_OAR_NODE_BIN: process.execPath, LEAF_OAR_LAUNCHER_PATH: ctrl.launcherPath, LEAF_OAR_ENVELOPE_SPEC: ctrl.specPath },
      cwd: root, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout), args);
    console.log('Verified bundled Node, SQLite and OAR launcher', process.version, target.command);
  } finally {
    await ctrl.cleanup();
  }
}

export async function verifyDatabase(file) {
  assert(fs.statSync(file).size > 0, 'Missing or empty state.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get());
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
}

async function getJson(url, timeout = 3000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
  assert.equal(response.status, 200, url);
  return response.json();
}

async function checkConsole(base, screenshot) {
  const scan = await getJson(base + '/api/onboarding/local-tools', 30000);
  assert.equal(scan.ok, true);
  assert.equal(scan.platform, 'windows');
  let tab;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline && !tab) {
    const pages = await getJson('http://127.0.0.1:9222/json/list').catch(() => []);
    tab = pages.find(page => page.type === 'page' && page.url.startsWith(base + '/'));
    if (!tab) await sleep(500);
  }
  assert(tab, 'No Console WebView for the isolated Gateway');
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  let seq = 0;
  // Requests are deliberately sequential. Ignore unsolicited CDP events.
  function call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      socket.onclose = () => reject(new Error(`Disconnected during ${method}`));
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== id) return;
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const reply = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        assert(!reply.exceptionDetails, `WebView evaluation failed: ${reply.exceptionDetails?.text}`);
        return reply.result.value;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 19 && /Execution context was destroyed|Cannot find context/i.test(msg)) {
          await sleep(500);
          continue;
        }
        throw err;
      }
    }
  }
  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('WebView2 CDP connection failed'));
    });
    const visible = await evaluate(`(async () => {
      for (let i = 0; i < 60; i++) {
        const controls = document.querySelectorAll('[data-chat-composer-bar] textarea, dialog[open] button, [role=dialog] button');
        if (window.__TAURI__?.core?.invoke && document.querySelector('#root')?.innerText.trim() &&
            [...controls].some(e => e.getClientRects().length && !e.disabled)) return true;
        await new Promise(r => setTimeout(r, 500));
      }
      return false;
    })()`);
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    const png = Buffer.from(shot.data, 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    fs.writeFileSync(screenshot, png);
    assert(visible, 'Console did not become interactive');
    const status = await evaluate("window.__TAURI__.core.invoke('leaf_desktop_get_local_runtime_status')");
    assert.equal(status.phase, 'ready');
    assert.equal(status.nodeSource, 'bundled');
    assert.equal(status.appVersion, version);
    assert.equal(status.buildSha, buildSha);
    assert.equal(new URL(status.gatewayUrl).origin, base);
    const tools = await evaluate("window.__TAURI__.core.invoke('leaf_desktop_scan_local_tools').then(s => s.codingClis.map(c => c.id))");
    assert(Array.isArray(tools));
    console.log('Verified Console, Tauri and sidecar scan', status.appVersion, status.buildSha, tools);
    // A successful quit destroys the WebView. Acknowledge scheduling here and
    // verify the actual process exit codes from the parent PowerShell process.
    await evaluate("setTimeout(() => window.__TAURI__.core.invoke('leaf_desktop_confirm_quit'), 250); true");
  } finally {
    socket.close();
  }
}

if (import.meta.main) {
  const [mode, arg, output] = process.argv.slice(2);
  const timer = setTimeout(() => { console.error(`Timeout: ${mode}`); process.exit(1); }, 150000);
  try {
    switch (mode) {
      case 'manifest':
        assert.equal(buildSha, process.env.GITHUB_SHA?.slice(0, 8));
        console.log(verifyInstaller(arg, buildSha));
        break;
      case 'runtime': await probeRuntime(arg); break;
      case 'console': await checkConsole(arg, output); break;
      case 'sqlite': await verifyDatabase(arg); console.log('SQLite reopened, quick_check ok'); break;
      default: throw new Error('Unknown Windows smoke stage');
    }
  } finally {
    clearTimeout(timer);
  }
}
