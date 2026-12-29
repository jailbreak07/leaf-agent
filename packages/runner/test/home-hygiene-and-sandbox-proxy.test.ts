import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { createActorToolExecutor } from '../../cli/src/runner-daemon-helpers.ts';
import {
  applyProxySocketPermissions,
  createExecdClient,
  createSandboxDriver,
  ensurePrivateProxyDir,
  LightweightSandboxDriver,
  parseSandboxModeEnv,
  prepareWorkerProxySandboxPolicy,
  resetProxyPermsWarningsForTest,
  resetStrictSandboxModeWarningForTest,
  resolveGroupGid,
  resolveProxySocketPath,
  resolveTrustedPreconfiguredProxySocket,
  SandboxUnavailableError,
  StrictSandboxDriver,
} from '../../execd/src/index.ts';
import {
  acquirePersistentHomeLease,
  createHarnessDriverRegistry,
  hasLiveActiveLease,
  prepareSeededHome,
  releasePersistentHomeLease,
  withPersistentHomeRootLock,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import {
  buildAgyChildEnv,
  isOneShotNativeActor,
  prepareAgyChildEnv,
  resolvePersistentHomeRootDir,
  resolveRunnerToolCacheDir,
} from '../src/harness-child-env.ts';
import { executeNativeMode, runDirectHarnessDelegateAttempt } from '../src/harness-turn-executors.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import type { AgyCliTurnParams } from '../src/harness-turn-runner.ts';
import { createHostInterruptNotifyHandler } from '../src/host-turn-bootstrap.ts';
import {
  canOpenStateDbReadOnly,
  DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS,
  isOneShotHomeSegment,
  ONESHOT_EPHEMERAL_OWNER_FILE,
  runAgyHomesGc,
  SANITIZED_RELEASE_CANARY_HOME_SEG,
  shouldRunnerOwnAgyHomesGc,
  startAgyHomesGcCoordinator,
  sweepStaleRunnerOneShotHomes,
} from '../src/index.ts';
import { startRunnerCtxProxy } from '../src/runner-ctx-proxy.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
} from '../src/turn-watchdog.ts';
import { PersistentWorkerLifecycleManager } from '../src/worker-lifecycle.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { makeFakeWatchdog } from './helpers/records.ts';

function makeTmpDir(prefix: string): string {
  // Keep fixture sockets within sun_path even when the worker's TMPDIR is long.
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

function setMtimeRecursive(targetPath: string, mtimeMs: number): void {
  const dt = new Date(mtimeMs);
  const st = fs.lstatSync(targetPath);
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      setMtimeRecursive(path.join(targetPath, entry), mtimeMs);
    }
  }
  fs.utimesSync(targetPath, dt, dt);
}

function createStateDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE actors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      work_dir TEXT
    );
    CREATE TABLE messages_meta (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE slot_affinities (
      pool TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      native_session_id TEXT,
      PRIMARY KEY (pool, actor_id)
    );
  `);
  return db;
}

function createSummariesDb(
  dbPath: string,
  opts: {
    summaries?: ReadonlyArray<{ id: string; parentId?: string; depth?: number }>;
    parents?: ReadonlyArray<{ id: string; parentId: string }>;
    includeParentsTable?: boolean;
  } = {},
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT ''
      );
    `);
    const insSummary = db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, title) VALUES (?, ?, ?, ?)`,
    );
    for (const r of opts.summaries ?? []) {
      insSummary.run(r.id, r.parentId ?? '', r.depth ?? 0, 'pad-'.repeat(64));
    }
    if (opts.includeParentsTable !== false) {
      db.exec(`
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        ) WITHOUT ROWID;
      `);
      const insParent = db.prepare(`INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)`);
      for (const p of opts.parents ?? []) {
        insParent.run(p.id, p.parentId);
      }
    }
  } finally {
    db.close();
  }
}

function createValidSummariesDb(
  dbPath: string,
  rows: ReadonlyArray<{ conversationId: string; parentConversationId?: string; nestingDepth?: number }> = [],
  parentRows: ReadonlyArray<{ conversationId: string; parentId: string }> = [],
): void {
  createSummariesDb(dbPath, {
    summaries: rows.map((r) => ({ id: r.conversationId, parentId: r.parentConversationId, depth: r.nestingDepth })),
    parents: parentRows.map((p) => ({ id: p.conversationId, parentId: p.parentId })),
  });
}

function seedConversationFiles(cliDir: string, uuid: string, mtimeMs: number, extraRelPath?: string): void {
  const convDir = path.join(cliDir, 'conversations');
  const brainDir = path.join(cliDir, 'brain', uuid);
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  const dbFile = path.join(convDir, `${uuid}.db`);
  fs.writeFileSync(dbFile, `conv-${uuid}`);
  const brainFile = path.join(brainDir, extraRelPath ?? 'note.md');
  fs.mkdirSync(path.dirname(brainFile), { recursive: true });
  fs.writeFileSync(brainFile, `brain-${uuid}`);
  setMtimeRecursive(dbFile, mtimeMs);
  setMtimeRecursive(brainDir, mtimeMs);
}

function makeKernelHarness(prefix: string) {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const kernelSock = path.join(dir, 'kernel.sock');
  const execdSock = path.join(dir, 'execd.sock');
  const proxyDir = path.join(dir, 'ctx-proxies');
  const workDir = path.join(dir, 'worktree');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(proxyDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath: kernelSock,
    tracesDir,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
    sandboxMode: 'local',
  });
  return { dir, dbPath, tracesDir, kernelSock, execdSock, proxyDir, workDir, db, kernel };
}

function hasPosixAclTools(): boolean {
  if (process.platform !== 'linux') return false;
  const setRes = spawnSync('setfacl', ['--version'], { stdio: 'ignore' });
  const getRes = spawnSync('getfacl', ['--version'], { stdio: 'ignore' });
  return setRes.status === 0 && getRes.status === 0;
}

function makeStubDriver(
  id: string,
  runPrompt: (emit: (rec: RawRecord) => void, sid: string) => Promise<void>,
): HarnessDriver {
  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'cancel_resend',
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    supportsNativeSandbox: true,
    attribution: 'none',
    queue: { durable: false },
    refusedOptions: {},
  };
  return {
    id,
    transport: 'in-process',
    continuationKey: 'agy',
    matchesModel: () => true,
    normalizeModel: (m) => m,
    probe: async (): Promise<DriverInstallation> => ({ driverId: id, transport: 'in-process', available: true }),
    capabilities: () => caps,
    open: async (): Promise<HarnessSessionSpi> => {
      const sid = `${id}-sess-1`;
      const retained: RawRecord[] = [];
      const observers = new Set<(rec: RawRecord) => void>();
      const emit = (rec: RawRecord) => {
        retained.push(rec);
        for (const fn of [...observers]) fn(rec);
      };
      return {
        driverId: id,
        externalSessionId: sid,
        capabilities: caps,
        setInteractionHandler: () => {},
        records: () => retained,
        subscribeRaw: (obs) => {
          observers.add(obs);
          return () => observers.delete(obs);
        },
        prompt: async () => {
          await runPrompt(emit, sid);
          return { ok: true as const, requestId: 'prompt' };
        },
        queue: async ({ inputId }) => ({ ok: false, requestId: inputId, code: 'unsupported', message: 'unsupported' }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        stopTask: async () => ({ ok: false as const, requestId: 'control' }),
        dispose: async () => {},
      };
    },
  };
}

describe('agy-homes GC lineage safety, slot allowlists & quarantine renames', () => {
  const tmpDirs: string[] = [];
  const mkTmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('idle actor with active session S, NO compact, and subagent C preserves C, brain/C/scratch/report.md, and conversation_summaries.db', async () => {
    const tmpDir = mkTmp('leaf-i2680-r1-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;

    const sessionS = '11111111-1111-4111-8111-111111111111';
    const childC = '22222222-2222-4222-8222-222222222222';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('agent1', 'project', 'idle', tmpDir);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'agent1', 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: sessionS }),
      );
    } finally {
      db.close();
    }

    const cliDir = path.join(homesDir, 'slot-1', 'agent1', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliDir, sessionS, oldTs);
    seedConversationFiles(cliDir, childC, oldTs, path.join('scratch', 'report.md'));
    const summariesDb = path.join(cliDir, 'conversation_summaries.db');
    createSummariesDb(summariesDb, {
      summaries: [
        { id: sessionS, parentId: '', depth: 0 },
        { id: childC, parentId: sessionS, depth: 1 },
      ],
    });
    setMtimeRecursive(summariesDb, oldTs);

    const report = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, summariesMaxBytes: 1024 });
    assert.equal(report.prunedConversationsCount, 0, 'R1: 0 conversations must be pruned when no compact occurred');
    assert.equal(report.prunedSummariesCount, 0, 'conversation_summaries.db must NOT be unlinked while protected session has descendants');
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${sessionS}.db`)), true);
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${childC}.db`)), true);
    assert.equal(fs.existsSync(path.join(cliDir, 'brain', childC, 'scratch', 'report.md')), true);
    assert.equal(fs.existsSync(summariesDb), true);
  });

  it('post-compact lineage + unknown manual session + dead slot_affinities: prunes ONLY S_old & C_old while keeping S_new, C_live, G_live, and M_unknown', async () => {
    const tmpDir = mkTmp('leaf-i2680-lineage-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;

    const sOld = 'aaaaaaaa-1111-4111-8111-111111111111';
    const cOld = 'aaaaaaaa-2222-4222-8222-222222222222';
    const sNew = 'bbbbbbbb-1111-4111-8111-111111111111';
    const cLive = 'bbbbbbbb-2222-4222-8222-222222222222';
    const gLive = 'bbbbbbbb-3333-4333-8333-333333333333';
    const mUnknown = 'cccccccc-1111-4111-8111-111111111111';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('root', 'root', 'idle', tmpDir);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'root', 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: sOld }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2', 'root', 'system', 'compact', oldTs - 30_000, '{}',
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm3', 'root', 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: sNew }),
      );
      // Stale slot_affinities pointing to sOld must NOT prevent sOld from being pruned
      db.prepare(`INSERT INTO slot_affinities (pool, actor_id, slot_id, native_session_id) VALUES (?, ?, ?, ?)`).run(
        'agy', 'root', 'slot-1', sOld,
      );
    } finally {
      db.close();
    }

    const cliDir = path.join(homesDir, 'slot-1', 'root', '.gemini', 'antigravity-cli');
    for (const uuid of [sOld, cOld, sNew, cLive, gLive, mUnknown]) {
      seedConversationFiles(cliDir, uuid, oldTs);
    }
    const summariesDb = path.join(cliDir, 'conversation_summaries.db');
    createSummariesDb(summariesDb, {
      summaries: [
        { id: sOld, parentId: '', depth: 0 },
        { id: cOld, parentId: sOld, depth: 1 },
        { id: sNew, parentId: '', depth: 0 },
        { id: cLive, parentId: sNew, depth: 1 },
        { id: gLive, parentId: '', depth: 2 },
        { id: mUnknown, parentId: '', depth: 0 },
      ],
      // Grandchild link recorded in conversation_parents table
      parents: [{ id: gLive, parentId: cLive }],
    });
    setMtimeRecursive(summariesDb, oldTs);

    const report = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, summariesMaxBytes: 1024 });
    assert.equal(report.prunedConversationsCount, 2, 'ONLY S_old and C_old should be pruned');
    assert.equal(report.prunedSummariesCount, 0, 'summaries DB must be kept while S_new has live descendants');

    // Pruned
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${sOld}.db`)), false);
    assert.equal(fs.existsSync(path.join(cliDir, 'brain', sOld)), false);
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${cOld}.db`)), false);
    assert.equal(fs.existsSync(path.join(cliDir, 'brain', cOld)), false);

    // Preserved
    for (const kept of [sNew, cLive, gLive, mUnknown]) {
      assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${kept}.db`)), true, `must keep ${kept}.db`);
      assert.equal(fs.existsSync(path.join(cliDir, 'brain', kept)), true, `must keep brain/${kept}`);
    }
    assert.equal(fs.existsSync(summariesDb), true);
  });

  it('fail-closed on missing, corrupt, or schema-mismatched conversation_summaries.db', async () => {
    const tmpDir = mkTmp('leaf-i2680-corrupt-summaries-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;
    const sOld = 'dddddddd-1111-4111-8111-111111111111';
    const sNew = 'eeeeeeee-1111-4111-8111-111111111111';

    const db = createStateDb(dbPath);
    try {
      for (const actorId of ['a-missing', 'a-corrupt', 'a-bad-schema']) {
        db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run(actorId, 'project', 'idle', tmpDir);
        db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
          `${actorId}-1`, actorId, 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: sOld }),
        );
        db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
          `${actorId}-2`, actorId, 'system', 'compact', oldTs - 30_000, '{}',
        );
        db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
          `${actorId}-3`, actorId, 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: sNew }),
        );
      }
    } finally {
      db.close();
    }

    const cliMissing = path.join(homesDir, 'slot-1', 'a-missing', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliMissing, sOld, oldTs);

    const cliCorrupt = path.join(homesDir, 'slot-1', 'a-corrupt', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliCorrupt, sOld, oldTs);
    fs.writeFileSync(path.join(cliCorrupt, 'conversation_summaries.db'), Buffer.alloc(4096, 0x41));
    setMtimeRecursive(path.join(cliCorrupt, 'conversation_summaries.db'), oldTs);

    const cliBadSchema = path.join(homesDir, 'slot-1', 'a-bad-schema', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliBadSchema, sOld, oldTs);
    const badDb = new DatabaseSync(path.join(cliBadSchema, 'conversation_summaries.db'));
    badDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY);`);
    badDb.close();
    setMtimeRecursive(path.join(cliBadSchema, 'conversation_summaries.db'), oldTs);

    const report = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, summariesMaxBytes: 1024 });
    assert.equal(report.prunedConversationsCount, 0);
    assert.equal(report.prunedSummariesCount, 0);
    for (const cli of [cliMissing, cliCorrupt, cliBadSchema]) {
      assert.equal(fs.existsSync(path.join(cli, 'conversations', `${sOld}.db`)), true);
      assert.equal(fs.existsSync(path.join(cli, 'brain', sOld)), true);
    }
    assert.equal(fs.existsSync(path.join(cliCorrupt, 'conversation_summaries.db')), true);
  });

  it('ignores legacy sessionId="runner-6:s1954" without runtimeId and protects actual agy resume target', async () => {
    const tmpDir = mkTmp('leaf-i2680-p2-2-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;
    const sOld = '12121212-1111-4111-8111-111111111111';
    const sResumeTarget = '34343434-1111-4111-8111-111111111111';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('root', 'root', 'idle', tmpDir);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'root', 'assistant', 'assistant', oldTs - 120_000, JSON.stringify({ agySessionId: sOld }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2', 'root', 'system', 'compact', oldTs - 90_000, '{}',
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm3', 'root', 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: sResumeTarget }),
      );
      // Newer legacy assistant row with ONLY `sessionId` (no agySessionId/externalSessionId/conversationId)
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm4', 'root', 'assistant', 'assistant', oldTs, JSON.stringify({ sessionId: 'runner-6:s1954' }),
      );
    } finally {
      db.close();
    }

    const cliDir = path.join(homesDir, 'slot-1', 'root', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliDir, sOld, oldTs);
    seedConversationFiles(cliDir, sResumeTarget, oldTs);
    const summariesDb = path.join(cliDir, 'conversation_summaries.db');
    createSummariesDb(summariesDb, {
      summaries: [
        { id: sOld },
        { id: sResumeTarget },
      ],
    });
    setMtimeRecursive(summariesDb, oldTs);

    const report = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, pruneBloatedSummaries: false });
    assert.equal(report.prunedConversationsCount, 1);
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${sOld}.db`)), false);
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${sResumeTarget}.db`)), true, 'actual resume target MUST be protected');
    assert.equal(fs.existsSync(path.join(cliDir, 'brain', sResumeTarget)), true);
  });

  it('warm retained-process lease failure fails closed (does not retain warm handle and disposes session)', async () => {
    const tmpDir = mkTmp('leaf-i2680-p1-1-');
    const dbPath = path.join(tmpDir, 'state.db');
    const agyHomesDir = path.join(tmpDir, 'agy-homes');
    const seedHome = path.join(tmpDir, 'seed');
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"ok":true}');

    const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 30 * 60_000 });
    let disposedCount = 0;

    const driver: HarnessDriver = {
      id: 'agy-p1-1-test',
      transport: 'in-process',
      continuationKey: 'agy',
      capabilities: () => ({
        transport: 'in-process',
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsNativeSandbox: true,
        attribution: 'none',
        queue: { durable: false },
        refusedOptions: {},
      }),
      probe: async () => ({ driverId: 'agy-p1-1-test', transport: 'in-process', available: true }),
      open: async (_openOpts: HarnessOpenOptions) => {
        const observers = new Set<(rec: RawRecord) => void>();
        const records: RawRecord[] = [];
        let seq = 0;
        let disposed = false;
        const emit = (rec: RawRecord) => {
          records.push(rec);
          for (const fn of observers) fn(rec);
        };
        const spi: HarnessSessionSpi = {
          queue: async ({ inputId }) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: inputId }),
          driverId: 'agy-p1-1-test',
          get externalSessionId() { return 'agy-p1-1-sid'; },
          capabilities: driver.capabilities({ driverId: 'agy-p1-1-test', transport: 'in-process', available: true }),
          setInteractionHandler: () => {},
          subscribeRaw: (fn) => {
            observers.add(fn);
            return () => observers.delete(fn);
          },
          records: () => records,
          prompt: async (input) => {
            // Sabotage `.leases` during the turn so `acquireAdditionalLease()` fails when retaining warm handle
            const leasesPath = path.join(agyHomesDir, '.leases');
            fs.rmSync(leasesPath, { recursive: true, force: true });
            fs.writeFileSync(leasesPath, 'not-a-directory');
            seq += 1;
            emit({
              kind: 'frame',
              sessionId: 'agy-p1-1-sid',
              agentPath: [],
              seq,
              receivedAt: Date.now(),
              frameType: 'agy/init',
              native: { type: 'init' },
              events: [{ type: 'session_opened', externalSessionId: 'agy-p1-1-sid', resumed: false }],
            });
            seq += 1;
            emit({
              kind: 'frame',
              sessionId: 'agy-p1-1-sid',
              agentPath: [],
              seq,
              receivedAt: Date.now(),
              frameType: 'agy/result',
              native: { type: 'result' },
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'turn-ok' }],
            });
            return { ok: true, requestId: input.inputId };
          },
          abort: async () => ({ ok: true, requestId: 'abort' }),
          dispose: async () => {
            if (!disposed) {
              disposed = true;
              disposedCount += 1;
              seq += 1;
              emit({
                kind: 'response',
                sessionId: 'agy-p1-1-sid',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                requestId: 'dispose',
                body: { status: 'exited', exitCode: 0, signal: null },
              });
            }
          },
        };
        return spi;
      },
    };
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-p1-1-test',
      drivers: [{ driver, aliases: ['agy'] }],
    });

    try {
      const outcome = await executeNativeMode({
        params: {
          actor: { id: 'root', kind: 'root', name: 'root', model: 'agy', status: 'running', workDir: tmpDir } as never,
          peekedInbox: [],
          store: { dbPath, getActor: () => null, listMessages: () => [], inbox: { sentSince: () => [] } } as never,
          client: { socketPath: path.join(tmpDir, 'kernel.sock') } as never,
          tracesDir: tmpDir,
          sessionId: 'leaf-sess-p1-1',
          turnId: 'turn-p1-1',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
          harnessRegistry: registry,
          harnessDriverId: 'agy-p1-1-test',
        },
        rawCli: 'agy',
        engine: 'pool:agy',
        driverId: 'agy-p1-1-test',
        cwd: tmpDir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'worker-tmps') },
        localRuntime: { id: 'slot-p1', seedHomeDir: seedHome } as never,
        resolvedModelRaw: 'agy',
        resumeSessionId: null,
        prompt: 'run turn',
        buildFreshNativePrompt: () => 'fresh',
        timeoutMs: 10_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        workerLifecycle: mgr,
      });

      assert.equal(outcome.primaryText, 'turn-ok');
      assert.equal(disposedCount, 1, 'P1-1: session MUST be disposed when warm lease acquisition fails');
      assert.equal(
        mgr.getLiveSessionHandle('root'),
        null,
        'P1-1: warm session handle MUST NOT be retained without a lease',
      );
    } finally {
      await mgr.shutdown();
    }
  });

  it('enables agy-homes GC for the inline runner unless explicitly disabled', () => {
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-inline-1', {}), true);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-inline-2', {}), false);
    for (const value of ['0', 'false']) {
      assert.equal(shouldRunnerOwnAgyHomesGc('runner-inline-1', { LEAF_AGY_HOMES_GC_ENABLED: value }), false);
      assert.equal(shouldRunnerOwnAgyHomesGc('runner-inline-1', { LEAF_AGY_HOMES_GC_LEADER: value }), false);
    }
  });

  it('strict runner allowlist and LEAF_AGY_HOMES_GC_DRY_RUN=1 report-only coordinator mode', async () => {
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', {}), true);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-2', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-16', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('desktop-runner', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', { LEAF_AGY_HOMES_GC_LEADER: '0' }), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', { LEAF_AGY_HOMES_GC_LEADER: 'false' }), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('desktop-runner', { LEAF_AGY_HOMES_GC_LEADER: '1' }), true);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', { LEAF_AGY_HOMES_GC_ENABLED: '0' }), false);

    const tmpDir = mkTmp('leaf-i2680-p1-2-dryrun-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const db = createStateDb(dbPath);
    db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('dream-dry', 'worker', 'closed', null);
    db.close();

    const dreamDir = path.join(homesDir, 'dream-dry');
    fs.mkdirSync(dreamDir, { recursive: true });
    fs.writeFileSync(path.join(dreamDir, 'a.txt'), 'keep-in-dry-run');

    const events: Array<Record<string, unknown>> = [];
    const coord = startAgyHomesGcCoordinator({
      dbPath,
      runnerId: 'runner-1',
      env: { LEAF_AGY_HOMES_GC_DRY_RUN: '1' },
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      emit: (e) => events.push(e),
    });
    try {
      const report = await coord.runOnce();
      assert.ok(report);
      assert.equal(report.mode, 'dry-run');
      assert.equal(report.reclaimableCount, 1);
      assert.equal(report.deletedCount, 0);
      assert.equal(fs.existsSync(dreamDir), true, 'dry-run mode MUST NOT delete anything');
      const evt = events.find((e) => e.event === 'runner.agy_homes_gc.completed');
      assert.ok(evt);
      assert.equal(evt.mode, 'dry-run');
      assert.equal(evt.dryRun, true);
      assert.equal(evt.reclaimableCount, 1);
      assert.equal(evt.deletedCount, 0);
    } finally {
      coord.stop();
    }
  });

  it('depth-1 slot dir named del-pool containing agent1/.config/oauth.json is NEVER deleted whole, and null-slot lease check detects slot leases', async () => {
    const tmpDir = mkTmp('leaf-i2680-r2-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;

    const db = createStateDb(dbPath);
    db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('agent1', 'project', 'idle', tmpDir);
    db.close();

    const oauthFile = path.join(homesDir, 'del-pool', 'agent1', '.config', 'oauth.json');
    fs.mkdirSync(path.dirname(oauthFile), { recursive: true });
    fs.writeFileSync(oauthFile, '{"token":"secret"}');
    setMtimeRecursive(path.join(homesDir, 'del-pool'), oldTs);

    const report = await runAgyHomesGc({ dbPath, homesDir, apply: true, now });
    assert.equal(report.deletedCount, 0, 'R2: slot dir del-pool MUST NOT be deleted as a depth-1 one-shot home');
    assert.equal(fs.existsSync(oauthFile), true, 'R2: del-pool/agent1/.config/oauth.json MUST survive intact');

    // Defense-in-depth in persistent-home-leases.ts: hasLiveActiveLease(root, null, 'del-pool') checks slot leases
    const leaseFile = await acquirePersistentHomeLease(homesDir, 'del-pool', 'agent1');
    try {
      assert.equal(await hasLiveActiveLease(homesDir, null, 'del-pool', now, 60_000), true);
    } finally {
      await releasePersistentHomeLease(leaseFile);
    }
    assert.equal(await hasLiveActiveLease(homesDir, null, 'del-pool', now, 60_000), false);
  });

  it('Pass 2 quarantine-renames inside lock (fail-closed on EXDEV), and vanished parent slot skips cleanly without aborting remaining targets', async () => {
    const tmpDir = mkTmp('leaf-i2680-p2-4-5-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;
    const sOld = '56565656-1111-4111-8111-111111111111';
    const sNew = '78787878-1111-4111-8111-111111111111';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('root', 'root', 'idle', tmpDir);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('del-vanished', 'worker', 'closed', null);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('del-survivor', 'worker', 'closed', null);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'root', 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: sOld }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2', 'root', 'system', 'compact', oldTs - 30_000, '{}',
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm3', 'root', 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: sNew }),
      );
    } finally {
      db.close();
    }

    const cliDir = path.join(homesDir, 'slot-0', 'root', '.gemini', 'antigravity-cli');
    seedConversationFiles(cliDir, sOld, oldTs);
    seedConversationFiles(cliDir, sNew, oldTs);
    createSummariesDb(path.join(cliDir, 'conversation_summaries.db'), { summaries: [{ id: sOld }, { id: sNew }] });
    setMtimeRecursive(path.join(cliDir, 'conversation_summaries.db'), oldTs);

    // Quarantine rename failure in Pass 2 leaves conversation & brain untouched
    const renamedSrcs: string[] = [];
    const exdevReport = await runAgyHomesGc({
      dbPath,
      homesDir,
      apply: true,
      now,
      pruneBloatedSummaries: false,
      renameImpl: async (src) => {
        renamedSrcs.push(src);
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      },
    });
    assert.ok(renamedSrcs.length > 0, 'P2-4: Pass 2 must route deletion through quarantine renameImpl');
    assert.equal(exdevReport.prunedConversationsCount, 0);
    assert.equal(fs.existsSync(path.join(cliDir, 'conversations', `${sOld}.db`)), true);
    assert.equal(fs.existsSync(path.join(cliDir, 'brain', sOld)), true);

    // Vanished parent slot-a mid-pass does NOT abort reclaiming slot-b/del-survivor
    const slotA = path.join(homesDir, 'slot-a');
    const slotB = path.join(homesDir, 'slot-b');
    fs.mkdirSync(path.join(slotA, 'del-vanished'), { recursive: true });
    fs.mkdirSync(path.join(slotB, 'del-survivor'), { recursive: true });

    let releaseLock!: () => void;
    let lockEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { lockEntered = r; });
    const holder = withPersistentHomeRootLock(homesDir, async () => {
      lockEntered();
      await new Promise<void>((r) => { releaseLock = r; });
    });
    await enteredPromise;

    const gcPromise = runAgyHomesGc({
      dbPath,
      homesDir,
      apply: true,
      now,
      pruneInactiveConversations: false,
      pruneBloatedSummaries: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    fs.rmSync(slotA, { recursive: true, force: true });
    releaseLock();
    await holder;

    const p25Report = await gcPromise;
    assert.equal(p25Report.deletedCount, 1, 'P2-5: remaining target slot-b/del-survivor must still be reclaimed');
    assert.equal(fs.existsSync(path.join(slotB, 'del-survivor')), false);
    assert.ok(p25Report.entries.some((e) => e.actorId === 'del-vanished' && e.reason === 'vanished_before_delete'));
  });

  it('sweeps dead-PID >2h leaf-oneshot-* orphans (keeps live/young) and preserves operator LEAF_RUNNER_CACHE_DIR mode', async () => {
    const tmpDir = mkTmp('leaf-i2680-p2-6-7-');
    const ephRoot = path.join(tmpDir, 'ephemeral');
    fs.mkdirSync(ephRoot, { recursive: true });

    const now = Date.now();
    const oldTs = now - (DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS + 60_000);
    const youngTs = now - 30 * 60 * 1000;
    const deadPid = 999999;

    const aliveOld = path.join(ephRoot, `leaf-oneshot-p${process.pid}-dream-alive-abc`);
    const deadOldMeta = path.join(ephRoot, 'leaf-oneshot-dream-dead-meta-abc');
    const deadOldDirPid = path.join(ephRoot, `leaf-oneshot-p${deadPid}-dream-dead-pid-abc`);
    const deadYoung = path.join(ephRoot, `leaf-oneshot-p${deadPid}-dream-young-abc`);
    const legacyOld = path.join(ephRoot, 'leaf-oneshot-dream-legacy-abc');
    const unrelatedDir = path.join(ephRoot, 'leaf-wh-keepme');

    for (const d of [aliveOld, deadOldMeta, deadOldDirPid, deadYoung, legacyOld, unrelatedDir]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'x.dat'), 'data');
    }
    fs.writeFileSync(
      path.join(aliveOld, ONESHOT_EPHEMERAL_OWNER_FILE),
      JSON.stringify({ pid: process.pid, startedAt: oldTs }),
    );
    fs.writeFileSync(
      path.join(deadOldMeta, ONESHOT_EPHEMERAL_OWNER_FILE),
      JSON.stringify({ pid: deadPid, startedAt: oldTs }),
    );
    for (const d of [aliveOld, deadOldMeta, deadOldDirPid, legacyOld, unrelatedDir]) {
      setMtimeRecursive(d, oldTs);
    }
    setMtimeRecursive(deadYoung, youngTs);

    const dryRes = await sweepStaleRunnerOneShotHomes({ roots: [ephRoot], nowMs: now, dryRun: true });
    assert.equal(dryRes.removed, 3);
    assert.equal(dryRes.skippedAlive, 1);
    assert.equal(dryRes.skippedRecent, 1);
    assert.equal(fs.existsSync(deadOldMeta), true);

    const applyRes = await sweepStaleRunnerOneShotHomes({ roots: [ephRoot], nowMs: now, dryRun: false });
    assert.equal(applyRes.removed, 3);
    assert.equal(fs.existsSync(aliveOld), true, 'live-PID oneshot home MUST survive');
    assert.equal(fs.existsSync(deadYoung), true, '<2h dead-PID oneshot home MUST survive');
    assert.equal(fs.existsSync(unrelatedDir), true, 'non-leaf-oneshot dir MUST survive');
    assert.equal(fs.existsSync(deadOldMeta), false, 'dead-PID (>2h, metadata) MUST be reaped');
    assert.equal(fs.existsSync(deadOldDirPid), false, 'dead-PID (>2h, dirname) MUST be reaped');
    assert.equal(fs.existsSync(legacyOld), false, 'legacy (>2h, no PID) MUST be reaped');

    // Verify prepareAgyChildEnv records PID + owner file on one-shot homes AND does NOT chmod operator LEAF_RUNNER_CACHE_DIR
    const dbPath = path.join(tmpDir, 'state.db');
    const seedHome = path.join(tmpDir, 'seed');
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    const operatorCacheDir = path.join(tmpDir, 'operator-shared-cache');
    fs.mkdirSync(operatorCacheDir, { recursive: true });
    if (process.platform !== 'win32') {
      fs.chmodSync(operatorCacheDir, 0o755);
    }

    const prepared = await prepareAgyChildEnv({
      client: { socketPath: path.join(tmpDir, 'kernel.sock') } as never,
      store: { dbPath } as never,
      tracesDir: tmpDir,
      baseEnv: {
        PATH: '/usr/bin:/bin',
        LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
        LEAF_RUNNER_CACHE_DIR: operatorCacheDir,
      },
      actor: { id: 'dream-root-c9', kind: 'worker', name: 'dream-root-c9' } as never,
      cwd: tmpDir,
      turnId: 'turn-p2-6-7',
      runtime: { id: 'slot-1', seedHomeDir: seedHome },
      dbPath,
      ephemeralOneShot: true,
    });
    try {
      assert.equal(prepared.homeMode, 'ephemeral');
      assert.ok(prepared.homeDir && path.basename(prepared.homeDir).startsWith(`leaf-oneshot-p${process.pid}-`));
      const ownerMeta = JSON.parse(fs.readFileSync(path.join(prepared.homeDir!, ONESHOT_EPHEMERAL_OWNER_FILE), 'utf8')) as { pid: number };
      assert.equal(ownerMeta.pid, process.pid);
      if (process.platform !== 'win32') {
        assert.equal(
          fs.lstatSync(operatorCacheDir).mode & 0o777,
          0o755,
          'P2-7: operator-configured LEAF_RUNNER_CACHE_DIR permissions MUST NOT be overwritten to 0700',
        );
      }
    } finally {
      await prepared.cleanup();
    }
  });
});

describe('one-shot ephemeral homes, active-turn leases, coordinator tool cache, and shared agy-homes GC', () => {
  const tmpDirs: string[] = [];
  const mkTmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies one-shot native actors and routes them to ephemeral homes that clean up with zero agy-homes dir', async () => {
    assert.equal(isOneShotNativeActor({ id: RELEASE_CANARY_ACTOR_ID, kind: 'worker' }), true);
    assert.equal(isOneShotNativeActor({ id: 'dream-root-c3', kind: 'worker' }), true);
    assert.equal(isOneShotNativeActor({ id: 'root', kind: 'root' }), false);
    assert.equal(isOneShotNativeActor({ id: 'proj-1', kind: 'project' }), false);
    assert.equal(isOneShotNativeActor({ id: 'del-sim-1234', kind: 'worker' }), false);

    const tmpDir = mkTmp('leaf-i2680-oneshot-');
    const dbPath = path.join(tmpDir, 'state.db');
    const seedHome = path.join(tmpDir, 'seed');
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"ok":true}');

    const mockClient = { socketPath: path.join(tmpDir, 'kernel.sock') } as never;
    const mockStore = { dbPath } as never;
    const agyHomesDir = path.join(tmpDir, 'agy-homes');
    for (const actorId of [RELEASE_CANARY_ACTOR_ID, 'dream-root-c7']) {
      const prepared = await prepareAgyChildEnv({
        tracesDir: tmpDir,
        client: mockClient,
        store: mockStore,
        baseEnv: { PATH: '/usr/bin:/bin' },
        actor: { id: actorId, kind: 'worker', name: actorId } as never,
        cwd: tmpDir,
        turnId: 'turn-oneshot-1',
        runtime: { id: 'slot-1', seedHomeDir: seedHome },
        dbPath,
        ephemeralOneShot: true,
        trackActiveLease: true,
      });

      assert.equal(prepared.homeMode, 'ephemeral');
      assert.ok(prepared.homeDir && fs.existsSync(prepared.homeDir));
      assert.equal(fs.existsSync(agyHomesDir), false, `one-shot actor ${actorId} must NOT create agy-homes dir`);
      assert.equal(prepared.env.HOME, prepared.homeDir);

      await prepared.cleanup();
      assert.equal(fs.existsSync(prepared.homeDir!), false, `cleanup must delete ephemeral home for ${actorId}`);
    }
  });

  it('tracks active-turn leases for persistent native actors and configures coordinator tool cache with overrides & fail-safe fallback', async () => {
    const tmpDir = mkTmp('leaf-i2680-persist-cache-');
    const dbPath = path.join(tmpDir, 'state.db');
    const seedHome = path.join(tmpDir, 'seed');
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"ok":true}');

    const mockClient = { socketPath: path.join(tmpDir, 'kernel.sock') } as never;
    const mockStore = { dbPath } as never;
    const customCache = path.join(tmpDir, 'custom-runner-cache');
    assert.equal(
      resolveRunnerToolCacheDir({ dbPath, baseEnv: { LEAF_RUNNER_CACHE_DIR: customCache } }),
      path.resolve(customCache),
    );
    assert.equal(
      resolveRunnerToolCacheDir({ dbPath, baseEnv: {} }),
      path.join(tmpDir, 'tool-cache'),
    );

    const prepared = await prepareAgyChildEnv({
        tracesDir: tmpDir,
      client: mockClient,
      store: mockStore,
      baseEnv: {
        PATH: '/usr/bin:/bin',
        LEAF_RUNNER_CACHE_DIR: customCache,
        NPM_CONFIG_CACHE: '/explicit/npm-cache',
      },
      actor: { id: 'root', kind: 'root', name: 'root' } as never,
      cwd: tmpDir,
      turnId: 'turn-pers-1',
      runtime: { id: 'slot-1', seedHomeDir: seedHome },
      dbPath,
      trackActiveLease: true,
      ephemeralOneShot: true,
    });

    assert.equal(prepared.homeMode, 'persistent');
    assert.ok(prepared.homeDir);
    const agyHomesDir = path.join(tmpDir, 'agy-homes');
    assert.equal(await hasLiveActiveLease(agyHomesDir, 'slot-1', 'root'), true, 'active lease must exist during turn');
    assert.equal(prepared.env.XDG_CACHE_HOME, path.join(customCache, 'xdg'));
    assert.equal(prepared.env.NPM_CONFIG_CACHE, '/explicit/npm-cache', 'explicit baseEnv override must be respected');
    assert.equal(prepared.env.PIP_CACHE_DIR, path.join(customCache, 'pip'));
    assert.equal(prepared.env.UV_CACHE_DIR, path.join(customCache, 'uv'));
    assert.equal(prepared.env.GOCACHE, path.join(customCache, 'gocache'));

    await prepared.cleanup();
    assert.equal(await hasLiveActiveLease(agyHomesDir, 'slot-1', 'root'), false, 'cleanup must release active lease');

    // Without an explicit cache root, preserve the seeded HOME cache and do
    // not create a second Leaf-owned <dbDir>/tool-cache tree.
    const defaultPrepared = await prepareAgyChildEnv({
        tracesDir: tmpDir,
      client: mockClient,
      store: mockStore,
      baseEnv: { PATH: '/usr/bin:/bin' },
      actor: { id: 'root', kind: 'root', name: 'root' } as never,
      cwd: tmpDir,
      turnId: 'turn-pers-default-cache',
      runtime: { id: 'slot-1', seedHomeDir: seedHome },
      dbPath,
      trackActiveLease: false,
      ephemeralOneShot: true,
    });
    assert.equal(defaultPrepared.env.XDG_CACHE_HOME, path.join(defaultPrepared.homeDir!, '.cache'));
    assert.equal(defaultPrepared.env.NPM_CONFIG_CACHE, undefined);
    assert.equal(defaultPrepared.env.PIP_CACHE_DIR, undefined);
    assert.equal(defaultPrepared.env.UV_CACHE_DIR, undefined);
    assert.equal(defaultPrepared.env.GOCACHE, undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, 'tool-cache')), false);
    await defaultPrepared.cleanup();

    // Fail-safe fallback when LEAF_RUNNER_CACHE_DIR points to a regular file
    const badCacheFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(badCacheFile, 'blocker');
    const fallbackEnv = await buildAgyChildEnv({
        tracesDir: tmpDir,
      client: mockClient,
      store: mockStore,
      baseEnv: { PATH: '/usr/bin:/bin', LEAF_RUNNER_CACHE_DIR: badCacheFile },
      actor: { id: 'root', kind: 'root', name: 'root' } as never,
      cwd: tmpDir,
      turnId: 'turn-fallback',
      runtime: { id: 'slot-1', seedHomeDir: seedHome },
      dbPath,
    });
    assert.equal(fallbackEnv.XDG_CACHE_HOME, path.join(fallbackEnv.HOME!, '.cache'));
  });

  it('Pass 1 & Pass 2 GC: reclaims sanitized canary & terminal one-shots, blocks on active leases, prunes post-compact conversations & bloated summaries while protecting active sessions and auth', async () => {
    const tmpDir = mkTmp('leaf-i2680-gc-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    fs.mkdirSync(homesDir, { recursive: true });

    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000; // 30m ago (> 10m grace)
    const youngTs = now - 60 * 1000; // 1m ago (< 10m grace)

    const oldUuid = '11111111-1111-4111-8111-111111111111';
    const activeUuid = '22222222-2222-4222-8222-222222222222';
    const unknownUuid = '33333333-3333-4333-8333-333333333333';
    const youngUuid = '44444444-4444-4444-8444-444444444444';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('root', 'root', 'idle', tmpDir);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('proj-running', 'project', 'running', tmpDir);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('del-closed', 'worker', 'closed', null);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('del-leased', 'worker', 'closed', null);
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('dream-done', 'worker', 'exited', null);

      // Root actor ran oldUuid + youngUuid pre-compact, compacted, then ran activeUuid
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm0', 'root', 'assistant', 'assistant', oldTs - 90_000, JSON.stringify({ agySessionId: youngUuid }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'root', 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: oldUuid }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2', 'root', 'system', 'compact', oldTs - 30_000, '{}',
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm3', 'root', 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: activeUuid }),
      );

      // Running project actor compacted — must be skipped because status === 'running'
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'p0', 'proj-running', 'assistant', 'assistant', oldTs - 60_000, JSON.stringify({ agySessionId: oldUuid }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'p1', 'proj-running', 'system', 'compact', oldTs - 30_000, '{}',
      );
    } finally {
      db.close();
    }

    assert.equal(isOneShotHomeSegment(SANITIZED_RELEASE_CANARY_HOME_SEG), true);
    assert.equal(isOneShotHomeSegment(RELEASE_CANARY_ACTOR_ID), true);

    // Populate Pass 1 homes
    const canaryDir = path.join(homesDir, 'slot-1', SANITIZED_RELEASE_CANARY_HOME_SEG);
    const closedDelDir = path.join(homesDir, 'slot-1', 'del-closed');
    const dreamDir = path.join(homesDir, 'dream-done');
    fs.mkdirSync(canaryDir, { recursive: true });
    fs.writeFileSync(path.join(canaryDir, 'tmp.dat'), 'canary-bytes');
    setMtimeRecursive(canaryDir, oldTs);
    fs.mkdirSync(closedDelDir, { recursive: true });
    fs.writeFileSync(path.join(closedDelDir, 'tmp.dat'), 'closed-del');
    fs.mkdirSync(dreamDir, { recursive: true });
    fs.writeFileSync(path.join(dreamDir, 'tmp.dat'), 'dream-bytes');

    // Closed del-leased still holds a live active lease -> MUST NOT be deleted
    const leasedHome = await prepareSeededHome({
      mode: 'persistent',
      persistentRootDir: homesDir,
      slotId: 'slot-1',
      actorId: 'del-leased',
      trackActiveLease: true,
    });

    // Populate Pass 2 persistent home for root
    const rootCli = path.join(homesDir, 'slot-1', 'root', '.gemini', 'antigravity-cli');
    const rootConv = path.join(rootCli, 'conversations');
    const rootBrainOld = path.join(rootCli, 'brain', oldUuid);
    const rootBrainActive = path.join(rootCli, 'brain', activeUuid);
    const rootBrainUnknown = path.join(rootCli, 'brain', unknownUuid);
    const rootBrainYoung = path.join(rootCli, 'brain', youngUuid);
    fs.mkdirSync(rootConv, { recursive: true });
    fs.mkdirSync(rootBrainOld, { recursive: true });
    fs.mkdirSync(rootBrainActive, { recursive: true });
    fs.mkdirSync(rootBrainUnknown, { recursive: true });
    fs.mkdirSync(rootBrainYoung, { recursive: true });
    fs.mkdirSync(path.join(rootCli, 'builtin'), { recursive: true });

    // Protected auth/settings/builtin files
    fs.writeFileSync(path.join(rootCli, 'auth.json'), '{"secret":1}');
    fs.writeFileSync(path.join(rootCli, 'antigravity-oauth-token'), 'oauth');
    fs.writeFileSync(path.join(rootCli, 'settings.json'), '{}');
    fs.writeFileSync(path.join(rootCli, 'builtin', 'skill.md'), '# skill');

    // Old inactive conversation (should be pruned)
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      fs.writeFileSync(path.join(rootConv, `${oldUuid}${suffix}`), 'old-conv');
    }
    fs.writeFileSync(path.join(rootBrainOld, 'note.md'), 'old-brain');
    setMtimeRecursive(rootBrainOld, oldTs);
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      setMtimeRecursive(path.join(rootConv, `${oldUuid}${suffix}`), oldTs);
    }

    // Active conversation (must be kept)
    fs.writeFileSync(path.join(rootConv, `${activeUuid}.db`), 'active-conv');
    fs.writeFileSync(path.join(rootBrainActive, 'note.md'), 'active-brain');
    setMtimeRecursive(path.join(rootConv, `${activeUuid}.db`), oldTs);
    setMtimeRecursive(rootBrainActive, oldTs);

    // Unknown manual conversation (must be kept under positive-identification-only rule)
    fs.writeFileSync(path.join(rootConv, `${unknownUuid}.db`), 'unknown-conv');
    fs.writeFileSync(path.join(rootBrainUnknown, 'note.md'), 'unknown-brain');
    setMtimeRecursive(path.join(rootConv, `${unknownUuid}.db`), oldTs);
    setMtimeRecursive(rootBrainUnknown, oldTs);

    // Young inactive conversation (must be kept due to grace age)
    fs.writeFileSync(path.join(rootConv, `${youngUuid}.db`), 'young-conv');
    fs.writeFileSync(path.join(rootBrainYoung, 'note.md'), 'young-brain');
    setMtimeRecursive(path.join(rootConv, `${youngUuid}.db`), youngTs);
    setMtimeRecursive(rootBrainYoung, youngTs);

    // Valid SQLite conversation_summaries.db (WAL-mode with valid -wal sibling, >1024 bytes, no descendants of activeUuid)
    const summariesDb = path.join(rootCli, 'conversation_summaries.db');
    const summariesWal = path.join(rootCli, 'conversation_summaries.db-wal');
    {
      const sdb = new DatabaseSync(summariesDb);
      sdb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        ) WITHOUT ROWID;
      `);
      const ins = sdb.prepare(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, title) VALUES (?, '', 0, ?)`,
      );
      ins.run(oldUuid, 'summary-pad-'.repeat(40));
      ins.run(activeUuid, 'summary-pad-'.repeat(40));
      // Hold a temporary reader open while writer closes so SQLite leaves a valid non-empty -wal file on disk
      const reader = new DatabaseSync(summariesDb, { readOnly: true });
      sdb.close();
      reader.close();
    }
    setMtimeRecursive(summariesDb, oldTs);
    if (fs.existsSync(summariesWal)) setMtimeRecursive(summariesWal, oldTs);
    if (fs.existsSync(`${summariesDb}-shm`)) setMtimeRecursive(`${summariesDb}-shm`, oldTs);

    // Running project actor home — must NEVER have conversations or summaries pruned
    const runningCli = path.join(homesDir, 'slot-1', 'proj-running', '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(runningCli, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(runningCli, 'conversations', `${oldUuid}.db`), 'running-conv');
    createValidSummariesDb(path.join(runningCli, 'conversation_summaries.db'), [{ conversationId: oldUuid }]);
    setMtimeRecursive(runningCli, oldTs);

    try {
      // UID 0 guard fails closed
      assert.equal(canOpenStateDbReadOnly(dbPath, 0), false);
      await assert.rejects(() => runAgyHomesGc({ dbPath, homesDir, uid: 0 }), /UID 0/i);

      // Dry-run identifies all candidates without deleting anything
      const dry = await runAgyHomesGc({
        dbPath,
        homesDir,
        apply: false,
        now,
        summariesMaxBytes: 1024,
      });
      assert.equal(dry.reclaimableCount, 3, 'canary + del-closed + dream-done');
      assert.equal(dry.deletedCount, 0);
      assert.equal(dry.reclaimableConversationsCount, 1);
      assert.equal(dry.prunedConversationsCount, 0);
      assert.equal(dry.reclaimableSummariesCount, 1);
      assert.equal(dry.prunedSummariesCount, 0);
      assert.equal(fs.existsSync(canaryDir), true);
      assert.equal(fs.existsSync(summariesDb), true);

      // Fail-closed quarantine rename error leaves dir untouched
      const renameFail = await runAgyHomesGc({
        dbPath,
        homesDir,
        apply: true,
        now,
        summariesMaxBytes: 1024,
        pruneInactiveConversations: false,
        pruneBloatedSummaries: false,
        renameImpl: async () => {
          throw new Error('EXDEV');
        },
      });
      assert.equal(renameFail.deletedCount, 0);
      assert.equal(fs.existsSync(canaryDir), true);
      assert.ok(renameFail.entries.some((e) => e.reason === 'quarantine_rename_failed'));

      // Full apply
      const applied = await runAgyHomesGc({
        dbPath,
        homesDir,
        apply: true,
        now,
        summariesMaxBytes: 1024,
      });
      assert.equal(applied.deletedCount, 3);
      assert.equal(applied.prunedConversationsCount, 1);
      assert.equal(applied.prunedSummariesCount, 1);

      // Pass 1 assertions
      assert.equal(fs.existsSync(canaryDir), false, 'sanitized canary home must be reclaimed');
      assert.equal(fs.existsSync(closedDelDir), false, 'closed del-* home must be reclaimed');
      assert.equal(fs.existsSync(dreamDir), false, 'exited dream-* home must be reclaimed');
      assert.equal(fs.existsSync(leasedHome.homeDir), true, 'active lease must block deletion');
      assert.ok(applied.entries.some((e) => e.actorId === 'del-leased' && e.reason === 'active_lease'));

      // Pass 2 assertions on root
      assert.equal(fs.existsSync(path.join(rootConv, `${oldUuid}.db`)), false);
      assert.equal(fs.existsSync(path.join(rootConv, `${oldUuid}.db-wal`)), false);
      assert.equal(fs.existsSync(path.join(rootConv, `${oldUuid}.db-shm`)), false);
      assert.equal(fs.existsSync(rootBrainOld), false);
      assert.equal(fs.existsSync(summariesDb), false);
      assert.equal(fs.existsSync(summariesWal), false);

      // Preserved files in root
      assert.equal(fs.existsSync(path.join(rootConv, `${activeUuid}.db`)), true);
      assert.equal(fs.existsSync(rootBrainActive), true);
      assert.equal(fs.existsSync(path.join(rootConv, `${unknownUuid}.db`)), true);
      assert.equal(fs.existsSync(rootBrainUnknown), true);
      assert.equal(fs.existsSync(path.join(rootConv, `${youngUuid}.db`)), true);
      assert.equal(fs.existsSync(rootBrainYoung), true);
      assert.equal(fs.existsSync(path.join(rootCli, 'auth.json')), true);
      assert.equal(fs.existsSync(path.join(rootCli, 'antigravity-oauth-token')), true);
      assert.equal(fs.existsSync(path.join(rootCli, 'settings.json')), true);
      assert.equal(fs.existsSync(path.join(rootCli, 'builtin', 'skill.md')), true);

      // Running project actor untouched
      assert.equal(fs.existsSync(path.join(runningCli, 'conversations', `${oldUuid}.db`)), true);
      assert.equal(fs.existsSync(path.join(runningCli, 'conversation_summaries.db')), true);

      // Release lease on del-leased, then runAgyHomesGc reclaims it
      await leasedHome.cleanup();
      const reclaimApplied = await runAgyHomesGc({ dbPath, homesDir, apply: true, now });
      assert.equal(reclaimApplied.deletedCount, 1);
      assert.equal(fs.existsSync(leasedHome.homeDir), false);
    } finally {
      await leasedHome.cleanup().catch(() => {});
    }
  });

  it('selects runner-1 as default agy-homes GC owner and runs coordinator cleanly', async () => {
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', {}), true);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-2', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-16', {}), false);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-2', { LEAF_AGY_HOMES_GC_LEADER: '1' }), true);
    assert.equal(shouldRunnerOwnAgyHomesGc('runner-1', { LEAF_AGY_HOMES_GC_ENABLED: '0' }), false);

    const tmpDir = mkTmp('leaf-i2680-coord-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    const db = createStateDb(dbPath);
    db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('dream-old', 'worker', 'closed', null);
    db.close();

    const events: Array<Record<string, unknown>> = [];
    const coord = startAgyHomesGcCoordinator({
      dbPath,
      runnerId: 'runner-1',
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      emit: (e) => events.push(e),
    });
    try {
      // Missing agy-homes dir -> quiet skip
      assert.equal(await coord.runOnce(), null);

      fs.mkdirSync(path.join(homesDir, 'dream-old'), { recursive: true });
      fs.writeFileSync(path.join(homesDir, 'dream-old', 'x.txt'), 'hello');
      const report = await coord.runOnce();
      assert.ok(report);
      assert.equal(report.deletedCount, 1);
      assert.equal(fs.existsSync(path.join(homesDir, 'dream-old')), false);
      assert.equal(events.some((e) => e.event === 'runner.agy_homes_gc.completed'), true);
    } finally {
      coord.stop();
    }
  });

  it('fresh -wal written after pre-lock scan blocks Pass 2 unlinking, aged .gc-trash-* is reaped on apply, and depth-1 home with .gemini/ is never misclassified as a slot parent', async () => {
    const tmpDir = mkTmp('leaf-i2680-b3-nb3-');
    const dbPath = path.join(tmpDir, 'state.db');
    const homesDir = path.join(tmpDir, 'agy-homes');
    fs.mkdirSync(homesDir, { recursive: true });

    const now = Date.now();
    const oldTs = now - 30 * 60 * 1000;
    const oldUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const activeUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const db = createStateDb(dbPath);
    try {
      db.prepare(`INSERT INTO actors (id, kind, status, work_dir) VALUES (?, ?, ?, ?)`).run('root', 'root', 'idle', tmpDir);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm0', 'root', 'assistant', 'assistant', oldTs - 90_000, JSON.stringify({ agySessionId: oldUuid }),
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm1', 'root', 'system', 'compact', oldTs - 60_000, '{}',
      );
      db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2', 'root', 'assistant', 'assistant', oldTs, JSON.stringify({ agySessionId: activeUuid }),
      );
    } finally {
      db.close();
    }

    // Populate old inactive conversation + valid SQLite bloated summaries (initially NO -wal files)
    const rootCli = path.join(homesDir, 'slot-1', 'root', '.gemini', 'antigravity-cli');
    const rootConv = path.join(rootCli, 'conversations');
    const rootBrainOld = path.join(rootCli, 'brain', oldUuid);
    fs.mkdirSync(rootConv, { recursive: true });
    fs.mkdirSync(rootBrainOld, { recursive: true });
    const oldConvDb = path.join(rootConv, `${oldUuid}.db`);
    const summariesDb = path.join(rootCli, 'conversation_summaries.db');
    fs.writeFileSync(oldConvDb, 'old-conv');
    fs.writeFileSync(path.join(rootBrainOld, 'note.md'), 'old-brain');
    createValidSummariesDb(summariesDb, [
      { conversationId: oldUuid },
      { conversationId: activeUuid },
    ]);
    setMtimeRecursive(oldConvDb, oldTs);
    setMtimeRecursive(rootBrainOld, oldTs);
    setMtimeRecursive(summariesDb, oldTs);

    // Unknown depth-1 home containing `.gemini/` AND a child `del-sub/` dir
    const unknownHome = path.join(homesDir, 'custom-unknown-home');
    const nestedDelSub = path.join(unknownHome, 'del-sub');
    fs.mkdirSync(path.join(unknownHome, '.gemini'), { recursive: true });
    fs.mkdirSync(nestedDelSub, { recursive: true });
    fs.writeFileSync(path.join(nestedDelSub, 'precious.txt'), 'do-not-delete');
    setMtimeRecursive(unknownHome, oldTs);

    // Orphan `.gc-trash-*` dirs — check both mtime AND ctime (Linux rename(2) updates ctime, not mtime)
    const agedTrash = path.join(homesDir, '.gc-trash-99999-aged');
    const youngTrash = path.join(homesDir, '.gc-trash-99999-young');
    const futureNow = now + 120_000;
    fs.mkdirSync(agedTrash, { recursive: true });
    fs.writeFileSync(path.join(agedTrash, 'junk.bin'), 'old');
    setMtimeRecursive(agedTrash, now - 120_000);
    fs.mkdirSync(youngTrash, { recursive: true });
    fs.writeFileSync(path.join(youngTrash, 'junk.bin'), 'fresh');
    setMtimeRecursive(youngTrash, futureNow - 10_000);

    // Dry-run must NOT delete orphan `.gc-trash-*` or nested `del-sub/`
    const dry = await runAgyHomesGc({ dbPath, homesDir, apply: false, now, summariesMaxBytes: 1024 });
    assert.equal(dry.reclaimableConversationsCount, 1);
    assert.equal(dry.reclaimableSummariesCount, 1);
    assert.equal(dry.reclaimableCount, 0, 'NB3: custom-unknown-home/del-sub must NOT be scanned as depth-2 one-shot dir');
    assert.equal(fs.existsSync(agedTrash), true);
    assert.equal(fs.existsSync(nestedDelSub), true);

    // B3 race test: hold root lock so runAgyHomesGc performs Pass 2 pre-lock scan (seeing NO -wal),
    // then write fresh -wal files BEFORE releasing the root lock!
    let releaseLock!: () => void;
    let lockEntered!: () => void;
    const lockEnteredPromise = new Promise<void>((r) => { lockEntered = r; });
    const lockHolder = withPersistentHomeRootLock(homesDir, async () => {
      lockEntered();
      await new Promise<void>((r) => { releaseLock = r; });
    });
    await lockEnteredPromise;

    const gcPromise = runAgyHomesGc({ dbPath, homesDir, apply: true, now, summariesMaxBytes: 1024 });
    // Let runAgyHomesGc complete its pre-lock scan and queue on the root lock
    await new Promise((r) => setTimeout(r, 80));

    // Write fresh -wal siblings AFTER pre-lock scan, BEFORE Pass 2 enters the lock
    const freshConvWal = path.join(rootConv, `${oldUuid}.db-wal`);
    const freshSummariesWal = path.join(rootCli, 'conversation_summaries.db-wal');
    fs.writeFileSync(freshConvWal, 'live-wal-activity');
    fs.writeFileSync(freshSummariesWal, 'live-summaries-wal');
    setMtimeRecursive(freshConvWal, now);
    setMtimeRecursive(freshSummariesWal, now);

    releaseLock();
    await lockHolder;
    const applied = await gcPromise;

    assert.equal(applied.prunedConversationsCount, 0, 'B3: fresh -wal written post-scan must block unlinking <uuid>.db');
    assert.equal(applied.prunedSummariesCount, 0, 'B3: fresh -wal written post-scan must block unlinking conversation_summaries.db');
    assert.equal(fs.existsSync(oldConvDb), true, '<uuid>.db must remain intact when fresh -wal exists');
    assert.equal(fs.existsSync(freshConvWal), true);
    assert.equal(fs.existsSync(rootBrainOld), true, 'brain/<uuid> must remain intact when conversation prune aborts');
    assert.equal(fs.existsSync(summariesDb), true, 'conversation_summaries.db must remain intact when fresh -wal exists');
    assert.equal(fs.existsSync(freshSummariesWal), true);
    assert.equal(
      fs.existsSync(agedTrash),
      true,
      'R2-NB3: freshly created/renamed .gc-trash-* with old mtime but fresh ctime must NOT be reaped early',
    );
    assert.equal(fs.existsSync(youngTrash), true, 'young .gc-trash-* (<60s) must be preserved');
    assert.equal(fs.existsSync(path.join(nestedDelSub, 'precious.txt')), true, 'NB3: depth-1 home subdir must remain untouched');

    // Once both mtime and ctime exceed 60s (futureNow = now + 120s), agedTrash is reaped while youngTrash survives
    await runAgyHomesGc({ dbPath, homesDir, apply: true, now: futureNow, summariesMaxBytes: 1024 });
    assert.equal(fs.existsSync(agedTrash), false, 'aged orphan .gc-trash-* (both mtime & ctime >= 60s) must be reaped on apply');
    assert.equal(fs.existsSync(youngTrash), true, 'young .gc-trash-* (<60s) must remain preserved');
  });

  it('B2: executeNativeMode keeps live .lease across resumeNotFound retry, retains dedicated warm-handle .lease after Turn 1, and releases it immediately on spontaneous crash', async () => {
    const tmpDir = mkTmp('leaf-i2680-b2-lease-');
    const dbPath = path.join(tmpDir, 'state.db');
    const agyHomesDir = path.join(tmpDir, 'agy-homes');
    const seedHome = path.join(tmpDir, 'seed');
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"ok":true}');

    const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 30 * 60_000 });
    let openCount = 0;
    let leaseAliveDuringAttempt2 = false;
    let crashWarmSession: (() => void) | null = null;
    const getCrashWarmSession = () => crashWarmSession;

    const driver: HarnessDriver = {
      id: 'agy-persistent-test',
      transport: 'in-process',
      continuationKey: 'agy',
      capabilities: () => ({
        transport: 'in-process',
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsNativeSandbox: true,
        attribution: 'none',
        queue: { durable: false },
        refusedOptions: {},
      }),
      probe: async () => ({ driverId: 'agy-persistent-test', transport: 'in-process', available: true }),
      open: async (openOpts: HarnessOpenOptions) => {
        openCount += 1;
        const myOpen = openCount;
        const observers = new Set<(rec: RawRecord) => void>();
        const records: RawRecord[] = [];
        let seq = 0;
        let disposed = false;
        let extSid: string | null = openOpts.sessionId ?? null;
        const emit = (rec: RawRecord) => {
          if (rec.kind === 'frame') {
            for (const ev of rec.events) {
              if (ev.type === 'session_opened') extSid = ev.externalSessionId;
            }
          }
          records.push(rec);
          for (const fn of observers) fn(rec);
        };
        if (myOpen === 2) {
          crashWarmSession = () => {
            disposed = true;
            seq += 1;
            emit({
              kind: 'response',
              sessionId: extSid ?? 'agy-fresh-2',
              agentPath: [],
              seq,
              receivedAt: Date.now(),
              requestId: 'spontaneous-crash',
              body: { status: 'exited', exitCode: 137, signal: 'SIGKILL' },
            });
          };
        }
        const spi: HarnessSessionSpi = {
          queue: async ({ inputId }) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: inputId }),
          driverId: 'agy-persistent-test',
          get externalSessionId() { return extSid; },
          capabilities: driver.capabilities({ driverId: 'agy-persistent-test', transport: 'in-process', available: true }),
          setInteractionHandler: () => {},
          subscribeRaw: (fn) => {
            observers.add(fn);
            return () => observers.delete(fn);
          },
          records: () => records,
          prompt: async (input) => {
            if (disposed) return { ok: false, code: 'closed', message: 'disposed', requestId: input.inputId };
            if (myOpen === 1) {
              // Attempt 1: simulate stale resume failure -> child exits
              seq += 1;
              emit({
                kind: 'frame',
                sessionId: extSid ?? 'stale-sid-1',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                frameType: 'agy/error',
                native: { type: 'error' },
                events: [{
                  type: 'turn_ended',
                  outcome: 'failed',
                  failure: { kind: 'unknown', retryable: false, message: 'Conversation not found: stale-sid-1' },
                }],
              });
              disposed = true;
              seq += 1;
              emit({
                kind: 'response',
                sessionId: extSid ?? 'stale-sid-1',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                requestId: 'exit-1',
                body: { status: 'exited', exitCode: 1, signal: null },
              });
            } else {
              // Attempt 2: verify live .lease STILL exists during Attempt 2, then complete & stay warm
              leaseAliveDuringAttempt2 = await hasLiveActiveLease(agyHomesDir, 'slot-b2', 'root');
              seq += 1;
              emit({
                kind: 'frame',
                sessionId: 'agy-fresh-2',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                frameType: 'agy/init',
                native: { type: 'init' },
                events: [{ type: 'session_opened', externalSessionId: 'agy-fresh-2', resumed: false }],
              });
              seq += 1;
              emit({
                kind: 'frame',
                sessionId: 'agy-fresh-2',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                frameType: 'agy/result',
                native: { type: 'result' },
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'recovered-fresh-ok' }],
              });
            }
            return { ok: true, requestId: input.inputId };
          },
          abort: async () => ({ ok: true, requestId: 'abort' }),
          dispose: async () => {
            if (!disposed) {
              disposed = true;
              seq += 1;
              emit({
                kind: 'response',
                sessionId: extSid ?? 'agy-fresh-2',
                agentPath: [],
                seq,
                receivedAt: Date.now(),
                requestId: 'dispose',
                body: { status: 'exited', exitCode: 0, signal: null },
              });
            }
          },
        };
        return spi;
      },
    };
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-persistent-test',
      drivers: [{ driver, aliases: ['agy'] }],
    });

    try {
      const outcome = await executeNativeMode({
        params: {
          actor: { id: 'root', kind: 'root', name: 'root', model: 'agy', status: 'running', workDir: tmpDir } as never,
          peekedInbox: [],
          store: { dbPath, getActor: () => null, listMessages: () => [], inbox: { sentSince: () => [] } } as never,
          client: { socketPath: path.join(tmpDir, 'kernel.sock') } as never,
          tracesDir: tmpDir,
          sessionId: 'leaf-sess-b2',
          turnId: 'turn-b2-1',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
          harnessRegistry: registry,
          harnessDriverId: 'agy-persistent-test',
        },
        rawCli: 'agy',
        engine: 'pool:agy',
        driverId: 'agy-persistent-test',
        cwd: tmpDir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'worker-tmps') },
        localRuntime: { id: 'slot-b2', seedHomeDir: seedHome } as never,
        resolvedModelRaw: 'agy',
        resumeSessionId: 'stale-sid-1',
        prompt: 'resume stale session',
        buildFreshNativePrompt: () => '<leaf-system-context>fresh</leaf-system-context>',
        timeoutMs: 10_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        workerLifecycle: mgr,
      });

      assert.equal(openCount, 2, 'must retry with fresh session after resumeNotFound');
      assert.equal(outcome.primaryText, 'recovered-fresh-ok');
      assert.equal(leaseAliveDuringAttempt2, true, 'B2: live .lease MUST remain active during Attempt 2 retry');
      assert.equal(
        await hasLiveActiveLease(agyHomesDir, 'slot-b2', 'root'),
        true,
        'B2: dedicated warm-process .lease MUST stay active after Turn 1 finishes',
      );

      // Spontaneous crash of the retained warm process AFTER Turn 1 finishes must immediately release its .lease
      const crash = getCrashWarmSession();
      assert.ok(crash, 'expected crash hook for warm session');
      crash();
      // Wait briefly for async releaseWarmLeaseOnce microtasks/fs unlink
      const deadline = Date.now() + 2_000;
      let stillAlive = true;
      while (Date.now() < deadline) {
        stillAlive = await hasLiveActiveLease(agyHomesDir, 'slot-b2', 'root');
        if (!stillAlive) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(stillAlive, false, 'B2: spontaneous warm-process crash must immediately release its .lease');
    } finally {
      await mgr.shutdown();
    }
  });

  it('B1 consumer paths: workerLifecycle.onWorkerClosed, createHostInterruptNotifyHandler, Kernel actor.kill (idle) & RetentionGc idle worker close evict execd persistent homes', async () => {
    // 1. Direct PersistentWorkerLifecycleManager.closeWorker fires onWorkerClosed unless skipOnWorkerClosed: true
    const closedCalls: Array<{ actorId: string; reason: string }> = [];
    const mgr = new PersistentWorkerLifecycleManager({
      onWorkerClosed: async (req) => {
        closedCalls.push(req);
      },
    });
    try {
      await mgr.closeWorker('del-direct-1', { reason: 'actor_closed' });
      await mgr.closeWorker('del-direct-2', { reason: 'actor_cancelled', skipOnWorkerClosed: true });
      assert.deepEqual(closedCalls, [{ actorId: 'del-direct-1', reason: 'actor_closed' }]);
    } finally {
      await mgr.shutdown();
    }

    // 2. createHostInterruptNotifyHandler triggers closeWorker for killed / killed_by_cli even without tracked worker,
    //    and ignores non-terminal user_stop
    const interruptClosed: Array<{ actorId: string; reason: string }> = [];
    const handler = createHostInterruptNotifyHandler({
      isClosed: () => false,
      workerLifecycle: new PersistentWorkerLifecycleManager(),
      store: {
        actors: {
          get: (id: string) => ({ id, kind: 'worker', status: 'idle', workDir: '/tmp/wt' }),
        },
      } as never,
      execdClient: {} as never,
      env: {},
      closeWorker: async (actorId, reason) => {
        interruptClosed.push({ actorId, reason });
      },
    });
    handler({ event: 'interrupt', actorId: 'del-int-1', reason: 'user_stop' });
    handler({ event: 'interrupt', actorId: 'del-int-2', reason: 'killed' });
    handler({ event: 'interrupt', actorId: 'del-int-3', reason: 'killed_by_cli' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(interruptClosed, [
      { actorId: 'del-int-2', reason: 'actor_cancelled' },
      { actorId: 'del-int-3', reason: 'actor_cancelled' },
    ]);

    // 3. E2E KernelServer + ExecdDaemon:
    //    (a) actor.kill on an IDLE worker evicts its persistent delegate home in execd
    //    (b) idle sweep (RetentionGc idle worker close -> IdleProjectSweeper.onActorClosed) evicts its persistent delegate home in execd
    const tmpDir = mkTmp('leaf-i2680-b1-kernel-execd-');
    const homesRoot = path.join(tmpDir, 'del-homes');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const dbPath = path.join(tmpDir, 'state.db');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_DELEGATE_HOMES_DIR: homesRoot,
      LEAF_SANDBOX_MODE: 'local',
      LEAF_EXECD_AUTH_TOKEN: '',
    };
    const kdb = openKernelDb(dbPath);
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken: '',
      sandboxMode: 'local',
      env: cleanEnv,
      log: () => {},
    });
    const kernel = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      execdSockPath: execdSock,
      execdAuthToken: '',
      env: { ...cleanEnv, LEAF_EXECD_SOCK: execdSock },
    });
    const kClient = new KernelClient(kernelSock);

    const waitUntilGone = async (p: string, timeoutMs = 4_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!fs.existsSync(p)) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return !fs.existsSync(p);
    };

    try {
      await execd.start();
      await kernel.start();
      await kClient.connect();

      // (a) Idle worker killed via actor.kill
      const idleKillHome = await prepareSeededHome({
        mode: 'persistent',
        persistentRootDir: homesRoot,
        slotId: 'agy',
        actorId: 'del-idle-kill',
        trackActiveLease: true,
      });
      await idleKillHome.cleanup();
      assert.equal(fs.existsSync(idleKillHome.homeDir), true);

      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-idle-kill',
          kind: 'worker',
          name: 'del-idle-kill',
          status: 'idle',
          model: 'delegate:agy',
          workDir,
          budgetCents: 1_000,
        },
      });
      await kClient.request({
        op: 'actor.kill',
        actorId: 'del-idle-kill',
        reason: 'operator-idle-kill',
      });
      assert.equal(
        await waitUntilGone(idleKillHome.homeDir),
        true,
        'B1: Kernel actor.kill on idle worker must notify execd with terminal:true and evict persistent home',
      );

      // (b) Aged idle worker closed via RetentionGc (`idle sweep`)
      const idleSweepHome = await prepareSeededHome({
        mode: 'persistent',
        persistentRootDir: homesRoot,
        slotId: 'agy',
        actorId: 'del-idle-sweep',
        trackActiveLease: true,
      });
      await idleSweepHome.cleanup();
      assert.equal(fs.existsSync(idleSweepHome.homeDir), true);

      const agedTs = Date.now() - 10 * 86_400_000; // 10 days old -> matches RetentionGc idle worker close
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, 'worker', ?, 'idle', 'delegate:agy', ?, ?)`,
      ).run('del-idle-sweep', 'del-idle-sweep', workDir, agedTs);

      await kernel.timers.sweepIdleProjects();
      const row = kdb.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get('del-idle-sweep') as { status: string };
      assert.equal(row.status, 'closed', 'RetentionGc sweep_idle must close aged idle worker');
      assert.equal(
        await waitUntilGone(idleSweepHome.homeDir),
        true,
        'B1: RetentionGc IdleProjectSweeper.onActorClosed must notify execd with terminal:true and evict persistent home',
      );
    } finally {
      await kClient.close();
      await kernel.close();
      await execd.close();
      kdb.close();
    }
  });
});

describe('Runner-owned WorkerCapabilityProxy & honest lightweight sandbox mode', () => {
  it('createActorToolExecutor bash creates 0660 runner-owned proxy, strips LEAF_KERNEL_SOCK, execd reuses proxy without kernel.sock access, and unlinks socket', async () => {
    const h = makeKernelHarness('leaf-i3517-bash-');
    const inaccessibleKernelSock = path.join(h.dir, 'inaccessible-dir', 'kernel.sock');
    const probeScriptPath = path.join(h.workDir, 'probe-proxy.mjs');

    await h.kernel.start();
    const adminClient = new KernelClient(h.kernelSock);
    await adminClient.connect();

    // ExecdDaemon has NO access to the real kernel.sock (explicit nonexistent/inaccessible LEAF_KERNEL_SOCK).
    const execdEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: h.dir,
      LEAF_KERNEL_SOCK: inaccessibleKernelSock,
      LEAF_CTX_PROXY_DIR: h.proxyDir,
      LEAF_SANDBOX_MODE: 'lightweight',
    };
    const execdDaemon = createTestExecdDaemon({
      socketPath: h.execdSock,
      env: execdEnv,
      sandbox: createSandboxDriver({ mode: 'lightweight', env: execdEnv }),
      worktreeGc: false,
      log: () => {},
    });
    await execdDaemon.start();
    const execdClient = createExecdClient({ socketPath: h.execdSock });

    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle', workDir: h.workDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-i3517',
          kind: 'worker',
          name: 'worker-i3517',
          parentId: 'root',
          status: 'idle',
          workDir: h.workDir,
        },
      });

      fs.writeFileSync(
        probeScriptPath,
        `import fs from 'node:fs';
import net from 'node:net';

const proxySock = process.env.LEAF_CTX_PROXY_SOCK || '';
const kernelSock = process.env.LEAF_KERNEL_SOCK || '';
const stateDb = process.env.LEAF_STATE_DB || '';
const mode = proxySock ? (fs.statSync(proxySock).mode & 0o777) : 0;

function rpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sockPath);
    let buf = '';
    c.once('error', reject);
    c.once('connect', () => c.write(JSON.stringify(payload) + '\\n'));
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\\n');
      if (idx !== -1) {
        c.destroy();
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    });
  });
}

const postRes = await rpc(proxySock, {
  id: 'p1',
  op: 'inbox.post',
  message: { targetActorId: 'parent', senderId: 'spoofed-root', kind: 'message', payload: { text: 'hello via runner-owned proxy' } },
});
const killRes = await rpc(proxySock, { id: 'p2', op: 'actor.kill', actorId: 'root' });
const policyRes = await rpc(proxySock, { id: 'p3', op: 'policy.set', patch: { runnerMaxConcurrency: 1 } });

process.stdout.write(JSON.stringify({
  proxySock,
  kernelSock,
  stateDbExists: Boolean(stateDb && fs.existsSync(stateDb)),
  modeOctal: '0' + mode.toString(8),
  postRes,
  killRes,
  policyRes,
}) + '\\n');
`,
      );

      const executor = createActorToolExecutor({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'worker-i3517',
        actorKind: 'worker',
        parentId: 'root',
        actorWorkDir: h.workDir,
        sandbox: createSandboxDriver({ mode: 'lightweight' }),
        execdClient,
        mode: 'server',
        env: {
          PATH: process.env.PATH,
          LEAF_EXECD_SOCK: h.execdSock,
          LEAF_CTX_PROXY_DIR: h.proxyDir,
          LEAF_WORKER_GROUP: 'nonexistent-group-i3517-graceful',
        },
      });

      const batch = {
        assistantId: 'asst-1',
        started: new Map(),
        results: new Map(),
        interruptController: new AbortController(),
      };
      const outcome = await executor.executeCall(batch, {
        callId: 'call-1',
        tool: 'bash',
        args: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(probeScriptPath)}` },
      });

      assert.equal(outcome.record.isError, false, `bash failed: ${outcome.record.text}`);
      const parsed = JSON.parse(outcome.record.text.trim()) as {
        proxySock: string;
        kernelSock: string;
        stateDbExists: boolean;
        modeOctal: string;
        postRes: { ok: boolean };
        killRes: { ok: boolean; error?: { code?: string } };
        policyRes: { ok: boolean; error?: { code?: string } };
      };

      // Runner-owned proxy created in LEAF_CTX_PROXY_DIR (0710 traverse-only) with 0660 mode and 128-bit entropy
      assert.ok(parsed.proxySock.startsWith(h.proxyDir), `expected proxy in ${h.proxyDir}, got ${parsed.proxySock}`);
      assert.match(path.basename(parsed.proxySock), /^leaf-ctx-proxy-\d+-[0-9a-f]{32}\.sock$/);
      assert.equal(fs.statSync(h.proxyDir).mode & 0o777, 0o710, 'proxy dir must be locked to traverse-only 0710');
      assert.equal(parsed.modeOctal, '0660', 'runner-owned proxy socket must have 0660 mode for example-worker group');
      assert.equal(parsed.kernelSock, '', 'LEAF_KERNEL_SOCK must NEVER be exposed to worker bash');
      assert.equal(parsed.stateDbExists, true, 'LEAF_STATE_DB must remain readable for read-only ctx');

      // Allowed op succeeded with server-side pinned sender identity; forbidden ops denied
      assert.equal(parsed.postRes.ok, true, 'allowed inbox.post must succeed through runner-owned proxy');
      assert.equal(parsed.killRes.ok, false, 'forbidden actor.kill must be denied');
      assert.equal(parsed.killRes.error?.code, 'PERMISSION_DENIED');
      assert.equal(parsed.policyRes.ok, false, 'forbidden policy.set must be denied');
      assert.equal(parsed.policyRes.error?.code, 'PERMISSION_DENIED');

      // Verify senderId pinning in kernel DB
      const inboxRows = h.db.raw
        .prepare("SELECT sender_id, payload FROM inbox WHERE target_actor_id = 'root'")
        .all() as Array<{ sender_id: string; payload: string }>;
      assert.equal(inboxRows.length, 1);
      assert.equal(inboxRows[0]!.sender_id, 'worker-i3517');
      assert.match(inboxRows[0]!.payload, /hello via runner-owned proxy/);

      // Proxy socket must be unlinked in finally after bash completes
      assert.equal(fs.existsSync(parsed.proxySock), false, 'runner-owned proxy socket must be unlinked after completion');
    } finally {
      await execdClient.close();
      await execdDaemon.close();
      await adminClient.close();
      await h.kernel.close();
      h.db.close();
      await fsp.rm(h.dir, { recursive: true, force: true });
    }
  });

  it('delegate turn (runTurnLoop -> ExecdDaemon) reuses 0660 runner-owned proxy when ExecdDaemon cannot reach kernel.sock', async () => {
    const h = makeKernelHarness('leaf-i3517-delegate-');
    const inaccessibleKernelSock = path.join(h.dir, 'no-access', 'kernel.sock');
    const mockCliBin = path.join(h.dir, 'mock-delegate-cli.mjs');
    const captureFile = path.join(h.dir, 'delegate-capture.json');

    await h.kernel.start();
    const adminClient = new KernelClient(h.kernelSock);
    await adminClient.connect();

    fs.writeFileSync(
      mockCliBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';

const proxySock = process.env.LEAF_CTX_PROXY_SOCK || '';
const kernelSock = process.env.LEAF_KERNEL_SOCK || '';
const mode = proxySock ? (fs.statSync(proxySock).mode & 0o777) : 0;

function rpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sockPath);
    let buf = '';
    c.once('error', reject);
    c.once('connect', () => c.write(JSON.stringify(payload) + '\\n'));
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\\n');
      if (idx !== -1) {
        c.destroy();
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    });
  });
}

const postRes = await rpc(proxySock, {
  id: 'd1',
  op: 'inbox.post',
  message: { targetActorId: 'parent', senderId: 'spoofed', kind: 'message', payload: { text: 'delegate-via-runner-proxy', end: true } },
});
const killRes = await rpc(proxySock, { id: 'd2', op: 'actor.kill', actorId: 'root' });
const policyRes = await rpc(proxySock, { id: 'd3', op: 'policy.set', patch: { runnerMaxConcurrency: 2 } });

fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  proxySock,
  kernelSock,
  modeOctal: '0' + mode.toString(8),
  postRes,
  killRes,
  policyRes,
}));

process.stdout.write(JSON.stringify({ type: 'result', session_id: 'conv-i3517', result: 'done' }) + '\\n');
`,
      { mode: 0o755 },
    );

    const execdEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: h.dir,
      LEAF_CTX_PROXY_DIR: h.proxyDir,
      LEAF_KERNEL_SOCK: inaccessibleKernelSock,
      LEAF_DELEGATE_AGY_BIN: mockCliBin,
      LEAF_HARNESS_DRIVER: 'agy-stream-json',
      LEAF_SANDBOX_MODE: 'lightweight',
    };
    const execdDaemon = createTestExecdDaemon({
      socketPath: h.execdSock,
      env: execdEnv,
      sandbox: createSandboxDriver({ mode: 'lightweight', env: execdEnv }),
      worktreeGc: false,
      log: () => {},
    });
    await execdDaemon.start();
    const execdClient = createExecdClient({ socketPath: h.execdSock });

    const prevProxyDir = process.env.LEAF_CTX_PROXY_DIR;
    process.env.LEAF_CTX_PROXY_DIR = h.proxyDir;

    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle', workDir: h.workDir },
      });
      await adminClient.request({
        op: 'issue.create',
        issue: { id: 'I3517', num: 3517, title: 'Runner-owned ctx proxy test', status: 'doing', assigneeId: 'root' },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-worker-i3517',
          kind: 'worker',
          name: 'del-worker-i3517',
          parentId: 'root',
          issueId: 'I3517',
          model: 'delegate:agy',
          status: 'idle',
          workDir: h.workDir,
        },
      });
      await adminClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-worker-i3517',
          senderId: 'root',
          kind: 'delegate', refId: 'I3517',
          payload: { goal: 'verify runner-owned proxy for delegate' },
        },
      });

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'del-worker-i3517',
        sessionId: 'sess-i3517-del',
        delegateExecutor: execdClient,
        requireSandboxedDelegate: true,
      });

      assert.equal(summary.status, 'completed');
      const captured = JSON.parse(await fsp.readFile(captureFile, 'utf8')) as {
        proxySock: string;
        kernelSock: string;
        modeOctal: string;
        postRes: { ok: boolean };
        killRes: { ok: boolean; error?: { code?: string } };
        policyRes: { ok: boolean; error?: { code?: string } };
      };

      assert.ok(captured.proxySock.startsWith(h.proxyDir), `expected runner-owned proxy in ${h.proxyDir}, got ${captured.proxySock}`);
      assert.equal(captured.modeOctal, '0660');
      assert.equal(captured.kernelSock, '');
      assert.equal(captured.postRes.ok, true);
      assert.equal(captured.killRes.ok, false);
      assert.equal(captured.killRes.error?.code, 'PERMISSION_DENIED');
      assert.equal(captured.policyRes.ok, false);
      assert.equal(captured.policyRes.error?.code, 'PERMISSION_DENIED');

      // Runner-owned proxy socket must be unlinked after delegate completes
      assert.equal(fs.existsSync(captured.proxySock), false, 'delegate runner-owned proxy socket must be unlinked');
    } finally {
      if (prevProxyDir === undefined) delete process.env.LEAF_CTX_PROXY_DIR;
      else process.env.LEAF_CTX_PROXY_DIR = prevProxyDir;
      await execdClient.close();
      await execdDaemon.close();
      await adminClient.close();
      await h.kernel.close();
      h.db.close();
      await fsp.rm(h.dir, { recursive: true, force: true });
    }
  });

  it('LEAF_SANDBOX_MODE=strict enforces fail-closed StrictSandboxDriver while explicit lightweight runs with sandboxed: false', async () => {
    const dir = makeTmpDir('leaf-i3517-sb-');
    resetStrictSandboxModeWarningForTest();

    try {
      // Default mode when unset is lightweight
      assert.equal(parseSandboxModeEnv({}), 'lightweight');

      // strict resolves to real strict mode (zero silent downgrade)
      assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: 'strict' }), 'strict');
      const strictDriver = createSandboxDriver({
        env: { LEAF_SANDBOX_MODE: 'strict', PATH: process.env.PATH },
      });
      assert.ok(strictDriver instanceof StrictSandboxDriver);
      assert.equal(strictDriver.mode, 'strict');

      // Missing bwrapBin fails closed with SandboxUnavailableError
      const brokenStrict = createSandboxDriver({
        mode: 'strict',
        bwrapBin: '/nonexistent/leaf-missing-bwrap',
        platform: 'linux',
        env: { PATH: process.env.PATH },
      });
      await assert.rejects(
        () =>
          brokenStrict.exec({
            command: 'printf should-never-run',
            cwd: dir,
            policy: { worktreeRoot: dir, writeScope: ['.'] },
          }),
        (err: unknown) => err instanceof SandboxUnavailableError && err.code === 'SANDBOX_UNAVAILABLE',
      );

      // Explicit lightweight continues to run honestly with sandboxed: false
      const lwDriver = createSandboxDriver({
        env: { LEAF_SANDBOX_MODE: 'lightweight', PATH: process.env.PATH },
      });
      assert.ok(lwDriver instanceof LightweightSandboxDriver);
      assert.equal(lwDriver.mode, 'lightweight');

      const res = await lwDriver.exec({
        command: 'printf honest-lightweight',
        cwd: dir,
        policy: { worktreeRoot: dir, writeScope: ['.'] },
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout, 'honest-lightweight');
      assert.equal(res.sandboxed, false);
      assert.equal(res.mode, 'lightweight');
      assert.equal(res.backend, 'lightweight');

      // Group GID helper parses /etc/group format and degrades cleanly for missing groups
      const fakeGroupFile = path.join(dir, 'group');
      fs.writeFileSync(fakeGroupFile, 'example-core:x:1001:\nexample-worker:x:1002:example-core\n');
      assert.equal(resolveGroupGid('example-worker', fakeGroupFile), 1002);
      assert.equal(resolveGroupGid(1002, fakeGroupFile), 1002);
      assert.equal(resolveGroupGid('1002', fakeGroupFile), 1002);
      assert.equal(resolveGroupGid('does-not-exist', fakeGroupFile), null);
    } finally {
      resetStrictSandboxModeWarningForTest();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects relative path, symlink->kernel.sock, and direct kernel.sock in both prepareWorkerProxySandboxPolicy and startRunnerCtxProxy', async () => {
    const h = makeKernelHarness('leaf-i3517-p01-');
    await h.kernel.start();

    // Also create a decoy Unix socket at ./fake.sock inside h.workDir to prove relative paths are NEVER resolved against cwd.
    const fakeRelSock = path.join(h.workDir, 'fake.sock');
    const decoyServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      decoyServer.once('error', reject);
      decoyServer.listen(fakeRelSock, () => resolve());
    });

    // Symlink inside the trusted proxyDir with a legitimate-looking basename pointing directly to kernel.sock.
    const symlinkToKernel = path.join(
      h.proxyDir,
      `leaf-ctx-proxy-${process.pid}-0123456789abcdef0123456789abcdef.sock`,
    );
    fs.symlinkSync(h.kernelSock, symlinkToKernel);

    // Symlinked parent directory pointing to h.dir (where kernel.sock lives).
    const symlinkParentDir = path.join(h.dir, 'evil-parent-link');
    fs.symlinkSync(h.dir, symlinkParentDir);

    // Helper to send a raw RPC over a Unix socket and read one NDJSON response.
    const sendRpc = (sockPath: string, payload: Record<string, unknown>): Promise<{ ok: boolean; error?: { code?: string } }> =>
      new Promise((resolve, reject) => {
        const c = net.createConnection(sockPath);
        let buf = '';
        c.once('error', reject);
        c.once('connect', () => c.write(`${JSON.stringify(payload)}\n`));
        c.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const idx = buf.indexOf('\n');
          if (idx !== -1) {
            c.destroy();
            resolve(JSON.parse(buf.slice(0, idx)) as { ok: boolean; error?: { code?: string } });
          }
        });
      });

    try {
      // 1. Direct unit validation checks on resolveTrustedPreconfiguredProxySocket
      assert.equal(
        resolveTrustedPreconfiguredProxySocket('./fake.sock', { expectedDir: h.proxyDir, forbiddenPaths: [h.kernelSock] }),
        null,
        'relative ./fake.sock must be rejected',
      );
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(symlinkToKernel, { expectedDir: h.proxyDir, forbiddenPaths: [h.kernelSock] }),
        null,
        'symlink -> kernel.sock must be rejected',
      );
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(h.kernelSock, { expectedDir: h.proxyDir, forbiddenPaths: [h.kernelSock] }),
        null,
        'direct kernel.sock path must be rejected',
      );
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(path.join(symlinkParentDir, 'kernel.sock'), {
          expectedDir: h.proxyDir,
          forbiddenPaths: [h.kernelSock],
        }),
        null,
        'symlinked parent directory to kernel.sock must be rejected',
      );

      // 2. prepareWorkerProxySandboxPolicy must reject all 3 spoofing vectors and replace them with a scoped proxy
      const spoofedInputs = ['./fake.sock', symlinkToKernel, h.kernelSock];
      for (const spoofed of spoofedInputs) {
        const prepared = await prepareWorkerProxySandboxPolicy(
          {
            cwd: h.workDir, sandbox: createSandboxDriver({ mode: 'local' }),
            worktreeRoot: h.workDir,
            writeScope: ['.'],
            actorId: 'worker-spoof-test',
            actorKind: 'worker',
            parentId: 'root',
            env: {
              LEAF_KERNEL_SOCK: h.kernelSock,
              LEAF_CTX_PROXY_DIR: h.proxyDir,
              LEAF_CTX_PROXY_SOCK: spoofed,
            },
          },
          h.workDir,
        );
        try {
          assert.ok(prepared.ctxProxy, `prepareWorkerProxySandboxPolicy must create a fresh scoped proxy instead of reusing "${spoofed}"`);
          assert.notEqual(prepared.childEnv.LEAF_CTX_PROXY_SOCK, spoofed);
          assert.notEqual(prepared.childEnv.LEAF_CTX_PROXY_SOCK, h.kernelSock);
          assert.equal(prepared.childEnv.LEAF_KERNEL_SOCK, undefined);
          // Verify the resulting proxy enforces WorkerCapabilityProxy (denies actor.kill)
          const killRes = await sendRpc(prepared.childEnv.LEAF_CTX_PROXY_SOCK!, {
            id: 'k1',
            op: 'actor.kill',
            actorId: 'root',
          });
          assert.equal(killRes.ok, false);
          assert.equal(killRes.error?.code, 'PERMISSION_DENIED');
        } finally {
          await prepared.ctxProxy?.close();
        }
      }

      // 3. startRunnerCtxProxy must reject all 3 spoofing vectors and replace with a fresh scoped proxy (or fail closed when upstream missing)
      for (const spoofed of spoofedInputs) {
        const started = await startRunnerCtxProxy({
          kernelSockPath: h.kernelSock,
          actorId: 'worker-runner-spoof-test',
          actorKind: 'worker',
          parentId: 'root',
          baseRuntimeEnv: { LEAF_CTX_PROXY_SOCK: spoofed },
          env: { LEAF_CTX_PROXY_DIR: h.proxyDir },
        });
        try {
          assert.ok(started.proxy, `startRunnerCtxProxy must reject "${spoofed}" and create a fresh scoped proxy`);
          assert.notEqual(started.proxySocketPath, spoofed);
          assert.notEqual(started.proxySocketPath, h.kernelSock);
          assert.equal(started.runtimeEnv.LEAF_KERNEL_SOCK, undefined);
          const killRes = await sendRpc(started.proxySocketPath!, {
            id: 'k2',
            op: 'actor.kill',
            actorId: 'root',
          });
          assert.equal(killRes.ok, false);
          assert.equal(killRes.error?.code, 'PERMISSION_DENIED');
        } finally {
          await started.close();
        }

        // Fail closed when upstream kernel socket is absent
        const failClosed = await startRunnerCtxProxy({
          kernelSockPath: null,
          actorId: 'worker-fail-closed',
          actorKind: 'worker',
          baseRuntimeEnv: { LEAF_CTX_PROXY_SOCK: spoofed },
          env: { LEAF_CTX_PROXY_DIR: h.proxyDir },
        });
        assert.equal(failClosed.proxy, null);
        assert.equal(failClosed.proxySocketPath, null);
        assert.equal(failClosed.runtimeEnv.LEAF_CTX_PROXY_SOCK, undefined);
      }
    } finally {
      await new Promise<void>((resolve) => decoyServer.close(() => resolve()));
      await h.kernel.close();
      h.db.close();
      await fsp.rm(h.dir, { recursive: true, force: true });
    }
  });

  it('128-bit socket entropy, 0710 private default proxy dir, symlink dir rejection, and one-time perms warning', async () => {
    const dir = makeTmpDir('leaf-i3517-p13-p25-');
    resetProxyPermsWarningsForTest();
    try {
      // 1. 128-bit entropy (32 hex chars) in resolveProxySocketPath
      const sockPath = resolveProxySocketPath({ socketDir: dir });
      assert.match(path.basename(sockPath), /^leaf-ctx-proxy-\d+-[0-9a-f]{32}\.sock$/);

      // 2. ensurePrivateProxyDir creates 0710 dir and rejects symlinked dir
      const privateDir = path.join(dir, 'priv-proxy-dir');
      const resolvedDir = ensurePrivateProxyDir(privateDir);
      assert.equal(resolvedDir, path.resolve(privateDir));
      assert.equal(fs.statSync(resolvedDir).mode & 0o777, 0o710);

      const symlinkDir = path.join(dir, 'symlink-proxy-dir');
      fs.symlinkSync(privateDir, symlinkDir);
      assert.throws(() => ensurePrivateProxyDir(symlinkDir), /symlink/i);

      // 3. Default startRunnerCtxProxy socketDir (when LEAF_CTX_PROXY_DIR unset) uses a private directory even when TMPDIR is too long
      const fakeKernelSock = path.join(dir, 'kernel.sock');
      const kernelSrv = net.createServer();
      await new Promise<void>((resolve, reject) => {
        kernelSrv.once('error', reject);
        kernelSrv.listen(fakeKernelSock, () => resolve());
      });
      try {
        const uid = process.getuid?.() ?? 'user';
        const longTmp = path.join(dir, 'x'.repeat(80));
        fs.mkdirSync(longTmp);
        for (const [tmpDir, expectedDir, basename] of [
          ['/tmp', `/tmp/leaf-ctx-proxy-${uid}`, /^leaf-ctx-proxy-\d+-[0-9a-f]{32}\.sock$/],
          [longTmp, `/tmp/leaf-cp-${uid}`, /^cp-[0-9a-f]{32}\.sock$/],
        ] as const) {
          const env = { TMPDIR: tmpDir };
          const started = await startRunnerCtxProxy({
            kernelSockPath: fakeKernelSock,
            actorId: 'worker-default-dir',
            actorKind: 'worker',
            env,
          });
          const socket = started.proxySocketPath;
          try {
            assert.ok(socket);
            assert.equal(path.dirname(socket), expectedDir);
            assert.match(path.basename(socket), basename);
            assert.ok(fs.statSync(socket).isSocket());
            assert.equal(fs.statSync(expectedDir).mode & 0o777, 0o710);
            assert.notEqual(
              resolveTrustedPreconfiguredProxySocket(socket, { env, forbiddenPaths: [fakeKernelSock] }),
              null,
              'default private proxy dir socket must pass resolveTrustedPreconfiguredProxySocket',
            );
          } finally {
            await started.close();
          }
          assert.equal(fs.existsSync(socket), false);
        }
      } finally {
        await new Promise<void>((resolve) => kernelSrv.close(() => resolve()));
      }

      // 4. applyProxySocketPermissions emits a single one-time structured warning on unresolved group or chmod error
      const warnings: string[] = [];
      const dummyFile = path.join(dir, 'dummy.sock');
      fs.writeFileSync(dummyFile, '');
      applyProxySocketPermissions(dummyFile, 0o660, 'nonexistent-group-p25-test', {
        onWarn: (line) => warnings.push(line),
      });
      // Repeated call with same unresolved group must NOT spam warnings
      applyProxySocketPermissions(dummyFile, 0o660, 'nonexistent-group-p25-test', {
        onWarn: (line) => warnings.push(line),
      });
      assert.equal(warnings.length, 1, 'unresolved group warning must be emitted exactly once');
      const parsedWarn = JSON.parse(warnings[0]!) as {
        event: string;
        reason: string;
        socketGroup: string;
      };
      assert.equal(parsedWarn.event, 'execd.ctx_proxy_perms_warn');
      assert.equal(parsedWarn.reason, 'group_unresolved');
      assert.equal(parsedWarn.socketGroup, 'nonexistent-group-p25-test');

      // chmod failure on nonexistent path also emits exactly one structured warning
      const missingPath = path.join(dir, 'does-not-exist.sock');
      applyProxySocketPermissions(missingPath, 0o640, undefined, {
        onWarn: (line) => warnings.push(line),
      });
      applyProxySocketPermissions(missingPath, 0o640, undefined, {
        onWarn: (line) => warnings.push(line),
      });
      assert.equal(warnings.length, 2, 'chmod failure warning must be emitted once per mode');
      const parsedChmodWarn = JSON.parse(warnings[1]!) as { event: string; reason: string };
      assert.equal(parsedChmodWarn.event, 'execd.ctx_proxy_perms_warn');
      assert.equal(parsedChmodWarn.reason, 'chmod_failed');
    } finally {
      resetProxyPermsWarningsForTest();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('accepts per-instance /run/leaf-(dev-)?ctx-proxy-* dirs, rejects nested/traversal/symlink-parent paths, and canonicalizes reused socket paths', async () => {
    const dir = makeTmpDir('r2-');
    const fakeRun = path.join(dir, 'r');
    const aliasRun = path.join(dir, 'a');
    const servers: net.Server[] = [];
    const listenSock = async (sockPath: string): Promise<string> => {
      fs.mkdirSync(path.dirname(sockPath), { recursive: true });
      const srv = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(sockPath, () => resolve());
      });
      servers.push(srv);
      return sockPath;
    };

    try {
      fs.mkdirSync(fakeRun, { recursive: true });
      fs.symlinkSync(fakeRun, aliasRun);
      const validBase = 'leaf-ctx-proxy-1-0123456789abcdef0123456789abcdef.sock';

      const exactProd = await listenSock(path.join(fakeRun, 'leaf-ctx-proxy', validBase));
      const exactDev = await listenSock(path.join(fakeRun, 'leaf-dev-ctx-proxy', validBase));
      const instProd = await listenSock(path.join(fakeRun, 'leaf-ctx-proxy-1', validBase));
      const instDev = await listenSock(path.join(fakeRun, 'leaf-dev-ctx-proxy-2', validBase));
      const nestedSub = await listenSock(path.join(fakeRun, 'leaf-ctx-proxy-1', 'sub', validBase));
      const emptySuffix = await listenSock(path.join(fakeRun, 'leaf-ctx-proxy-', validBase));
      const unrelatedDir = await listenSock(path.join(fakeRun, 'leaf', validBase));

      // Immediate parent symlink pointing to a valid per-instance dir (must be rejected to close TOCTOU)
      const parentSymlink = path.join(fakeRun, 'leaf-ctx-proxy-link');
      fs.symlinkSync(path.join(fakeRun, 'leaf-ctx-proxy-1'), parentSymlink);

      const opts = { env: {}, systemRunDir: fakeRun };
      const realFakeRun = fs.realpathSync(fakeRun);

      // Accepted: exact and per-instance direct children of /run
      assert.equal(resolveTrustedPreconfiguredProxySocket(exactProd, opts), path.join(realFakeRun, 'leaf-ctx-proxy', validBase));
      assert.equal(resolveTrustedPreconfiguredProxySocket(exactDev, opts), path.join(realFakeRun, 'leaf-dev-ctx-proxy', validBase));
      assert.equal(resolveTrustedPreconfiguredProxySocket(instProd, opts), path.join(realFakeRun, 'leaf-ctx-proxy-1', validBase));
      assert.equal(resolveTrustedPreconfiguredProxySocket(instDev, opts), path.join(realFakeRun, 'leaf-dev-ctx-proxy-2', validBase));

      // Accepted & canonicalized through non-immediate ancestor symlink (/var/run -> /run)
      const viaAlias = path.join(aliasRun, 'leaf-ctx-proxy-1', validBase);
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(viaAlias, opts),
        path.join(realFakeRun, 'leaf-ctx-proxy-1', validBase),
      );

      // Rejected: nested subdirs, traversal, dot segments, empty suffix, unrelated dirs, and symlinked immediate parent
      assert.equal(resolveTrustedPreconfiguredProxySocket(nestedSub, opts), null, 'nested /run/leaf-ctx-proxy-1/sub must be rejected');
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(`${path.join(fakeRun, 'leaf-ctx-proxy-1', 'sub')}/../${validBase}`, opts),
        null,
        'traversal via .. must be rejected',
      );
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(`${path.join(fakeRun, 'leaf-ctx-proxy-1')}/../leaf-dev-ctx-proxy-2/${validBase}`, opts),
        null,
        'cross-instance traversal via .. must be rejected',
      );
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(`${path.join(fakeRun, 'leaf-ctx-proxy-1')}/./${validBase}`, opts),
        null,
        'dot segment must be rejected',
      );
      assert.equal(resolveTrustedPreconfiguredProxySocket(emptySuffix, opts), null, 'empty instance suffix must be rejected');
      assert.equal(resolveTrustedPreconfiguredProxySocket(unrelatedDir, opts), null, 'unrelated /run/leaf dir must be rejected');
      assert.equal(
        resolveTrustedPreconfiguredProxySocket(path.join(parentSymlink, validBase), opts),
        null,
        'symlinked immediate parent dir must be rejected',
      );

      // Callers (prepareWorkerProxySandboxPolicy & startRunnerCtxProxy) canonicalize ancestor-aliased paths
      const canonicalInstProd = path.join(realFakeRun, 'leaf-ctx-proxy-1', validBase);
      const prepared = await prepareWorkerProxySandboxPolicy(
        {
          cwd: dir, sandbox: createSandboxDriver({ mode: 'local' }),
          worktreeRoot: dir,
          writeScope: ['.'],
          actorId: 'worker-canon',
          actorKind: 'worker',
          env: { LEAF_CTX_PROXY_DIR: path.join(fakeRun, 'leaf-ctx-proxy-1'), LEAF_CTX_PROXY_SOCK: viaAlias },
        },
        dir,
      );
      assert.equal(prepared.ctxProxy, null);
      assert.equal(prepared.childEnv.LEAF_CTX_PROXY_SOCK, canonicalInstProd);

      const started = await startRunnerCtxProxy({
        kernelSockPath: null,
        actorId: 'worker-canon',
        actorKind: 'worker',
        baseRuntimeEnv: { LEAF_CTX_PROXY_SOCK: viaAlias },
        env: { LEAF_CTX_PROXY_DIR: path.join(fakeRun, 'leaf-ctx-proxy-1') },
      });
      assert.equal(started.proxy, null);
      assert.equal(started.proxySocketPath, canonicalInstProd);
      assert.equal(started.runtimeEnv.LEAF_CTX_PROXY_SOCK, canonicalInstProd);
    } finally {
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('runDirectHarnessDelegateAttempt enforces RunnerCtxProxy without workerLifecycle/leaseEpoch, rejects spoofed proxy sock, and fails closed on proxy failure', async () => {
    const tmp = makeTmpDir('leaf-direct-proxy-failclosed-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    const validProxyDir = path.join(tmp, 'ctx-proxy');
    const poisonedProxyDirFile = path.join(tmp, 'not-a-dir');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(validProxyDir, { recursive: true });
    fs.writeFileSync(poisonedProxyDirFile, 'blocker', 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    const caps: HarnessCapabilities = {
      transport: 'in-process',
      supportsResume: false,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    };
    const seenOpenEnvs: NodeJS.ProcessEnv[] = [];
    const driver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'agy',
      continuationKey: 'agy',
      transport: 'in-process',
      capabilities: () => caps,
      async open(openOpts) {
        seenOpenEnvs.push({ ...(openOpts.env ?? {}) });
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        return {
          driverId: 'agy',
          externalSessionId: 'direct-p02-sid',
          capabilities: caps,
          async prompt(input) {
            queueMicrotask(() => {
              const rec: RawRecord = {
                kind: 'frame',
                seq: ++seq,
                receivedAt: Date.now(),
                sessionId: 'direct-p02-sid',
                agentPath: [],
                frameType: 'result',
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'direct-ok' }],
                native: {},
              };
              for (const ob of [...observers]) ob(rec);
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
      },
    };

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-direct-p02', kind: 'worker', name: 'DirectP02', status: 'idle', model: 'delegate:agy', workDir, budgetCents: 1000 },
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-direct-p02')!;

        // 1. No workerLifecycle and no leaseEpoch + spoofed LEAF_CTX_PROXY_SOCK=kernel.sock:
        //    MUST reject spoofed socket, start fresh RunnerCtxProxy, strip LEAF_KERNEL_SOCK / LEAF_CONTAINER_ISOLATED / LEAF_ROOT_TOKEN_SECRET, and close proxy on exit.
        const wd1 = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
        const out1 = await runDirectHarnessDelegateAttempt({
          params: {
            actor,
            peekedInbox: [],
            store: ro,
            client: bc,
            tracesDir,
            sessionId: 's-p02-1',
            turnId: 't-p02-1',
            reserveCents: 0,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          rawCli: 'agy',
          effectiveSandboxMode: 'workspace_write',
          reusableWarmHandle: null,
          wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
          env: {
            LEAF_CTX_PROXY_DIR: validProxyDir,
            LEAF_CTX_PROXY_SOCK: sockPath,
            LEAF_KERNEL_SOCK: sockPath,
            LEAF_ROOT_TOKEN_SECRET: 'must-never-leak-secret',
            LEAF_CONTAINER_ISOLATED: '1',
          },
          runtimeEnv: {
            LEAF_KERNEL_SOCK: sockPath,
            LEAF_CTX_PROXY_SOCK: sockPath,
          },
          localRuntime: null,
          hasRootToken: false,
          rootTokenExpiresAtMs: null,
          resumeSid: null,
          attemptPrompt: 'check proxy enforcement',
          attemptStartedAt: Date.now(),
          watchdog: wd1,
          watchdogTimedOutReason: () => null,
          registry: { resolve: () => driver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'full_access' }),
          onDelegateEvent: () => {},
        });
        wd1.dispose();
        assert.equal(out1.result.exitCode, 0, `expected exit 0, got stderr=${out1.result.stderr}`);
        assert.equal(seenOpenEnvs.length, 1);
        const openEnv1 = seenOpenEnvs[0]!;
        assert.ok(openEnv1.LEAF_CTX_PROXY_SOCK?.startsWith(validProxyDir), `expected fresh proxy under ${validProxyDir}, got ${openEnv1.LEAF_CTX_PROXY_SOCK}`);
        assert.notEqual(openEnv1.LEAF_CTX_PROXY_SOCK, sockPath, 'spoofed kernel.sock proxy path must be rejected');
        assert.equal(openEnv1.LEAF_KERNEL_SOCK, undefined, 'LEAF_KERNEL_SOCK must be stripped');
        assert.equal(openEnv1.LEAF_ROOT_TOKEN_SECRET, undefined, 'LEAF_ROOT_TOKEN_SECRET must be stripped');
        assert.equal(openEnv1.LEAF_CONTAINER_ISOLATED, undefined, 'LEAF_CONTAINER_ISOLATED must be stripped');
        assert.equal(fs.existsSync(openEnv1.LEAF_CTX_PROXY_SOCK!), false, 'non-retained RunnerCtxProxy socket must be closed & unlinked in finally');

        // 2. When startRunnerCtxProxy fails (LEAF_CTX_PROXY_DIR points to a regular file):
        //    MUST fail closed with delegate_ctx_proxy_failed and NEVER invoke drv.open().
        const wd2 = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
        const out2 = await runDirectHarnessDelegateAttempt({
          params: {
            actor,
            peekedInbox: [],
            store: ro,
            client: bc,
            tracesDir,
            sessionId: 's-p02-2',
            turnId: 't-p02-2',
            leaseEpoch: 1,
            reserveCents: 0,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          rawCli: 'agy',
          effectiveSandboxMode: 'workspace_write',
          reusableWarmHandle: null,
          wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
          env: {
            LEAF_CTX_PROXY_DIR: poisonedProxyDirFile,
            LEAF_KERNEL_SOCK: sockPath,
            LEAF_CONTAINER_ISOLATED: '1',
          },
          runtimeEnv: {
            LEAF_KERNEL_SOCK: sockPath,
          },
          localRuntime: null,
          hasRootToken: false,
          rootTokenExpiresAtMs: null,
          resumeSid: null,
          attemptPrompt: 'must fail closed on proxy error',
          attemptStartedAt: Date.now(),
          watchdog: wd2,
          watchdogTimedOutReason: () => null,
          registry: { resolve: () => driver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'full_access' }),
          onDelegateEvent: () => {},
        });
        wd2.dispose();
        assert.equal(out2.result.exitCode, 1, 'proxy startup failure must fail closed with exitCode=1');
        assert.match(out2.result.stderr ?? '', /delegate_ctx_proxy_failed/);
        assert.equal(seenOpenEnvs.length, 1, 'drv.open() must NEVER be called when RunnerCtxProxy fails to start');
      } finally {
        ro.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('executeNativeMode deliverables/ POSIX ACL mask normalization boundary', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix = 'leaf-i3709-native-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes deliverables/ immediately on tool_ended (mid-turn) and at turn-end for shell writes, restoring POSIX ACL mask', { skip: process.platform === 'win32' }, async () => {
    const tmp = makeTmpDir();
    const cwd = path.join(tmp, 'workspace');
    const delivDir = path.join(cwd, 'deliverables');
    const tracesDir = path.join(tmp, 'traces');
    const dbPath = path.join(tmp, 'state.db');
    fs.mkdirSync(delivDir, { recursive: true, mode: 0o770 });
    fs.chmodSync(delivDir, 0o2770);
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);

    let aclEnabled = false;
    if (hasPosixAclTools()) {
      try {
        execFileSync('setfacl', ['-m', 'g::rwx,m::rwx', '-d', '-m', 'u::rwx,g::rwx,m::rwx,o::---', delivDir], {
          stdio: 'pipe',
        });
        aclEnabled = true;
      } catch {
        aclEnabled = false;
      }
    }

    const relFile = 'deliverables/I3709/sub/master.html';
    const absFile = path.join(cwd, relFile);
    const shellDir = path.join(delivDir, 'I3709', 'shell-sub');
    const shellFile = path.join(shellDir, 'shell.html');
    let midTurnModeAfterToolEnd = 0;

    let seq = 0;
    const driver = makeStubDriver('stub-agy-i3709', async (emit, sid) => {
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/init',
        native: {},
        events: [{ type: 'session_opened', externalSessionId: sid, resumed: false }],
      });
      // 1. write_file tool targeting deliverables/
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/tool_use',
        native: {},
        events: [{
          type: 'tool_started',
          callId: 'call-w1',
          toolName: 'write_file',
          writing: true,
          input: { raw: { file_path: relFile }, filePath: relFile },
        }],
      });
      fs.mkdirSync(path.dirname(absFile), { recursive: true, mode: 0o755 });
      fs.writeFileSync(absFile, '<h1>master</h1>\n', { mode: 0o640 });
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/tool_result',
        native: {},
        events: [{ type: 'tool_ended', callId: 'call-w1', toolName: 'write_file', output: { raw: 'ok', isError: false } }],
      });

      // Allow the immediate microtask/async O_NOFOLLOW normalization fired by tool_ended to settle mid-turn
      for (let i = 0; i < 40; i += 1) {
        midTurnModeAfterToolEnd = fs.lstatSync(absFile).mode & 0o7777;
        if ((midTurnModeAfterToolEnd & 0o0060) === 0o0060) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      // 2. Shell command writing another deliverables file without explicit filePath
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/tool_use',
        native: {},
        events: [{
          type: 'tool_started',
          callId: 'call-sh1',
          toolName: 'run_command',
          writing: true,
          input: { raw: { command: 'echo ok > deliverables/I3709/shell-sub/shell.html' }, command: 'echo ok' },
        }],
      });
      fs.mkdirSync(shellDir, { recursive: true, mode: 0o755 });
      fs.writeFileSync(shellFile, '<p>shell</p>\n', { mode: 0o640 });
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/tool_result',
        native: {},
        events: [{ type: 'tool_ended', callId: 'call-sh1', toolName: 'run_command', output: { raw: 'ok', isError: false } }],
      });

      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/result',
        native: {},
        events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'done' }],
      });
    });

    const registry = createHarnessDriverRegistry({ includeBuiltins: false });
    registry.register(driver);

    const prevUmask = process.umask(0o022);
    try {
      const turnAbort = new AbortController();
      const params = {
        actor: {
          id: 'master-i3709',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          model: 'agy/test',
          runtimeMode: 'agy',
          readOnly: false,
        },
        client: { socketPath: '' },
        store: { actors: { get: () => null }, inbox: { sentSince: () => [] } },
        dbPath,
        tracesDir,
        turnId: 'turn-i3709-1',
        leaseEpoch: 1,
        peekedInbox: [],
        turnAbort,
        getInterrupted: () => ({ interrupted: false }),
        live: { emit: () => {}, emitDelta: () => {} },
        harnessRegistry: registry,
        harnessDriverId: 'stub-agy-i3709',
      } as unknown as AgyCliTurnParams;

      const out = await executeNativeMode({
        params,
        rawCli: 'agy',
        engine: 'pool:agy',
        driverId: 'stub-agy-i3709',
        cwd,
        env: { ...process.env, LEAF_WORKER_TMP_ROOT: path.join(tmp, 'wt-tmp') },
        localRuntime: null,
        resolvedModelRaw: 'agy/test',
        prompt: 'write deliverables',
        buildFreshNativePrompt: () => 'write deliverables',
        timeoutMs: 10_000,
        watchdog: makeFakeWatchdog(),
        stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });

      assert.equal(out.exitCode, 0, out.diagText);
      // Verified mid-turn normalization fired immediately on tool_ended before turn_ended!
      assert.equal(
        midTurnModeAfterToolEnd & 0o0060,
        0o0060,
        `expected mid-turn g+rw immediately after tool_ended, got 0o${midTurnModeAfterToolEnd.toString(8)}`,
      );

      for (const d of [path.join(delivDir, 'I3709'), path.dirname(absFile), shellDir]) {
        const mode = fs.lstatSync(d).mode & 0o7777;
        assert.equal(mode & 0o2070, 0o2070, `${d}: expected setgid+g+rwx, got 0o${mode.toString(8)}`);
        if (aclEnabled) {
          const acl = execFileSync('getfacl', ['-p', '--', d], { encoding: 'utf8' });
          assert.match(acl, /^mask::rwx$/m, `${d}: ACL mask must be rwx:\n${acl}`);
          assert.match(acl, /^other::---$/m, `${d}: other::--- must stay closed:\n${acl}`);
        }
      }
      for (const f of [absFile, shellFile]) {
        const mode = fs.lstatSync(f).mode & 0o7777;
        assert.equal(mode & 0o0060, 0o0060, `${f}: expected g+rw, got 0o${mode.toString(8)}`);
        assert.equal(mode & 0o0010, 0, `${f}: must not gain g+x, got 0o${mode.toString(8)}`);
        if (aclEnabled) {
          const acl = execFileSync('getfacl', ['-p', '--', f], { encoding: 'utf8' });
          assert.match(acl, /^mask::rw-$/m, `${f}: ACL mask must be rw-:\n${acl}`);
          assert.match(acl, /^other::---$/m, `${f}: other::--- must stay closed:\n${acl}`);
        }
      }
    } finally {
      process.umask(prevUmask);
      db.close();
    }
  });

  it('does not mutate deliverables/ during read-only native turns', { skip: process.platform === 'win32' }, async () => {
    const tmp = makeTmpDir();
    const cwd = path.join(tmp, 'workspace');
    const delivDir = path.join(cwd, 'deliverables');
    const driftedFile = path.join(delivDir, 'existing.html');
    const tracesDir = path.join(tmp, 'traces');
    const dbPath = path.join(tmp, 'state.db');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.chmodSync(delivDir, 0o750);
    fs.writeFileSync(driftedFile, 'ro');
    fs.chmodSync(driftedFile, 0o640);
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);

    let seq = 0;
    const driver = makeStubDriver('stub-agy-i3709-ro', async (emit, sid) => {
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'agy/tool_use',
        native: {},
        events: [
          { type: 'tool_started', callId: 'c1', toolName: 'write_file', writing: true, input: { raw: {}, filePath: 'deliverables/existing.html' } },
          { type: 'tool_ended', callId: 'c1', toolName: 'write_file', output: { raw: 'denied', isError: true } },
          { type: 'turn_ended', outcome: 'completed', finalText: 'ro-done' },
        ],
      });
    });
    const registry = createHarnessDriverRegistry({ includeBuiltins: false });
    registry.register(driver);

    try {
      const params = {
        actor: {
          id: 'reader-i3709',
          kind: 'worker',
          name: 'Reader',
          parentId: null,
          projectId: null,
          model: 'agy/test',
          runtimeMode: 'agy',
        },
        client: { socketPath: '' },
        store: { actors: { get: () => null }, inbox: { sentSince: () => [] } },
        dbPath,
        tracesDir,
        turnId: 'turn-i3709-ro',
        leaseEpoch: 1,
        peekedInbox: [],
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit: () => {}, emitDelta: () => {} },
        harnessRegistry: registry,
        harnessDriverId: 'stub-agy-i3709-ro',
      } as unknown as AgyCliTurnParams;

      const out = await executeNativeMode({
        params,
        rawCli: 'agy',
        engine: 'pool:agy',
        driverId: 'stub-agy-i3709-ro',
        sandboxMode: 'read_only',
        cwd,
        env: { ...process.env, LEAF_WORKER_TMP_ROOT: path.join(tmp, 'wt-tmp') },
        localRuntime: null,
        resolvedModelRaw: 'agy/test',
        prompt: 'read only',
        buildFreshNativePrompt: () => 'read only',
        timeoutMs: 10_000,
        watchdog: makeFakeWatchdog(),
        stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });

      assert.equal(out.exitCode, 0, out.diagText);
      assert.equal(fs.lstatSync(delivDir).mode & 0o7777, 0o750);
      assert.equal(fs.lstatSync(driftedFile).mode & 0o7777, 0o640);
    } finally {
      db.close();
    }
  });

  it('normalizes OAR-style writing:undefined tools immediately on mid-turn tool_ended while skipping OAR read-only tools', { skip: process.platform === 'win32' }, async () => {
    const tmp = makeTmpDir('leaf-i3709-native-oar-');
    const cwd = path.join(tmp, 'workspace');
    const delivDir = path.join(cwd, 'deliverables');
    const tracesDir = path.join(tmp, 'traces');
    const dbPath = path.join(tmp, 'state.db');
    fs.mkdirSync(delivDir, { recursive: true, mode: 0o770 });
    fs.chmodSync(delivDir, 0o2770);
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);

    const oarFile = path.join(delivDir, 'I3709', 'oar-midturn.html');
    const driftedExisting = path.join(delivDir, 'drifted.html');
    fs.writeFileSync(driftedExisting, 'keep-640-during-read');
    fs.chmodSync(driftedExisting, 0o640);
    let midTurnModeAfterRead = 0;
    let midTurnModeAfterOarBash = 0;

    let seq = 0;
    const driver = makeStubDriver('stub-oar-i3709', async (emit, sid) => {
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'oar/tool_started',
        native: {},
        events: [{ type: 'tool_started', callId: 'oar-r1', toolName: 'read_file', input: { raw: { file_path: 'deliverables/drifted.html' } } }],
      });
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'oar/tool_ended',
        native: {},
        events: [{ type: 'tool_ended', callId: 'oar-r1', toolName: 'read_file', output: { raw: 'ok', isError: false } }],
      });
      await new Promise((r) => setTimeout(r, 25));
      midTurnModeAfterRead = fs.lstatSync(driftedExisting).mode & 0o7777;

      // Now OAR emits a bash/shell tool with writing: undefined and no input.filePath
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'oar/tool_started',
        native: {},
        events: [{ type: 'tool_started', callId: 'oar-w1', toolName: 'bash', input: { raw: { command: 'write deliverables' } } }],
      });
      fs.mkdirSync(path.dirname(oarFile), { recursive: true, mode: 0o755 });
      fs.writeFileSync(oarFile, '<h1>oar midturn</h1>\n', { mode: 0o640 });
      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'oar/tool_ended',
        native: {},
        events: [{ type: 'tool_ended', callId: 'oar-w1', toolName: 'bash', output: { raw: 'ok', isError: false } }],
      });

      // Verify mid-turn normalization fired BEFORE turn_ended!
      for (let i = 0; i < 40; i += 1) {
        midTurnModeAfterOarBash = fs.lstatSync(oarFile).mode & 0o7777;
        if ((midTurnModeAfterOarBash & 0o0060) === 0o0060) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      emit({
        kind: 'frame',
        sessionId: sid,
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        frameType: 'oar/result',
        native: {},
        events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'oar-done' }],
      });
    });

    const registry = createHarnessDriverRegistry({ includeBuiltins: false });
    registry.register(driver);

    const prevUmask = process.umask(0o022);
    try {
      const params = {
        actor: {
          id: 'master-i3709-oar',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          model: 'codex/test',
          runtimeMode: 'codex',
          readOnly: false,
        },
        client: { socketPath: '' },
        store: { actors: { get: () => null }, inbox: { sentSince: () => [] } },
        dbPath,
        tracesDir,
        turnId: 'turn-i3709-oar',
        leaseEpoch: 1,
        peekedInbox: [],
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit: () => {}, emitDelta: () => {} },
        harnessRegistry: registry,
        harnessDriverId: 'stub-oar-i3709',
      } as unknown as AgyCliTurnParams;

      const out = await executeNativeMode({
        params,
        rawCli: 'codex',
        engine: 'pool:codex',
        driverId: 'stub-oar-i3709',
        cwd,
        env: { ...process.env, LEAF_WORKER_TMP_ROOT: path.join(tmp, 'wt-tmp') },
        localRuntime: null,
        resolvedModelRaw: 'codex/test',
        prompt: 'oar midturn check',
        buildFreshNativePrompt: () => 'oar midturn check',
        timeoutMs: 10_000,
        watchdog: makeFakeWatchdog(),
        stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });

      assert.equal(out.exitCode, 0, out.diagText);
      assert.equal(midTurnModeAfterRead, 0o640, 'OAR read_file must not trigger mid-turn normalization');
      assert.equal(
        midTurnModeAfterOarBash & 0o0060,
        0o0060,
        `expected OAR mid-turn g+rw immediately after tool_ended, got 0o${midTurnModeAfterOarBash.toString(8)}`,
      );
      assert.equal(fs.lstatSync(path.dirname(oarFile)).mode & 0o2070, 0o2070);
    } finally {
      process.umask(prevUmask);
      db.close();
    }
  });

  it('resolvePersistentHomeRootDir falls back to resolveDefaultLocalDataDir instead of process.cwd() when dbPath is omitted', () => {
    const env: NodeJS.ProcessEnv = {
      HOME: '/tmp/fake-home-user',
      LEAF_DATA_DIR: '/tmp/custom-leaf-data',
    };
    assert.equal(
      resolvePersistentHomeRootDir(undefined, 'agy', env),
      path.join('/tmp/custom-leaf-data', 'agy-homes'),
    );
    assert.equal(
      resolvePersistentHomeRootDir(undefined, 'codex', env),
      path.join('/tmp/custom-leaf-data', 'harness-homes', 'codex'),
    );
    assert.equal(
      resolvePersistentHomeRootDir(undefined, 'codex', env).startsWith(process.cwd()),
      false,
    );
  });
});
