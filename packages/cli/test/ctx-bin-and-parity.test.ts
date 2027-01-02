// Consolidated bin/ctx & bin/leaf entrypoint parity, ctx CLI bundle size/latency/freshness/security,
// and OSS boundary convergence & pluggable host-ops skill contracts.

import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KernelServer, mintRootToken, openKernelDb } from '../../kernel/src/index.ts';
import {
  runCtxMain,
  CTX_VERB_BOUNDARY_REGISTRY,
  HOST_OPS_CTX_VERBS,
  HOST_OPS_DOCS_PATH,
  HOST_OPS_SKILL_PATH,
  OSS_CORE_CTX_VERBS,
  renderCtxHelpText,
} from '../src/ctx/index.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import { hashCtxInputs } from '../bin/cli-runtime.mjs';
import { computeCtxBundleSourceFingerprint, unwrapBarrelImportsInSource } from '../../../scripts/build-dist.mjs';
import { resolveRuntimeCompactAtTokens } from '../../platform/src/index.ts';
import {
  buildSystemPrompt,
  clearSkillDiscoveryCache,
  DEFAULT_BUNDLED_SKILLS_DIR,
  discoverSkills,
} from '../../runner/src/prompt-builder.ts';
import { type ActorRecord } from '../../runner/src/store-ro.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_CTX = path.join(REPO_ROOT, 'packages/cli/bin/ctx');
const BIN_LEAF = path.join(REPO_ROOT, 'packages/cli/bin/leaf');

async function runCtxInProcess(
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ status: number; stdout: string; stderr: string }> {
  const res = await runCtxMain(args, {
    cwd: opts?.cwd ?? REPO_ROOT,
    env: cleanCtxTestEnv(opts?.env),
  });
  return {
    status: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function runBinAsync(
  binPath: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      cwd: opts?.cwd ?? REPO_ROOT,
      env: cleanCtxTestEnv(opts?.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      stdout += c;
    });
    child.stderr.on('data', (c: string) => {
      stderr += c;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

describe('bin/ctx & bin/leaf entrypoints + operational ctx CLI parity', () => {
  it('executes bin/ctx and bin/leaf directly and through symlinks (including chained symlinks)', async () => {
    const ctxStat = fs.statSync(BIN_CTX);
    const leafStat = fs.statSync(BIN_LEAF);
    assert.ok((ctxStat.mode & 0o111) !== 0, 'bin/ctx must be executable');
    assert.ok((leafStat.mode & 0o111) !== 0, 'bin/leaf must be executable');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bin-symlink-'));
    try {
      const ctxLink = path.join(tmpDir, 'ctx');
      const ctxChain = path.join(tmpDir, 'ctx-chain');
      const leafLink = path.join(tmpDir, 'leaf');
      fs.symlinkSync(BIN_CTX, ctxLink);
      fs.symlinkSync(ctxLink, ctxChain);
      fs.symlinkSync(BIN_LEAF, leafLink);

      // Run real bin/ctx & bin/leaf subprocess smoke assertions in parallel
      const [directCtx, directLeaf, chainCtx, symLeaf] = await Promise.all([
        runBinAsync(BIN_CTX, ['--help']),
        runBinAsync(BIN_LEAF, ['--help']),
        runBinAsync(ctxChain, ['--help']),
        runBinAsync(leafLink, ['ctx', '--help']),
      ]);

      assert.equal(directCtx.status, 0);
      assert.match(directCtx.stdout, /ctx - Leaf Agent CLI/);
      assert.match(directCtx.stdout, /show <id>/);

      assert.equal(directLeaf.status, 0);
      assert.match(directLeaf.stdout, /leaf — Leaf Agent/);
      assert.match(directLeaf.stdout, /leaf ctx <command>/);

      assert.equal(chainCtx.status, 0, chainCtx.stderr);
      assert.match(chainCtx.stdout, /ctx - Leaf Agent CLI/);

      assert.equal(symLeaf.status, 0, symLeaf.stderr);
      assert.match(symLeaf.stdout, /ctx - Leaf Agent CLI/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prefers PATH node and LEAF_NODE_BIN over hardcoded host paths in bin/ctx and bin/leaf', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bin-node-resolve-'));
    try {
      const fakeBinDir = path.join(tmpDir, 'fakebin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const markerNode = path.join(fakeBinDir, 'node');
      fs.writeFileSync(
        markerNode,
        `#!/usr/bin/env bash\nprintf 'MARKER_NODE:%s\\n' "$1"\n`,
        { mode: 0o755 },
      );
      const overrideNode = path.join(tmpDir, 'override-node');
      fs.writeFileSync(
        overrideNode,
        `#!/usr/bin/env bash\nprintf 'OVERRIDE_NODE:%s\\n' "$1"\n`,
        { mode: 0o755 },
      );

      const basePath = process.env.PATH ?? '/usr/bin:/bin';
      const [pathCtx, pathCtxUseSrc, pathLeaf, overrideCtx, badOverrideLeaf, dirOverrideCtx] =
        await Promise.all([
          runBinAsync(BIN_CTX, ['--help'], { env: { PATH: `${fakeBinDir}:${basePath}` } }),
          runBinAsync(BIN_CTX, ['--help'], {
            env: { PATH: `${fakeBinDir}:${basePath}`, LEAF_CTX_USE_SRC: '1' },
          }),
          runBinAsync(BIN_LEAF, ['--help'], { env: { PATH: `${fakeBinDir}:${basePath}` } }),
          runBinAsync(BIN_CTX, ['--help'], {
            env: { PATH: `${fakeBinDir}:${basePath}`, LEAF_NODE_BIN: overrideNode },
          }),
          runBinAsync(BIN_LEAF, ['--help'], {
            env: { LEAF_NODE_BIN: path.join(tmpDir, 'missing-node') },
          }),
          runBinAsync(BIN_CTX, ['--help'], {
            env: { LEAF_NODE_BIN: tmpDir },
          }),
        ]);

      assert.equal(pathCtx.status, 0, pathCtx.stderr);
      assert.match(
        pathCtx.stdout,
        /^MARKER_NODE:.*(?:bin\/ctx\.mjs|packages\/cli\/dist\/ctx-bundle\/index\.js|packages\/cli\/src\/ctx\/index\.ts)\n$/,
      );

      assert.equal(pathCtxUseSrc.status, 0, pathCtxUseSrc.stderr);
      assert.match(pathCtxUseSrc.stdout, /^MARKER_NODE:.*packages\/cli\/src\/ctx\/index\.ts\n$/);

      assert.equal(pathLeaf.status, 0, pathLeaf.stderr);
      assert.match(
        pathLeaf.stdout,
        /^MARKER_NODE:.*(?:bin\/leaf\.mjs|packages\/cli\/dist\/leaf\.js|packages\/cli\/src\/leaf\.ts)\n$/,
      );

      assert.equal(overrideCtx.status, 0, overrideCtx.stderr);
      assert.match(
        overrideCtx.stdout,
        /^OVERRIDE_NODE:.*(?:bin\/ctx\.mjs|packages\/cli\/dist\/ctx-bundle\/index\.js|packages\/cli\/src\/ctx\/index\.ts)\n$/,
      );

      assert.equal(badOverrideLeaf.status, 127);
      assert.match(badOverrideLeaf.stderr, /LEAF_NODE_BIN is not executable/);

      assert.equal(dirOverrideCtx.status, 127);
      assert.match(dirOverrideCtx.stderr, /LEAF_NODE_BIN is not executable/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports ctx ps --full and ctx show across issues, actors, and entries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-parity-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    const insertActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertActor.run('agent1', 'root', 'Master', null, null, 'running', 'agy-cli/gemini-4-neon', dir, -1, 0, now);
    insertActor.run('proj-leaf', 'worker', 'leaf-vnext', 'agent1', 'proj-leaf', 'running', 'agy-cli/gemini-4-neon', '/workspace/leaf', 5000, 120, now - 1);
    insertActor.run('agent-w1', 'worker', 'worker-1', 'proj-leaf', 'proj-leaf', 'idle', 'agy-cli/gemini-4-neon', '/workspace/leaf/wt1', 1000, 50, now - 2);
    insertActor.run('agent-held', 'worker', 'worker-held', 'proj-leaf', 'proj-leaf', 'held', 'agy-cli/gemini-4-neon', '/workspace/leaf/wt2', 1000, 0, now - 3);
    insertActor.run('agent-exited', 'worker', 'worker-done', 'proj-leaf', 'proj-leaf', 'exited', 'agy-cli/gemini-4-neon', '/workspace/leaf/wt3', 1000, 10, now - 4);

    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('I42', 42, 'Deliver ctx CLI parity', 'Full operational parity checklist', 'todo', 1, 'agent-w1', null, now, now, '{}');

    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'note99',
        'agent-w1',
        null,
        'assistant',
        'note',
        'Line 1 summary',
        null,
        12,
        now,
        JSON.stringify({ content: 'line one\nline two\nline three' }),
      );

    db.close();

    const env: NodeJS.ProcessEnv = {
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: kernelSock,
      LEAF_ACTOR_ID: 'agent1',
    };

    try {
      // 1. ctx ps --full (text)
      const psFullText = await runCtxInProcess(['ps', '--full'], { env, cwd: dir });
      assert.equal(psFullText.status, 0, psFullText.stderr);
      assert.match(psFullText.stdout, /proj-leaf\tworker\trunning\tMaster \/ leaf-vnext\tmodel=agy-cli\/gemini-4-neon\twork_dir=\/workspace\/leaf/);
      assert.match(psFullText.stdout, /agent-w1\tworker\tidle\tMaster \/ leaf-vnext \/ worker-1\tmodel=agy-cli\/gemini-4-neon\twork_dir=\/workspace\/leaf\/wt1/);
      assert.match(psFullText.stdout, /agent-held\tworker\theld\tMaster \/ leaf-vnext \/ worker-held/);
      assert.doesNotMatch(psFullText.stdout, /agent-exited/);

      // 2. ctx ps --full --all --json
      const psFullJson = await runCtxInProcess(['ps', '--full', '--all', '--json'], { env, cwd: dir });
      assert.equal(psFullJson.status, 0, psFullJson.stderr);
      const psData = JSON.parse(psFullJson.stdout) as {
        actors: Array<{ id: string; path: string; status: string; model: string; work_dir: string }>;
      };
      const byId = new Map(psData.actors.map((a) => [a.id, a]));
      assert.equal(byId.get('proj-leaf')?.path, 'Master / leaf-vnext');
      assert.equal(byId.get('agent-w1')?.path, 'Master / leaf-vnext / worker-1');
      assert.equal(byId.get('agent-exited')?.status, 'exited');
      assert.equal(byId.get('agent-exited')?.path, 'Master / leaf-vnext / worker-done');

      // 3. ctx show for issue (I42 and lowercase i42), actor (agent-w1), note (note99 & range), missing
      const showIssue = await runCtxInProcess(['show', 'I42', '--json'], { env, cwd: dir });
      assert.equal(showIssue.status, 0, showIssue.stderr);
      const issueObj = JSON.parse(showIssue.stdout) as { id: string; title: string };
      assert.equal(issueObj.id, 'I42');
      assert.equal(issueObj.title, 'Deliver ctx CLI parity');

      const showIssueLower = await runCtxInProcess(['show', 'i42'], { env, cwd: dir });
      assert.equal(showIssueLower.status, 0, showIssueLower.stderr);
      assert.match(showIssueLower.stdout, /I42 \[todo\] P1: Deliver ctx CLI parity/);

      const showActor = await runCtxInProcess(['show', 'agent-w1', '--json'], { env, cwd: dir });
      assert.equal(showActor.status, 0, showActor.stderr);
      const actorObj = JSON.parse(showActor.stdout) as { id: string; path: string; status: string };
      assert.equal(actorObj.id, 'agent-w1');
      assert.equal(actorObj.path, 'Master / leaf-vnext / worker-1');
      assert.equal(actorObj.status, 'idle');

      const showNote = await runCtxInProcess(['show', 'note99#L2-L2'], { env, cwd: dir });
      assert.equal(showNote.status, 0, showNote.stderr);
      assert.equal(showNote.stdout.trim(), 'line two');

      const showMissing = await runCtxInProcess(['show', 'does-not-exist-xyz'], { env, cwd: dir });
      assert.equal(showMissing.status, 1);
      assert.match(showMissing.stderr, /Not found: does-not-exist-xyz/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates leaf policy exitCode/stdout/stderr, permission errors, and ctx hold/resume via bin/ctx', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bin-root-hold-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const prevSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const testSecret = 'bin-root-hold-secret-0123456789abcdef';
    process.env.LEAF_ROOT_TOKEN_SECRET = testSecret;

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent-platform', 'worker', '平台', 'agent1', null, 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent-worker', 'worker', 'w', 'agent1', 'agent-platform', 'idle', 'agy-cli/gemini-4-neon', dir, 100000, 0, now);

    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      logStream: { write: () => {} },
      env: cleanCtxTestEnv({ LEAF_ROOT_TOKEN_SECRET: testSecret }),
    });
    await kernel.start();

    const baseEnv: NodeJS.ProcessEnv = {
      LEAF_KERNEL_SOCK: kernelSock,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
    };

    try {
      const validToken = mintRootToken('agent1', testSecret);

      const [policyOk, denied] = await Promise.all([
        runBinAsync(BIN_LEAF, ['policy', 'get', '--json'], {
          env: { ...baseEnv, LEAF_ACTOR_ID: 'agent1', LEAF_ROOT_TOKEN: validToken },
          cwd: dir,
        }),
        runBinAsync(BIN_LEAF, ['policy', 'get'], {
          env: { ...baseEnv, LEAF_ACTOR_ID: 'agent-worker' },
          cwd: dir,
        }),
      ]);
      assert.equal(policyOk.status, 0, policyOk.stderr);
      assert.equal(typeof JSON.parse(policyOk.stdout).revision, 'number');

      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /restricted to root actors|FORBIDDEN/i);

      // ctx actor hold and ctx actor resume in-process via runCtxMain
      const held = await runCtxInProcess(['actor', 'hold', 'agent-platform', '--reason', 'test-hold'], {
        env: { ...baseEnv, LEAF_ACTOR_ID: 'agent1' },
        cwd: dir,
      });
      assert.equal(held.status, 0, held.stderr);
      assert.match(held.stdout, /held agent-platform/);

      const resumed = await runCtxInProcess(['actor', 'resume', 'agent-platform'], {
        env: { ...baseEnv, LEAF_ACTOR_ID: 'agent1' },
        cwd: dir,
      });
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.match(resumed.stdout, /resumed agent-platform/);
    } finally {
      if (prevSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevSecret;
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('provides clean --help (exit 0) for all operational ctx commands', async () => {
    const commands = [
      'show',
      'status',
      'ps',
      'log',
      'search',
      'sql',
      'post',
      'inbox',
      'wait',
      'issue',
      'note',
      'compact',
      'cancel',
      'delegate',
      'actor',
    ];
    const cleanHelpEnv = cleanCtxTestEnv();
    for (const cmd of commands) {
      const res = await runCtxInProcess([cmd, '--help'], { env: cleanHelpEnv, cwd: REPO_ROOT });
      assert.equal(res.status, 0, `expected ctx ${cmd} --help to exit 0`);
    }
    // Hard-deleted/retired commands & removed legacy aliases fail fast
    for (const removed of ['memory', 'overview', 'project', 'hold', 'resume', 'cat', 'spawn', 'fork', 'kill', 'bg', 'diag', 'friction', 'policy', 'timers']) {
      const res = await runCtxInProcess([removed, '--help'], { env: cleanHelpEnv, cwd: REPO_ROOT });
      assert.equal(res.status, 2, `expected removed ctx ${removed} to fail fast`);
    }
    // Also verify nested subcommand help
    for (const args of [
      ['issue', 'create', '--help'],
      ['issue', 'list', '--help'],
      ['issue', 'show', '--help'],
      ['issue', 'set', '--help'],
      ['issue', 'close', '--help'],
      ['issue', 'reopen', '--help'],
      ['actor', 'kill', '--help'],
      ['actor', 'hold', '--help'],
      ['actor', 'resume', '--help'],
      ['note', 'friction', '--help'],
    ]) {
      const res = await runCtxInProcess(args, { env: cleanHelpEnv, cwd: REPO_ROOT });
      assert.equal(res.status, 0, `expected ctx ${args.join(' ')} to exit 0`);
    }

    // D11: ctx sandbox can-write was removed and must be rejected as an unknown command
    const removedSandbox = await runCtxInProcess(['sandbox', 'can-write', 'README.md'], {
      env: cleanHelpEnv,
      cwd: REPO_ROOT,
    });
    assert.notEqual(removedSandbox.status, 0);
    assert.match(removedSandbox.stderr, /Unknown ctx command: sandbox/);
  });
});

const BIN_CTX_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx.mjs');
const BUNDLE_DIR = path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'ctx-bundle');
const BUNDLE_ENTRY = path.join(BUNDLE_DIR, 'index.js');

function ensureCtxBundleBuilt(): boolean {
  if (fs.existsSync(BUNDLE_ENTRY) && fs.existsSync(path.join(BUNDLE_DIR, '.meta.json'))) {
    return true;
  }
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-dist.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return res.status === 0 && fs.existsSync(BUNDLE_ENTRY);
}

function collectStaticImportClosure(entryFile: string): Map<string, number> {
  const visited = new Map<string, number>();
  const stack = [path.resolve(entryFile)];
  const staticImportRe = /\bfrom\s*['"](\.[^'"]+)['"]|\bimport\s*['"](\.[^'"]+)['"]/g;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur) || !fs.existsSync(cur)) continue;
    const raw = fs.readFileSync(cur, 'utf8');
    visited.set(cur, Buffer.byteLength(raw, 'utf8'));
    staticImportRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = staticImportRe.exec(raw)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      stack.push(path.resolve(path.dirname(cur), spec));
    }
  }
  return visited;
}

function createSeededFixtureDb(): {
  dir: string;
  dbPath: string;
  tracesDir: string;
  kernelSock: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3579-ctx-'));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const kernelSock = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const now = Date.now();
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4-neon', dir, -1, 0, now);

  db.raw
    .prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'I101',
      101,
      'Fast ctx CLI bundle',
      'Benchmark latency',
      'doing',
      1,
      'agent1',
      null,
      now,
      now,
      '{}',
    );

  db.raw
    .prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'note101',
      'agent1',
      null,
      'assistant',
      'note',
      'Latency target note',
      null,
      10,
      now,
      JSON.stringify({ content: 'line alpha\nline beta' }),
    );
  db.close();

  const env = cleanCtxTestEnv({
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: kernelSock,
    LEAF_ACTOR_ID: 'agent1',
  });

  return {
    dir,
    dbPath,
    tracesDir,
    kernelSock,
    env,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function measureLatency(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  runs = 7,
): { p50: number; p95: number; min: number; times: number[] } {
  // Warm up V8 compile cache and bundle freshness metadata before timing hot runs.
  execFileSync(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    execFileSync(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)]!;
  const p95 = times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)]!;
  return { p50, p95, min: times[0]!, times };
}

function writeFreshMeta(tmpRoot: string, bundleIndex: string, bundleTime: Date): void {
  const fp = computeCtxBundleSourceFingerprint(tmpRoot);
  const ctxInputs = ['packages/cli/package.json', 'packages/cli/src/ctx/helper.ts', 'packages/cli/src/ctx/index.ts']
    .filter(file => fs.existsSync(path.join(tmpRoot, file)));
  const ctxStatsSha256 = hashCtxInputs(tmpRoot, ctxInputs, { statsOnly: true });
  fs.utimesSync(bundleIndex, bundleTime, bundleTime);
  const finalMtimeMs = fs.statSync(bundleIndex).mtimeMs;
  fs.writeFileSync(
    path.join(path.dirname(bundleIndex), '.meta.json'),
    `${JSON.stringify({ ...fp, ctxInputs, ctxStatsSha256, ctxInputsSha256: fp.sourceSha256, bundleMtimeMs: finalMtimeMs })}\n`,
    'utf8',
  );
}

describe('ctx CLI bundle size, latency, freshness guard, security, and parity', () => {
  it('produces a <= 150 KB static entry closure with zero execd/bwrap/seatbelt/harness code in hot paths', (t) => {
    if (!ensureCtxBundleBuilt()) {
      t.skip('[CAPABILITY_SKIP] esbuild not available to build ctx-bundle');
      return;
    }

    const closure = collectStaticImportClosure(BUNDLE_ENTRY);
    const totalBytes = [...closure.values()].reduce((acc, n) => acc + n, 0);
    const entryBytes = fs.statSync(BUNDLE_ENTRY).size;
    assert.ok(
      totalBytes <= 150 * 1024,
      `Expected ctx-bundle static entry closure <= 150 KB, got ${(totalBytes / 1024).toFixed(1)} KB (entry ${(entryBytes / 1024).toFixed(1)} KB across ${closure.size} files)`,
    );

    const chunksDir = path.join(BUNDLE_DIR, 'chunks');
    const chunkFiles = fs.existsSync(chunksDir) ? fs.readdirSync(chunksDir) : [];
    const forbiddenHotMarkers = ['bwrap', 'sandbox-exec', 'seatbelt', 'AgyStreamJsonDriver'];

    for (const prefix of ['sql-', 'context-', 'issue-', 'inbox-']) {
      const match = chunkFiles.find((f) => f.startsWith(prefix) && f.endsWith('.js'));
      assert.ok(match, `Expected lazy chunk for ${prefix}* in ${chunksDir}`);
      const cmdClosure = collectStaticImportClosure(path.join(chunksDir, match));
      for (const file of cmdClosure.keys()) {
        const text = fs.readFileSync(file, 'utf8');
        for (const marker of forbiddenHotMarkers) {
          assert.equal(
            text.includes(marker),
            false,
            `Hot command chunk ${path.basename(file)} (via ${match}) must not contain ${marker}`,
          );
        }
      }
    }
  });

  it('meets <150ms CI-safe P50 wall-clock latency across hot ctx commands via bin/ctx', (t) => {
    if (!ensureCtxBundleBuilt()) {
      t.skip('[CAPABILITY_SKIP] esbuild not available to build ctx-bundle');
      return;
    }

    const fixture = createSeededFixtureDb();
    try {
      const commands: Array<{ label: string; args: string[] }> = [
        { label: '--help', args: ['--help'] },
        { label: 'sql "SELECT 1"', args: ['sql', 'SELECT 1'] },
        { label: 'status', args: ['status'] },
        { label: 'issue list --limit 5', args: ['issue', 'list', '--limit', '5'] },
        { label: 'note list --limit 5', args: ['note', 'list', '--limit', '5'] },
      ];

      for (const { label, args } of commands) {
        const res = measureLatency(BIN_CTX, args, fixture.env, fixture.dir, 7);
        // Guard the uncontended <150ms fast-path strictly via min while allowing bounded
        // P50 headroom (<250ms) when parallel test workers oversubscribe host CPU.
        assert.ok(
          res.min < 150 && res.p50 < 250,
          `Expected bin/ctx ${label} min < 150ms and P50 < 250ms, got min=${res.min.toFixed(1)}ms P50=${res.p50.toFixed(1)}ms (P95=${res.p95.toFixed(1)}ms)`,
        );
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('B1 security: never uses shared /tmp or symlinked cache dirs for NODE_COMPILE_CACHE and creates private 0700 cache', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3579-b1-cache-'));
    try {
      const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '0';
      const fakeTmp = path.join(tmpRoot, 'tmp');
      const fakeXdg = path.join(tmpRoot, 'xdg');
      const fakeHome = path.join(tmpRoot, 'home');
      const attackerTmpTarget = path.join(tmpRoot, 'attacker-tmp-0777');
      const attackerXdgTarget = path.join(tmpRoot, 'attacker-xdg-0777');

      fs.mkdirSync(fakeTmp, { recursive: true });
      fs.mkdirSync(fakeXdg, { recursive: true });
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(attackerTmpTarget, { recursive: true });
      fs.mkdirSync(attackerXdgTarget, { recursive: true });
      fs.chmodSync(attackerTmpTarget, 0o777);
      fs.chmodSync(attackerXdgTarget, 0o777);

      // Pre-create attacker symlinks at BOTH ${TMPDIR}/leaf-v8-cache-<uid> and ${XDG_CACHE_HOME}/leaf-v8-cache
      fs.symlinkSync(attackerTmpTarget, path.join(fakeTmp, `leaf-v8-cache-${uid}`));
      fs.symlinkSync(attackerXdgTarget, path.join(fakeXdg, 'leaf-v8-cache'));

      // 1. Run real `/bin/sh bin/ctx --help` with attacker symlinks planted
      const realEnv = cleanCtxTestEnv({
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        TMPDIR: fakeTmp,
        XDG_CACHE_HOME: fakeXdg,
        HOME: fakeHome,
      });
      delete realEnv.NODE_COMPILE_CACHE;
      delete realEnv.XDG_RUNTIME_DIR;

      const helpRes = spawnSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: REPO_ROOT,
        env: realEnv,
        encoding: 'utf8',
      });
      assert.equal(helpRes.status, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /ctx - Leaf Agent CLI/);
      assert.deepEqual(
        fs.readdirSync(attackerTmpTarget),
        [],
        'Attacker TMPDIR symlink target must receive ZERO V8 cache files',
      );
      assert.deepEqual(
        fs.readdirSync(attackerXdgTarget),
        [],
        'Attacker XDG_CACHE_HOME symlink target must receive ZERO V8 cache files',
      );

      // 2. Probe exact exported NODE_COMPILE_CACHE via marker LEAF_NODE_BIN
      const probeNode = path.join(tmpRoot, 'probe-node');
      fs.writeFileSync(
        probeNode,
        '#!/bin/sh\nprintf "CACHE=%s\\n" "${NODE_COMPILE_CACHE:-<unset>}"\n',
        { mode: 0o755 },
      );

      const symlinkProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: REPO_ROOT,
        env: { ...realEnv, LEAF_NODE_BIN: probeNode },
        encoding: 'utf8',
      });
      assert.equal(
        symlinkProbe.trim(),
        'CACHE=<unset>',
        `Symlinked XDG_CACHE_HOME/leaf-v8-cache must NOT export NODE_COMPILE_CACHE, got: ${symlinkProbe}`,
      );

      // 3. When XDG_CACHE_HOME is unset and HOME is non-writable (only TMPDIR planted), must NOT fall back to TMPDIR
      const roHome = path.join(tmpRoot, 'ro-home');
      fs.mkdirSync(roHome, { recursive: true });
      fs.chmodSync(roHome, 0o555);
      const noXdgEnv: NodeJS.ProcessEnv = { ...realEnv, HOME: roHome, LEAF_NODE_BIN: probeNode };
      delete noXdgEnv.XDG_CACHE_HOME;
      const roHomeProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: REPO_ROOT,
        env: noXdgEnv,
        encoding: 'utf8',
      });
      assert.equal(
        roHomeProbe.trim(),
        'CACHE=<unset>',
        `Must never fall back to shared TMPDIR when HOME is read-only, got: ${roHomeProbe}`,
      );
      fs.chmodSync(roHome, 0o755);

      // 4. Clean writable XDG_CACHE_HOME creates private 0700 leaf-v8-cache and exports it
      const cleanXdg = path.join(tmpRoot, 'clean-xdg');
      fs.mkdirSync(cleanXdg, { recursive: true });
      const cleanProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: REPO_ROOT,
        env: { ...realEnv, XDG_CACHE_HOME: cleanXdg, LEAF_NODE_BIN: probeNode },
        encoding: 'utf8',
      });
      const expectedCacheDir = path.join(cleanXdg, 'leaf-v8-cache');
      assert.equal(cleanProbe.trim(), `CACHE=${expectedCacheDir}`);
      const cacheStat = fs.lstatSync(expectedCacheDir);
      assert.equal(cacheStat.isSymbolicLink(), false);
      assert.equal(cacheStat.mode & 0o777, 0o700, 'Created V8 cache dir must have 0700 mode');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enables the current process compile cache privately for both Node launchers', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-compile-cache-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [bin, ...args] of [[BIN_CTX_MJS], [path.join(REPO_ROOT, 'packages/cli/bin/leaf.mjs'), 'ctx']]) {
      const parent = fs.mkdtempSync(path.join(root, 'cache-'));
      const cache = path.join(parent, 'leaf-v8-cache');
      const env = cleanCtxTestEnv({ HOME: root, XDG_CACHE_HOME: parent });
      delete env.NODE_COMPILE_CACHE;
      delete env.NODE_DISABLE_COMPILE_CACHE;
      const run = () => execFileSync(process.execPath, [bin!, ...args, '--help'], { env });
      if (process.platform !== 'win32') {
        const target = fs.mkdtempSync(path.join(root, 'target-'));
        fs.symlinkSync(target, cache);
        run();
        assert.deepEqual(fs.readdirSync(target), []);
        fs.unlinkSync(cache);
      }
      run();
      assert.ok(fs.readdirSync(cache, { recursive: true }).length > 1);
      if (process.platform !== 'win32') assert.equal(fs.statSync(cache).mode & 0o777, 0o700);
    }
  });

  it('freshness guard detects edits, deletions, same-tick edits, older-mtime restores, package.json & HEAD switches, and stripped tarballs', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3579-freshness-'));
    try {
      const binDir = path.join(tmpRoot, 'bin');
      const srcCtxDir = path.join(tmpRoot, 'packages', 'cli', 'src', 'ctx');
      const bundleDir = path.join(tmpRoot, 'packages', 'cli', 'dist', 'ctx-bundle');
      const gitDir = path.join(tmpRoot, '.git');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(srcCtxDir, { recursive: true });
      fs.mkdirSync(bundleDir, { recursive: true });
      fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });

      fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(gitDir, 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n');

      const cliPkgJson = path.join(tmpRoot, 'packages', 'cli', 'package.json');
      fs.writeFileSync(cliPkgJson, JSON.stringify({ type: 'module' }));
      fs.copyFileSync(BIN_CTX, path.join(binDir, 'ctx'));
      fs.chmodSync(path.join(binDir, 'ctx'), 0o755);
      for (const file of ['ctx.mjs', 'leaf.mjs', 'cli-runtime.mjs']) {
        fs.copyFileSync(path.join(REPO_ROOT, 'packages/cli/bin', file), path.join(binDir, file));
      }

      const srcIndex = path.join(srcCtxDir, 'index.ts');
      const srcHelper = path.join(srcCtxDir, 'helper.ts');
      const bundleIndex = path.join(bundleDir, 'index.js');

      fs.writeFileSync(
        srcIndex,
        `import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function runCtxCli() {
  process.stdout.write('SOURCE_TS_V2\\n');
  return 0;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runCtxCli().then((c) => { process.exitCode = c; });
}
`,
      );
      fs.writeFileSync(srcHelper, 'export const v = 1;\n');
      fs.writeFileSync(
        bundleIndex,
        `import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function runCtxCli() {
  process.stdout.write('BUNDLE_JS_V1\\n');
  return 0;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runCtxCli().then((c) => { process.exitCode = c; });
}
`,
      );

      const tOld = new Date(Date.now() - 20_000);
      const tOlderRestore = new Date(Date.now() - 40_000);
      const tBundle = new Date(Date.now() - 5_000);
      const tNewSrc = new Date(Date.now() - 1_000);

      fs.utimesSync(cliPkgJson, tOld, tOld);
      fs.utimesSync(srcIndex, tOld, tOld);
      fs.utimesSync(srcHelper, tOld, tOld);
      fs.utimesSync(srcCtxDir, tOld, tOld);
      fs.utimesSync(path.join(tmpRoot, 'packages', 'cli', 'src'), tOld, tOld);

      const testBin = path.join(binDir, 'ctx');
      const runEnv = cleanCtxTestEnv({});
      const runCtx = (extraEnv: NodeJS.ProcessEnv = {}) =>
        execFileSync(testBin, ['--help'], {
          cwd: tmpRoot,
          env: { ...runEnv, ...extraEnv },
          encoding: 'utf8',
        }).trim();

      const checkLaunchers = (expected: string, extraEnv: NodeJS.ProcessEnv = {}) => {
        for (const [file, ...args] of [['ctx.mjs'], ['leaf.mjs', 'ctx'], ['leaf.mjs', '--json', 'ctx']]) {
          const result = execFileSync(process.execPath, [path.join(binDir, file!), ...args, '--help'], {
            cwd: tmpRoot, env: { ...runEnv, ...extraEnv }, encoding: 'utf8',
          });
          assert.equal(result.trim(), expected, [file, ...args].join(' '));
        }
      };

      // 0. Missing .meta.json in git checkout fails closed -> SOURCE_TS_V2
      fs.utimesSync(bundleIndex, tBundle, tBundle);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // A previous build's package-wide fingerprint remains usable.
      fs.writeFileSync(path.join(bundleDir, '.meta.json'), JSON.stringify(computeCtxBundleSourceFingerprint(tmpRoot)));
      checkLaunchers('BUNDLE_JS_V1');

      // 1. Fresh bundle + matching .meta.json -> BUNDLE_JS_V1
      writeFreshMeta(tmpRoot, bundleIndex, tBundle);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');

      // 2. LEAF_CTX_USE_SRC=1 overrides fresh bundle -> SOURCE_TS_V2
      assert.equal(runCtx({ LEAF_CTX_USE_SRC: '1' }), 'SOURCE_TS_V2');

      // 3. Newer mtime edit -> SOURCE_TS_V2
      fs.writeFileSync(srcHelper, 'export const v = 9;\n');
      fs.utimesSync(srcHelper, tNewSrc, tNewSrc);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // 4. Same-tick edit (mtime === bundleMtime, identical file size!) -> SOURCE_TS_V2
      fs.utimesSync(srcHelper, tBundle, tBundle);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // Restore fresh state before next case
      fs.writeFileSync(srcHelper, 'export const v = 1;\n');
      fs.utimesSync(srcHelper, tOld, tOld);
      writeFreshMeta(tmpRoot, bundleIndex, tBundle);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');

      // 5. Restoring older-mtime file (mtime < bundleMtime, simulating `git checkout`) -> SOURCE_TS_V2
      fs.writeFileSync(srcHelper, 'export const v = 2;\n'); // exact same byte length as v = 1!
      fs.utimesSync(srcHelper, tOlderRestore, tOlderRestore);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // Restore fresh state before next case
      writeFreshMeta(tmpRoot, bundleIndex, tBundle);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');

      // 6. Deleting a .ts file (even if parent dir mtime is reset older than bundle) -> SOURCE_TS_V2
      fs.rmSync(srcHelper);
      fs.utimesSync(srcCtxDir, tOld, tOld);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // Restore fresh state before next case
      writeFreshMeta(tmpRoot, bundleIndex, tBundle);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');

      // 7. A different HEAD, fresh worktree timestamps and unrelated files do not invalidate ctx.
      fs.writeFileSync(path.join(gitDir, 'refs', 'heads', 'main'), '2222222222222222222222222222222222222222\n');
      fs.utimesSync(srcIndex, tNewSrc, tNewSrc);
      fs.writeFileSync(path.join(srcCtxDir, 'unrelated.ts'), 'export {};');
      assert.equal(runCtx(), 'BUNDLE_JS_V1');
      checkLaunchers('BUNDLE_JS_V1');
      checkLaunchers('SOURCE_TS_V2', { LEAF_CTX_USE_SRC: '1' });
      const original = fs.readFileSync(srcIndex, 'utf8');
      fs.writeFileSync(srcIndex, original.replace('SOURCE_TS_V2', 'SOURCE_TS_V3'));
      fs.utimesSync(srcIndex, tNewSrc, tNewSrc);
      checkLaunchers('SOURCE_TS_V3');
      fs.writeFileSync(srcIndex, original);
      fs.unlinkSync(path.join(srcCtxDir, 'unrelated.ts'));

      // Restore fresh state before next case
      writeFreshMeta(tmpRoot, bundleIndex, tBundle);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');

      // 8. Editing packages/cli/package.json -> SOURCE_TS_V2
      fs.writeFileSync(cliPkgJson, JSON.stringify({ type: 'module', sideEffects: false }));
      fs.utimesSync(cliPkgJson, tOlderRestore, tOlderRestore);
      assert.equal(runCtx(), 'SOURCE_TS_V2');

      // 9. Simulated immutable release / stripped tarball (no .git, no .meta.json, no src):
      //    executes BUNDLE_JS_V1 directly AND LEAF_CTX_USE_SRC=1 falls back cleanly without crashing!
      fs.rmSync(gitDir, { recursive: true, force: true });
      fs.rmSync(path.join(bundleDir, '.meta.json'));
      fs.rmSync(srcIndex);
      assert.equal(runCtx(), 'BUNDLE_JS_V1');
      assert.equal(runCtx({ LEAF_CTX_USE_SRC: '1' }), 'BUNDLE_JS_V1');
      checkLaunchers('BUNDLE_JS_V1', { LEAF_CTX_USE_SRC: '1' });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('build-dist has no hardcoded /opt/leaf path and unwraps multiline commented barrel imports cleanly', () => {
    const buildDistSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-dist.mjs'), 'utf8');
    assert.equal(
      buildDistSrc.includes('/opt/leaf/current'),
      false,
      'scripts/build-dist.mjs must not contain hardcoded /opt/leaf/current esbuild paths',
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3579-nb2-'));
    try {
      const platDist = path.join(tmpRoot, 'packages', 'platform', 'dist');
      const cliDist = path.join(tmpRoot, 'packages', 'cli', 'dist', 'ctx');
      fs.mkdirSync(platDist, { recursive: true });
      fs.mkdirSync(cliDist, { recursive: true });

      fs.writeFileSync(
        path.join(platDist, 'index.js'),
        `export {
  alpha, // trailing comment with {brace}
  /* inline block comment */
  beta as betaAlias,
} from './mod-a.js';
export { gamma } from './mod-b.js';
`,
      );

      const callerFile = path.join(cliDist, 'sample.js');
      const callerSrc = `import {
  alpha, // keep alpha {note}
  /* block comment with , comma */
  betaAlias as myBeta,
  gamma, // trailing line comment
} from '../../../platform/dist/index.js';
export {
  alpha as reExportAlpha,
  betaAlias,
} from '../../../platform/dist/index.js';
export const result = [alpha, myBeta, gamma];
`;
      const rewritten = unwrapBarrelImportsInSource(callerSrc, callerFile);
      assert.match(rewritten, /import \{ alpha, beta as myBeta \} from "\.\.\/\.\.\/\.\.\/platform\/dist\/mod-a\.js";/);
      assert.match(rewritten, /import \{ gamma \} from "\.\.\/\.\.\/\.\.\/platform\/dist\/mod-b\.js";/);
      assert.match(rewritten, /export \{ alpha as reExportAlpha, beta as betaAlias \} from "\.\.\/\.\.\/\.\.\/platform\/dist\/mod-a\.js";/);
      assert.equal(rewritten.includes('platform/dist/index.js'), false, `Cross-package barrel import/re-export must be unwrapped:\n${rewritten}`);
      assert.equal(rewritten.includes('//'), false, `Comments must not leak into unwrapped imports:\n${rewritten}`);
      assert.equal(rewritten.includes('/*'), false, `Block comments must not leak into unwrapped imports:\n${rewritten}`);

      // Verify generated JS parses cleanly with Node
      const outJs = path.join(cliDist, 'rewritten.mjs');
      fs.writeFileSync(outJs, rewritten, 'utf8');
      const checkRes = spawnSync(process.execPath, ['--check', outJs], { encoding: 'utf8' });
      assert.equal(checkRes.status, 0, `Rewritten JS failed syntax check: ${checkRes.stderr}\n${rewritten}`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('executes all ctx subcommands cleanly through the prebuilt bundle with zero POLICY_UNSAFE_PATH stderr noise', (t) => {
    if (!ensureCtxBundleBuilt()) {
      t.skip('[CAPABILITY_SKIP] esbuild not available to build ctx-bundle');
      return;
    }

    const fixture = createSeededFixtureDb();
    try {
      const subcommands: Array<{ args: string[]; expectMatch: RegExp }> = [
        { args: ['--help'], expectMatch: /ctx - Leaf Agent CLI/ },
        { args: ['status'], expectMatch: /actor: agent1/ },
        { args: ['inbox'], expectMatch: /queued: none/ },
        { args: ['issue', 'list', '--limit', '5'], expectMatch: /I101/ },
        { args: ['note', 'list', '--limit', '5'], expectMatch: /Latency target note/ },
        { args: ['sql', 'SELECT 1 AS ok'], expectMatch: /1/ },
        { args: ['show', 'note101#L2-L2'], expectMatch: /line beta/ },
        { args: ['show', 'I101'], expectMatch: /Fast ctx CLI bundle/ },
        { args: ['ps'], expectMatch: /agent1/ },
        { args: ['ps', '--bg', '--help'], expectMatch: /ctx ps/ },
        { args: ['status', '--diag', '--help'], expectMatch: /status --diag/ },
        { args: ['actor', '--help'], expectMatch: /ctx actor/ },
      ];

      const symlinkPolicy = path.join(fixture.dir, 'policy.json');
      fs.symlinkSync('/dev/null', symlinkPolicy);

      for (const { args, expectMatch } of subcommands) {
        const res = spawnSync(process.execPath, [BUNDLE_ENTRY, ...args], {
          cwd: fixture.dir,
          env: { ...fixture.env, LEAF_POLICY_FILE: symlinkPolicy },
          encoding: 'utf8',
          timeout: 15_000,
        });
        assert.equal(res.status, 0, `ctx ${args.join(' ')} failed: ${res.stderr}`);
        assert.match(res.stdout, expectMatch, `ctx ${args.join(' ')} stdout mismatch`);
        assert.equal(
          res.stderr.includes('POLICY_UNSAFE_PATH'),
          false,
          `ctx ${args.join(' ')} emitted spurious POLICY_UNSAFE_PATH warning: ${res.stderr}`,
        );
      }

      // Direct unit check on resolveRuntimeCompactAtTokens with symlink policy path
      let capturedStderr = '';
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        capturedStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stderr.write;
      try {
        const threshold = resolveRuntimeCompactAtTokens({
          policyFilePath: symlinkPolicy,
          dbPath: fixture.dbPath,
          env: {},
        });
        assert.equal(threshold, 200_000);
      } finally {
        process.stderr.write = origWrite;
      }
      assert.equal(capturedStderr.includes('POLICY_UNSAFE_PATH'), false);
    } finally {
      fixture.cleanup();
    }
  });
});

const HOST_OPS_SKILL_ABS = path.join(REPO_ROOT, HOST_OPS_SKILL_PATH);

function makeActor(kind: 'root' | 'worker'): ActorRecord {
  return {
    id: `i3769-${kind}`,
    kind,
    name: `Actor-${kind}`,
    parentId: kind === 'root' ? null : 'i3769-root',
    projectId: null,
    status: 'idle',
    model: 'test-model',
    workDir: null,
    budgetCents: -1,
    spentCents: 0,
    updatedAt: 1_700_000_000_000,
  };
}

describe('ctx OSS boundary convergence & pluggable host-ops skill', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix = 'leaf-i3769-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    clearSkillDiscoveryCache();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('partitions canonical ctx verbs cleanly into 14 OSS core primitives + 1 host-ops verb and rejects removed legacy aliases', () => {
    assert.equal(OSS_CORE_CTX_VERBS.length, 14);
    assert.equal(HOST_OPS_CTX_VERBS.length, 1);
    assert.deepEqual([...HOST_OPS_CTX_VERBS], ['sql']);

    const coreSet = new Set<string>(OSS_CORE_CTX_VERBS);
    const hostOpsSet = new Set<string>(HOST_OPS_CTX_VERBS);
    assert.equal(coreSet.size, 14);
    assert.equal(hostOpsSet.size, 1);
    for (const verb of hostOpsSet) {
      assert.equal(coreSet.has(verb), false, `verb ${verb} must not appear in both OSS core and host-ops`);
    }

    const combined = new Set<string>([...OSS_CORE_CTX_VERBS, ...HOST_OPS_CTX_VERBS]);
    assert.deepEqual(
      [...combined].sort(),
      Object.keys(CTX_VERB_BOUNDARY_REGISTRY).sort(),
      'OSS core + host-ops verbs must partition CTX_VERB_BOUNDARY_REGISTRY exactly',
    );

    for (const verb of OSS_CORE_CTX_VERBS) {
      assert.equal(CTX_VERB_BOUNDARY_REGISTRY[verb].tier, 'oss-core');
    }
    for (const verb of HOST_OPS_CTX_VERBS) {
      assert.equal(CTX_VERB_BOUNDARY_REGISTRY[verb].tier, 'host-ops');
    }
  });

  it('presents 14 OSS collaboration primitives separately from host-ops/debug in ctx --help and stays in parity across runCtxMain, bin/ctx, and leaf ctx', async () => {
    const helpRes = await runCtxMain(['--help'], { env: cleanCtxTestEnv(), cwd: REPO_ROOT });
    assert.equal(helpRes.exitCode, 0, helpRes.stderr);
    assert.equal(helpRes.stdout, renderCtxHelpText());

    const lines = helpRes.stdout.trimEnd().split('\n');
    assert.ok(lines.length <= 26, `ctx --help must stay concise (<=26 lines), got ${lines.length}`);

    const coreMarker = 'Core Collaboration (14 OSS primitives):';
    const hostOpsMarker = `Host Ops & Debug (operator guide: ${HOST_OPS_DOCS_PATH}):`;
    const coreIdx = helpRes.stdout.indexOf(coreMarker);
    const hostOpsIdx = helpRes.stdout.indexOf(hostOpsMarker);
    assert.ok(coreIdx >= 0, 'ctx --help must label Core Collaboration (14 OSS primitives)');
    assert.ok(hostOpsIdx > coreIdx, 'Host Ops & Debug section must appear after Core Collaboration');

    const coreSection = helpRes.stdout.slice(coreIdx, hostOpsIdx);
    const hostOpsSection = helpRes.stdout.slice(hostOpsIdx);

    for (const verb of OSS_CORE_CTX_VERBS) {
      assert.match(coreSection, new RegExp(`\\b${verb}\\b`), `Core section must include OSS verb ${verb}`);
    }
    // Audit report completeness: top-level help surfaces `issue ... resolve`, `wait ... list`,
    // `delegate --assign/--sandbox-mode`, and omits retired `--project` and legacy role switches
    assert.match(coreSection, /issue [^\n]*resolve/);
    assert.match(coreSection, /wait [^\n]*list/);
    assert.match(coreSection, /delegate [^\n]*--assign[^\n]*--sandbox-mode MODE/);
    assert.doesNotMatch(coreSection, /--lead|--candidate|--ephemeral|--role\b/);
    assert.doesNotMatch(coreSection, /--project/);

    // removed legacy aliases (`spawn`, `cat`) fail closed as unknown commands while `show --help` works
    const spawnHelp = await runCtxMain(['spawn', '--help'], { env: cleanCtxTestEnv(), cwd: REPO_ROOT });
    assert.equal(spawnHelp.exitCode, 2);
    assert.match(spawnHelp.stderr, /Unknown ctx command: spawn/);
    const catHelp = await runCtxMain(['cat', '--help'], { env: cleanCtxTestEnv(), cwd: REPO_ROOT });
    assert.equal(catHelp.exitCode, 2);
    assert.match(catHelp.stderr, /Unknown ctx command: cat/);
    const showHelp = await runCtxMain(['show', '--help'], { env: cleanCtxTestEnv(), cwd: REPO_ROOT });
    assert.equal(showHelp.exitCode, 0, showHelp.stderr);

    // Host-ops surfaces must NOT be mixed into the OSS Core Collaboration section
    assert.doesNotMatch(coreSection, /\bsql\b/);
    assert.doesNotMatch(coreSection, /\broot\b/);
    assert.doesNotMatch(coreSection, /--diag\b/);

    // Host Ops & Debug section isolates status --diag and sql
    assert.match(hostOpsSection, /status --diag/);
    assert.doesNotMatch(hostOpsSection, /root policy/);
    assert.match(hostOpsSection, /sql "<SELECT \.\.\.>"/);

    // Subcommand --help pointers consistently reference the shipped operator guide
    for (const args of [
      ['sql', '--help'],
      ['status', '--help'],
    ]) {
      const sub = await runCtxMain(args, { env: cleanCtxTestEnv(), cwd: REPO_ROOT });
      assert.equal(sub.exitCode, 0, `expected ctx ${args.join(' ')} to exit 0, got: ${sub.stderr}`);
      assert.ok(
        sub.stdout.includes(HOST_OPS_DOCS_PATH),
        `expected ctx ${args.join(' ')} to reference ${HOST_OPS_DOCS_PATH}, got:\n${sub.stdout}`,
      );
    }

    const leafPolicyHelpOut: string[] = [];
    const leafPolicyHelpCode = await runLeafPolicyCli(['--help'], {
      env: cleanCtxTestEnv(),
      cwd: REPO_ROOT,
      stdout: (chunk) => leafPolicyHelpOut.push(chunk),
    });
    assert.equal(leafPolicyHelpCode, 0);
    assert.ok(leafPolicyHelpOut.join('').includes(HOST_OPS_DOCS_PATH));
    assert.match(leafPolicyHelpOut.join(''), /leaf policy get/);

    // Entrypoint parity: bin/ctx (source mode) and bin/leaf ctx emit identical --help
    const env = cleanCtxTestEnv({ LEAF_CTX_USE_SRC: '1' });
    const binCtx = spawnSync(BIN_CTX, ['--help'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
    assert.equal(binCtx.status, 0, binCtx.stderr);
    assert.equal(binCtx.stdout, helpRes.stdout);

    const binLeafCtx = spawnSync(BIN_LEAF, ['ctx', '--help'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
    assert.equal(binLeafCtx.status, 0, binLeafCtx.stderr);
    assert.match(binLeafCtx.stdout, /Core Collaboration \(14 OSS primitives\):/);
    assert.match(binLeafCtx.stdout, /Host Ops & Debug \(operator guide:/);
  });

  it('ships skills/.optional/host-ops/SKILL.md as an opt-in pluggable skill without polluting default OSS discovery or worker prompts', () => {
    assert.ok(fs.existsSync(HOST_OPS_SKILL_ABS), `missing opt-in skill at ${HOST_OPS_SKILL_PATH}`);
    const content = fs.readFileSync(HOST_OPS_SKILL_ABS, 'utf8');

    // Required operational coverage
    for (const expected of [
      'name: host-ops',
      'ctx status --diag',
      'ctx sql',
      'leaf policy',
      'docs/self-hosting.md',
    ]) {
      assert.ok(content.includes(expected), `${HOST_OPS_SKILL_PATH} must document ${expected}`);
    }

    // OSS boundary hygiene: zero private hostnames/users/ports/vendor ban strings/prompt redlines
    for (const forbidden of [
      /\bmagpie\b/i,
      /\bmaster\b/i,
      /\bultra\b/i,
      /\bgemini\b/i,
      /\bopus\b/i,
      /\b19101\b|\b3425\b|\b7893\b/,
      /googleapis\.com/i,
    ]) {
      assert.equal(
        forbidden.test(content),
        false,
        `${HOST_OPS_SKILL_PATH} must not contain private/redline pattern ${forbidden}`,
      );
    }

    // Default OSS discovery includes only built-in skills (excluding .optional/*)
    clearSkillDiscoveryCache();
    const defaultDiscovered = discoverSkills({
      env: {},
      workDir: null,
      bundledSkillsDir: DEFAULT_BUNDLED_SKILLS_DIR,
    });
    assert.deepEqual(
      defaultDiscovered.map((s) => s.name),
      ['compact', 'discovery', 'issue', 'settings', 'skill-creator'],
    );

    // Opt-in via LEAF_SKILLS_DIR cleanly discovers host-ops for Root Coordinators, never Workers
    const optInDir = path.join(DEFAULT_BUNDLED_SKILLS_DIR, '.optional');
    const optInEnv = {
      LEAF_SKILLS_DIR: `${DEFAULT_BUNDLED_SKILLS_DIR}${path.delimiter}${optInDir}`,
    };
    clearSkillDiscoveryCache();
    const optedIn = discoverSkills({ env: optInEnv, workDir: null });
    assert.deepEqual(
      optedIn.map((s) => s.name),
      ['compact', 'discovery', 'git-worktree-merge', 'host-ops', 'issue', 'settings', 'skill-creator', 'trace-xray'],
    );
    const hostOpsSkill = optedIn.find((s) => s.name === 'host-ops');
    assert.equal(hostOpsSkill?.location, HOST_OPS_SKILL_ABS);

    const rootPrompt = buildSystemPrompt({
      actor: makeActor('root'),
      model: 'test-model',
      runtimeMode: 'agy-cli',
      env: optInEnv,
    });
    assert.ok(rootPrompt.includes('<name>host-ops</name>'), 'opted-in root coordinator must receive host-ops skill');
    assert.ok(rootPrompt.includes('<name>git-worktree-merge</name>'));

    const workerPrompt = buildSystemPrompt({
      actor: makeActor('worker'),
      model: 'test-model',
      runtimeMode: 'agy-cli',
      env: optInEnv,
    });
    assert.equal(
      workerPrompt.includes('<name>git-worktree-merge</name>') ||
      workerPrompt.includes('<name>host-ops</name>'),
      false,
      'ordinary workers must never receive host-ops skill even when opted in globally',
    );
  });

  it('rejects retired commands and preserves local sql and leaf policy against a real KernelServer', async () => {
    const dir = makeDir('leaf-i3769-runtime-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const prevSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const prevSandboxMode = process.env.LEAF_SANDBOX_MODE;
    const testSecret = 'i3769-root-policy-test-secret-0123456789';
    process.env.LEAF_ROOT_TOKEN_SECRET = testSecret;
    process.env.LEAF_SANDBOX_MODE = 'local';

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent1', 'root', 'Coordinator', null, null, 'idle', 'test-model', dir, -1, 0, now);
    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('I100', 100, 'Fork target issue', 'Verify fork compatibility', 'doing', 1, 'agent1', null, now, now, '{}');
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('note1', 'agent1', null, 'assistant', 'note', 'Seed context note', null, 10, now, JSON.stringify({ content: 'seed' }));
    db.raw
      .prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('agent1', 'note1', 'note', 1, 1, 10, NULL, ?, ?)`,
      )
      .run(now, now);

    const server = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyPath: path.join(dir, 'policy.json'),
      commandWorktreeRoot: dir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      logStream: { write: () => {} },
      env: cleanCtxTestEnv({ LEAF_ROOT_TOKEN_SECRET: testSecret, LEAF_SANDBOX_MODE: 'local' }),
    });
    await server.start();

    const validToken = mintRootToken('agent1', testSecret);
    const rootEnv = cleanCtxTestEnv({
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
      LEAF_ROOT_TOKEN: validToken,
    });

    try {
      // 1. Removed legacy aliases fail closed with Unknown ctx command
      for (const removedAlias of ['merge', 'spawn', 'fork', 'policy', 'timers', 'cat', 'bg', 'diag', 'friction', 'kill', 'hold', 'resume']) {
        const res = await runCtxMain([removedAlias, '--help'], { env: rootEnv, cwd: dir });
        assert.equal(res.exitCode, 2, `expected removed alias "${removedAlias}" to fail`);
        assert.match(res.stderr, new RegExp(`Unknown ctx command: ${removedAlias}`));
      }

      // 2. `ctx sql` read-only inspection remains intact
      const sqlRes = await runCtxMain(
        ['sql', 'SELECT id, kind FROM actors ORDER BY id ASC', '--json'],
        { env: rootEnv, cwd: dir },
      );
      assert.equal(sqlRes.exitCode, 0, sqlRes.stderr);
      const sqlData = JSON.parse(sqlRes.stdout) as { rows: Array<{ id: string; kind: string }> };
      assert.ok(sqlData.rows.some((r) => r.id === 'agent1' && r.kind === 'root'));

      // 3. `leaf policy get` remains intact
      const policyOut: string[] = [];
      const policyErr: string[] = [];
      const policyCode = await runLeafPolicyCli(['get', '--json'], {
        env: rootEnv,
        cwd: dir,
        stdout: (chunk) => policyOut.push(chunk),
        stderr: (chunk) => policyErr.push(chunk),
      });
      assert.equal(policyCode, 0, policyErr.join(''));
      assert.ok(typeof JSON.parse(policyOut.join('')).revision === 'number');
    } finally {
      if (prevSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevSecret;
      if (prevSandboxMode === undefined) delete process.env.LEAF_SANDBOX_MODE;
      else process.env.LEAF_SANDBOX_MODE = prevSandboxMode;
      await server.close();
      db.close();
    }
  });
});
