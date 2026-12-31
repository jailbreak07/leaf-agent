import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const IS_WIN = process.platform === 'win32';

function makeCleanEnv(tmpDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:LEAF_|FEISHU_)/.test(key)) delete env[key];
  }
  env.HOME = tmpDir;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.NPM_CONFIG_CACHE = path.join(tmpDir, 'npm-cache');
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  env.GIT_PAGER = 'cat';
  env.PAGER = 'cat';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function packTarball(packDir: string, env: NodeJS.ProcessEnv): string {
  const npmExecPath = process.env.npm_execpath;
  const cmd = npmExecPath ? process.execPath : IS_WIN ? 'npm.cmd' : 'npm';
  const args = [
    ...(npmExecPath ? [npmExecPath] : []),
    'pack',
    '--silent',
    '--ignore-scripts',
    '--pack-destination',
    packDir,
  ];
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: !npmExecPath && IS_WIN,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(res.status, 0, `npm pack failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  const tgzName = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.endsWith('.tgz'))
    .at(-1);
  assert.ok(tgzName, `npm pack did not output a .tgz filename:\n${res.stdout}`);
  return path.join(packDir, tgzName);
}

it('unpacked dist-only tarball runs export, remote-CAS prep, diagnostics, SQL, and sidecar-style workers without packages/*/src', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dist-workers-'));
  try {
    const packDir = path.join(root, 'pack');
    const installDir = path.join(root, 'install');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(packDir, { recursive: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const env = makeCleanEnv(root);

    const tgzPath = packTarball(packDir, env);
    const pkgRoot = path.join(installDir, 'node_modules', 'leaf-agent');
    fs.mkdirSync(pkgRoot, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgRoot], { env });

    // Link external production deps from repo node_modules so the test stays zero-network
    // while keeping the leaf-agent package tree 100% pure unpacked tarball output.
    const repoNm = path.join(REPO_ROOT, 'node_modules');
    const installNm = path.join(installDir, 'node_modules');
    for (const dep of ['undici', '@botiverse', '@silvia-odwyer', '@imagemagick', '@jsquash', 'marked']) {
      const src = path.join(repoNm, dep);
      if (fs.existsSync(src)) {
        fs.symlinkSync(src, path.join(installNm, dep), IS_WIN ? 'junction' : 'dir');
      }
    }

    // Confirm zero TypeScript source directories exist anywhere in the unpacked tarball.
    const pkgsDir = path.join(pkgRoot, 'packages');
    for (const entry of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      assert.equal(
        fs.existsSync(path.join(pkgsDir, entry.name, 'src')),
        false,
        `unpacked tarball must not contain packages/${entry.name}/src`,
      );
    }

    const probeScript = path.join(installDir, 'dist-workers-probe.mjs');
    fs.writeFileSync(
      probeScript,
      [
        "import assert from 'node:assert/strict';",
        "import { execFileSync } from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { createServer } from 'node:net';",
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import { Worker } from 'node:worker_threads';",
        '',
        'const pkgRoot = process.argv[2];',
        'const workDir = process.argv[3];',
        'const loadDist = (rel) => import(pathToFileURL(path.join(pkgRoot, rel)).href);',
        '',
        '// Exercise split platform modules from the packed chunks, including call-time dependencies.',
        "const platform = await loadDist('packages/platform/dist/index.js');",
        "const target = path.join(workDir, 'state.db');",
        "assert.equal(platform.assertWithinWriteScope(workDir, target), path.join(fs.realpathSync(workDir), 'state.db'));",
        'assert.ok(platform.buildExcludedSharedDirs() instanceof Set);',
        "const { address } = platform.resolveIpcEndpoint({ dataDir: workDir, role: 'kernel' });",
        'const server = createServer();',
        'const handle = await platform.bindIpcServer(server, { address });',
        'try { assert.ok(server.listening); } finally { await handle.close(); }',
        'assert.equal(server.listening, false);',
        '',
        '// 1. Seed a real SQLite workspace DB via dist kernel.',
        "const kernelMod = await loadDist('packages/kernel/dist/index.js');",
        "const dbPath = path.join(workDir, 'state.db');",
        'const db = kernelMod.openKernelDb(dbPath);',
        'db.raw.prepare("INSERT INTO actors(id,kind,name,status,updated_at) VALUES (?,?,?,?,?)").run("agent1","root","Coordinator","idle",1);',
        'db.raw.prepare("INSERT INTO issues(id,num,title,body,status,assignee_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run("T1",1,"Packaged worker test","Body text","doing","agent1",1,1);',
        'db.close();',
        '',
        '// 2. Workspace JSON + Markdown exports via export-worker thread in dist-only layout.',
        "const storeMod = await loadDist('packages/store/dist/index.js');",
        'const jsonChunks = [];',
        'for await (const chunk of storeMod.exportWorkspaceInWorker(dbPath)) jsonChunks.push(chunk);',
        "const exportedJson = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));",
        'assert.equal(exportedJson.issues?.length, 1);',
        "assert.equal(exportedJson.issues[0].title, 'Packaged worker test');",
        '',
        "const exportedMd = await storeMod.exportWorkspaceMarkdownInWorker(dbPath, { issueId: 'T1' });",
        "assert.ok(exportedMd.includes('Packaged worker test'), 'markdown export should include issue title');",
        '',
        '// 3. Remote-CAS PrepWorkerPool via bundled GatewayNodeTurnDispatcher in dist-only layout.',
        "const nodeMod = await loadDist('packages/node/dist/index.js');",
        "const repoDir = path.join(workDir, 'repo');",
        'fs.mkdirSync(repoDir, { recursive: true });',
        "fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'world\\n');",
        "const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();",
        "git('init', '-q');",
        "git('add', 'hello.txt');",
        "git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init');",
        '',
        "const cas = new nodeMod.LocalCasBlobStore({ rootDir: path.join(workDir, 'cas'), defaultCodec: 'zstd' });",
        'const manifests = [];',
        'const fakeNode = {',
        "  nodeId: 'peer-1', os: process.platform, arch: process.arch, status: 'online', placement: 'desktop',",
        "  transportMode: 'remote-cas', connected: true, sessionId: 'sess-1', connectedAt: 1000, lastSeenAt: 1000,",
        '  features: [nodeMod.GIT_SYNC_FEATURE],',
        "  runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],",
        '};',
        'const leases = new nodeMod.LeaseStateMachine({ disableRealTimers: true });',
        'const bridge = {',
        "  connectedNodeIds: () => ['peer-1'],",
        '  listNodes: () => [fakeNode],',
        "  getNode: (id) => (id === 'peer-1' ? fakeNode : null),",
        '  getTurnLease: (tid) => leases.getLease(tid),',
        '  listActiveTurnLeases: (nid) => leases.listActiveLeases(nid),',
        '  dispatchTurn: (nid, frame) => {',
        '    const r = leases.assignTurn(frame.turnId, nid, Date.now());',
        '    return r.ok ? { ok: true, lease: r.lease } : r;',
        '  },',
        '  cancelTurn: () => true,',
        '};',
        'const dispatcher = new nodeMod.GatewayNodeTurnDispatcher({',
        '  nodeBridge: bridge,',
        '  workspaceStore: { cas, excluded: [] },',
        '  putInputManifest: async (bytes) => { manifests.push(bytes); return (await cas.put(bytes)).sha256; },',
        "  getNodeDispatchPolicy: () => ({ mode: 'active' }),",
        '  getSchedulerState: () => ({ draining: false }),',
        '  listRunnable: () => [{',
        "    actorId: 'w1', kind: 'worker', oldestInboxSeq: 1, remotePrompt: 'hi', workDir: repoDir, preferredNodeId: 'peer-1',",
        '  }],',
        '  env: {},',
        '  dispatchPrepareConcurrency: 1,',
        '});',
        'const dispatched = await dispatcher.tickOnce();',
        'await dispatcher.stop();',
        'assert.equal(dispatched, 1, String(dispatcher.getMetrics().lastError ?? "expected dispatch"));',
        'assert.equal(manifests.length, 1);',
        "const manifest = JSON.parse(manifests[0].toString('utf8'));",
        "assert.equal(manifest.gitSync?.baseCommit, git('rev-parse', 'HEAD'));",
        'assert.ok(await cas.stat(manifest.gitSync.bundleSha256), "expected git bundle blob in CAS");',
        '',
        '// 4. system-diagnostics-worker in dist-only layout must not be terminated by shared store chunk.',
        "const diagMod = await loadDist('packages/kernel/dist/protocol/handlers/system-diagnostics-worker.js');",
        'try {',
        '  const diagRes = await diagMod.runInDiagnosticsWorker({',
        '    dbPath, dbInstanceId: 1, tracesDir: null,',
        "    actor: { id: 'agent1', kind: 'root', status: 'idle' },",
        '    now: Date.now(), syncHint: null, systemdOpts: null,',
        '  });',
        '  assert.ok(diagRes && diagRes.selfAudit, "expected diagnostics worker selfAudit output");',
        '} finally {',
        '  await diagMod.shutdownSystemDiagnosticsWorker();',
        '}',
        '',
        '// 5. Non-export/non-diagnostics Worker (mirroring desktop-runtime.mjs sidecar Worker)',
        '// importing packages/cli/dist/index.js must not trigger export-worker or diagnostics-worker side effects.',
        'const sidecarSim = new Worker(',
        '  [',
        '    "import { parentPort } from \'node:worker_threads\';",',
        '    "import { pathToFileURL } from \'node:url\';",',
        '    "import path from \'node:path\';",',
        '    "let closed = false;",',
        '    "parentPort.on(\'close\', () => { closed = true; });",',
        '    `await import(pathToFileURL(path.join(${JSON.stringify(pkgRoot)}, \'packages/cli/dist/index.js\')).href);`,',
        '    "await new Promise((r) => setTimeout(r, 80));",',
        '    "if (!closed) { parentPort.postMessage({ ok: true, listeners: parentPort.listenerCount(\'message\') }); parentPort.close(); }",',
        '  ].join("\\n"),',
        '  { eval: true },',
        ');',
        'const simMessages = [];',
        'const simExit = await new Promise((resolve, reject) => {',
        "  sidecarSim.on('message', (m) => simMessages.push(m));",
        "  sidecarSim.once('error', reject);",
        "  sidecarSim.once('exit', resolve);",
        '});',
        'assert.equal(simExit, 0);',
        'assert.deepEqual(simMessages, [{ ok: true, listeners: 0 }]);',
        '',
        '// 6. local-inline-probe worker from dist-only tarball.',
        "const probeUrl = pathToFileURL(path.join(pkgRoot, 'packages/cli/dist/local-inline-probe.js'));",
        'const probeWorker = new Worker(probeUrl, {',
        '  workerData: { env: { PATH: process.env.PATH }, checkPi: false },',
        '  execArgv: [],',
        '});',
        'const probeResult = await new Promise((resolve, reject) => {',
        "  probeWorker.once('message', resolve);",
        "  probeWorker.once('error', reject);",
        "  probeWorker.once('exit', (code) => reject(new Error('probe exited ' + code)));",
        '});',
        'await probeWorker.terminate();',
        'assert.ok(Array.isArray(probeResult?.harnesses), "expected harnesses array from local-inline-probe");',
        '// 7. gateway-search off-thread worker from dist-only tarball.',
        "const { SearchDbWorkerClient } = await import(pathToFileURL(path.join(pkgRoot, 'packages/store/dist/gateway-search/search-worker.js')).href);",
        'const searchClient = new SearchDbWorkerClient({ dbPath, tracesDir: path.join(workDir, "traces") });',
        'try {',
        "  const searchOut = await searchClient.run({ trimmed: 'worker', scopes: ['issues'], candidateLimit: 10, opts: {}, preResolvedActorScope: null, deferFixedDeliverableDiskCheck: true });",
        '  assert.ok(searchOut && Array.isArray(searchOut.lists), "expected SearchDbWorkerClient output in dist-only layout");',
        '} finally {',
        '  searchClient.close();',
        '}',
      ].join('\n'),
      'utf8',
    );

    const probe = spawnSync(process.execPath, [probeScript, pkgRoot, workDir], {
      cwd: installDir,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(
      probe.status,
      0,
      `dist-only worker probe failed (exit=${probe.status}):\nSTDOUT:\n${probe.stdout}\nSTDERR:\n${probe.stderr}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('desktop runtime staging manifest requires every compiled worker and helper dist entrypoint', () => {
  const stageScript = fs.readFileSync(
    path.join(REPO_ROOT, 'apps', 'desktop', 'scripts', 'stage-local-runtime.mjs'),
    'utf8',
  );
  for (const rel of [
    'packages/cli/dist/local-inline-probe.js',
    'packages/execd/dist/sandbox/seatbelt-oar-wrapper.js',
    'packages/kernel/dist/protocol/handlers/sql-read-worker.js',
    'packages/kernel/dist/protocol/handlers/system-diagnostics-worker.js',
    'packages/node/dist/remote-cas/prep-worker.js',
    'packages/platform/dist/screen-image-worker.js',
    'packages/store/dist/export-worker.js',
    'packages/store/dist/gateway-search/search-worker.js',
  ]) {
    assert.ok(
      stageScript.includes(`'${rel}'`),
      `stage-local-runtime.mjs REQUIRED_RUNTIME_DIST_ENTRIES must include ${rel}`,
    );
  }
});
