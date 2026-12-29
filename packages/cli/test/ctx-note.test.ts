import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  DREAM_PIN_CAPABILITY,
  createWorkerCapabilityProxy,
  sanitizeWorkerKernelRequest,
} from '../../execd/src/index.ts';
import {
  isActorAuthorizedForAllPinnedAudit,
  isPinnedScopeVisibleToWorkers,
  listAllPinnedNotes,
  type AllPinnedNoteRecord,
} from '../../store/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { captureCtx, runCtx } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx note CLI & pinned-note audit contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-note-');
  afterEach(() => tmp.cleanup());

  async function createRootKernel(extraActors: Array<Record<string, unknown>> = []) {
    const fx = await startCtxKernel({
      dir: tmp.makeDir(),
      actors: [
        { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon' },
        ...extraActors,
      ],
    });
    const countNotes = (): number =>
      Number(
        (fx.kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note'`).get() as { cnt: number })
          .cnt,
      );
    return { ...fx, countNotes };
  }

  it('supports pin/unpin/list/migrate-memories, guards mistyped subcommands, and exposes footprint in ctx status', async () => {
    const fx = await createRootKernel([
      { id: 'proj-cli', kind: 'worker', parentId: 'root', name: 'CLIProj', projectId: 'proj-cli', status: 'idle', model: 'gemini-4-neon' },
    ]);
    const env = fx.envFor('proj-cli');
    const rootEnv = fx.envFor('root');

    try {
      await assert.rejects(() => captureCtx(['note', 'create', '--title', 'Foo'], env, fx.dir), /Unknown flag|Unknown note subcommand/i);
      await assert.rejects(() => captureCtx(['note', 'create'], env, fx.dir), /Unknown note subcommand/i);

      const created = await captureCtx(
        ['note', '-m', 'Never leak secrets to logs', '--pin', '--scope', 'global', '--topic', 'Secrets', '--json'],
        rootEnv,
        fx.dir,
      );
      assert.equal(created.code, 0);
      const createdObj = JSON.parse(created.out) as { id: string; systemPin: boolean; scope: string };
      assert.equal(createdObj.systemPin, true);
      assert.equal(createdObj.scope, 'global');

      const plain = await captureCtx(['note', '-m', 'Keep builds fast', '--json'], env, fx.dir);
      const plainObj = JSON.parse(plain.out) as { id: string };
      const pinned = await captureCtx(
        ['note', 'pin', plainObj.id, '--scope', 'actor:proj-cli', '--topic', 'Builds', '--json'],
        env,
        fx.dir,
      );
      assert.equal(pinned.code, 0);
      assert.equal((JSON.parse(pinned.out) as { pinnedBy: string }).pinnedBy, 'proj-cli');

      const listRes = await captureCtx(['note', 'list', '--pinned', '--json'], env, fx.dir);
      const listed = JSON.parse(listRes.out) as Array<{ id: string; source: string; tokens: number }>;
      assert.equal(listed.length, 2);
      assert.ok(listed.every((n) => n.source === 'note' && n.tokens > 0));

      const status1 = await captureCtx(['status', '--json'], env, fx.dir);
      const st1 = JSON.parse(status1.out) as {
        pinnedNotes: { count: number; tokens: number };
        compactCount: number;
        dreamEvery: number;
        nextDreamIn: number | null;
      };
      assert.equal(st1.pinnedNotes.count, 2);
      assert.ok(st1.pinnedNotes.tokens > 0);
      assert.equal(st1.compactCount, 0);
      assert.equal(st1.nextDreamIn, null);

      const statusText = await captureCtx(['status'], env, fx.dir);
      assert.ok(statusText.out.includes('pinned_notes: 2 notes'));
      assert.doesNotMatch(statusText.out, /dream: next/);
      assert.ok(!statusText.out.includes('compacts:'));
      const rootStatus = await captureCtx(['status'], rootEnv, fx.dir);
      assert.doesNotMatch(rootStatus.out, /dream:/i);

      await captureCtx(['compact', '-m', 'First handoff', '--sources', createdObj.id], rootEnv, fx.dir);
      const st2 = JSON.parse((await captureCtx(['status', '--json'], rootEnv, fx.dir)).out) as {
        compactCount: number;
        nextDreamIn: number | null;
      };
      assert.equal(st2.compactCount, 1);
      assert.equal(st2.nextDreamIn, null);

      const unpinRes = await captureCtx(['note', 'unpin', plainObj.id, '--json'], env, fx.dir);
      assert.equal((JSON.parse(unpinRes.out) as { unpinned: boolean }).unpinned, true);
    } finally {
      await fx.close();
    }
  });

  it('rejects --scope / --topic / -t without --pin without creating any note', async () => {
    const fx = await createRootKernel();
    try {
      const rejectedCases: Array<{ label: string; argv: string[]; expectedErr: RegExp; exitCode?: number }> = [
        { label: '--scope alone without --pin', argv: ['note', '-m', 'policy note', '--scope', 'project:proj-a'], expectedErr: /--scope require --pin/i },
        { label: '--topic alone without --pin', argv: ['note', '-m', 'policy note', '--topic', 'Policy'], expectedErr: /--topic require --pin/i },
        { label: '-t shorthand without --pin', argv: ['note', '-m', 'policy note', '-t', 'Policy'], expectedErr: /-t require --pin/i },
        { label: '--scope + --topic without --pin', argv: ['note', '-m', 'policy note', '--scope', 'project:proj-a', '--topic', 'Policy'], expectedErr: /--scope\/--topic require --pin/i },
        { label: '--pinned is only for listing', argv: ['note', '-m', 'policy note', '--pinned'], expectedErr: /Unknown flag --pinned/i, exitCode: 2 },
        { label: '--system-pin=false + --scope', argv: ['note', '-m', 'policy note', '--system-pin=false', '--scope', 'project:proj-a'], expectedErr: /--scope require --pin/i },
      ];

      for (const tc of rejectedCases) {
        const res = await runCtxMain(tc.argv, { env: fx.envFor('root'), cwd: fx.dir });
        const wantExit = tc.exitCode ?? 1;
        assert.equal(res.exitCode, wantExit, `${tc.label}: expected exit code ${wantExit}, got ${res.exitCode}`);
        assert.match(res.stderr, tc.expectedErr, `${tc.label}: unexpected stderr: ${res.stderr}`);
        assert.equal(fx.countNotes(), 0, `${tc.label}: rejected command must not create any note`);
      }

      for (const badValArgs of [
        ['note', '-m', 'policy', '--system-pin', '--scope'],
        ['note', '-m', 'policy', '--system-pin', '--scope', ''],
        ['note', '-m', 'policy', '--system-pin', '--topic'],
        ['note', '-m', 'policy', '--system-pin', '--topic', '   '],
        ['note', '-m', 'policy', '--system-pin', '-t', ''],
        ['note', '-m', 'policy', '--sources'],
      ]) {
        const res = await runCtxMain(badValArgs, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 2, `expected failure for ${badValArgs.join(' ')}`);
        assert.match(res.stderr, /Missing value for --/i, `unexpected stderr: ${res.stderr}`);
        assert.equal(fx.countNotes(), 0, 'missing-value rejection must not create any note');
      }

      const okRes = await runCtxMain(
        ['note', '-m', 'Pinned rule', '--pin', '--scope', 'project:proj-a', '--topic', 'Policy', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okRes.exitCode, 0, okRes.stderr);
      const created = JSON.parse(okRes.stdout) as { id: string; systemPin: boolean; scope: string; topic: string };
      assert.equal(created.systemPin, true);
      assert.equal(created.scope, 'project:proj-a');
      assert.equal(created.topic, 'Policy');

      const row = fx.kdb.raw.prepare(`SELECT meta FROM messages_meta WHERE id = ?`).get(created.id) as { meta: string };
      const meta = JSON.parse(row.meta) as { systemPin?: boolean; scope?: string; topic?: string };
      assert.equal(meta.systemPin, true);
      assert.equal(meta.scope, 'project:proj-a');
      assert.equal(meta.topic, 'Policy');

      const traceRow = fx.kdb.raw.prepare(`SELECT pinned, expires_at FROM trace_index WHERE id = ?`).get(created.id) as {
        pinned: number;
        expires_at: number | null;
      };
      assert.equal(traceRow.pinned, 1);
      assert.equal(traceRow.expires_at, null);

      const combinedRes = await runCtxMain(
        ['note', '-m', 'Pinned rule 2', '--pin', '--system-pin', '--scope', 'project:proj-a', '-t', 'Ops', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(combinedRes.exitCode, 0, combinedRes.stderr);
      const combined = JSON.parse(combinedRes.stdout) as { systemPin: boolean; scope: string; topic: string };
      assert.equal(combined.systemPin, true);
      assert.equal(combined.scope, 'project:proj-a');
      assert.equal(combined.topic, 'Ops');

      const plainPinRes = await runCtxMain(['note', '-m', 'Actor pin', '--pin', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(plainPinRes.exitCode, 0, plainPinRes.stderr);
      const plainPin = JSON.parse(plainPinRes.stdout) as { id: string; systemPin?: boolean; scope: string };
      assert.equal(plainPin.systemPin, true);
      assert.equal(plainPin.scope, 'actor:root');
    } finally {
      await fx.close();
    }
  });

  it('rejects unknown flags and missing flag values on note pin/unpin/list/migrate-memories and enforces kernel RPC consistency', async () => {
    const fx = await createRootKernel();
    try {
      const plain = await runCtxMain(['note', '-m', 'Base note', '--json'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(plain.exitCode, 0, plain.stderr);
      const noteId = (JSON.parse(plain.stdout) as { id: string }).id;

      for (const [argv, errRe] of [
        [['note', 'pin', noteId, '--system-pin'], /Unknown flag --system-pin for "ctx note pin"/],
        [['note', 'pin', noteId, '--scope', ''], /Missing value for --scope/],
        [['note', 'pin', noteId, '--topic'], /Missing value for --topic/],
        [['note', 'unpin', noteId, '--bogus'], /Unknown flag --bogus for "ctx note unpin"/],
        [['note', 'unpin', noteId, '--reason', ''], /Missing value for --reason/],
        [['note', 'list', '--scope', 'global'], /Unknown flag --scope for "ctx note list"/],
      ] as const) {
        const res = await runCtxMain([...argv], { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 2, `expected exit 2 for ctx ${argv.join(' ')}`);
        assert.match(res.stderr, errRe);
      }

      const beforeNotes = fx.countNotes();
      for (const badNote of [
        { actorId: 'root', content: 'x', scope: 'project:proj-a' },
        { actorId: 'root', content: 'x', topic: 'Policy' },
        { actorId: 'root', content: 'x', systemPin: false, scope: 'project:proj-a', topic: 'Policy' },
        { actorId: 'root', content: 'x', pinnedBy: 'root' },
      ]) {
        await assert.rejects(
          () => fx.client.request({ op: 'note.create', note: badNote }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            assert.match(String(err), /without systemPin: true/);
            return true;
          },
        );
      }
      assert.equal(fx.countNotes(), beforeNotes, 'rejected kernel note.create must not write any note');
    } finally {
      await fx.close();
    }
  });

  it('classifies pinned-note visibility and enforces fail-closed authz on local DB and proxy/kernel paths', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir('leaf-i4330-pin-audit-'),
      actors: [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon' },
        { id: 'worker-1', kind: 'worker', parentId: 'agent1', projectId: 'proj-live-1', name: 'Worker1', status: 'idle', model: 'gemini-4-neon' },
        { id: 'worker-dead-1', kind: 'worker', parentId: 'agent1', projectId: 'proj-dead-1', name: 'DeadWorker', status: 'killed', model: 'gemini-4-neon' },
        { id: 'dream-w1', kind: 'worker', parentId: 'agent1', name: 'DreamWorker', status: 'idle', model: 'gemini-4-neon' },
      ],
    });
    const rootEnv = fx.envFor('agent1');
    const proxies: Array<{ close: () => Promise<void> }> = [];

    try {
      const now = Date.now();
      fx.db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
           VALUES ('dream-w1', 'agent1', 'dream', '{"text":"dream hygiene"}', ?, ?)`,
        )
        .run(now, now);

      for (const [msg, scope, topic] of [
        ['All deliverables for Owner must be written in Chinese', 'global', 'Chinese Delivery'],
        ['Use primary build host worker-node-2', '[{"roles":["project","root","worker"]}]', 'Primary Host'],
        ['Live project shared build rule', 'project:proj-live-1', 'Live Project Rule'],
        ['Specific worker-1 scratch reminder', 'actor:worker-1', 'Worker1 Specific'],
        ['Master-only account routing policy', 'actor:agent1', 'Account Routing'],
        ['Legacy build host rule', 'project:proj-dead-1', 'Old Host'],
        ['probe text', 'actor:agent8888', 'Probe'],
      ] as const) {
        await captureCtx(['note', '-m', msg, '--system-pin', '--scope', scope, '--topic', topic, '--json'], rootEnv, fx.dir);
      }

      assert.equal(isPinnedScopeVisibleToWorkers('global', ['agent1'], ['proj-live-1']), true);
      assert.equal(isPinnedScopeVisibleToWorkers('[{"roles":["project","root","worker"]}]', ['agent1'], ['proj-live-1']), true);
      assert.equal(isPinnedScopeVisibleToWorkers('project:proj-live-1', ['agent1'], ['proj-live-1']), true);
      assert.equal(isPinnedScopeVisibleToWorkers('project:proj-dead-1', ['agent1'], ['proj-live-1']), false);
      assert.equal(isPinnedScopeVisibleToWorkers('actor:agent1', ['agent1'], ['proj-live-1']), false);
      assert.equal(isPinnedScopeVisibleToWorkers('actor:worker-1', ['agent1'], ['proj-live-1']), false);
      assert.equal(isPinnedScopeVisibleToWorkers('[{"subtree":["agent1"],"exclude":["worker"]}]', ['agent1'], ['proj-live-1']), false);
      assert.equal(isPinnedScopeVisibleToWorkers('[{"subtree":["agent1"]}]', ['agent1'], ['proj-live-1']), true);

      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, 'agent1'), true);
      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, 'dream-w1'), true);
      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, 'worker-1'), false);
      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, 'worker-dead-1'), false);
      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, 'unregistered-actor'), false);
      assert.equal(isActorAuthorizedForAllPinnedAudit(fx.db.raw, ''), false);

      const allDirect = listAllPinnedNotes(fx.db.raw, 50);
      assert.equal(allDirect.length, 7);
      const byTopic = new Map(allDirect.map((r) => [r.topic, r]));
      assert.equal(byTopic.get('Chinese Delivery')?.workerVisible, true);
      assert.equal(byTopic.get('Chinese Delivery')?.visibility, 'worker-visible');
      assert.equal(byTopic.get('Primary Host')?.workerVisible, true);
      assert.equal(byTopic.get('Primary Host')?.visibility, 'worker-visible');
      assert.equal(byTopic.get('Live Project Rule')?.workerVisible, true);
      assert.equal(byTopic.get('Live Project Rule')?.visibility, 'worker-visible');
      assert.equal(byTopic.get('Live Project Rule')?.orphanedTarget, false);
      assert.equal(byTopic.get('Worker1 Specific')?.workerVisible, false);
      assert.equal(byTopic.get('Worker1 Specific')?.visibility, 'targeted-worker');
      assert.equal(byTopic.get('Worker1 Specific')?.orphanedTarget, false);
      assert.equal(byTopic.get('Account Routing')?.workerVisible, false);
      assert.equal(byTopic.get('Account Routing')?.visibility, 'root-only');
      assert.equal(byTopic.get('Account Routing')?.orphanedTarget, false);
      assert.equal(byTopic.get('Old Host')?.workerVisible, false);
      assert.equal(byTopic.get('Old Host')?.visibility, 'scoped');
      assert.equal(byTopic.get('Old Host')?.orphanedTarget, true);
      assert.equal(byTopic.get('Probe')?.workerVisible, false);
      assert.equal(byTopic.get('Probe')?.visibility, 'scoped');
      assert.equal(byTopic.get('Probe')?.orphanedTarget, true);

      const cliJson = await captureCtx(['note', 'list', '--pinned', '--all', '--json'], rootEnv, fx.dir);
      assert.equal(cliJson.code, 0);
      assert.equal((JSON.parse(cliJson.out) as AllPinnedNoteRecord[]).length, 7);

      const cliText = await captureCtx(['note', 'list', '--pinned', '--all'], rootEnv, fx.dir);
      assert.equal(cliText.code, 0);
      assert.match(cliText.out, /\[worker-visible\]\t\[project:proj-live-1\]/);
      assert.match(cliText.out, /\[targeted-worker\]\t\[actor:worker-1\]/);
      assert.match(cliText.out, /\[root-only\]\t\[actor:agent1\]/);
      assert.match(cliText.out, /\[scoped\] \[orphan\]\t\[project:proj-dead-1\]/);
      assert.match(cliText.out, /total: 7 pinned note\(s\) \(3 worker-visible, 2 orphaned\)/);

      await assert.rejects(() => captureCtx(['note', 'list', '--all'], rootEnv, fx.dir), /--all requires --pinned/);
      await assert.rejects(() => captureCtx(['note', 'list', '--pinned', '--all', '--actor', 'agent1'], rootEnv, fx.dir), /Cannot combine --all with --actor/);

      await assert.rejects(() => captureCtx(['note', 'list', '--pinned', '--all'], fx.envFor('worker-1'), fx.dir), /Forbidden:.*--pinned --all/i);
      await assert.rejects(() => captureCtx(['note', 'list', '--pinned', '--all'], fx.envFor('unregistered-actor'), fx.dir), /Forbidden:.*--pinned --all/i);

      const dreamLocalRes = await captureCtx(['note', 'list', '--pinned', '--all', '--json'], fx.envFor('dream-w1'), fx.dir);
      assert.equal(dreamLocalRes.code, 0);
      assert.equal((JSON.parse(dreamLocalRes.out) as AllPinnedNoteRecord[]).length, 7);

      const workerPolicyRes = sanitizeWorkerKernelRequest(
        { id: 'r1', op: 'note.list_pinned_all', limit: 50 },
        { actorId: 'worker-1', actorKind: 'worker', parentId: 'agent1' },
      );
      assert.equal(workerPolicyRes.ok, false);
      assert.equal(workerPolicyRes.code, 'PERMISSION_DENIED');

      const dreamPolicyRes = sanitizeWorkerKernelRequest(
        { id: 'r2', op: 'note.list_pinned_all', limit: 50 },
        {
          actorId: 'dream-w1',
          actorKind: 'worker',
          parentId: 'agent1',
          parentKind: 'root',
          isDreamWorker: true,
          capabilities: [DREAM_PIN_CAPABILITY],
        },
      );
      assert.equal(dreamPolicyRes.ok, true);

      const dreamProxySock = path.join(fx.dir, 'dream-proxy.sock');
      const dreamProxy = createWorkerCapabilityProxy({
        socketPath: dreamProxySock,
        upstreamSocketPath: fx.sockPath,
        actorId: 'dream-w1',
        actorKind: 'worker',
        parentId: 'agent1',
        parentKind: 'root',
        isDreamWorker: true,
        capabilities: [DREAM_PIN_CAPABILITY],
      });
      await dreamProxy.start();
      proxies.push(dreamProxy);

      const dreamSandboxedEnv = cleanCtxTestEnv({
        LEAF_CTX_PROXY_SOCK: dreamProxySock,
        LEAF_STATE_DB: path.join(fx.dir, 'nonexistent-sandboxed.db'),
        LEAF_TRACES_DIR: fx.tracesDir,
        LEAF_ACTOR_ID: 'dream-w1',
      });
      const dreamProxyCli = await captureCtx(['note', 'list', '--pinned', '--all', '--json'], dreamSandboxedEnv, fx.dir);
      assert.equal(dreamProxyCli.code, 0);
      assert.equal((JSON.parse(dreamProxyCli.out) as AllPinnedNoteRecord[]).length, 7);

      const workerProxySock = path.join(fx.dir, 'worker-proxy.sock');
      const workerProxy = createWorkerCapabilityProxy({
        socketPath: workerProxySock,
        upstreamSocketPath: fx.sockPath,
        actorId: 'worker-1',
        actorKind: 'worker',
        parentId: 'agent1',
        parentKind: 'root',
      });
      await workerProxy.start();
      proxies.push(workerProxy);

      const workerSandboxedEnv = cleanCtxTestEnv({
        LEAF_CTX_PROXY_SOCK: workerProxySock,
        LEAF_STATE_DB: path.join(fx.dir, 'nonexistent-sandboxed.db'),
        LEAF_TRACES_DIR: fx.tracesDir,
        LEAF_ACTOR_ID: 'worker-1',
      });
      await assert.rejects(() => captureCtx(['note', 'list', '--pinned', '--all'], workerSandboxedEnv, fx.dir), /not permitted|Forbidden/i);

      await assert.rejects(() => fx.client.request({ op: 'note.list_pinned_all', callerActorId: 'worker-1' }), /Forbidden/i);
      await assert.rejects(() => fx.client.request({ op: 'note.list_pinned_all' }), /Forbidden/i);
    } finally {
      for (const p of proxies) await p.close().catch(() => {});
      await fx.close();
    }
  });

  it('rejects ctx memory and ctx overview with clear migration pointers and removes Kernel memory.set/memory.delete RPCs', async () => {
    const fx = await createRootKernel([
      { id: 'agent-mem-drop', kind: 'root', name: 'Mem Drop Root', status: 'idle' },
    ]);
    const env = fx.envFor('agent-mem-drop');

    try {
      for (const args of [['memory'], ['memory', 'list'], ['memory', 'set', '--topic', 'x'], ['memory', 'drop', 'm1'], ['memory', '--help']]) {
        const res = await runCtxMain(args, { cwd: fx.dir, env });
        assert.equal(res.exitCode, 2, `expected ctx ${args.join(' ')} to fail fast`);
        assert.match(res.stderr, /Unknown ctx command: memory/);
      }

      for (const args of [['overview'], ['overview', 'get'], ['overview', 'set', '--id', 'ov1'], ['overview', '--help']]) {
        const res = await runCtxMain(args, { cwd: fx.dir, env });
        assert.equal(res.exitCode, 2, `expected ctx ${args.join(' ')} to fail fast`);
        assert.match(res.stderr, /Unknown ctx command: overview/);
      }

      assert.equal(
        fx.kdb.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).get(),
        undefined,
        'retired memories table must not exist on fresh DBs',
      );

      const client = new KernelClient(fx.sockPath);
      await client.connect();
      try {
        await assert.rejects(
          () =>
            client.request({
              op: 'memory.set',
              callerActorId: 'agent-mem-drop',
              memory: {
                id: 'mem-cli-drop-1',
                scope: 'project:agent-mem-drop',
                topic: 'RPC drop target',
                content: 'Remove me via memory.drop RPC',
                sourceIds: [],
              },
            } as never),
          /Unknown op: memory\.set/,
        );

        await assert.rejects(
          () =>
            client.request({
              op: 'memory.delete',
              memoryId: 'mem-cli-drop-1',
            } as never),
          /Unknown op: memory\.delete/,
        );
      } finally {
        await client.close();
      }
    } finally {
      await fx.close();
    }
  });

  it('ctx note pins in memory via --pin and the legacy alias, respecting worker scope', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-f7-note-pin-'));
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
      .run('agent-note-test', 'worker', 'note-worker', 'agent1', 'proj-1', 'running', 'test-model', dir, 1000, 0, now);

    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      logStream: { write: () => {} },
    });
    await kernel.start();

    const env: NodeJS.ProcessEnv = {
      ...cleanCtxTestEnv(),
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: kernelSock,
      LEAF_ACTOR_ID: 'agent-note-test',
    };

    try {
      const unpinned = await runCtxMain(
        ['note', '-m', 'ephemeral observation', '--id', 'note-unpinned', '--json'],
        { cwd: dir, env },
      );
      assert.equal(unpinned.exitCode, 0, unpinned.stderr);
      const unpinnedRow = db.raw
        .prepare(`SELECT pinned FROM trace_index WHERE id = ?`)
        .get('note-unpinned') as { pinned: number } | undefined;
      assert.ok(unpinnedRow, 'expected trace_index row for note-unpinned');
      assert.equal(unpinnedRow.pinned, 0, 'default ctx note without --pin must have pinned=0');

      const pinnedShort = await runCtxMain(
        ['note', '-m', 'durable decision', '--id', 'note-pinned-short', '--pin'],
        { cwd: dir, env },
      );
      assert.equal(pinnedShort.exitCode, 0, pinnedShort.stderr);
      assert.match(pinnedShort.stdout, /pinned in <memory>: actor:agent-note-test/);
      const pinnedShortRow = db.raw
        .prepare(`SELECT pinned FROM trace_index WHERE id = ?`)
        .get('note-pinned-short') as { pinned: number } | undefined;
      assert.ok(pinnedShortRow, 'expected trace_index row for note-pinned-short');
      assert.equal(pinnedShortRow.pinned, 1, 'ctx note --pin must have pinned=1');

      const pinnedLong = await runCtxMain(
        ['note', '-m', 'durable decision 2', '--id', 'note-pinned-long', '--system-pin', '--json'],
        { cwd: dir, env },
      );
      assert.equal(pinnedLong.exitCode, 0, pinnedLong.stderr);
      const pinnedLongRow = db.raw
        .prepare(`SELECT pinned FROM trace_index WHERE id = ?`)
        .get('note-pinned-long') as { pinned: number } | undefined;
      assert.ok(pinnedLongRow, 'expected trace_index row for note-pinned-long');
      assert.equal(pinnedLongRow.pinned, 1, 'ctx note --system-pin must have pinned=1');
      assert.equal(JSON.parse(pinnedLong.stdout).systemPin, true);

      const denied = await runCtxMain(['note', '--pin', '--scope', 'global', '-m', 'denied'], { cwd: dir, env });
      assert.notEqual(denied.exitCode, 0);
      assert.match(denied.stderr, /Forbidden/);

      const list = await runCtxMain(['note', 'list', '--pinned', '--json'], { cwd: dir, env });
      assert.equal(list.exitCode, 0, list.stderr);
      assert.deepEqual(JSON.parse(list.stdout).map((n: { id: string }) => n.id).sort(), ['note-pinned-long', 'note-pinned-short']);

      const help = await runCtxMain(['note', '--help'], { cwd: dir, env });
      assert.doesNotMatch(help.stdout, /--system-pin/);
    } finally {
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ctx actor set round-trips description, statusLine (--status / --status-line) via actor.patch while retired ctx project & ctx actor create|move fail fast', async () => {
    const fx = await createRootKernel([
      { id: 'worker-meta', kind: 'worker', name: 'Worker Meta', parentId: 'root', status: 'idle', model: 'delegate:agy' },
    ]);
    const env = fx.envFor('root');

    try {
      const setRoot = await runCtx(
        ['actor', 'set', 'root', '--description', 'Master coordinator', '--status-line', 'Shipping F10', '--json'],
        env,
        fx.dir,
      );
      assert.equal(setRoot.exitCode, 0, setRoot.stderr);

      const rootRow = fx.kdb.raw
        .prepare('SELECT description, status_line, status FROM actors WHERE id = ?')
        .get('root') as { description: string | null; status_line: string | null; status: string };
      assert.equal(rootRow.description, 'Master coordinator');
      assert.equal(rootRow.status_line, 'Shipping F10');
      assert.equal(rootRow.status, 'idle');

      const setWorker1 = await runCtx(
        [
          'actor',
          'set',
          'worker-meta',
          '-d',
          'Core worker',
          '--status',
          'Active slice',
          '--json',
        ],
        env,
        fx.dir,
      );
      assert.equal(setWorker1.exitCode, 0, setWorker1.stderr);

      const workerRow1 = fx.kdb.raw
        .prepare('SELECT description, status_line, status FROM actors WHERE id = ?')
        .get('worker-meta') as {
        description: string | null;
        status_line: string | null;
        status: string;
      };
      assert.equal(workerRow1.description, 'Core worker');
      assert.equal(workerRow1.status_line, 'Active slice');
      assert.equal(workerRow1.status, 'idle');

      const setWorker2 = await runCtx(
        ['actor', 'set', 'worker-meta', '--status-line', 'Ready', '--json'],
        env,
        fx.dir,
      );
      assert.equal(setWorker2.exitCode, 0, setWorker2.stderr);

      const workerRow2 = fx.kdb.raw
        .prepare('SELECT description, status_line FROM actors WHERE id = ?')
        .get('worker-meta') as {
        description: string | null;
        status_line: string | null;
      };
      assert.equal(workerRow2.description, 'Core worker');
      assert.equal(workerRow2.status_line, 'Ready');

      for (const retiredArgs of [
        ['project', 'create', 'platform', '--description', 'Core'],
        ['project', 'move', 'worker-meta', '--to', 'root'],
      ]) {
        const res = await runCtx(retiredArgs, env, fx.dir);
        assert.equal(res.exitCode, 2);
        assert.match(res.stderr, /Unknown ctx command: project/i);
      }
      for (const retiredArgs of [
        ['actor', 'create', 'platform', '--description', 'Core'],
        ['actor', 'move', 'worker-meta', '--to', 'root'],
      ]) {
        const res = await runCtx(retiredArgs, env, fx.dir);
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /retired.*flat root \+ worker/i);
      }
    } finally {
      await fx.close();
    }
  });

  it('ctx note --pin passes caller actorId via Kernel RPC while removed ctx memory fails fast', async () => {
    const fx = await createRootKernel([
      { id: 'worker-caller', kind: 'worker', name: 'Caller', parentId: 'root', status: 'idle' },
    ]);
    const env = fx.envFor('worker-caller');

    try {
      const removedRes = await runCtx(
        ['memory', 'set', '--scope', 'global', '--topic', 'release-notes', '--content', 'F10 wired', '--json'],
        env,
        fx.dir,
      );
      assert.equal(removedRes.exitCode, 2);
      assert.match(JSON.parse(removedRes.stderr).error, /Unknown ctx command: memory/);

      const pinRes = await runCtx(
        ['note', '-m', 'F10 wired', '--pin', '--scope', 'actor:worker-caller', '--topic', 'release-notes', '--json'],
        env,
        fx.dir,
      );
      assert.equal(pinRes.exitCode, 0, pinRes.stderr);
      const pinned = JSON.parse(pinRes.stdout) as { id?: string; systemPin?: boolean };
      assert.ok(pinned.id);
    } finally {
      await fx.close();
    }
  });
});
