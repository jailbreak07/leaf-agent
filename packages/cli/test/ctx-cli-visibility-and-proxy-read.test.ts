import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import {
  KernelClient,
  KernelServer,
  indexInboxInTx,
  indexMessageMetaInTx,
  openKernelDb,
} from '../../kernel/src/index.ts';
import { PROD_RESOURCE_PREFIXES } from '../../platform/src/index.ts';
import { buildSystemPrompt } from '../../runner/src/prompt-builder.ts';
import { buildWorldSnapshotWithDigest } from '../../runner/src/world-snapshot.ts';
import { ReadOnlyLocalStore } from '../../store/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { extractGlobalCtxFlags, hasJsonFlagInArgs } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { KernelClient as CtxKernelClient } from '../src/ctx/kernel-client.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { captureCtx } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function mockKernelRequests(t: TestContext) {
  type Req = {
    op: string;
    message?: { targetActorId: string; payload?: { body?: string } };
    path?: string;
    value?: unknown;
  };
  const requests: Req[] = [];
  t.mock.method(CtxKernelClient.prototype, 'connect', async () => {});
  t.mock.method(CtxKernelClient.prototype, 'close', async () => {});
  t.mock.method(CtxKernelClient.prototype, 'request', async (req: Req) => {
    requests.push(req);
    if (req.op === 'inbox.post') {
      return { inboxSeq: 7, syncSeq: 11, targetActorId: req.message?.targetActorId };
    }
    if (req.op === 'policy.set') {
      return {
        revision: 2,
        exists: true,
        path: '/tmp/policy.json',
        policy: { [req.path ?? 'k']: req.value },
        changes: [{ path: req.path ?? 'k', before: undefined, after: req.value }],
      };
    }
    return { ok: true };
  });
  return requests;
}

describe('ctx CLI search path diagnostics, global --json flag, pinned_notes status, worker visibility, EACCES, and proxy-read fallback contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-vis-proxy-');
  const chmodRestores: Array<{ target: string; mode: number }> = [];

  afterEach(() => {
    for (const item of chmodRestores.splice(0).reverse()) {
      try {
        fs.chmodSync(item.target, item.mode);
      } catch {
        // best-effort cleanup
      }
    }
    tmp.cleanup();
  });

  async function setupProxyFixture(opts?: { registerWorker?: boolean; workerId?: string; legacyViews?: boolean }) {
    const rootDir = tmp.makeDir('i4074-cli-');
    const serverDir = path.join(rootDir, 'srv');
    const workDir = path.join(rootDir, 'work');
    const tracesDir = path.join(serverDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const workerId = opts?.workerId ?? 'w-remote';
    const registerWorker = opts?.registerWorker ?? true;

    const kernelSock = path.join(serverDir, 'k.sock');
    const proxySock = path.join(rootDir, 'p.sock');
    const dbPath = path.join(serverDir, 'state.db');

    if (opts?.legacyViews) {
      const legacy = openKernelDb(dbPath);
      try {
        legacy.raw.exec(`
          DROP VIEW ctx_inbox;
          CREATE VIEW ctx_inbox AS SELECT seq, target_actor_id, sender_id, kind, ref_id,
            deliver_at, drained_at, created_at, payload FROM inbox;
          DROP VIEW ctx_notes;
          CREATE VIEW ctx_notes AS SELECT id, summary FROM messages_meta WHERE kind = 'note';
          DROP VIEW ctx_messages;
          CREATE VIEW ctx_messages AS SELECT id, summary FROM messages_meta;
          CREATE VIEW custom_projection AS SELECT seq FROM inbox;
        `);
      } finally {
        legacy.close();
      }
    }
    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir, env: kernelEnv });
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      socketPath: proxySock,
      actorId: workerId,
      actorKind: 'worker',
      parentId: 'boss',
    });
    const admin = new KernelClient(kernelSock, { env: kernelEnv });

    const cleanup = async () => {
      await proxy.close().catch(() => {});
      await admin.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* already closed */ }
    };

    try {
      await kernel.start();
      await admin.connect();
      await proxy.start();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'boss', kind: 'root', name: 'Boss', status: 'idle', workDir: serverDir },
      });
      if (registerWorker) {
        await admin.request({
          op: 'actor.upsert',
          actor: { id: workerId, kind: 'worker', name: 'Remote Worker', parentId: 'boss', status: 'idle', workDir },
        });
      }

      await admin.request({
        op: 'issue.create',
        callerActorId: 'boss',
        issue: {
          id: 'I42',
          title: 'needle4074 proxy issue',
          body: 'detailed body for needle4074',
          assigneeId: registerWorker ? workerId : 'boss',
        },
      });
      const note = await admin.request<{ id: string }>({
        op: 'note.create',
        callerActorId: 'boss',
        note: { actorId: 'boss', content: 'needle4074 boss private note body' },
      });
      const workerNote = registerWorker
        ? await admin.request<{ id: string }>({
            op: 'note.create',
            callerActorId: workerId,
            note: { actorId: workerId, content: 'needle4074 architecture note body' },
          })
        : note;
      const frictionNote = await admin.request<{ id: string }>({
        op: 'note.create',
        callerActorId: 'boss',
        note: {
          actorId: 'boss',
          content: '[harness-friction:cli_wall] needle4074 boss friction summary\ncmd: ctx status\ndetail: boss only',
        },
      });
      const workerFrictionNote = registerWorker
        ? await admin.request<{ id: string }>({
            op: 'note.create',
            callerActorId: workerId,
            note: {
              actorId: workerId,
              content: '[harness-friction:cli_wall] needle4074 friction summary\ncmd: ctx status\ndetail: blocked sqlite',
            },
          })
        : frictionNote;
      const bossInbox = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'boss',
          senderId: registerWorker ? workerId : 'boss',
          kind: 'message',
          payload: { body: 'needle4074 message to boss' },
        },
      });
      const bossPrivateInbox = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'boss',
          senderId: 'user',
          kind: 'user_message',
          payload: { body: 'needle4074 owner secret to boss' },
        },
      });
      let workerQueuedSeq = 0;
      let workerTimedSeq = 0;
      if (registerWorker) {
        const workerQueued = await admin.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: workerId,
            senderId: 'boss',
            kind: 'message',
            payload: { body: 'queued task for remote worker' },
          },
        });
        const workerTimed = await admin.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: workerId,
            senderId: 'boss',
            kind: 'message',
            deliverAt: Date.now() + 300_000,
            payload: { body: 'scheduled reminder for remote worker' },
          },
        });
        workerQueuedSeq = workerQueued.inboxSeq;
        workerTimedSeq = workerTimed.inboxSeq;
      }
      await admin.request({
        op: 'wait.register',
        wait: {
          id: 'wait-boss-4074',
          actorId: 'boss',
          waitKind: 'until',
          untilAt: Date.now() + 60_000,
          nextHint: 'check boss wait',
        },
      });
      if (registerWorker) {
        await admin.request({
          op: 'wait.register',
          wait: {
            id: 'wait-own-4074',
            actorId: workerId,
            waitKind: 'until',
            untilAt: Date.now() + 60_000,
            nextHint: 'check own wait',
          },
        });
      }

      fs.writeFileSync(
        path.join(workDir, 'local-only.ts'),
        'export const token = "LOCAL_FILE_NEEDLE_4074";\nexport const shared = "needle4074";\n',
        'utf8',
      );

      return {
        rootDir,
        serverDir,
        workDir,
        dbPath,
        proxySock,
        workerId,
        db,
        noteId: workerNote.id,
        bossNoteId: note.id,
        frictionNoteId: workerFrictionNote.id,
        bossFrictionNoteId: frictionNote.id,
        bossInboxSeq: bossInbox.inboxSeq,
        bossPrivateInboxSeq: bossPrivateInbox.inboxSeq,
        workerQueuedSeq,
        workerTimedSeq,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  // ── ctx search explicit --path diagnostics & LEAF_GATEWAY_HOST fallback ──

  it('fails non-zero when all explicit --path targets are missing or unsearchable, and warns on partial missing paths', async () => {
    const dir = tmp.makeDir('leaf-i3845-cli-');
    const ws = path.join(dir, 'workspace');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    fs.writeFileSync(path.join(ws, 'README.md'), 'Leaf README\nLicensed under Apache License 2.0.\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'LICENSE'), 'Apache License\nVersion 2.0\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET_TOKEN=Apache\n', 'utf8');
    fs.symlinkSync(path.join(ws, 'nonexistent-target.md'), path.join(ws, 'broken-link.md'));

    const db = openKernelDb(dbPath);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, project_id, status, work_dir, updated_at)
           VALUES ('root', 'root', 'Root', NULL, 'idle', ?, ?)`,
        )
        .run(ws, Date.now());
    } finally {
      db.close();
    }

    const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_ACTOR_ID: 'root' });

    const existingNoMatch = await runCtxMain(['search', 'Leaf Agent', '-F', '-s', 'docs', '--path', 'LICENSE', '--json'], { env, cwd: ws });
    assert.equal(existingNoMatch.exitCode, 0, existingNoMatch.stderr);
    assert.equal(existingNoMatch.stderr, '');
    const existingNoMatchJson = JSON.parse(existingNoMatch.stdout) as { count: number; hits: unknown[]; warnings?: string[] };
    assert.equal(existingNoMatchJson.count, 0);
    assert.deepEqual(existingNoMatchJson.hits, []);
    assert.equal(existingNoMatchJson.warnings, undefined);

    const missingJson = await runCtxMain(['search', 'Leaf Agent', '-F', '-s', 'docs', '--path', 'LICENCE', '--json'], { env, cwd: ws });
    assert.equal(missingJson.exitCode, 1);
    assert.equal(missingJson.stdout, '');
    assert.match(missingJson.stderr, /LICENCE/);
    assert.match(missingJson.stderr, /does not exist/i);

    const missingHuman = await runCtxMain(['search', 'Leaf', '-s', 'docs', '--path', 'README.mdd'], { env, cwd: ws });
    assert.equal(missingHuman.exitCode, 1);
    assert.equal(missingHuman.stdout, '');
    assert.match(missingHuman.stderr, /README\.mdd/);
    assert.match(missingHuman.stderr, /does not exist/i);

    const allMissing = await runCtxMain(['search', 'Apache', '-F', '-s', 'docs', '--path', 'missing-a.md', '--path', 'missing-b.md'], { env, cwd: ws });
    assert.equal(allMissing.exitCode, 1);
    assert.match(allMissing.stderr, /missing-a\.md/);
    assert.match(allMissing.stderr, /missing-b\.md/);

    const brokenLinkRes = await runCtxMain(['search', 'Apache', '-F', '-s', 'docs', '--path', 'broken-link.md'], { env, cwd: ws });
    assert.equal(brokenLinkRes.exitCode, 1);
    assert.match(brokenLinkRes.stderr, /broken-link\.md/);
    assert.match(brokenLinkRes.stderr, /does not exist/i);

    const sensitiveRes = await runCtxMain(['search', 'Apache', '-F', '-s', 'docs', '--path', '.env'], { env, cwd: ws });
    assert.equal(sensitiveRes.exitCode, 1);
    assert.match(sensitiveRes.stderr, /\.env/);
    assert.match(sensitiveRes.stderr, /sensitive/i);

    const forbiddenRes = await runCtxMain(['search', 'Apache', '-F', '-s', 'docs', '--path', '/'], { env, cwd: ws });
    assert.equal(forbiddenRes.exitCode, 1);
    assert.match(forbiddenRes.stderr, /forbidden/i);

    const partialJson = await runCtxMain(['search', 'Apache License', '-F', '-s', 'docs', '--path', 'README.md', '--path', 'LICENCE', '--json'], { env, cwd: ws });
    assert.equal(partialJson.exitCode, 0);
    assert.match(partialJson.stderr, /\[ctx search warning\].*LICENCE.*does not exist/i);
    const partialParsed = JSON.parse(partialJson.stdout) as { count: number; hits: Array<{ file_name?: string }>; warnings?: string[] };
    assert.equal(partialParsed.count, 1);
    assert.equal(partialParsed.hits[0]?.file_name, 'README.md');
    assert.ok(Array.isArray(partialParsed.warnings) && partialParsed.warnings.length === 1);
    assert.match(partialParsed.warnings[0]!, /LICENCE.*does not exist/i);

    const partialHuman = await runCtxMain(['search', 'Apache License', '-F', '-s', 'docs', '--path', 'README.md', '--path', 'LICENCE'], { env, cwd: ws });
    assert.equal(partialHuman.exitCode, 0);
    assert.ok(partialHuman.stdout.includes('README.md'));
    assert.match(partialHuman.stderr, /\[ctx search warning\].*LICENCE.*does not exist/i);

    const partialNoHitsJson = await runCtxMain(['search', 'Leaf Agent', '-F', '-s', 'docs', '--path', 'LICENSE', '--path', 'LICENCE', '--json'], { env, cwd: ws });
    assert.equal(partialNoHitsJson.exitCode, 0);
    assert.match(partialNoHitsJson.stderr, /\[ctx search warning\].*LICENCE.*does not exist/i);
    const partialNoHitsParsed = JSON.parse(partialNoHitsJson.stdout) as { count: number; hits: unknown[]; warnings?: string[] };
    assert.equal(partialNoHitsParsed.count, 0);
    assert.deepEqual(partialNoHitsParsed.hits, []);
    assert.ok(Array.isArray(partialNoHitsParsed.warnings) && partialNoHitsParsed.warnings.length === 1);
    assert.match(partialNoHitsParsed.warnings[0]!, /LICENCE.*does not exist/i);

    const defaultScopeMissing = await runCtxMain(['search', 'Apache', '--path', 'LICENCE'], { env, cwd: ws });
    assert.equal(defaultScopeMissing.exitCode, 1);
    assert.match(defaultScopeMissing.stderr, /LICENCE/);
    assert.match(defaultScopeMissing.stderr, /does not exist/i);
  });

  it('falls back to 127.0.0.1 in local mode when LEAF_GATEWAY_HOST or override is empty/whitespace', () => {
    assert.equal(loadLeafUpConfig({}, { LEAF_GATEWAY_HOST: '' }).gatewayHost, '127.0.0.1');
    assert.equal(loadLeafUpConfig({}, { LEAF_GATEWAY_HOST: '   \t\n  ' }).gatewayHost, '127.0.0.1');
    assert.equal(loadLeafUpConfig({ mode: 'local' }, { LEAF_GATEWAY_HOST: '' }).gatewayHost, '127.0.0.1');
    assert.equal(loadLeafUpConfig({ gatewayHost: '' }, {}).gatewayHost, '127.0.0.1');
    assert.equal(loadLeafUpConfig({ gatewayHost: '   ' }, { LEAF_GATEWAY_HOST: '  ' }).gatewayHost, '127.0.0.1');
    assert.equal(loadLeafUpConfig({ gatewayHost: '   ' }, { LEAF_GATEWAY_HOST: ' 127.0.0.2 ' }).gatewayHost, '127.0.0.2');
    assert.equal(loadLeafUpConfig({}, { LEAF_GATEWAY_HOST: ' 127.0.0.9 ' }).gatewayHost, '127.0.0.9');
  });

  it('never passes through empty string in server mode and falls back to defaultHost (0.0.0.0)', () => {
    assert.equal(loadLeafUpConfig({ mode: 'server' }, { LEAF_GATEWAY_HOST: '' }).gatewayHost, '0.0.0.0');
    assert.equal(loadLeafUpConfig({ mode: 'server' }, { LEAF_GATEWAY_HOST: '   ' }).gatewayHost, '0.0.0.0');
    assert.equal(loadLeafUpConfig({ mode: 'server', gatewayHost: ' 10.0.0.5 ' }, { LEAF_GATEWAY_HOST: '' }).gatewayHost, '10.0.0.5');
  });

  // ── ctx leading --json global flag handling across -- boundaries ──

  it('extractGlobalCtxFlags and hasJsonFlagInArgs honor -- and short value flags', () => {
    assert.deepEqual(extractGlobalCtxFlags(['--json', 'post', '--to', 'a', '--', '--foo']), {
      argv: ['post', '--to', 'a', '--', '--foo'],
      json: true,
    });
    assert.deepEqual(extractGlobalCtxFlags(['--json', '--json', 'sql', '--', 'SELECT 1']), {
      argv: ['sql', '--', 'SELECT 1'],
      json: true,
    });
    assert.deepEqual(extractGlobalCtxFlags(['--json=false', 'status']), {
      argv: ['status'],
      json: false,
    });
    assert.throws(() => extractGlobalCtxFlags(['--json=bogus', 'status']), /Invalid boolean value/);

    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '--', '--json'], false), false);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '--', '--foo'], true), true);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '-m', '--json'], false), true);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '-m=--json'], false), false);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '-m', 'plain-body'], false), false);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '--json=false', '--', '--foo'], true), false);
    assert.equal(hasJsonFlagInArgs(['post', '--to', 'a', '--json', '--', '--foo'], false), true);
  });

  it('ctx --json post ... -- --foo preserves exact body and emits JSON output', async (t) => {
    const requests = mockKernelRequests(t);
    const env = cleanCtxTestEnv({ LEAF_ACTOR_ID: 'agent1' });

    const r1 = await runCtxMain(['--json', 'post', '--to', 'agent2', '--', '--foo'], { env });
    assert.equal(r1.exitCode, 0, r1.stderr);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.message?.payload?.body, '--foo');
    const j1 = JSON.parse(r1.stdout) as { posted?: { inboxSeq?: number; targetActorId?: string } };
    assert.equal(j1.posted?.inboxSeq, 7);
    assert.equal(j1.posted?.targetActorId, 'agent2');

    const r2 = await runCtxMain(['--json', 'post', '--to', 'agent2', '--', '--json', '--bar'], { env });
    assert.equal(r2.exitCode, 0, r2.stderr);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.message?.payload?.body, '--json --bar');
    assert.equal((JSON.parse(r2.stdout) as { posted?: { inboxSeq?: number } }).posted?.inboxSeq, 7);

    const r3 = await runCtxMain(['post', '--to', 'agent2', '--', '--json'], { env });
    assert.equal(r3.exitCode, 0, r3.stderr);
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.message?.payload?.body, '--json');
    assert.match(r3.stdout, /^posted inboxSeq=7\n$/);
  });

  it('ctx --json post --to agent2 -m fails on missing -m value instead of swallowing --json as body', async (t) => {
    const requests = mockKernelRequests(t);
    const env = cleanCtxTestEnv({ LEAF_ACTOR_ID: 'agent1' });

    const res = await runCtxMain(['--json', 'post', '--to', 'agent2', '-m'], { env });
    assert.equal(res.exitCode, 1);
    assert.equal(requests.length, 0);
    const errObj = JSON.parse(res.stderr) as { event: string; error: string };
    assert.equal(errObj.event, 'cli.error');
    assert.match(errObj.error, /Missing value for -m/);
  });

  it('ctx --json sql handles -- separator, repeated --json, and --json=false override cleanly', async () => {
    const dir = tmp.makeDir('leaf-i4039-sql-');
    const dbPath = path.join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, \'--foo\');');
    db.close();

    const env = cleanCtxTestEnv({ LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });
    const r1 = await runCtxMain(['--json', 'sql', '--', 'SELECT id, label FROM items'], { env, cwd: dir });
    assert.equal(r1.exitCode, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout) as { columns: string[]; rows: Array<{ id: number; label: string }> };
    assert.deepEqual(j1.columns, ['id', 'label']);
    assert.deepEqual(j1.rows, [{ id: 1, label: '--foo' }]);

    const r2 = await runCtxMain(['--json', '--json', 'sql', '--', "SELECT '--json' AS literal_val"], { env, cwd: dir });
    assert.equal(r2.exitCode, 0, r2.stderr);
    assert.deepEqual((JSON.parse(r2.stdout) as { rows: Array<{ literal_val: string }> }).rows, [{ literal_val: '--json' }]);

    const r3 = await runCtxMain(['--json', 'sql', '--json=false', '--', 'SELECT id, label FROM items'], { env, cwd: dir });
    assert.equal(r3.exitCode, 0, r3.stderr);
    assert.throws(() => JSON.parse(r3.stdout), 'stdout should be formatted table, not JSON');
    assert.match(r3.stdout, /id \| label/);
    assert.match(r3.stdout, /--foo/);
  });

  it('ctx --json / leaf policy --json preserve policy output and reject the retired merge verb', async (t) => {
    const requests = mockKernelRequests(t);
    const dir = tmp.makeDir('leaf-i4039-custom-');
    const dbPath = path.join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE actors (
        id TEXT PRIMARY KEY, kind TEXT, name TEXT, status TEXT, work_dir TEXT, workspace_json TEXT
      );
    `);
    db.close();

    const env = cleanCtxTestEnv({
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    const policyOut: string[] = [];
    const policyErr: string[] = [];
    const policyExitCode = await runLeafPolicyCli(['--json', 'set', 'ui.theme', '--', '--dark'], {
      env,
      cwd: dir,
      stdout: (chunk) => policyOut.push(chunk),
      stderr: (chunk) => policyErr.push(chunk),
    });
    assert.equal(policyExitCode, 0, policyErr.join(''));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.op, 'policy.set');
    assert.equal(requests[0]!.value, '--dark');
    const policyJson = JSON.parse(policyOut.join('')) as { revision: number; policy: Record<string, unknown> };
    assert.equal(policyJson.revision, 2);
    assert.equal(policyJson.policy['ui.theme'], '--dark');

    const mergeRes = await runCtxMain(['--json', 'merge', 'missing-worker'], { env, cwd: dir });
    assert.equal(mergeRes.exitCode, 2);
    assert.match(mergeRes.stderr, /Unknown ctx command: merge/);
    assert.equal((JSON.parse(mergeRes.stderr) as { event: string }).event, 'cli.error');
  });

  it('error formatting respects -- and -m value boundaries (no false JSON error)', async () => {
    const dir = tmp.makeDir('leaf-i4039-err-');
    const env = cleanCtxTestEnv({
      LEAF_DATA_DIR: dir,
      LEAF_KERNEL_SOCK: path.join(dir, 'missing-kernel.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    const rJsonErr = await runCtxMain(['--json', 'post', '--to', 'agent2', '--', '--foo'], { env, cwd: dir });
    assert.equal(rJsonErr.exitCode, 1);
    const parsedErr = JSON.parse(rJsonErr.stderr) as { event: string; error: string };
    assert.equal(parsedErr.event, 'cli.error');
    assert.match(parsedErr.error, /Cannot reach the Leaf kernel/);

    const rPlainDash = await runCtxMain(['post', '--to', 'agent2', '--', '--json'], { env, cwd: dir });
    assert.equal(rPlainDash.exitCode, 1);
    assert.match(rPlainDash.stderr, /^ctx error: Cannot reach the Leaf kernel/);

    const rDanglingShort = await runCtxMain(['post', '--to', 'agent2', '-m', '--json'], { env, cwd: dir });
    assert.equal(rDanglingShort.exitCode, 1);
    assert.match(JSON.parse(rDanglingShort.stderr).error, /Missing value for -m/);

    const rInlineEqShort = await runCtxMain(['post', '--to', 'agent2', '-m=--json'], { env, cwd: dir });
    assert.equal(rInlineEqShort.exitCode, 1);
    assert.match(rInlineEqShort.stderr, /^ctx error: Cannot reach the Leaf kernel/);

    const rUnknown = await runCtxMain(['--json', 'nonexistent-cmd'], { env, cwd: dir });
    assert.equal(rUnknown.exitCode, 2);
    assert.match(JSON.parse(rUnknown.stderr).error, /Unknown ctx command: nonexistent-cmd/);
  });

  // ── ctx status pinned_notes matches actual system-prompt injection ──

  it('reports exact injected pinned_notes count and never falsely claims (in system prompt) when 0 notes apply or actor is unregistered', async () => {
    const dir = tmp.makeDir('leaf-i4071-status-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const baseEnv = cleanCtxTestEnv({ LEAF_KERNEL_SOCK: sockPath, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, env: baseEnv });
    await server.start();
    const kClient = new KernelClient(sockPath, { env: baseEnv });
    await kClient.connect();

    try {
      await kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon', workDir: dir } });
      await kClient.request({ op: 'actor.upsert', actor: { id: 'worker-a', kind: 'worker', name: 'WorkerA', parentId: 'root', status: 'idle', model: 'gemini-4-neon', workDir: dir } });
      await kClient.request({ op: 'actor.upsert', actor: { id: 'worker-b', kind: 'worker', name: 'WorkerB', parentId: 'root', status: 'idle', model: 'gemini-4-neon', workDir: dir } });

      await kClient.request({
        op: 'note.create',
        note: { id: 'n-shared', actorId: 'root', content: 'Shared Owner preference for all roles', systemPin: true, scope: JSON.stringify([{ roles: ['project', 'root', 'worker'] }]), topic: 'SharedPref' },
      });
      await kClient.request({
        op: 'note.create',
        note: { id: 'n-root-only', actorId: 'root', content: 'Master-only orchestration policy', systemPin: true, scope: JSON.stringify([{ roles: ['project', 'root'] }]), topic: 'MasterOnly' },
      });
      await kClient.request({
        op: 'note.create',
        note: { id: 'n-excl-worker', actorId: 'root', content: 'Coordinator policy excluding workers', systemPin: true, scope: JSON.stringify([{ roles: ['*'], exclude: ['worker'] }]), topic: 'ExclWorker' },
      });
      await kClient.request({
        op: 'note.create',
        note: { id: 'n-worker-a', actorId: 'root', content: 'Pinned specifically for worker-a', systemPin: true, scope: 'actor:worker-a', topic: 'WorkerAOnly' },
      });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const rootPrompt = buildSystemPrompt({ actor: store.actors.get('root')!, model: 'gemini-4-neon', store });
        const workerAPrompt = buildSystemPrompt({ actor: store.actors.get('worker-a')!, model: 'gemini-4-neon', store });
        const workerBPrompt = buildSystemPrompt({ actor: store.actors.get('worker-b')!, model: 'gemini-4-neon', store });

        assert.ok(rootPrompt.includes('[n-shared]') && rootPrompt.includes('[n-root-only]') && rootPrompt.includes('[n-excl-worker]'));
        assert.ok(workerAPrompt.includes('[n-shared]') && workerAPrompt.includes('[n-worker-a]'));
        assert.equal(workerAPrompt.includes('[n-root-only]'), false);
        assert.equal(workerAPrompt.includes('[n-excl-worker]'), false);
        assert.ok(workerBPrompt.includes('[n-shared]'));
        assert.equal(workerBPrompt.includes('[n-worker-a]'), false);

        const rootStatusJson = JSON.parse((await captureCtx(['status', '--actor', 'root', '--json'], { ...baseEnv, LEAF_ACTOR_ID: 'root' }, dir)).out) as { pinnedNotes: { count: number; items: Array<{ id: string }> } };
        assert.equal(rootStatusJson.pinnedNotes.count, 3);
        assert.deepEqual(rootStatusJson.pinnedNotes.items.map((i) => i.id), ['n-excl-worker', 'n-root-only', 'n-shared']);

        const workerAStatusJson = JSON.parse((await captureCtx(['status', '--json'], { ...baseEnv, LEAF_ACTOR_ID: 'worker-a' }, dir)).out) as { pinnedNotes: { count: number; items: Array<{ id: string }> } };
        assert.equal(workerAStatusJson.pinnedNotes.count, 2);
        assert.deepEqual(workerAStatusJson.pinnedNotes.items.map((i) => i.id), ['n-worker-a', 'n-shared']);

        const workerAText = (await captureCtx(['status'], { ...baseEnv, LEAF_ACTOR_ID: 'worker-a' }, dir)).out;
        assert.match(workerAText, /pinned_notes: 2 notes, ~\d+ tokens \(in system prompt\)/);

        const workerBStatusJson = JSON.parse((await captureCtx(['status', '--json'], { ...baseEnv, LEAF_ACTOR_ID: 'worker-b' }, dir)).out) as { pinnedNotes: { count: number; items: Array<{ id: string }> } };
        assert.equal(workerBStatusJson.pinnedNotes.count, 1);
        assert.deepEqual(workerBStatusJson.pinnedNotes.items.map((i) => i.id), ['n-shared']);

        await kClient.request({ op: 'note.unpin', noteId: 'n-shared', actorId: 'root' });
        assert.equal(buildSystemPrompt({ actor: store.actors.get('worker-b')!, model: 'gemini-4-neon', store }).includes('</memory>'), false);

        const workerBZeroJson = JSON.parse((await captureCtx(['status', '--json'], { ...baseEnv, LEAF_ACTOR_ID: 'worker-b' }, dir)).out) as { pinnedNotes: { count: number; tokens: number; items: unknown[] } };
        assert.equal(workerBZeroJson.pinnedNotes.count, 0);
        assert.equal(workerBZeroJson.pinnedNotes.tokens, 0);

        const workerBZeroText = (await captureCtx(['status'], { ...baseEnv, LEAF_ACTOR_ID: 'worker-b' }, dir)).out;
        assert.match(workerBZeroText, /pinned_notes: 0 notes, ~0 tokens \(none in system prompt\)/);
        assert.equal(workerBZeroText.includes('(in system prompt)'), false);

        const ghostJson = JSON.parse((await captureCtx(['status', '--actor', 'ghost-unregistered', '--json'], { ...baseEnv, LEAF_ACTOR_ID: 'root' }, dir)).out) as { actor: unknown; pinnedNotes: { count: number; tokens: number } };
        assert.equal(ghostJson.actor, null);
        assert.equal(ghostJson.pinnedNotes.count, 0);
        assert.equal(ghostJson.pinnedNotes.tokens, 0);

        const ghostText = (await captureCtx(['status', '--actor', 'ghost-unregistered'], { ...baseEnv, LEAF_ACTOR_ID: 'root' }, dir)).out;
        assert.match(ghostText, /pinned_notes: 0 notes, ~0 tokens \(none in system prompt\)/);
        assert.equal(ghostText.includes('(in system prompt)'), false);
      } finally {
        store.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      db.close();
    }
  });

  // ── Worker read-only visibility parity & state.db EACCES reporting ──

  it('gives registered workers full search -> show -> inbox history -> log parity while keeping unregistered actors fail-closed', async () => {
    const dir = tmp.makeDir('leaf-i4069-cli-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = 1_795_100_000_000;
    const token = 'CliParityToken4069';

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Coordinator', null, null, now);
      insActor.run('w-cold', 'worker', 'Cold Worker', 'agent1', null, now);
      insActor.run('w-prior', 'worker', 'Prior Worker', 'agent1', null, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'assistant', ?, ?, NULL, 20, 0, ?, ?)`,
      );
      const addMsg = (id: string, actorId: string, kind: string, content: string, extraMeta: Record<string, unknown> = {}) => {
        const meta = { content, ...extraMeta };
        const r = insMsg.run(id, actorId, kind, content.slice(0, 80), now, JSON.stringify(meta));
        indexMessageMetaInTx(db.raw, { rowid: Number(r.lastInsertRowid), id, actorId, role: 'assistant', kind, summary: content.slice(0, 80), meta });
      };

      addMsg('note11', 'agent1', 'note', `${token} root architecture note`);
      addMsg('note137', 'w-prior', 'note', `${token} prior worker note`);
      addMsg('note204', 'agent1', 'note', `${token} root-only systemPin decision`, {
        systemPin: true,
        scope: JSON.stringify([{ roles: ['root', 'project'], exclude: ['worker'] }]),
        topic: 'Root policy',
        pinnedAt: now,
      });
      addMsg('note301', 'agent1', 'compact', `${token} coordinator compact handoff`);

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
      );
      const addInbox = (targetActorId: string, senderId: string, refId: string | null, payload: Record<string, unknown>, offsetMs: number, drained: boolean, index = true) => {
        const seq = Number(insInbox.run(targetActorId, senderId, 'message', refId, JSON.stringify(payload), now + offsetMs, drained ? now + offsetMs + 5 : null, now + offsetMs).lastInsertRowid);
        if (index) indexInboxInTx(db.raw, { seq, senderId, targetActorId, refId, kind: 'message', payload });
        return seq;
      };

      const ownerSeq = addInbox('agent1', 'user', 'I4069', { body: `${token} owner verbatim request` }, 10, true);
      const priorSeq = addInbox('w-prior', 'agent1', 'I4069', { message: `${token} prior worker task` }, 20, true);
      const ownSeq = addInbox('w-cold', 'agent1', 'I4069', { body: `${token} own worker dispatch` }, 30, false);
      const ghostRowSeq = addInbox('ghost-worker', 'agent1', null, { body: 'ORPHAN_GHOST_INBOX_SECRET' }, 40, false, false);

      const orphanBody = 'UNOWNED_CAS_TRACE_4069';
      const sha = crypto.createHash('sha256').update(orphanBody, 'utf8').digest('hex');
      const blobDir = path.join(tracesDir, sha.slice(0, 2));
      fs.mkdirSync(blobDir, { recursive: true });
      fs.writeFileSync(path.join(blobDir, `${sha}.raw`), orphanBody, 'utf8');
      db.raw
        .prepare(
          `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
           VALUES ('trace-orphan-cli-4069', ?, ?, ?, 'raw', ?, NULL, 1)`,
        )
        .run(sha, Buffer.byteLength(orphanBody), Buffer.byteLength(orphanBody), now);

      const envFor = (actorId: string) => cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_ACTOR_ID: actorId });

      const searchRes = await runCtxMain(['search', token, '--scope', 'messages,inbox,memories', '--limit', '50', '--json'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(searchRes.exitCode, 0, searchRes.stderr);
      const hits = (JSON.parse(searchRes.stdout) as { hits: Array<{ id: string }> }).hits;
      const hitIds = new Set(hits.map((h) => h.id));
      for (const expected of ['note11', 'note137', 'note204', 'note301', `inbox:${ownerSeq}`, `inbox:${priorSeq}`, `inbox:${ownSeq}`]) {
        assert.equal(hitIds.has(expected), true, `w-cold ctx search should find ${expected}`);
      }

      for (const hit of hits) {
        const showRes = await runCtxMain(['show', hit.id], { env: envFor('w-cold'), cwd: dir });
        assert.equal(showRes.exitCode, 0, `w-cold ctx show ${hit.id} failed: ${showRes.stderr}`);
        assert.ok(showRes.stdout.includes(token), `w-cold ctx show ${hit.id} missing expected body`);
      }

      const histAgent1 = await runCtxMain(['inbox', 'history', '--actor', 'agent1', '--json'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(histAgent1.exitCode, 0, histAgent1.stderr);
      assert.deepEqual((JSON.parse(histAgent1.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [ownerSeq]);

      const histAll = await runCtxMain(['inbox', 'history', '--all', '--json'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(histAll.exitCode, 0, histAll.stderr);
      const histAllSeqs = (JSON.parse(histAll.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq);
      for (const expectedSeq of [ownerSeq, priorSeq, ownSeq]) {
        assert.ok(histAllSeqs.includes(expectedSeq), `w-cold ctx inbox history --all should include seq ${expectedSeq}`);
      }

      const inboxShow3 = await runCtxMain(['show', `inbox:agent1:${ownerSeq}`, '--json'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(inboxShow3.exitCode, 0, inboxShow3.stderr);
      assert.equal((JSON.parse(inboxShow3.stdout) as { body: string }).body, `${token} owner verbatim request`);

      const logAgent1 = await runCtxMain(['log', '--actor', 'agent1', '--json'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(logAgent1.exitCode, 0, logAgent1.stderr);
      const logIds = new Set((JSON.parse(logAgent1.stdout) as Array<{ id: string }>).map((r) => r.id));
      assert.equal(logIds.has('note11'), true);
      assert.equal(logIds.has('note204'), true);

      const orphanWorker = await runCtxMain(['show', 'trace-orphan-cli-4069'], { env: envFor('w-cold'), cwd: dir });
      assert.equal(orphanWorker.exitCode, 1);
      assert.doesNotMatch(orphanWorker.stdout + orphanWorker.stderr, /UNOWNED_CAS_TRACE_4069/);

      const orphanRoot = await runCtxMain(['show', 'trace-orphan-cli-4069'], { env: envFor('agent1'), cwd: dir });
      assert.equal(orphanRoot.exitCode, 0, orphanRoot.stderr);
      assert.equal(orphanRoot.stdout.trim(), orphanBody);

      const ghostSearch = await runCtxMain(['search', token, '--scope', 'messages,inbox,memories', '--json'], { env: envFor('ghost-worker'), cwd: dir });
      assert.equal(ghostSearch.exitCode, 0, ghostSearch.stderr);
      assert.deepEqual((JSON.parse(ghostSearch.stdout) as { hits: unknown[] }).hits, []);

      for (const deniedArgs of [
        ['show', 'note11'],
        ['show', `inbox:${ownerSeq}`],
        ['inbox', 'history', '--actor', 'agent1'],
        ['inbox', 'history', '--actor', 'ghost-worker'],
      ]) {
        const res = await runCtxMain(deniedArgs, { env: envFor('ghost-worker'), cwd: dir });
        assert.equal(res.exitCode, 1, `ghost-worker must be denied for: ctx ${deniedArgs.join(' ')}`);
        assert.doesNotMatch(res.stdout + res.stderr, new RegExp(`${token}|ORPHAN_GHOST_INBOX_SECRET`));
        if (deniedArgs[0] === 'inbox') assert.match(res.stderr, /Permission denied/);
      }

      for (const emptyHistArgs of [
        ['inbox', 'history', '--all', '--json'],
        ['inbox', 'history', '--from', 'agent1', '--json'],
        ['inbox', 'history', '--json'],
      ]) {
        const res = await runCtxMain(emptyHistArgs, { env: envFor('ghost-worker'), cwd: dir });
        assert.equal(res.exitCode, 0, res.stderr);
        const items = (JSON.parse(res.stdout) as { items: Array<{ seq: number }> }).items;
        assert.ok(!items.some((i) => i.seq === ghostRowSeq));
        assert.deepEqual(items, [], `ghost-worker must get [] for ctx ${emptyHistArgs.join(' ')}`);
      }
    } finally {
      db.close();
    }
  });

  it('reports real EACCES permission errors instead of "State database not found" across ctx search, sql, inbox, and show', async (t) => {
    const dir = tmp.makeDir('leaf-i4069-eacces-');
    const missingPath = path.join(dir, 'nonexistent', 'state.db');

    const missingEnv = cleanCtxTestEnv({ LEAF_STATE_DB: missingPath, LEAF_ACTOR_ID: 'agent1' });
    const searchMissing = await runCtxMain(['search', 'hello'], { env: missingEnv, cwd: dir });
    assert.equal(searchMissing.exitCode, 1);
    assert.match(searchMissing.stderr, /State database not found/);

    const sqlMissing = await runCtxMain(['sql', 'SELECT 1'], { env: missingEnv, cwd: dir });
    assert.equal(sqlMissing.exitCode, 1);
    assert.match(sqlMissing.stderr, /State database not found/);

    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] EACCES DAC permission check requires non-root POSIX user');
      return;
    }

    const lockedDir = path.join(dir, 'locked-dir');
    fs.mkdirSync(lockedDir, { recursive: true });
    const dbPath = path.join(lockedDir, 'state.db');
    openKernelDb(dbPath).close();

    const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

    fs.chmodSync(dbPath, 0o000);
    chmodRestores.push({ target: dbPath, mode: 0o644 });

    for (const args of [['search', 'hello'], ['sql', 'SELECT 1'], ['inbox', 'history'], ['show', 'note11']]) {
      const res = await runCtxMain(args, { env, cwd: dir });
      assert.equal(res.exitCode, 1, `expected failure for ctx ${args.join(' ')} on 0000 state.db`);
      assert.match(res.stderr, /Permission denied \(EACCES\)/i);
      assert.doesNotMatch(res.stderr, /State database not found/i);
    }

    fs.chmodSync(dbPath, 0o644);
    fs.chmodSync(lockedDir, 0o000);
    chmodRestores.push({ target: lockedDir, mode: 0o755 });

    for (const args of [['search', 'hello'], ['sql', 'SELECT 1'], ['inbox', 'history'], ['show', 'note11']]) {
      const res = await runCtxMain(args, { env, cwd: dir });
      assert.equal(res.exitCode, 1, `expected failure for ctx ${args.join(' ')} inside 0000 parent dir`);
      assert.match(res.stderr, /Permission denied \(EACCES\)/i);
      assert.doesNotMatch(res.stderr, /State database not found/i);
    }
  });

  // ── LEAF_CTX_PROXY_SOCK read/hybrid fallback & pagination ──

  it('upgrades stale SQL views before a worker can read the existing database', async (t) => {
    const fx = await setupProxyFixture({ legacyViews: true });
    t.after(fx.cleanup);
    const viewSql = (name: string) => String(fx.db.raw.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = ?",
    ).get(name)?.sql);
    assert.match(viewSql('ctx_inbox'), /ctx_sql_can_read_inbox/);
    for (const name of ['ctx_notes', 'ctx_messages']) assert.match(viewSql(name), /ctx_sql_can_read_note/);
    assert.match(viewSql('custom_projection'), /SELECT seq FROM inbox/);
    const env = cleanCtxTestEnv({
      LEAF_CTX_STATE_DB: fx.dbPath, LEAF_CTX_PROXY_SOCK: fx.proxySock, LEAF_ACTOR_ID: fx.workerId,
    });
    const result = await runCtxMain(['sql', '--json', 'SELECT * FROM ctx_inbox'], { env, cwd: fx.workDir });
    assert.equal(result.exitCode, 0, result.stderr);
    const rows = JSON.parse(result.stdout).rows as Array<{ seq: number }>;
    assert.ok(rows.some(row => row.seq === fx.workerQueuedSeq));
    assert.ok(!rows.some(row => row.seq === fx.bossPrivateInboxSeq));
    assert.doesNotMatch(result.stdout, /owner secret/);
  });

  it('keeps SQL on the capability proxy with a readable local DB and filters worker projections', async (t) => {
    const fx = await setupProxyFixture();
    t.after(fx.cleanup);
    fs.accessSync(fx.dbPath, fs.constants.R_OK);
    const env = cleanCtxTestEnv({
      LEAF_CTX_STATE_DB: fx.dbPath,
      LEAF_CTX_PROXY_SOCK: fx.proxySock,
      LEAF_ACTOR_ID: fx.workerId,
    });
    const query = (sql: string) => runCtxMain(['sql', '--json', sql], { env, cwd: fx.workDir });
    const rows = async (sql: string) => {
      const result = await query(sql);
      assert.equal(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout).rows as Record<string, unknown>[];
    };
    const addNote = fx.db.raw.prepare(`
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
      VALUES (?, 'boss', 'system', 'note', ?, ?, ?)`);
    for (const [id, scope] of Object.entries({
      personal: 'actor:boss',
      privateArray: ['actor:boss'],
      encodedArray: JSON.stringify([{ include: ['actor:boss'] }]),
      shared: JSON.stringify(['actor:boss', `actor:${fx.workerId}`]),
      global: 'global',
    })) {
      addNote.run(id, id, Date.now(), JSON.stringify({ systemPin: true, scope }));
    }
    assert.deepEqual(await rows('SELECT ctx_sql_actor_id() AS id, ctx_sql_is_root() AS privileged'),
      [{ id: fx.workerId, privileged: 0 }]);
    for (const view of ['ctx_notes', 'ctx_messages']) {
      assert.deepEqual(await rows(`SELECT summary FROM ${view} WHERE id = summary ORDER BY summary`),
        [{ summary: 'global' }, { summary: 'shared' }]);
    }
    assert.deepEqual(await rows(`SELECT seq FROM ctx_inbox ORDER BY seq`),
      [fx.bossInboxSeq, fx.workerQueuedSeq, fx.workerTimedSeq].map(seq => ({ seq })));
    for (const view of ['ctx_issues', 'ctx_actors', 'ctx_trace_index']) await rows(`SELECT * FROM ${view}`);
    assert.ok((await rows('WITH visible AS (SELECT id FROM ctx_notes) SELECT id FROM visible')).length);
    await rows('SELECT * FROM issues_fts_v2');
    await rows('SELECT * FROM deliverables_fts_v3');
    for (const name of ['messages_meta', 'messages_meta_fts_v2', 'messages_meta_fts_v2_data',
      'inbox', 'inbox_fts_v2', 'inbox_fts_v2_idx', 'node_credentials', 'context_embeddings',
      'sync_actions', 'boundary_batches', 'turn_attempts', 'nodes', 'kernel_meta']) {
      const result = await query(`SELECT * FROM ${name}`);
      assert.notEqual(result.exitCode, 0, name);
      assert.match(result.stderr, /prohibited|not authorized|authorization denied/i, name + ': ' + result.stderr);
    }
    const local = await runCtxMain(['sql', '--json', 'SELECT id FROM ctx_notes WHERE id = summary'], {
      env: cleanCtxTestEnv({ LEAF_STATE_DB: fx.dbPath }), cwd: fx.workDir,
    });
    assert.equal(local.exitCode, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).rowCount, 5);
    env.LEAF_CTX_PROXY_SOCK = path.join(fx.rootDir, 'offline.sock');
    assert.notEqual((await query('SELECT 1')).exitCode, 0, 'a proxy failure must never fall back to local SQL');
  });

  it('ctx-only routing preserves worker show, issue list and post through the proxy', async (t) => {
    const fx = await setupProxyFixture();
    t.after(fx.cleanup);
    const env = cleanCtxTestEnv({
      LEAF_CTX_STATE_DB: fx.dbPath,
      LEAF_CTX_DATA_DIR: fx.serverDir,
      LEAF_CTX_TRACES_DIR: path.join(fx.serverDir, 'traces'),
      LEAF_CTX_PROXY_SOCK: fx.proxySock,
      LEAF_ACTOR_ID: fx.workerId,
    });
    for (const argv of [['show', 'I42'], ['issue', 'list'], ['post', '--to', 'parent', '-m', 'isolated worker']]) {
      const res = await runCtxMain(argv, { env, cwd: fx.workDir });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, argv[0] === 'post' ? /posted/ : /needle4074/);
    }
  });

  it('checkout ctx without test markers can only reach the controller via its proxy',
    { skip: process.platform !== 'linux' }, async (t) => {
      const fx = await setupProxyFixture();
      t.after(fx.cleanup);
      const preload = path.join(fx.workDir, 'classify.mjs');
      const metadataLog = path.join(fx.workDir, 'metadata.log');
      const socket = path.join(fx.serverDir, 'k.sock');
      fs.writeFileSync(preload, `
        import fs from 'node:fs';
        const real = fs.realpathSync;
        const protectedServerDir = real(${JSON.stringify(fx.serverDir)});
        const mockProtectedPath = ${JSON.stringify(PROD_RESOURCE_PREFIXES[0] + '-proxy-fixture')};
        fs.realpathSync = Object.assign(p =>
          p === ${JSON.stringify(fx.serverDir)} || p === protectedServerDir
            ? mockProtectedPath : real(p), { native: real.native });
        for (const method of ['lstatSync', 'accessSync', 'existsSync', 'statSync']) {
          const original = fs[method];
          fs[method] = (p, ...args) => {
            if (${JSON.stringify([socket, fx.dbPath])}.includes(p) ||
                String(p).startsWith(mockProtectedPath + '/')) {
              fs.appendFileSync(${JSON.stringify(metadataLog)}, method + ' ' + p + '\\n');
              throw new Error('unexpected protected metadata probe');
            }
            return original(p, ...args);
          };
        }
      `);
      const env = cleanCtxTestEnv({
        HOME: fx.workDir, NODE_OPTIONS: '--import=' + preload,
        LEAF_DATA_DIR: fx.serverDir, LEAF_STATE_DB: fx.dbPath, LEAF_TRACES_DIR: path.join(fx.serverDir, 'traces'),
        LEAF_KERNEL_SOCK: socket, LEAF_KERNEL_SOCKET: socket, LEAF_ACTOR_ID: fx.workerId,
      });
      delete env.NODE_TEST_CONTEXT;
      delete env.VITEST;
      const cli = (bin: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
        promisify(execFile)(path.resolve(import.meta.dirname, '../bin', bin), args,
          { env: { ...env, ...extra }, cwd: fx.workDir, timeout: 10_000 });
      const list = ['issue', 'list', '--json'];
      await assert.rejects(cli('ctx', list), /LEAF_PROD_GUARD_BLOCKED/);
      await assert.rejects(cli('leaf', ['ctx', ...list]), /LEAF_PROD_GUARD_BLOCKED/);
      await assert.rejects(cli('ctx', ['post', '--to', 'parent', '-m', 'blocked'], {
        LEAF_STATE_DB: path.join(fx.workDir, 'other.db'),
      }), /LEAF_PROD_GUARD_BLOCKED/);
      const proxyEnv = { LEAF_CTX_PROXY_SOCK: fx.proxySock };
      const proxiedTables = await cli('ctx', ['sql', '--tables'], proxyEnv);
      assert.match(proxiedTables.stdout, /ctx_notes/);
      for (const args of [list, ['show', 'I42'], ['post', '--to', 'parent', '-m', 'proxied']]) {
        const res = await cli('ctx', args, proxyEnv);
        assert.match(res.stdout, args[0] === 'post' ? /posted/ : /needle4074/);
      }
      assert.equal(fs.existsSync(metadataLog) ? fs.readFileSync(metadataLog, 'utf8') : '', '');
    });

  it('overriding the local DB cannot authorize a test post via an inherited production proxy', async (t) => {
    const fx = await setupProxyFixture();
    t.after(fx.cleanup);
    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: fx.dbPath,
      LEAF_CTX_STATE_DB: '/var/lib/leaf-i4791/fixture.db',
      LEAF_CTX_PROXY_SOCK: fx.proxySock,
      LEAF_ACTOR_ID: fx.workerId,
    });
    const res = await runCtxMain(['post', '--to', 'parent', '-m', 'must be rejected'], { env, cwd: fx.workDir });
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /TEST_PROD_GUARD_BLOCKED/);
  });

  it('pages filtered issue lists through the Kernel proxy with and without grep', async (t) => {
    const fx = await setupProxyFixture();
    t.after(fx.cleanup);
    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: path.join(fx.workDir, 'missing.db'),
      LEAF_ACTOR_ID: fx.workerId,
      LEAF_CTX_PROXY_SOCK: fx.proxySock,
    });
    for (let n = 9; n >= 1; n--) {
      fx.db.raw.prepare(`INSERT INTO issues (id,num,title,status,created_at,updated_at,defer_until)
                         VALUES (?,?,'orchid',?,1,1,?)`)
        .run(`I${n}`, n + 100, n === 9 ? 'done' : 'doing', n === 1 ? -1 : null);
    }
    fx.db.raw.exec(`INSERT OR REPLACE INTO issues_fts_v2(rowid,id,title,body)
                    SELECT rowid,id,title,body FROM issues WHERE title='orchid'`);
    for (const [flags, expected] of [
      [['--backlog'], '2345678'],
      [['--status', 'doing'], '12345678'],
      [['--all'], '123456789'],
    ] as const) {
      for (const grep of [[], ['--grep', 'orchid']]) {
        const ids = [...expected].map((n) => 'I' + n);
        if (grep.length === 0 && flags[0] === '--all') ids.unshift('I42');
        for (const page of [1, 2, 3, 4, 999]) {
          const result = await runCtxMain(
            ['--json', 'issue', 'list', ...flags, ...grep, '--limit', '3', '--page', String(page)],
            { env, cwd: fx.workDir },
          );
          assert.equal(result.exitCode, 0, result.stderr);
          assert.deepEqual(
            JSON.parse(result.stdout).map((r: { id: string }) => r.id),
            ids.slice((page - 1) * 3, page * 3),
            `${flags} ${grep} page ${page}`,
          );
        }
      }
    }
  });

  it('executes verbatim <world> ctx issue list --backlog hint directly and via proxy when >10 ready_todo are truncated with 0 doing', async (t) => {
    const fx = await setupProxyFixture();
    t.after(fx.cleanup);
    const now = 1_900_000_000_000;
    for (let i = 1; i <= 14; i += 1) {
      fx.db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, '{}')`,
        )
        .run(`I${500 + i}`, 500 + i, `Ready backlog item ${i}`, i === 14 ? 0 : 2, i % 2 === 0 ? 'boss' : null, now, now);
    }
    fx.db.raw.exec(`INSERT OR REPLACE INTO issues_fts_v2(rowid,id,title,body)
                    SELECT rowid,id,title,body FROM issues WHERE id LIKE 'I5%'`);

    const snap = buildWorldSnapshotWithDigest(
      { db: fx.db.raw },
      { id: 'boss', kind: 'root', issueId: null, projectId: null },
      { nowMs: now },
    );
    assert.ok(snap.block);
    const hintMatch = snap.block.match(/truncated="4" hint="ctx ([^"]+)" pages="1"/);
    assert.ok(hintMatch, `expected truncated=4 backlog hint in <world>, got:\n${snap.block}`);
    const hintArgs = hintMatch[1]!.split(/\s+/);

    const expectedIds = ['I514', ...Array.from({ length: 13 }, (_, idx) => `I${501 + idx}`)];

    // 1. Direct RO SQLite read as root (`boss`).
    const rootEnv = cleanCtxTestEnv({
      LEAF_STATE_DB: fx.dbPath,
      LEAF_ACTOR_ID: 'boss',
    });
    const directText = await runCtxMain(hintArgs, { env: rootEnv, cwd: fx.workDir });
    assert.equal(directText.exitCode, 0, directText.stderr);
    assert.notEqual(directText.stdout.trim(), '(no issues)');
    assert.deepEqual(
      directText.stdout
        .trim()
        .split('\n')
        .map((line) => line.split('\t')[0]),
      expectedIds,
    );

    // 2. Proxied read as remote worker (`LEAF_CTX_PROXY_SOCK`, missing local state.db) — worker-assigned `I42` stays excluded.
    const proxyEnv = cleanCtxTestEnv({
      LEAF_STATE_DB: path.join(fx.workDir, 'missing.db'),
      LEAF_ACTOR_ID: fx.workerId,
      LEAF_CTX_PROXY_SOCK: fx.proxySock,
    });
    const proxiedJson = await runCtxMain(['--json', ...hintArgs], { env: proxyEnv, cwd: fx.workDir });
    assert.equal(proxiedJson.exitCode, 0, proxiedJson.stderr);
    assert.deepEqual(
      JSON.parse(proxiedJson.stdout).map((r: { id: string }) => r.id),
      expectedIds,
    );

    // 3. Proxied `--backlog --grep` also finds ready_todo items across pages.
    const proxiedGrep = await runCtxMain(
      ['--json', 'issue', 'list', '--backlog', '--grep', 'Ready backlog item', '--limit', '10', '--page', '2'],
      { env: proxyEnv, cwd: fx.workDir },
    );
    assert.equal(proxiedGrep.exitCode, 0, proxiedGrep.stderr);
    assert.equal(JSON.parse(proxiedGrep.stdout).length, 4);
  });

  it('executes all read-only and hybrid ctx commands via LEAF_CTX_PROXY_SOCK when local state.db is missing (ENOENT)', async () => {
    const fx = await setupProxyFixture();
    try {
      const missingDbPath = path.join(fx.workDir, 'nonexistent', 'state.db');
      const env = cleanCtxTestEnv({
        LEAF_STATE_DB: missingDbPath,
        LEAF_ACTOR_ID: fx.workerId,
        LEAF_CTX_PROXY_SOCK: fx.proxySock,
      });
      const seqBeforeReads = fx.db.getLatestSyncSeq();

      const issueListJson = await runCtxMain(['issue', 'list', '--grep', 'needle4074', '--json'], { env, cwd: fx.workDir });
      assert.equal(issueListJson.exitCode, 0, issueListJson.stderr);
      const issues = JSON.parse(issueListJson.stdout) as Array<{ id: string }>;
      assert.equal(issues.length, 1);
      assert.equal(issues[0]!.id, 'I42');

      const issueListText = await runCtxMain(['issue', 'list'], { env, cwd: fx.workDir });
      assert.equal(issueListText.exitCode, 0, issueListText.stderr);
      assert.match(issueListText.stdout, /I42\t\[P2\]\ttodo\tneedle4074 proxy issue/);

      const issueShowJson = await runCtxMain(['issue', 'show', 'I42', '--json'], { env, cwd: fx.workDir });
      assert.equal(issueShowJson.exitCode, 0, issueShowJson.stderr);
      assert.equal((JSON.parse(issueShowJson.stdout) as { body: string }).body, 'detailed body for needle4074');

      const issueShowZeroComments = await runCtxMain(['issue', 'show', 'I42', '--comments', '0', '--json'], { env, cwd: fx.workDir });
      assert.equal(issueShowZeroComments.exitCode, 0, issueShowZeroComments.stderr);
      assert.deepEqual((JSON.parse(issueShowZeroComments.stdout) as { replies: unknown[] }).replies, []);

      const showIssue = await runCtxMain(['show', 'I42'], { env, cwd: fx.workDir });
      assert.equal(showIssue.exitCode, 0, showIssue.stderr);
      assert.match(showIssue.stdout, /I42 \[todo\] P2: needle4074 proxy issue/);

      const showActor = await runCtxMain(['show', 'boss'], { env, cwd: fx.workDir });
      assert.equal(showActor.exitCode, 0, showActor.stderr);
      assert.match(showActor.stdout, /boss \[root\] \(idle\)/);

      const showActorJson = await runCtxMain(['show', 'boss', '--json'], { env, cwd: fx.workDir });
      assert.equal(showActorJson.exitCode, 0, showActorJson.stderr);
      const actorJson = JSON.parse(showActorJson.stdout) as { id: string; children: Array<{ id: string }> };
      assert.equal(actorJson.id, 'boss');
      assert.ok(actorJson.children.some((c) => c.id === fx.workerId));

      const showOwnWait = await runCtxMain(['show', 'wait-own-4074', '--json'], { env, cwd: fx.workDir });
      assert.equal(showOwnWait.exitCode, 0, showOwnWait.stderr);
      assert.equal((JSON.parse(showOwnWait.stdout) as { actor_id: string }).actor_id, fx.workerId);

      const showBossWait = await runCtxMain(['show', 'wait-boss-4074', '--json'], { env, cwd: fx.workDir });
      assert.equal(showBossWait.exitCode, 0, showBossWait.stderr);
      assert.equal((JSON.parse(showBossWait.stdout) as { actor_id: string }).actor_id, 'boss');

      const showNote = await runCtxMain(['show', fx.noteId], { env, cwd: fx.workDir });
      assert.equal(showNote.exitCode, 0, showNote.stderr);
      assert.equal(showNote.stdout.trim(), 'needle4074 architecture note body');

      const showBossNote = await runCtxMain(['show', fx.bossNoteId], { env, cwd: fx.workDir });
      assert.equal(showBossNote.exitCode, 0, showBossNote.stderr);
      assert.equal(showBossNote.stdout.trim(), 'needle4074 boss private note body');

      const showInbox = await runCtxMain(['show', `inbox:${fx.workerQueuedSeq}`, '--json'], { env, cwd: fx.workDir });
      assert.equal(showInbox.exitCode, 0, showInbox.stderr);
      assert.equal((JSON.parse(showInbox.stdout) as { body: string }).body, 'queued task for remote worker');

      const showBossPrivateInbox = await runCtxMain(['show', `inbox:${fx.bossPrivateInboxSeq}`, '--json'], { env, cwd: fx.workDir });
      assert.equal(showBossPrivateInbox.exitCode, 0, showBossPrivateInbox.stderr);
      assert.equal((JSON.parse(showBossPrivateInbox.stdout) as { body: string }).body, 'needle4074 owner secret to boss');

      const showBossPrivateInbox3Part = await runCtxMain(['show', `inbox:boss:${fx.bossPrivateInboxSeq}`, '--json'], { env, cwd: fx.workDir });
      assert.equal(showBossPrivateInbox3Part.exitCode, 0, showBossPrivateInbox3Part.stderr);
      assert.equal((JSON.parse(showBossPrivateInbox3Part.stdout) as { body: string }).body, 'needle4074 owner secret to boss');

      const searchDb = await runCtxMain(['search', 'needle4074', '--scope', 'issues,inbox,messages', '--json'], { env, cwd: fx.workDir });
      assert.equal(searchDb.exitCode, 0, searchDb.stderr);
      const dbHits = (JSON.parse(searchDb.stdout) as { hits: Array<{ id: string }> }).hits;
      assert.ok(dbHits.some((h) => h.id === 'I42'));
      assert.ok(dbHits.some((h) => h.id === fx.noteId));
      assert.ok(dbHits.some((h) => h.id === fx.bossNoteId));
      assert.ok(dbHits.some((h) => h.id === `inbox:${fx.bossPrivateInboxSeq}`));

      const localEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: fx.dbPath,
        LEAF_TRACES_DIR: path.join(fx.serverDir, 'traces'),
        LEAF_ACTOR_ID: fx.workerId,
      });
      const proxyInboxSearch = await runCtxMain(['search', 'needle4074', '--scope', 'inbox', '--json'], { env, cwd: fx.workDir });
      const localInboxSearch = await runCtxMain(['search', 'needle4074', '--scope', 'inbox', '--json'], { env: localEnv, cwd: fx.workDir });
      assert.equal(proxyInboxSearch.exitCode, 0, proxyInboxSearch.stderr);
      assert.equal(localInboxSearch.exitCode, 0, localInboxSearch.stderr);
      const proxyInboxHitIds = (JSON.parse(proxyInboxSearch.stdout) as { hits: Array<{ id: string }> }).hits.map((h) => h.id).sort();
      const localInboxHitIds = (JSON.parse(localInboxSearch.stdout) as { hits: Array<{ id: string }> }).hits.map((h) => h.id).sort();
      assert.deepEqual(proxyInboxHitIds, localInboxHitIds, 'proxy ctx search --scope inbox must match local SQLite');
      assert.ok(proxyInboxHitIds.includes(`inbox:${fx.bossPrivateInboxSeq}`));

      const localShowBossNote = await runCtxMain(['show', fx.bossNoteId], { env: localEnv, cwd: fx.workDir });
      assert.equal(localShowBossNote.exitCode, 0, localShowBossNote.stderr);
      assert.equal(showBossNote.stdout, localShowBossNote.stdout);

      const localShowBossInbox = await runCtxMain(['show', `inbox:boss:${fx.bossPrivateInboxSeq}`, '--json'], { env: localEnv, cwd: fx.workDir });
      assert.equal(localShowBossInbox.exitCode, 0, localShowBossInbox.stderr);
      assert.equal(
        (JSON.parse(showBossPrivateInbox3Part.stdout) as { body: string }).body,
        (JSON.parse(localShowBossInbox.stdout) as { body: string }).body,
      );

      const searchFiles = await runCtxMain(['search', 'LOCAL_FILE_NEEDLE_4074', '--scope', 'files', '--json'], { env, cwd: fx.workDir });
      assert.equal(searchFiles.exitCode, 0, searchFiles.stderr);
      const fileHits = (JSON.parse(searchFiles.stdout) as { hits: Array<{ kind: string; file_name?: string }> }).hits;
      assert.equal(fileHits.length, 1);
      assert.equal(fileHits[0]!.kind, 'docs');
      assert.equal(fileHits[0]!.file_name, 'local-only.ts');

      const searchAll = await runCtxMain(['search', 'needle4074', '--json'], { env, cwd: fx.workDir });
      assert.equal(searchAll.exitCode, 0, searchAll.stderr);
      const allHits = (JSON.parse(searchAll.stdout) as { hits: Array<{ kind: string; id: string }> }).hits;
      assert.ok(allHits.some((h) => h.kind === 'issue' && h.id === 'I42'));
      assert.ok(allHits.some((h) => h.kind === 'docs'));

      const statusSelf = await runCtxMain(['status', '--json'], { env, cwd: fx.workDir });
      assert.equal(statusSelf.exitCode, 0, statusSelf.stderr);
      const statusObj = JSON.parse(statusSelf.stdout) as { actorId: string; inboxReady: number; inboxScheduled: number; openIssues: number };
      assert.equal(statusObj.actorId, fx.workerId);
      assert.equal(statusObj.inboxReady, 1);
      assert.equal(statusObj.inboxScheduled, 1);
      assert.equal(statusObj.openIssues, 1);

      const statusText = await runCtxMain(['status'], { env, cwd: fx.workDir });
      assert.equal(statusText.exitCode, 0, statusText.stderr);
      assert.match(statusText.stdout, new RegExp(`actor: ${fx.workerId} \\(idle\\)`));

      const psJson = await runCtxMain(['ps', '--all', '--full', '--json'], { env, cwd: fx.workDir });
      assert.equal(psJson.exitCode, 0, psJson.stderr);
      const psObj = JSON.parse(psJson.stdout) as { actors: Array<{ id: string }> };
      assert.ok(psObj.actors.some((a) => a.id === 'boss'));
      assert.ok(psObj.actors.some((a) => a.id === fx.workerId));

      const actorListText = await runCtxMain(['actor', 'list'], { env, cwd: fx.workDir });
      assert.equal(actorListText.exitCode, 0, actorListText.stderr);
      assert.match(actorListText.stdout, /boss\troot\tidle/);

      const inboxDefault = await runCtxMain(['inbox', '--json'], { env, cwd: fx.workDir });
      assert.equal(inboxDefault.exitCode, 0, inboxDefault.stderr);
      const inboxObj = JSON.parse(inboxDefault.stdout) as { queued: Array<{ seq: number }>; timed: Array<{ seq: number }> };
      assert.deepEqual(inboxObj.queued.map((q) => q.seq), [fx.workerQueuedSeq]);
      assert.deepEqual(inboxObj.timed.map((t) => t.seq), [fx.workerTimedSeq]);

      const inboxHistoryOwn = await runCtxMain(['inbox', 'history', '--json'], { env, cwd: fx.workDir });
      assert.equal(inboxHistoryOwn.exitCode, 0, inboxHistoryOwn.stderr);
      const ownHistorySeqs = new Set((JSON.parse(inboxHistoryOwn.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq));
      assert.equal(ownHistorySeqs.has(fx.workerQueuedSeq), true);
      assert.equal(ownHistorySeqs.has(fx.bossPrivateInboxSeq), false);

      const inboxHistoryBoss = await runCtxMain(['inbox', 'history', '--actor', 'boss', '--json'], { env, cwd: fx.workDir });
      assert.equal(inboxHistoryBoss.exitCode, 0, inboxHistoryBoss.stderr);
      const bossHistorySeqs = new Set((JSON.parse(inboxHistoryBoss.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq));
      assert.equal(bossHistorySeqs.has(fx.bossInboxSeq), true);
      assert.equal(bossHistorySeqs.has(fx.bossPrivateInboxSeq), true);

      const waitListOwn = await runCtxMain(['wait', 'list', '--json'], { env, cwd: fx.workDir });
      assert.equal(waitListOwn.exitCode, 0, waitListOwn.stderr);
      assert.deepEqual((JSON.parse(waitListOwn.stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['wait-own-4074']);

      const waitListAll = await runCtxMain(['wait', 'list', '--all', '--json'], { env, cwd: fx.workDir });
      assert.equal(waitListAll.exitCode, 0, waitListAll.stderr);
      const allWaitIds = new Set((JSON.parse(waitListAll.stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id));
      assert.equal(allWaitIds.has('wait-own-4074'), true);
      assert.equal(allWaitIds.has('wait-boss-4074'), true);

      const logJson = await runCtxMain(['log', '--kind', 'note', '--grep', 'needle4074', '--stats', '--json'], { env, cwd: fx.workDir });
      assert.equal(logJson.exitCode, 0, logJson.stderr);
      const logRows = JSON.parse(logJson.stdout) as Array<{ id: string; stats: { at: string } }>;
      assert.ok(logRows.some((r) => r.id === fx.noteId));
      assert.ok(typeof logRows[0]!.stats?.at === 'string');

      const logBoss = await runCtxMain(['log', '--actor', 'boss', '--json'], { env, cwd: fx.workDir });
      assert.equal(logBoss.exitCode, 0, logBoss.stderr);
      assert.ok((JSON.parse(logBoss.stdout) as Array<{ id: string }>).some((r) => r.id === fx.bossNoteId));

      const frictionJson = await runCtxMain(['note', 'friction', 'list', '--kind', 'cli_wall', '--json'], { env, cwd: fx.workDir });
      assert.equal(frictionJson.exitCode, 0, frictionJson.stderr);
      const frictionOut = JSON.parse(frictionJson.stdout) as { count: number; entries: Array<{ id: string; cmd?: string }> };
      assert.equal(frictionOut.count, 2);
      assert.ok(frictionOut.entries.some((e) => e.id === fx.frictionNoteId && e.cmd === 'ctx status'));
      assert.ok(frictionOut.entries.some((e) => e.id === fx.bossFrictionNoteId));

      const frictionBoss = await runCtxMain(['note', 'friction', 'list', '--subtree', 'boss', '--kind', 'cli_wall', '--json'], { env, cwd: fx.workDir });
      assert.equal(frictionBoss.exitCode, 0, frictionBoss.stderr);
      const frictionBossOut = JSON.parse(frictionBoss.stdout) as { count: number; entries: Array<{ id: string }> };
      assert.equal(frictionBossOut.count, 2);
      assert.ok(frictionBossOut.entries.some((e) => e.id === fx.bossFrictionNoteId));

      const noteListJson = await runCtxMain(['note', 'list', '--json'], { env, cwd: fx.workDir });
      assert.equal(noteListJson.exitCode, 0, noteListJson.stderr);
      const notes = JSON.parse(noteListJson.stdout) as Array<{ id: string }>;
      assert.ok(notes.some((n) => n.id === fx.noteId));
      assert.equal(notes.some((n) => n.id === fx.bossNoteId), false);

      const noteListBoss = await runCtxMain(['note', 'list', '--actor', 'boss', '--json'], { env, cwd: fx.workDir });
      assert.equal(noteListBoss.exitCode, 0, noteListBoss.stderr);
      assert.ok((JSON.parse(noteListBoss.stdout) as Array<{ id: string }>).some((n) => n.id === fx.bossNoteId));

      assert.equal(fx.db.getLatestSyncSeq(), seqBeforeReads);

      const sayRes = await runCtxMain(['issue', 'say', 'I42', 'proxy comment body', '--to', 'boss', '--json'], { env, cwd: fx.workDir });
      assert.equal(sayRes.exitCode, 0, sayRes.stderr);
      assert.deepEqual((JSON.parse(sayRes.stdout) as { targets: string[] }).targets, ['boss']);

      const takeRes = await runCtxMain(['inbox', '--take', '--json'], { env, cwd: fx.workDir });
      assert.equal(takeRes.exitCode, 0, takeRes.stderr);
      assert.equal((JSON.parse(takeRes.stdout) as { drained: number }).drained, 1);

      const cancelWaitRes = await runCtxMain(['cancel', 'wait-own-4074', '--json'], { env, cwd: fx.workDir });
      assert.equal(cancelWaitRes.exitCode, 0, cancelWaitRes.stderr);
      assert.deepEqual((JSON.parse(cancelWaitRes.stdout) as { cancelled: string[] }).cancelled, ['wait-own-4074']);

      const closeRes = await runCtxMain(['issue', 'close', 'I42', '--summary', 'done over proxy', '--json'], { env, cwd: fx.workDir });
      assert.equal(closeRes.exitCode, 0, closeRes.stderr);
      assert.equal((JSON.parse(closeRes.stdout) as { status: string }).status, 'done');
    } finally {
      await fx.cleanup();
    }
  });

  it('falls back to LEAF_CTX_PROXY_SOCK on 0o000 EACCES state.db and preserves EACCES error when proxy is unset', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] EACCES DAC permission check requires non-root POSIX user');
      return;
    }

    const fx = await setupProxyFixture();
    try {
      const lockedDir = tmp.makeDir('i4074-locked-');
      const lockedDbPath = path.join(lockedDir, 'state.db');
      fs.writeFileSync(lockedDbPath, 'locked-placeholder', 'utf8');
      fs.chmodSync(lockedDbPath, 0o000);
      chmodRestores.push({ target: lockedDbPath, mode: 0o644 });

      const proxyEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: lockedDbPath,
        LEAF_ACTOR_ID: fx.workerId,
        LEAF_CTX_PROXY_SOCK: fx.proxySock,
      });

      for (const args of [
        ['issue', 'list', '--json'],
        ['issue', 'show', 'I42', '--json'],
        ['show', fx.noteId],
        ['search', 'needle4074', '--scope', 'issues,messages', '--json'],
        ['search', 'LOCAL_FILE_NEEDLE_4074', '--scope', 'files', '--json'],
        ['status', '--json'],
        ['ps', '--json'],
        ['inbox', '--json'],
        ['wait', 'list', '--json'],
        ['log', '--json'],
        ['note', 'friction', 'list', '--json'],
      ]) {
        const res = await runCtxMain(args, { env: proxyEnv, cwd: fx.workDir });
        assert.equal(res.exitCode, 0, `expected proxy fallback to succeed for ctx ${args.join(' ')}, stderr: ${res.stderr}`);
      }

      const noProxyEnv = cleanCtxTestEnv({ LEAF_STATE_DB: lockedDbPath, LEAF_ACTOR_ID: fx.workerId });
      for (const args of [['issue', 'list'], ['status'], ['search', 'needle4074'], ['inbox', 'history'], ['show', fx.noteId]]) {
        const res = await runCtxMain(args, { env: noProxyEnv, cwd: fx.workDir });
        assert.equal(res.exitCode, 1, `expected EACCES failure without proxy for ctx ${args.join(' ')}`);
        assert.match(res.stderr, /Permission denied \(EACCES\)/i);
        assert.doesNotMatch(res.stderr, /State database not found/i);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('fails closed clearly for unregistered proxy callers and unreachable proxy sockets', async () => {
    const fx = await setupProxyFixture({ registerWorker: false, workerId: 'ghost-4074' });
    try {
      const missingDbPath = path.join(fx.workDir, 'missing', 'state.db');
      const ghostEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: missingDbPath,
        LEAF_ACTOR_ID: 'ghost-4074',
        LEAF_CTX_PROXY_SOCK: fx.proxySock,
      });

      for (const args of [
        ['issue', 'list'],
        ['issue', 'show', 'I42'],
        ['status'],
        ['ps'],
        ['search', 'needle4074', '--scope', 'issues'],
        ['inbox', 'history'],
        ['wait', 'list'],
        ['log'],
        ['note', 'friction', 'list'],
      ]) {
        const res = await runCtxMain(args, { env: ghostEnv, cwd: fx.workDir });
        assert.equal(res.exitCode, 1, `unregistered proxy caller must fail for ctx ${args.join(' ')}`);
        assert.match(res.stderr, /registered caller/i);
      }

      const deadProxyEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: missingDbPath,
        LEAF_ACTOR_ID: 'w-remote',
        LEAF_CTX_PROXY_SOCK: path.join(fx.rootDir, 'does-not-exist.sock'),
      });
      const deadRes = await runCtxMain(['issue', 'list'], { env: deadProxyEnv, cwd: fx.workDir });
      assert.equal(deadRes.exitCode, 1);
      assert.match(deadRes.stderr, /Cannot reach the Leaf capability proxy.*socket missing/i);
      assert.doesNotMatch(deadRes.stderr, /leaf up/i);
    } finally {
      await fx.cleanup();
    }
  });

  it('ctx show <actorId> --json in proxy mode matches direct DB on activeTurnId, sessionId, sessionResumable, workspaceState git branch/dirtyFiles, and context.ctx', async () => {
    const fx = await setupProxyFixture();
    const execFileAsync = promisify(execFile);
    try {
      const repoDir = path.join(fx.rootDir, 'worker-git-repo');
      fs.mkdirSync(repoDir, { recursive: true });
      await execFileAsync('git', ['init', '-b', 'master'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.email', 'test@leaf.local'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.name', 'Leaf Test'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'clean.txt'), 'hello\n', 'utf8');
      await execFileAsync('git', ['add', 'clean.txt'], { cwd: repoDir });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'uncommitted change\n', 'utf8');

      const now = Date.now();
      fx.db.raw
        .prepare(`UPDATE actors SET status = 'running', work_dir = ?, workspace_json = NULL, updated_at = ? WHERE id = ?`)
        .run(repoDir, now, fx.workerId);
      fx.db.raw
        .prepare(
          `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, updated_at)
           VALUES ('att-proxy-1', ?, 'turn-p-1', 1, 1, 3, 'running', ?, ?)`,
        )
        .run(fx.workerId, now, now);
      fx.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('msg:proxy:1', ?, 'turn-p-0', 'assistant', 'assistant', 'prior turn', 100, 0, ?, ?)`,
        )
        .run(
          fx.workerId,
          now - 1_000,
          JSON.stringify({ contextTokens: 45_000, externalSessionId: 'sess-p-resumable' }),
        );

      const directEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: fx.dbPath,
        LEAF_ACTOR_ID: fx.workerId,
      });
      const proxyEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: path.join(fx.rootDir, 'nonexistent-direct.db'),
        LEAF_ACTOR_ID: fx.workerId,
        LEAF_CTX_PROXY_SOCK: fx.proxySock,
      });

      const directRes = await runCtxMain(['show', fx.workerId, '--json'], { env: directEnv, cwd: fx.workDir });
      assert.equal(directRes.exitCode, 0, directRes.stderr);
      const proxyRes = await runCtxMain(['show', fx.workerId, '--json'], { env: proxyEnv, cwd: fx.workDir });
      assert.equal(proxyRes.exitCode, 0, proxyRes.stderr);

      const directJson = JSON.parse(directRes.stdout) as {
        liveness: { activeTurnId: string | null; sessionId: string | null; sessionResumable: boolean };
        context: { used: number | null; cap: number; ctx: string };
        workspaceState: { branch: string | null; gitStatus: string; dirtyFiles: number | null };
      };
      const proxyJson = JSON.parse(proxyRes.stdout) as typeof directJson;

      assert.equal(directJson.liveness.activeTurnId, 'turn-p-1');
      assert.equal(proxyJson.liveness.activeTurnId, 'turn-p-1');
      assert.equal(directJson.liveness.sessionId, 'sess-p-resumable');
      assert.equal(proxyJson.liveness.sessionId, 'sess-p-resumable');
      assert.equal(directJson.liveness.sessionResumable, true);
      assert.equal(proxyJson.liveness.sessionResumable, true);

      assert.equal(directJson.workspaceState.branch, 'master');
      assert.equal(proxyJson.workspaceState.branch, 'master');
      assert.equal(directJson.workspaceState.gitStatus, 'dirty');
      assert.equal(proxyJson.workspaceState.gitStatus, 'dirty');
      assert.equal(directJson.workspaceState.dirtyFiles, 1);
      assert.equal(proxyJson.workspaceState.dirtyFiles, 1);

      assert.equal(directJson.context.ctx, '45000/200000');
      assert.equal(proxyJson.context.ctx, '45000/200000');
      assert.equal(proxyJson.context.used, directJson.context.used);
      assert.equal(proxyJson.context.cap, directJson.context.cap);
    } finally {
      await fx.cleanup();
    }
  });
});
