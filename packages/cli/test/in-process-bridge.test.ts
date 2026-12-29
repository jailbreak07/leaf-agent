import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startGateway, type GatewayServer } from '../../gateway/src/index.ts';
import {
  KernelServer, openKernelDb, type KernelSyncActionEvent,
  type WorktreeLeaseAcquireResponse, type WorktreeLeaseListResponse,
} from '../../kernel/src/index.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import {
  CLI_PACKAGE_VERSION,
  FALLBACK_CLI_PACKAGE_VERSION,
  InProcessKernelBridge,
  readCliPackageVersion,
} from '../src/in-process-bridge.ts';

it('local issue review releases an idle lease when discarding a worktree', async (t) => {
  const kernel = await startCtxKernel({ prefix: 'leaf-inproc-diff-' });
  const env = kernel.envFor('root', { LEAF_MODE: 'local' });
  const bridge = new InProcessKernelBridge(kernel.server, 'inproc:gateway', env);
  const repo = path.join(kernel.dir, 'repo');
  const actorId = 'w-local';
  const branch = `leaf/${actorId}/head`;
  const root = path.join(repo, '.leaf-worktrees', actorId);
  let gateway: GatewayServer | undefined;
  t.after(async () => {
    await gateway?.close();
    await bridge.close();
    await kernel.close();
    await fs.rm(kernel.dir, { recursive: true, force: true });
  });

  await initTempGitRepo(repo);
  await git(repo, ['worktree', 'add', '-b', branch, root, 'main']);
  await fs.appendFile(path.join(root, 'README.md'), 'Local change\n');
  await git(root, ['commit', '-am', 'local change']);
  await bridge.upsertActor({ id: 'root', kind: 'root', name: 'Root', workDir: repo });
  await bridge.createIssue({ id: 'I4796', title: 'Discard local worktree' });
  await bridge.upsertActor({
    id: actorId, kind: 'worker', name: actorId, parentId: 'root', issueId: 'I4796', workDir: root,
    workspace: { kind: 'worktree', id: actorId, root, repo, branch, writeScope: ['.'] },
  });
  const acquired = await kernel.client.request<WorktreeLeaseAcquireResponse>({
    op: 'worktree_lease.acquire', nodeId: 'local', actorId, worktreePath: root, branch,
  });
  assert.equal(acquired.ok, true);
  assert.equal(acquired.lease.status, 'active');

  gateway = await startGateway({
    host: '127.0.0.1', port: 0, bridge, env, requireAuth: false, trustProxy: false, autoDiscoverPlugins: false,
    stateDbPath: kernel.dbPath, tracesDir: kernel.tracesDir, workFileRoots: [repo],
  });
  const url = `${gateway.address().url}/api/issues/I4796/diff`;
  const list = await fetch(url);
  assert.equal(list.status, 200);
  const { reviews } = await list.json() as { reviews: Array<{ id: string }> };
  assert.equal(reviews.length, 1);
  const discard = await fetch(`${url}?review=${reviews[0].id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'discard', confirm: branch }),
  });
  assert.equal(discard.status, 200, await discard.text());
  await assert.rejects(fs.stat(root), { code: 'ENOENT' });
  const { leases } = await kernel.client.request<WorktreeLeaseListResponse>({ op: 'worktree_lease.list', actorId });
  assert.equal(leases.find(l => l.leaseId === acquired.lease.leaseId)?.status, 'released');
});

describe('InProcessKernelBridge dynamic package version & idempotent close()', () => {
  it('reads package version dynamically with 0.1.0 fallback when package.json is missing or invalid', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-inproc-ver-'));
    try {
      const customPkgPath = path.join(tmp, 'custom-package.json');
      await fs.writeFile(customPkgPath, JSON.stringify({ name: '@leaf/cli', version: '2.4.7-rc.1' }));
      assert.equal(readCliPackageVersion(customPkgPath), '2.4.7-rc.1');

      const badPkgPath = path.join(tmp, 'bad-package.json');
      await fs.writeFile(badPkgPath, '{ malformed json');
      assert.equal(readCliPackageVersion(badPkgPath), FALLBACK_CLI_PACKAGE_VERSION);

      const emptyVerPath = path.join(tmp, 'empty-version.json');
      await fs.writeFile(emptyVerPath, JSON.stringify({ name: '@leaf/cli', version: '   ' }));
      assert.equal(readCliPackageVersion(emptyVerPath), FALLBACK_CLI_PACKAGE_VERSION);

      assert.equal(
        readCliPackageVersion(path.join(tmp, 'nonexistent-package.json')),
        FALLBACK_CLI_PACKAGE_VERSION,
      );
      assert.ok(CLI_PACKAGE_VERSION.length > 0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('unsubscribes KernelServer onSyncActions and onLocalLive listeners idempotently on close()', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-inproc-close-'));
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const sockPath = path.join(tmp, 'kernel.sock');
    const customPkgPath = path.join(tmp, 'pkg.json');
    await fs.writeFile(customPkgPath, JSON.stringify({ version: '1.9.3' }));

    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 2,
      env: { ...process.env, LEAF_MODE: 'local' },
      logStream: { write: () => {} },
    });

    const receivedSyncBatches: Array<readonly KernelSyncActionEvent[]> = [];
    const receivedLiveKinds: string[] = [];
    const bridge = new InProcessKernelBridge(server, 'inproc:test', process.env, {
      packageJsonPath: customPkgPath,
      onSyncActions: (actions) => receivedSyncBatches.push(actions),
    });

    try {
      await server.start();
      assert.equal(bridge.getVersion(), '1.9.3');
      const pong = await bridge.ping();
      assert.equal(pong.pong, true);
      assert.equal(pong.version, '1.9.3');

      bridge.subscribeLive((ev) => receivedLiveKinds.push(ev.kind));

      await bridge.createIssue({ id: 'I9101', title: 'Before close' });
      await server.handleRequest({
        id: 'live-1',
        op: 'live.publish',
        event: { actorId: 'root', turnId: 't1', kind: 'status', text: 'running', ts: Date.now() },
      });
      assert.equal(receivedSyncBatches.length, 1);
      assert.equal(receivedSyncBatches[0]?.[0]?.entityId, 'I9101');
      assert.deepEqual(receivedLiveKinds, ['status']);

      // Close bridge twice -> idempotent, unsubscribes all listeners cleanly
      await bridge.close();
      await bridge.close();
      assert.equal(bridge.isClosed, true);

      // Post-close mutations and live broadcasts MUST NOT fire unsubscribed bridge listeners
      await server.handleRequest({
        id: 'issue-2',
        op: 'issue.create',
        issue: { id: 'I9102', title: 'After close' },
      });
      await server.handleRequest({
        id: 'live-2',
        op: 'live.publish',
        event: { actorId: 'root', turnId: 't2', kind: 'status', text: 'idle', ts: Date.now() },
      });
      assert.equal(receivedSyncBatches.length, 1);
      assert.deepEqual(receivedLiveKinds, ['status']);

      // Post-close subscribe calls are safe no-ops
      const postCloseUnsub = bridge.subscribeSyncActions(() => {
        receivedSyncBatches.push([]);
      });
      postCloseUnsub();
      await server.handleRequest({
        id: 'issue-3',
        op: 'issue.create',
        issue: { id: 'I9103', title: 'Still unsubscribed' },
      });
      assert.equal(receivedSyncBatches.length, 1);
    } finally {
      await bridge.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('pushes local-inline SSE sync events immediately via subscribeSyncActions without waiting for SQLite polling', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-inproc-sse-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    await fs.mkdir(tracesDir, { recursive: true });
    const env = {
      ...process.env,
      LEAF_MODE: 'local',
      LEAF_DATA_DIR: tmp,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };
    const db = openKernelDb(dbPath, { env });
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      env,
      logStream: { write: () => {} },
    });
    const bridge = new InProcessKernelBridge(server, 'inproc:gateway', env);
    let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;
    try {
      await server.start();
      gateway = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sockPath,
        requireAuth: false,
        autoDiscoverPlugins: false,
        ssePollMs: 30_000, // 30s poll interval proves push must come from subscribeSyncActions
        bridge,
        env,
      });

      const baseUrl = gateway.address().url;
      const controller = new AbortController();
      const res = await fetch(`${baseUrl}/api/sync/stream?since=0`, { signal: controller.signal });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      // Wait for initial `: connected` frame
      while (!buf.includes(': connected')) {
        const next = await reader.read();
        if (next.done) break;
        buf += decoder.decode(next.value, { stream: true });
      }

      const t0 = performance.now();
      await bridge.createIssue({ id: 'I9201', title: 'Instant inline push' });

      while (!buf.includes('Instant inline push')) {
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE push timed out')), 2_000)),
        ]);
        if (next.done) break;
        buf += decoder.decode(next.value, { stream: true });
      }
      const pushMs = performance.now() - t0;
      controller.abort();
      assert.ok(pushMs < 500, `expected sub-second in-process SSE push (pollMs=30000), got ${pushMs.toFixed(1)}ms`);
    } finally {
      await gateway?.close();
      await bridge.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
