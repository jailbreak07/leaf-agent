import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  BoundaryClient,
  extractActiveFrozenHead,
  ReadOnlyLocalStore,
  resolveOrFreezeSessionHead,
  type ModelProvider,
  type ModelRequest,
} from '../src/index.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';

describe('FrozenSessionHead persistence, cross-turn prefix stability, and post-compact re-freeze', () => {
  it('reuses exact sessionId and byte-identical system/tools prefix across Turn 1 -> Turn 2 -> Turn 3, re-freezes after compact, and rotates cleanly on model change', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-freeze-persist-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir });
    await kernel.start();
    const client = new BoundaryClient(socketPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const capturedRequests: ModelRequest[] = [];
    const makeProvider = (reply: string): ModelProvider => ({
      kind: 'mock',
      generate: async (req) => {
        capturedRequests.push({
          ...req,
          messages: structuredClone(req.messages),
          tools: structuredClone(req.tools),
        });
        return {
          text: reply,
          toolCalls: [],
          usage: {
            inputTokens: 100,
            outputTokens: 12,
            cacheReadTokens: 80,
            cacheWriteTokens: 0,
            costCents: 1,
          },
          stopReason: 'stop',
        };
      },
    });

    try {
      await client.upsertActor({
        id: 'worker-freeze',
        kind: 'worker',
        name: 'worker-freeze',
        model: 'gemini-4-neon',
        budgetCents: 1000,
      });

      // --- Turn 1: Fresh session freezes head with sess-t1 ---
      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 1: hello' },
      });

      const t1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t1',
        provider: makeProvider('Reply 1'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t1.status, 'completed');
      assert.equal(t1.sessionId, 'sess-t1');
      assert.ok(t1.frozenPrefixHash && t1.frozenPrefixHash.length === 64);

      const req1 = capturedRequests[0];
      assert.equal(req1.sessionId, 'sess-t1');

      // Verify frozenHead was persisted on Turn 1's assistant message
      const viewAfterT1 = store.view.entries('worker-freeze', true);
      const t1Assistant = store.messages.get(viewAfterT1[1].entryId);
      assert.ok(t1Assistant?.meta.frozenHead, 'Turn 1 assistant meta must persist frozenHead');
      assert.equal(t1Assistant?.meta.sessionId, 'sess-t1');

      // --- Turn 2: Different caller sessionId ('sess-t2') MUST restore & reuse 'sess-t1' ---
      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 2: follow up' },
      });

      const t2 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t2',
        provider: makeProvider('Reply 2'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t2.status, 'completed');
      assert.equal(t2.sessionId, 'sess-t1', 'Turn 2 must reuse Turn 1 frozen sessionId');
      assert.equal(t2.frozenPrefixHash, t1.frozenPrefixHash, 'Turn 2 must have identical prefixHash');

      const req2 = capturedRequests[1];
      assert.equal(req2.sessionId, req1.sessionId);
      assert.equal(req2.system, req1.system, 'Turn 2 system prompt must be byte-identical to Turn 1');
      assert.equal(
        JSON.stringify(req2.tools),
        JSON.stringify(req1.tools),
        'Turn 2 tools wire JSON must be byte-identical to Turn 1',
      );

      // Turn 2 restored existing frozenHead, so it should not redundantly rewrite frozenHead blob
      const viewAfterT2 = store.view.entries('worker-freeze', true);
      const t2Assistant = store.messages.get(viewAfterT2[3].entryId);
      assert.equal(t2Assistant?.meta.sessionId, 'sess-t1');
      assert.equal(t2Assistant?.meta.frozenHead, undefined);

      // --- Turn 3: Still reuses 'sess-t1' ---
      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 3: another check' },
      });

      const t3 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t3',
        provider: makeProvider('Reply 3'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t3.status, 'completed');
      assert.equal(t3.sessionId, 'sess-t1');
      assert.equal(t3.frozenPrefixHash, t1.frozenPrefixHash);

      // --- Compact commit: must trigger a clean re-freeze on Turn 4 ---
      const compactReply = await client.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'worker-freeze',
          notes: [{ content: 'Compacted summary of Turns 1-3.' }],
        },
      });
      assert.ok(compactReply.compactNoteId);

      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 4: post-compact task' },
      });

      const t4 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t4-post-compact',
        provider: makeProvider('Reply 4'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t4.status, 'completed');
      assert.equal(
        t4.sessionId,
        'sess-t4-post-compact',
        'Post-compact turn must re-freeze with a new sessionId',
      );
      assert.equal(capturedRequests[3].sessionId, 'sess-t4-post-compact');

      // Verify compactAnchorId is recorded on Turn 4's persisted frozenHead
      const viewAfterT4 = store.view.entries('worker-freeze', true);
      const t4Assistant = store.messages.get(viewAfterT4.at(-1)!.entryId);
      const t4FrozenHead = t4Assistant?.meta.frozenHead as { compactAnchorId?: string } | undefined;
      assert.equal(t4FrozenHead?.compactAnchorId, compactReply.compactNoteId);

      // --- Turn 5: Must reuse Turn 4's post-compact sessionId ---
      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 5: follow up after compact' },
      });

      const t5 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t5',
        provider: makeProvider('Reply 5'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t5.status, 'completed');
      assert.equal(t5.sessionId, 'sess-t4-post-compact');
      assert.equal(t5.frozenPrefixHash, t4.frozenPrefixHash);
      assert.equal(capturedRequests[4].sessionId, 'sess-t4-post-compact');

      // --- Turn 6: Intentional model rotation re-freezes cleanly and Turn 7 pins to it ---
      await client.upsertActor({
        id: 'worker-freeze',
        kind: 'worker',
        name: 'worker-freeze',
        model: 'claude-sonnet-4-5',
        budgetCents: 1000,
      });

      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 6: model rotated' },
      });

      const t6 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t6-rotated',
        provider: makeProvider('Reply 6'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t6.status, 'completed');
      assert.equal(t6.sessionId, 'sess-t6-rotated');
      assert.notEqual(t6.frozenPrefixHash, t4.frozenPrefixHash);
      assert.equal(capturedRequests[5].model, 'claude-sonnet-4-5');
      assert.ok(
        capturedRequests[5].system.includes('- Model: claude-sonnet-4-5'),
        'Model rotation must rebuild system prompt for the new model instead of keeping stale frozen system text',
      );

      await client.postInbox({
        targetActorId: 'worker-freeze',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 7: stay on rotated session' },
      });

      const t7 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-freeze',
        sessionId: 'sess-t7',
        provider: makeProvider('Reply 7'),
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t7.status, 'completed');
      assert.equal(t7.sessionId, 'sess-t6-rotated');
      assert.equal(t7.frozenPrefixHash, t6.frozenPrefixHash);
    } finally {
      store.close();
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('invalidates pre-compact frozenHead even when watermark compact preserves newer entries', () => {
    const preCompact = resolveOrFreezeSessionHead({
      actorId: 'a1',
      fallbackSessionId: 'sess-1',
      model: 'gemini-4-neon',
      system: 'You are a1 (a1).',
      tools: [],
    });
    assert.equal(preCompact.restored, false);

    // Simulate watermark compact: compact note appears before a preserved pre-compact assistant message
    const { compactAnchorId, stored } = extractActiveFrozenHead([
      {
        entryId: 'note-compact-1',
        entryKind: 'compact',
        kind: 'compact',
        meta: { compact: true },
      },
      {
        entryId: 'msg:sess-1:a2',
        entryKind: 'assistant',
        kind: 'assistant',
        meta: {
          frozenHead: {
            spec: preCompact.head.spec,
            system: preCompact.head.system,
            toolsJson: preCompact.head.toolsJson,
            compactAnchorId: null,
          },
        },
      },
    ]);

    assert.equal(compactAnchorId, 'note-compact-1');
    assert.equal(stored, null, 'Pre-compact frozenHead must not match post-compact anchor');

    const postCompact = resolveOrFreezeSessionHead({
      actorId: 'a1',
      fallbackSessionId: 'sess-2',
      model: 'gemini-4-neon',
      system: 'You are a1 (a1).',
      tools: [],
      stored,
    });
    assert.equal(postCompact.restored, false);
    assert.equal(postCompact.head.spec.sessionId, 'sess-2');
  });
});

function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

describe('D16 KV Prefix-Cache invariance: attachment lines & frozen workerCtx replay', () => {
  const dirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('preserves attachment lines byte-for-byte across Turn 1 -> Turn 2 replay (including images/files/attachments & post-turn disk removal)', async () => {
    const dir = makeTmpDir('leaf-d16-kv-attach-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const uploadsImagesDir = path.join(dir, 'uploads', 'images');
    const uploadsFilesDir = path.join(dir, 'uploads', 'files');
    const attachmentsDir = path.join(dir, 'attachments');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(uploadsImagesDir, { recursive: true });
    fs.mkdirSync(uploadsFilesDir, { recursive: true });
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const imgId = 'a'.repeat(64);
    const imgPath = path.join(uploadsImagesDir, `${imgId}.png`);
    const filePath = path.join(uploadsFilesDir, 'spec-doc.txt');
    const directAttPath = path.join(attachmentsDir, 'diagram.png');
    fs.writeFileSync(imgPath, Buffer.from('fake-png-bytes'));
    fs.writeFileSync(filePath, 'spec body');
    fs.writeFileSync(directAttPath, Buffer.from('fake-diagram-bytes'));

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'agent-kv-att',
        kind: 'root',
        name: 'RootKV',
        status: 'idle',
        model: 'mock/v1',
        workDir: dir,
        budgetCents: 10_000,
      });

      const capturedRequests: ModelRequest[] = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          capturedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({ ...m })),
          });
          return {
            text: `reply-${capturedRequests.length}`,
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 20, costCents: 1 },
          };
        },
      };

      await admin.postInbox({
        targetActorId: 'agent-kv-att',
        senderId: 'user',
        kind: 'input',
        payload: {
          text: 'Please review the attached assets.',
          images: [`/api/images/${imgId}`],
          files: ['/api/files/spec-doc'],
          attachments: [{ kind: 'image', name: 'diagram.png', localPath: directAttPath }],
        },
      });

      const t1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-kv-att',
        sessionId: 'sess-d16-att-1',
        runtimeMode: 'api',
        provider,
      });
      assert.equal(t1.status, 'completed');
      assert.equal(capturedRequests.length, 1);

      const turn1UserMsg = capturedRequests[0]!.messages[0]!;
      assert.equal(turn1UserMsg.role, 'user');
      assert.ok(turn1UserMsg.content.includes(`[image: ${imgId}.png]`), `expected image attachment line, got: ${turn1UserMsg.content}`);
      assert.ok(turn1UserMsg.content.includes('[file: spec-doc.txt]'), `expected file attachment line, got: ${turn1UserMsg.content}`);
      assert.ok(turn1UserMsg.content.includes('[image: diagram.png]'), `expected direct attachment line, got: ${turn1UserMsg.content}`);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const persistedRow = db.raw
          .prepare(`SELECT id, meta FROM messages_meta WHERE actor_id = 'agent-kv-att' AND role = 'user' LIMIT 1`)
          .get() as { id: string; meta: string };
        const parsedMeta = JSON.parse(persistedRow.meta) as Record<string, unknown>;
        assert.ok(typeof parsedMeta.renderedEnvelope === 'string' && parsedMeta.renderedEnvelope.includes('[image: diagram.png]'));
        const payloadMeta = parsedMeta.inboxPayloadMeta as Record<string, unknown>;
        assert.ok(Array.isArray(payloadMeta.images) && payloadMeta.images.length === 1);
        assert.ok(Array.isArray(payloadMeta.files) && payloadMeta.files.length === 1);
        assert.ok(Array.isArray(payloadMeta.attachments) && payloadMeta.attachments.length === 1);

        const legacyMeta = { ...parsedMeta };
        delete legacyMeta.renderedEnvelope;
        db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = ?`).run(JSON.stringify(legacyMeta), persistedRow.id);
        const legacyHydrated = hydrateTurnContext({
          store: ro,
          actorId: 'agent-kv-att',
          peekedInbox: [],
          readTraceBodies: {},
        });
        assert.equal(
          legacyHydrated.modelMessages[0]?.content,
          turn1UserMsg.content,
          'legacy replay via inboxPayloadMeta must reproduce attachment lines byte-for-byte',
        );
        db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = ?`).run(JSON.stringify(parsedMeta), persistedRow.id);
      } finally {
        ro.close();
      }

      fs.unlinkSync(filePath);

      await admin.postInbox({
        targetActorId: 'agent-kv-att',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'Follow-up turn' },
      });

      const t2 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-kv-att',
        sessionId: 'sess-d16-att-2',
        runtimeMode: 'api',
        provider,
      });
      assert.equal(t2.status, 'completed');
      assert.equal(capturedRequests.length, 2);

      const req1Prefix = { system: capturedRequests[0]!.system, messages: capturedRequests[0]!.messages };
      const req2Prefix = { system: capturedRequests[1]!.system, messages: capturedRequests[1]!.messages.slice(0, req1Prefix.messages.length) };
      assert.equal(
        capturedRequests[1]!.messages[0]!.content,
        turn1UserMsg.content,
        'Turn 2 replayed user message must preserve exact Turn 1 attachment lines',
      );
      assert.equal(
        sha256Json(req2Prefix),
        sha256Json(req1Prefix),
        'Turn 2 KV prefix SHA-256 must equal Turn 1 prefix byte-for-byte',
      );
    } finally {
      await admin.close();
      await server.close();
      db.close();
    }
  });

  it('freezes workerCtx/workerScope across replay (including wait.satisfied targetKind=agent and root-received messages) even after worker watermark mutates', async () => {
    const dir = makeTmpDir('leaf-d16-kv-workerctx-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root-kv',
        kind: 'root',
        name: 'RootKV',
        status: 'idle',
        model: 'mock/v1',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'worker-sub',
        kind: 'worker',
        name: 'SubWorker',
        parentId: 'root-kv',
        status: 'idle',
        model: 'mock/v1',
        workDir: dir,
        budgetCents: 10_000,
      });

      const capturedRequests: ModelRequest[] = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          capturedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({ ...m })),
          });
          return {
            text: `ack-${capturedRequests.length}`,
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 80, outputTokens: 15, costCents: 1 },
          };
        },
      };

      await admin.postInbox({
        targetActorId: 'root-kv',
        senderId: 'kernel',
        kind: 'wait.satisfied',
        refId: 'worker-sub',
        payload: { targetKind: 'agent', targetId: 'worker-sub', waitId: 'w-1', text: 'Worker wait satisfied' },
      });
      await admin.postInbox({
        targetActorId: 'root-kv',
        senderId: 'ephemeral-worker-99',
        kind: 'message',
        payload: { text: 'Report from ephemeral worker' },
      });

      const t1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root-kv',
        sessionId: 'sess-d16-ctx-1',
        runtimeMode: 'api',
        provider,
      });
      assert.equal(t1.status, 'completed');
      assert.equal(capturedRequests.length, 1);
      const t1Msg0 = capturedRequests[0]!.messages[0]!.content;
      const t1Msg1 = capturedRequests[0]!.messages[1]!.content;
      assert.match(t1Msg0, /^<ch:worker\b[^>]*ctx="unknown\/[^"]+"/);
      assert.match(t1Msg1, /^<ch:worker\b[^>]*from="ephemeral-worker-99"[^>]*ctx="unknown\/[^"]+"/);
      assert.equal(t1Msg0.includes('scope='), false);
      assert.equal(t1Msg1.includes('scope='), false);

      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, meta, created_at)
           VALUES (?, ?, 'assistant', 'assistant', 'heavy work', 120000, 0, ?, ?)`,
        )
        .run('msg-heavy-1', 'worker-sub', JSON.stringify({ contextTokens: 120_000 }), now);
      db.raw
        .prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at) VALUES ('worker-sub', 'msg-heavy-1', 'assistant', 1, 1, 120000, ?, ?)`)
        .run(now, now);
      await admin.upsertActor({
        id: 'worker-sub',
        kind: 'worker',
        name: 'SubWorker',
        parentId: 'root-kv',
        status: 'idle',
        model: 'mock/v1',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'ephemeral-worker-99',
        kind: 'worker',
        name: 'Ephemeral99',
        parentId: 'root-kv',
        status: 'idle',
        model: 'mock/v1',
        workDir: dir,
        budgetCents: 10_000,
      });
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, meta, created_at)
           VALUES (?, ?, 'assistant', 'assistant', 'heavy work 99', 95000, 0, ?, ?)`,
        )
        .run('msg-heavy-99', 'ephemeral-worker-99', JSON.stringify({ contextTokens: 95_000 }), now);
      db.raw
        .prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at) VALUES ('ephemeral-worker-99', 'msg-heavy-99', 'assistant', 1, 1, 95000, ?, ?)`)
        .run(now, now);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const rows = db.raw
          .prepare(`SELECT id, meta FROM messages_meta WHERE actor_id = 'root-kv' AND role = 'user' ORDER BY rowid ASC`)
          .all() as Array<{ id: string; meta: string }>;
        assert.equal(rows.length, 2);
        const backups = rows.map((r) => ({ id: r.id, meta: r.meta }));
        for (const r of rows) {
          const parsed = JSON.parse(r.meta) as Record<string, unknown>;
          assert.ok(typeof parsed.workerCtx === 'string' && parsed.workerCtx.startsWith('unknown/'), 'workerCtx must be snapshotted and persisted');
          assert.equal(parsed.workerScope, undefined, 'workerScope must no longer be persisted');
          delete parsed.renderedEnvelope;
          db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = ?`).run(JSON.stringify(parsed), r.id);
        }
        const legacyHydrated = hydrateTurnContext({
          store: ro,
          actorId: 'root-kv',
          peekedInbox: [],
          readTraceBodies: {},
        });
        assert.equal(legacyHydrated.modelMessages[0]?.content, t1Msg0, 'legacy replay must preserve frozen workerCtx on wait.satisfied targetKind=agent');
        assert.equal(legacyHydrated.modelMessages[1]?.content, t1Msg1, 'legacy replay must preserve frozen workerCtx on root-received worker message');
        for (const b of backups) {
          db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = ?`).run(b.meta, b.id);
        }
      } finally {
        ro.close();
      }

      await admin.postInbox({
        targetActorId: 'root-kv',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'Proceed to step 2' },
      });
      const t2 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root-kv',
        sessionId: 'sess-d16-ctx-2',
        runtimeMode: 'api',
        provider,
      });
      assert.equal(t2.status, 'completed');
      assert.equal(capturedRequests.length, 2);

      const req1Prefix = { system: capturedRequests[0]!.system, messages: capturedRequests[0]!.messages.slice(0, 2) };
      const req2Prefix = { system: capturedRequests[1]!.system, messages: capturedRequests[1]!.messages.slice(0, 2) };
      assert.equal(capturedRequests[1]!.messages[0]!.content, t1Msg0);
      assert.equal(capturedRequests[1]!.messages[1]!.content, t1Msg1);
      assert.equal(
        sha256Json(req2Prefix),
        sha256Json(req1Prefix),
        'Turn 2 prefix SHA-256 (FrozenHead + historical <ch:worker> messages) must stay byte-identical after worker watermark mutates',
      );
    } finally {
      await admin.close();
      await server.close();
      db.close();
    }
  });
});
