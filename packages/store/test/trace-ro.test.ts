import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb, writeTraceBlobAtomic } from '../../kernel/src/index.ts';
import { estimateTokens } from '../../platform/src/index.ts';
import {
  MAX_STEPS_DECOMPRESS_BYTES,
  TRACE_TEXT_REF,
  TraceUnavailableError,
  listTraceTurns,
  listTraceTurnsPage,
  readTraceTurn,
  resolveTraceMessageId,
  traceOverview,
  type ContextSizes,
  type TurnContextManifest,
} from '../src/index.ts';
import { traceDeliveries } from '../src/trace-ro/turns.ts';


function makeTestTraceDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-trace-ro-'));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const db = openKernelDb(dbPath);
  return {
    dir,
    tracesDir,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function persistManifestRow(
  db: ReturnType<typeof openKernelDb>,
  tracesDir: string,
  opts: {
    messageId: string;
    actorId: string;
    turnId: string;
    createdAt: number;
    manifest: TurnContextManifest;
    sizes: ContextSizes;
    mode: 'api' | 'cli';
    requestCount: number;
    issueIds?: string[];
    externalSessionId?: string;
  },
) {
  const manifestBuf = Buffer.from(JSON.stringify(opts.manifest), 'utf8');
  const manifestBlob = writeTraceBlobAtomic(tracesDir, manifestBuf);
  const meta: Record<string, unknown> = {
    ...(opts.externalSessionId ? { externalSessionId: opts.externalSessionId } : {}),
    contextManifestCasSha256: manifestBlob.sha256,
    contextSummary: {
      mode: opts.mode,
      model: 'test-model',
      requestCount: opts.requestCount,
      hasHandoff: false,
      issueIds: opts.issueIds ?? [],
      actorName: 'Root',
      parentId: null,
    },
    contextSizes: opts.sizes,
  };
  db.raw.prepare(
    `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
     VALUES (?, ?, ?, 'assistant', 'assistant', ?, ?, ?)`,
  ).run(opts.messageId, opts.actorId, opts.turnId, `summary ${opts.messageId}`, opts.createdAt, JSON.stringify(meta));
  db.raw.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`).run(
    opts.messageId,
    manifestBlob.sha256,
  );
}

describe('trace-ro inherited prefix sizing and multi-step overview accounting', () => {
  it('resolves worker reports and worker-consumed inbox commands in both reference formats', (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    const sizes: ContextSizes = {
      system: { chars: 0, estimatedTokens: 0 }, memory: { chars: 0, estimatedTokens: 0 },
      handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 0, estimatedTokens: 0 },
    };
    const manifest: TurnContextManifest = {
      version: 1,
      requests: [{ mode: 'api', kind: 'main', model: 'test', at: 100, systemPrompt: null,
        memories: { block: null, included: [], excluded: [] }, compactHandoff: null, worldSnapshot: null, embeds: [],
        historyAndTools: { messages: [{ role: 'user', content: 'work' }] }, steps: [], response: 'done', sizes }],
    };
    persistManifestRow(db, tracesDir, { messageId: 'worker-tool-turn', actorId: 'worker-1', turnId: 'worker-tool-turn', createdAt: 100, manifest, sizes, mode: 'api', requestCount: 1, issueIds: ['I100'] });
    persistManifestRow(db, tracesDir, { messageId: 'worker-report-turn', actorId: 'worker-1', turnId: 'worker-report-turn', createdAt: 200, manifest, sizes, mode: 'api', requestCount: 1, issueIds: ['I100'] });
    const report = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('root', 'worker-1', 'report', ?, 201, 201) RETURNING seq`).get(JSON.stringify({ text: '汇报完成' })) as { seq: number };
    assert.equal(resolveTraceMessageId(db.raw, `inbox:${report.seq}`, 'worker-1', 'I100'), 'worker-report-turn');
    assert.equal(resolveTraceMessageId(db.raw, `inbox:root:${report.seq}`, 'worker-1', 'I100'), 'worker-report-turn');
    const turns = listTraceTurns(db.raw, { actorId: 'worker-1' });
    const header = turns.find((row) => row.messageId === 'worker-report-turn')!;
    const previous = turns.find((row) => row.messageId === 'worker-tool-turn')!;
    assert.equal(traceDeliveries(db.raw, previous, 'I100'), undefined);
    assert.equal(traceDeliveries(db.raw, header, 'I100')?.[0]?.text, '汇报完成');

    const command = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('worker-1', 'root', 'message', ?, 300, 300) RETURNING seq`).get(JSON.stringify({ text: '继续执行' })) as { seq: number };
    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES ('worker-command-input', 'worker-1', 'worker-command-turn', 'user', 'user', '继续执行', 301, ?)`).run(JSON.stringify({ inboxSeq: command.seq }));
    persistManifestRow(db, tracesDir, { messageId: 'worker-command-turn', actorId: 'worker-1', turnId: 'worker-command-turn', createdAt: 302, manifest, sizes, mode: 'api', requestCount: 1 });
    assert.equal(resolveTraceMessageId(db.raw, `inbox:${command.seq}`, 'worker-1'), 'worker-command-turn');
  });

  it('subtracts <memory> from inheritedSizes.system on CLI resume and uses UTF-8 byte token estimates', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)`);

    const memoryBlock = `<memory>\n${'m'.repeat(4000)}\n</memory>`;
    assert.equal(memoryBlock.length, 4019);
    const systemPrefix = 'System rules header.\n\n';
    const systemSuffix = '\n\nSystem rules footer with end.';
    const fullSystemPrompt = `${systemPrefix}${memoryBlock}${systemSuffix}`;
    assert.equal(fullSystemPrompt.length, 4072);
    const pureSystem = fullSystemPrompt.replace(memoryBlock, '');
    assert.equal(pureSystem.length, 53);

    const anchorSizes: ContextSizes = {
      system: { chars: pureSystem.length, estimatedTokens: estimateTokens(pureSystem) },
      memory: { chars: memoryBlock.length, estimatedTokens: estimateTokens(memoryBlock) },
      handoff: { chars: 0, estimatedTokens: 0 },
      world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 },
      history: { chars: 20, estimatedTokens: 5 },
    };
    const anchorManifest: TurnContextManifest = {
      version: 1,
      requests: [{
        mode: 'cli',
        kind: 'main',
        model: 'cli-test',
        at: 100,
        systemPrompt: fullSystemPrompt,
        memories: {
          block: memoryBlock,
          included: [{ id: 'note1', scope: 'global', topic: 'rules', chars: memoryBlock.length, sourceIds: [], content: memoryBlock }],
          excluded: [],
        },
        compactHandoff: null,
        worldSnapshot: null,
        embeds: [],
        historyAndTools: { messages: [{ role: 'user', content: 'turn 1' }] },
        steps: [],
        response: 'ok 1',
        sizes: anchorSizes,
      }],
    };
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-cli-1',
      actorId: 'root',
      turnId: 'turn-cli-1',
      createdAt: 100,
      manifest: anchorManifest,
      sizes: anchorSizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: 'cli-sess-1',
    });

    const resumeSizes: ContextSizes = {
      system: { chars: 0, estimatedTokens: 0 },
      memory: { chars: 0, estimatedTokens: 0 },
      handoff: { chars: 0, estimatedTokens: 0 },
      world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 },
      history: { chars: 24, estimatedTokens: 6 },
    };
    const resumeManifest: TurnContextManifest = {
      version: 1,
      requests: [{
        mode: 'cli',
        kind: 'resume',
        model: 'cli-test',
        at: 200,
        systemPrompt: null,
        memories: { block: null, included: [], excluded: [] },
        compactHandoff: null,
        worldSnapshot: null,
        embeds: [],
        historyAndTools: { messages: [{ role: 'user', content: 'turn 2 delta' }] },
        steps: [],
        response: 'ok 2',
        sizes: resumeSizes,
      }],
    };
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-cli-2',
      actorId: 'root',
      turnId: 'turn-cli-2',
      createdAt: 200,
      manifest: resumeManifest,
      sizes: resumeSizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: 'cli-sess-1',
    });

    const headers = listTraceTurns(db.raw, { actorId: 'root' });
    const resumeHeader = headers.find(h => h.messageId === 'msg-cli-2')!;
    const resumeTurn = await readTraceTurn(db.raw, tracesDir, resumeHeader);
    const req = resumeTurn.manifest.requests[0]!;
    assert.deepEqual(req.inheritedSizes, {
      system: { chars: 53, estimatedTokens: estimateTokens(pureSystem) },
      memory: { chars: 4019, estimatedTokens: estimateTokens(memoryBlock) },
    });
    assert.equal(
      req.inheritedSizes!.system.estimatedTokens + req.inheritedSizes!.memory.estimatedTokens,
      estimateTokens(pureSystem) + estimateTokens(memoryBlock),
      'inherited system + memory must match Anchor Turn 1 without double-counting <memory>',
    );

    // Also verify UTF-8 byte-based token estimation on CJK <memory> content
    const cjkMemory = `<memory>\n${'中'.repeat(100)}\n</memory>`;
    const cjkSystem = `前缀\n${cjkMemory}\n后缀`;
    const cjkPureSystem = cjkSystem.replace(cjkMemory, '');
    const cjkAnchorSizes: ContextSizes = {
      system: { chars: cjkPureSystem.length, estimatedTokens: estimateTokens(cjkPureSystem) },
      memory: { chars: cjkMemory.length, estimatedTokens: estimateTokens(cjkMemory) },
      handoff: { chars: 0, estimatedTokens: 0 },
      world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 },
      history: { chars: 8, estimatedTokens: 2 },
    };
    const textBlob = writeTraceBlobAtomic(tracesDir, Buffer.from(cjkSystem, 'utf8'));
    const memBlob = writeTraceBlobAtomic(tracesDir, Buffer.from(cjkMemory, 'utf8'));
    db.raw.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES ('msg-cjk-1', ?), ('msg-cjk-1', ?)`).run(
      textBlob.sha256,
      memBlob.sha256,
    );
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-cjk-1',
      actorId: 'root',
      turnId: 'turn-cjk-1',
      createdAt: 300,
      manifest: {
        version: 1,
        requests: [{
          mode: 'cli', kind: 'main', model: 'cli-test', at: 300,
          systemPrompt: `${TRACE_TEXT_REF}${textBlob.sha256}`,
          memories: { block: `${TRACE_TEXT_REF}${memBlob.sha256}`, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [],
          historyAndTools: { messages: [{ role: 'user', content: 'cjk 1' }] },
          steps: [], response: 'ok', sizes: cjkAnchorSizes,
        }],
      },
      sizes: cjkAnchorSizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: 'cli-sess-cjk',
    });
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-cjk-2',
      actorId: 'root',
      turnId: 'turn-cjk-2',
      createdAt: 400,
      manifest: {
        version: 1,
        requests: [{
          mode: 'cli', kind: 'resume', model: 'cli-test', at: 400,
          systemPrompt: null, memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [],
          historyAndTools: { messages: [{ role: 'user', content: 'cjk 2' }] },
          steps: [], response: 'ok', sizes: resumeSizes,
        }],
      },
      sizes: resumeSizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: 'cli-sess-cjk',
    });
    const cjkResumeHeader = listTraceTurns(db.raw, { actorId: 'root' }).find(h => h.messageId === 'msg-cjk-2')!;
    const cjkResumeTurn = await readTraceTurn(db.raw, tracesDir, cjkResumeHeader);
    assert.deepEqual(cjkResumeTurn.manifest.requests[0]!.inheritedSizes, {
      system: { chars: cjkPureSystem.length, estimatedTokens: estimateTokens(cjkPureSystem) },
      memory: { chars: cjkMemory.length, estimatedTokens: estimateTokens(cjkMemory) },
    });
    // CJK UTF-8 bytes are 3x char count, so byte-based estimateTokens must exceed Math.ceil(chars / 4)
    assert.ok(cjkResumeTurn.manifest.requests[0]!.inheritedSizes!.memory.estimatedTokens > Math.ceil(cjkMemory.length / 4));
  });

  it('replays only earlier CLI requests in the same actor session, respecting issue and export boundaries', async t => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    const issueA = ['I', '1'].join('');
    const issueB = ['I', '2'].join('');
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at)
      VALUES ('root', 'root', 'Root', 'idle', 10), ('child', 'worker', 'Child', 'idle', 10)`);
    const empty = { chars: 0, estimatedTokens: 0 };
    const sizes = { system: empty, memory: empty, handoff: empty, world: empty, embed: empty, history: empty };
    function seed(id: string, time: number, opts: { actor?: string; session?: string; issues?: string[] } = {}) {
      const first = id === 'first';
      const system = first ? '<leaf-system-context>rules</leaf-system-context>' : '';
      persistManifestRow(db, tracesDir, {
        messageId: id, actorId: opts.actor ?? 'root', turnId: 'turn-' + id, createdAt: time,
        externalSessionId: opts.session ?? 'same', issueIds: opts.issues ?? [issueA], sizes, mode: 'cli', requestCount: 1,
        manifest: { version: 1, requests: [{
          mode: 'cli', kind: first ? 'main' : 'resume', at: time, model: 'cli-test',
          systemPrompt: system || null, memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [], sizes,
          historyAndTools: { messages: [{ role: 'user', content: system + id }], options: { wireRequest: 'private-options' } },
          steps: [{ kind: 'thinking', text: 'think-' + id }, { kind: 'tool', input: { cmd: id }, output: 'tool-' + id }],
          response: 'reply-' + id,
        }] },
      });
    }
    seed('first', 1);
    seed('unrelated', 2, { session: 'different' });
    seed('another-actor', 3, { actor: 'child' });
    seed('sibling', 4, { issues: [issueB] });
    seed('mixed', 5, { issues: [issueA, issueB] });
    seed('previous', 6);
    seed('selected', 6);
    seed('later', 6);
    // Native shells can use different metadata keys for the very same session.
    db.raw.exec(`UPDATE messages_meta SET meta=json_set(json_remove(meta,'$.externalSessionId'),'$.agySessionId','same')
      WHERE id='first'`);
    const header = listTraceTurns(db.raw, { messageId: 'selected' })[0]!;
    const full = await readTraceTurn(db.raw, tracesDir, header);
    assert.deepEqual(full.sessionHistory?.map(row => row.messageId), ['first', 'sibling', 'mixed', 'previous']);
    assert.equal(full.previousMessageId, 'previous');
    assert.equal(full.manifest.requests[0]!.historyAndTools.messages.length, 1);
    assert.equal(full.manifest.requests[0]!.inheritedFrom?.messageId, 'first');
    assert.equal(full.sessionHistory![1]!.requests[0]!.steps[1]!.output, 'tool-sibling');
    assert.equal(full.sessionHistory!.at(-1)!.requests[0]!.response, 'reply-previous');
    assert.doesNotMatch(JSON.stringify(full.sessionHistory), /private-options/);
    const owner = await readTraceTurn(db.raw, tracesDir, header, { issueId: issueA });
    assert.deepEqual(owner.sessionHistory, full.sessionHistory);
    assert.equal(owner.sessionIncomplete, undefined);
    const scoped = await readTraceTurn(db.raw, tracesDir, header, { issueId: issueA, published: true });
    assert.deepEqual(scoped.sessionHistory?.map(row => row.messageId), ['first', 'previous']);
    assert.equal(scoped.sessionIncomplete, true);
    const offline = await readTraceTurn(db.raw, tracesDir, header, { history: new Set(['first', 'previous']) });
    assert.deepEqual(offline.sessionMessageIds, ['first', 'previous']);
    assert.equal(offline.sessionHistory, undefined);
    const refs = await readTraceTurn(db.raw, tracesDir, header, { history: 'refs' });
    assert.deepEqual(refs.sessionMessageIds, ['first', 'sibling', 'mixed', 'previous']);
    assert.equal(refs.sessionHistory, undefined, 'reference-only reads must not copy prior manifests');
    db.raw.exec(`UPDATE messages_meta SET meta=json_remove(meta,'$.externalSessionId') WHERE id='selected'`);
    const legacy = await readTraceTurn(db.raw, tracesDir, header);
    assert.equal(legacy.sessionHistory, undefined);
    assert.equal(legacy.sessionIncomplete, true);
  });

  it('aggregates 5-step API turn rows without duplicating requests or chars while preserving per-step drilldown', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)`);

    const stepChars = [12_000, 14_000, 16_000, 18_000, 20_135];
    let expectedTotalChars = 0;
    let expectedTotalTokens = 0;
    for (let i = 0; i < stepChars.length; i += 1) {
      const historyChars = stepChars[i]!;
      const tokens = Math.ceil(historyChars / 4);
      expectedTotalChars += historyChars;
      expectedTotalTokens += tokens;
      const sizes: ContextSizes = {
        system: { chars: 0, estimatedTokens: 0 },
        memory: { chars: 0, estimatedTokens: 0 },
        handoff: { chars: 0, estimatedTokens: 0 },
        world: { chars: 0, estimatedTokens: 0 },
        embed: { chars: 0, estimatedTokens: 0 },
        history: { chars: historyChars, estimatedTokens: tokens },
      };
      persistManifestRow(db, tracesDir, {
        messageId: `msg-step-${i + 1}`,
        actorId: 'root',
        turnId: 'turn-multi-1',
        createdAt: 1000 + i * 10,
        manifest: {
          version: 1,
          requests: [{
            mode: 'api', kind: 'main', model: 'api-test', at: 1000 + i * 10,
            systemPrompt: '', memories: { block: null, included: [], excluded: [] },
            compactHandoff: null, worldSnapshot: null, embeds: [],
            historyAndTools: { messages: [{ role: 'user', content: `step-${i + 1}` }] },
            steps: [], response: `resp-${i + 1}`, sizes,
          }],
        },
        sizes,
        mode: 'api',
        requestCount: 1,
        issueIds: i === 4 ? ['I999'] : [],
      });
    }

    const turns = listTraceTurns(db.raw, { turnId: 'turn-multi-1' });
    assert.equal(turns.length, 5);
    assert.deepEqual(turns.map(turn => turn.requestCount), [1, 1, 1, 1, 1]);
    assert.ok(turns[0]!.issueIds.includes('I999'));
    const ov = traceOverview(db.raw, turns, false);
    assert.equal(ov.turnCount, 1);
    assert.equal(ov.requestCount, 5);
    assert.equal(ov.totalChars, 80_135);
    assert.equal(ov.totalChars, expectedTotalChars);
    assert.equal(ov.estimatedTokens, expectedTotalTokens);
    const stepDetail = await readTraceTurn(db.raw, tracesDir, turns[0]!);
    assert.equal(stepDetail.manifest.requests.length, 1);
    assert.equal(stepDetail.manifest.requests[0]!.response, 'resp-5');
  });

  it('normalizes duplicate turn: prefixes when filtering trace turns by turnId', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 10)`);

    const sizes: ContextSizes = {
      system: { chars: 10, estimatedTokens: 3 },
      memory: { chars: 0, estimatedTokens: 0 },
      handoff: { chars: 0, estimatedTokens: 0 },
      world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 },
      history: { chars: 12, estimatedTokens: 3 },
    };
    const canonicalTurnId = 'turn:runner-2:1537133-7d85c549:s254:1798682402457';
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-prefixed-1',
      actorId: 'root',
      turnId: canonicalTurnId,
      createdAt: 2000,
      manifest: {
        version: 1,
        requests: [{
          mode: 'api', kind: 'main', model: 'api-test', at: 2000,
          systemPrompt: 'sys', memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [],
          historyAndTools: { messages: [{ role: 'user', content: 'hello' }] },
          steps: [], response: 'ok', sizes,
        }],
      },
      sizes,
      mode: 'api',
      requestCount: 1,
    });

    for (const candidate of [
      canonicalTurnId,
      `turn:${canonicalTurnId}`,
      `turn:turn:${canonicalTurnId}`,
    ]) {
      const matched = listTraceTurns(db.raw, { actorId: 'root', turnId: candidate });
      assert.equal(matched.length, 1, `expected match for ${candidate}`);
      assert.equal(matched[0]!.messageId, 'msg-prefixed-1');
      assert.equal(matched[0]!.turnId, canonicalTurnId);
    }
  });

  it('degrades a single >32 MiB referenced tool output blob to a bounded placeholder without failing readTraceTurn', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 10)`);

    const oversizedBytes = MAX_STEPS_DECOMPRESS_BYTES + 1024 * 1024; // 33 MiB
    const oversizedBuf = Buffer.alloc(oversizedBytes, 0x41); // highly compressible zstd payload
    const oversizedBlob = writeTraceBlobAtomic(tracesDir, oversizedBuf);
    const smallBlob = writeTraceBlobAtomic(tracesDir, Buffer.from('small-ok-tool-output', 'utf8'));

    const sizes: ContextSizes = {
      system: { chars: 12, estimatedTokens: 3 },
      memory: { chars: 0, estimatedTokens: 0 },
      handoff: { chars: 0, estimatedTokens: 0 },
      world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 },
      history: { chars: 32, estimatedTokens: 8 },
    };
    const manifest: TurnContextManifest = {
      version: 1,
      requests: [{
        mode: 'api',
        kind: 'main',
        model: 'api-test',
        at: 3000,
        systemPrompt: 'SYSTEM_INTACT',
        memories: { block: null, included: [], excluded: [] },
        compactHandoff: null,
        worldSnapshot: null,
        embeds: [],
        historyAndTools: { messages: [{ role: 'user', content: 'run giant command' }] },
        steps: [
          { kind: 'tool', toolName: 'bash', input: 'cat giant.log', output: `${TRACE_TEXT_REF}${oversizedBlob.sha256}` },
          { kind: 'tool', toolName: 'bash', input: 'echo ok', output: `${TRACE_TEXT_REF}${smallBlob.sha256}` },
        ],
        response: 'FINAL_RESPONSE_INTACT',
        sizes,
      }],
    };
    persistManifestRow(db, tracesDir, {
      messageId: 'msg-oversized-blob',
      actorId: 'root',
      turnId: 'turn-oversized-1',
      createdAt: 3000,
      manifest,
      sizes,
      mode: 'api',
      requestCount: 1,
    });
    const insRef = db.raw.prepare('INSERT INTO trace_context_refs (message_id, sha256) VALUES (?, ?)');
    insRef.run('msg-oversized-blob', oversizedBlob.sha256);
    insRef.run('msg-oversized-blob', smallBlob.sha256);

    const [header] = listTraceTurns(db.raw, { messageId: 'msg-oversized-blob', limit: 1 });
    assert.ok(header);
    const turn = await readTraceTurn(db.raw, tracesDir, header);
    assert.equal(turn.manifest.requests.length, 1);
    const req = turn.manifest.requests[0]!;
    assert.equal(req.systemPrompt, 'SYSTEM_INTACT');
    assert.equal(req.response, 'FINAL_RESPONSE_INTACT');
    const hugeOut = String(req.steps[0]?.output ?? '');
    assert.match(hugeOut, /^\[Trace blob omitted:/);
    assert.ok(hugeOut.includes(String(oversizedBytes)), `expected exact byte size ${oversizedBytes} in ${hugeOut}`);
    assert.ok(hugeOut.includes(oversizedBlob.sha256), `expected exact sha256 in ${hugeOut}`);
    assert.equal(req.steps[1]?.output, 'small-ok-tool-output');

    // Genuine corruption (sha256 mismatch on a non-oversized blob) must still fail with TraceUnavailableError
    const corruptPath = path.join(tracesDir, smallBlob.sha256.slice(0, 2), `${smallBlob.sha256}.zst`);
    const tampered = writeTraceBlobAtomic(tracesDir, Buffer.from('tampered-bytes', 'utf8'));
    fs.copyFileSync(path.join(tracesDir, tampered.sha256.slice(0, 2), `${tampered.sha256}.zst`), corruptPath);
    await assert.rejects(() => readTraceTurn(db.raw, tracesDir, header), TraceUnavailableError);
  });

  it('recovers prior CLI session turns and retained native JSONL when compactedInTurn leaves only usageOwnerSessionId', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)`);

    const empty = { chars: 0, estimatedTokens: 0 };
    const sizes: ContextSizes = { system: empty, memory: empty, handoff: empty, world: empty, embed: empty, history: empty };
    const systemPrompt = '<leaf-system-context>session rules</leaf-system-context>';
    const sid = 'sess-compacted-owner';

    persistManifestRow(db, tracesDir, {
      messageId: 'msg-compact-1',
      actorId: 'root',
      turnId: 'turn-compact-1',
      createdAt: 1000,
      sizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: sid,
      manifest: {
        version: 1,
        requests: [{
          mode: 'cli', kind: 'main', model: 'cli-test', at: 1000,
          systemPrompt,
          memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [], sizes,
          historyAndTools: { messages: [{ role: 'user', content: systemPrompt + '\nround-1 input' }] },
          steps: [{ kind: 'tool', toolName: 'bash', input: { cmd: 'echo r1' }, output: 'r1-out', status: 'done' }],
          response: 'round-1 reply',
        }],
      },
    });
    db.raw.exec(`UPDATE messages_meta SET meta=json_set(json_remove(meta,'$.externalSessionId'),'$.agySessionId','${sid}') WHERE id='msg-compact-1'`);

    persistManifestRow(db, tracesDir, {
      messageId: 'msg-compact-2',
      actorId: 'root',
      turnId: 'turn-compact-2',
      createdAt: 2000,
      sizes,
      mode: 'cli',
      requestCount: 1,
      externalSessionId: sid,
      manifest: {
        version: 1,
        requests: [{
          mode: 'cli', kind: 'resume', model: 'cli-test', at: 2000,
          systemPrompt: null,
          memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [], sizes,
          historyAndTools: { messages: [{ role: 'user', content: 'round-2 input' }] },
          steps: [{ kind: 'tool', toolName: 'bash', input: { cmd: 'echo r2' }, output: 'r2-out', status: 'done' }],
          response: 'round-2 reply',
        }],
      },
    });

    persistManifestRow(db, tracesDir, {
      messageId: 'msg-compact-3',
      actorId: 'root',
      turnId: 'turn-compact-3',
      createdAt: 3000,
      sizes,
      mode: 'cli',
      requestCount: 1,
      manifest: {
        version: 1,
        requests: [{
          mode: 'cli', kind: 'resume', model: 'cli-test', at: 3000,
          systemPrompt: null,
          memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [], sizes,
          historyAndTools: { messages: [{ role: 'user', content: 'round-3 compacting input' }] },
          steps: [{ kind: 'tool', toolName: 'bash', input: { cmd: 'ctx compact' }, output: 'compacted', status: 'done' }],
          response: 'round-3 reply',
        }],
      },
    });
    // Simulate compactedInTurn clearing agySessionId/externalSessionId/conversationId while retaining usageOwnerSessionId.
    db.raw.prepare(`UPDATE messages_meta SET meta=json_set(
      json_remove(meta,'$.agySessionId','$.externalSessionId','$.conversationId'),
      '$.compactedInTurn', json('true'),
      '$.usageOwnerSessionId', ?,
      '$.continuationKey', 'agy'
    ) WHERE id='msg-compact-3'`).run(sid);

    const retainedSnapshot = {
      source: 'agy-full' as const,
      sessionId: sid,
      start: 0,
      end: 128,
      cutoff: 3000,
      tailHash: 'abc123',
      records: [
        { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'native system header' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'round-1 input' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'round-1 reply' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'round-2 input' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'round-2 reply' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'round-3 compacting input' },
      ],
    };
    const seenReaders: Array<{ sessionId: string; provider: string; cutoff?: number; prompt: string }> = [];
    const nativeReader = (info: { sessionId: string; provider: string }) => {
      return async (sessionId: string, prompt: string, _cursor?: unknown, opts?: { cutoff?: number }) => {
        seenReaders.push({ sessionId, provider: info.provider, cutoff: opts?.cutoff, prompt });
        return retainedSnapshot;
      };
    };

    const header = listTraceTurns(db.raw, { messageId: 'msg-compact-3' })[0]!;
    assert.ok(header);
    const recovered = await readTraceTurn(db.raw, tracesDir, header, { nativeReader });
    assert.deepEqual(recovered.sessionHistory?.map(r => r.messageId), ['msg-compact-1', 'msg-compact-2']);
    assert.equal(recovered.sessionIncomplete, undefined);
    assert.equal(recovered.manifest.requests[0]!.inheritedFrom?.messageId, 'msg-compact-1');
    assert.equal(recovered.manifest.requests[0]!.inheritedSystemPrompt, systemPrompt);
    assert.deepEqual(recovered.manifest.requests[0]!.harness, retainedSnapshot);
    assert.deepEqual(seenReaders, [{
      sessionId: sid,
      provider: 'agy',
      cutoff: 3000,
      prompt: 'round-3 compacting input',
    }]);

    // Empty-string agySessionId/externalSessionId must also fall through to usageOwnerSessionId.
    db.raw.prepare(`UPDATE messages_meta SET meta=json_set(meta, '$.agySessionId', '', '$.externalSessionId', '  ') WHERE id='msg-compact-3'`).run();
    seenReaders.length = 0;
    const recoveredEmptyKeys = await readTraceTurn(db.raw, tracesDir, header, { nativeReader });
    assert.deepEqual(recoveredEmptyKeys.sessionHistory?.map(r => r.messageId), ['msg-compact-1', 'msg-compact-2']);
    assert.deepEqual(recoveredEmptyKeys.manifest.requests[0]!.harness, retainedSnapshot);
    assert.equal(seenReaders.length, 1);

    // Published reads must never attach retained native harness records.
    const published = await readTraceTurn(db.raw, tracesDir, header, { nativeReader, published: true });
    assert.equal(published.manifest.requests[0]!.harness, undefined);
  });

  it('falls back across missing issue bindings and reconstructs historical assistant rows', async (t) => {
    const { db, tracesDir, cleanup } = makeTestTraceDb();
    t.after(cleanup);
    const sizes: ContextSizes = {
      system: { chars: 0, estimatedTokens: 0 }, memory: { chars: 0, estimatedTokens: 0 },
      handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
      embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 5, estimatedTokens: 2 },
    };
    const manifest: TurnContextManifest = {
      version: 1,
      requests: [{ mode: 'api', kind: 'main', model: 'test', at: 1000, systemPrompt: null,
        memories: { block: null, included: [], excluded: [] }, compactHandoff: null, worldSnapshot: null, embeds: [],
        historyAndTools: { messages: [{ role: 'user', content: 'work' }] }, steps: [], response: 'new reply', sizes }],
    };
    persistManifestRow(db, tracesDir, {
      messageId: 'new-turn', actorId: 'worker-old', turnId: 'new-turn', createdAt: 1000,
      manifest, sizes, mode: 'api', requestCount: 1, issueIds: [],
    });
    const report = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('root', 'worker-old', 'issue_say', ?, 1001, 1001) RETURNING seq`).get(
      JSON.stringify({ text: 'new reply', turnId: 'new-turn', issueId: 'I100' }),
    ) as { seq: number };
    // Explicit issue deep links must survive a missing contextSummary.issueIds entry.
    assert.equal(resolveTraceMessageId(db.raw, `inbox:${report.seq}`, 'worker-old', 'I100'), 'new-turn');

    const oldMeta = {
      model: 'old-model', text: 'historical reply',
      steps: [{ kind: 'tool', toolName: 'run_command', input: 'echo ok', output: 'ok', exitCode: 0, status: 'completed', ts: 2000, endTs: 2001 }],
    };
    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES ('old-turn', 'worker-old', 'old-turn', 'assistant', 'assistant', 'historical reply', 2000, ?)`).run(JSON.stringify(oldMeta));
    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES ('old-input', 'worker-old', 'old-turn', 'user', 'user', 'historical input', 1999, ?)`).run(JSON.stringify({ text: 'historical input' }));
    db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, issue_id, updated_at)
      VALUES ('worker-old', 'worker', '历史助手', 'root', 'exited', 'legacy-model', 'I100', 2000)`).run();
    const historicalHeader = listTraceTurns(db.raw, { messageId: 'old-turn' })[0]!;
    assert.equal(historicalHeader.contextManifestCasSha256, '');
    assert.equal(historicalHeader.actorName, '历史助手');
    assert.equal(historicalHeader.parentId, 'root');
    assert.equal(historicalHeader.model, 'old-model');
    assert.equal(historicalHeader.mode, 'api');
    assert.deepEqual(historicalHeader.requestKinds, ['api']);
    assert.equal(historicalHeader.requestCount, 1);

    // Manifest-backed rows lacking contextSummary must still derive fallback requestKinds from mode, not messages_meta.kind.
    const bareManifest = writeTraceBlobAtomic(tracesDir, Buffer.from(JSON.stringify(manifest), 'utf8'));
    db.raw.prepare(`INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
      `context:${bareManifest.sha256}`, bareManifest.sha256, bareManifest.bytes, bareManifest.compressedBytes, bareManifest.codec, 1500,
    );
    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES ('bare-api-turn', 'worker-bare', 'bare-api-turn', 'assistant', 'assistant', 'bare api reply', 1500, ?)`).run(
      JSON.stringify({ contextManifestCasSha256: bareManifest.sha256, runtimeMode: 'api' }),
    );
    db.raw.prepare(`INSERT INTO trace_context_refs (message_id, sha256) VALUES ('bare-api-turn', ?)`).run(bareManifest.sha256);
    const bareApiHeader = listTraceTurns(db.raw, { messageId: 'bare-api-turn' })[0]!;
    assert.equal(bareApiHeader.mode, 'api');
    assert.deepEqual(bareApiHeader.requestKinds, ['api']);

    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES ('bare-cli-turn', 'worker-bare', 'bare-cli-turn', 'assistant', 'assistant', 'bare cli reply', 1501, ?)`).run(
      JSON.stringify({ contextManifestCasSha256: bareManifest.sha256, agySessionId: '', usageOwnerSessionId: 'cli-sess-1' }),
    );
    db.raw.prepare(`INSERT INTO trace_context_refs (message_id, sha256) VALUES ('bare-cli-turn', ?)`).run(bareManifest.sha256);
    const bareCliHeader = listTraceTurns(db.raw, { messageId: 'bare-cli-turn' })[0]!;
    assert.equal(bareCliHeader.mode, 'cli');
    assert.deepEqual(bareCliHeader.requestKinds, ['cli']);
    const historical = await readTraceTurn(db.raw, tracesDir, historicalHeader);
    assert.equal(historical.manifest.requests[0]!.response, 'historical reply');
    assert.equal(historical.manifest.requests[0]!.historyAndTools.messages[0]!.content, 'historical input');
    assert.equal(historical.manifest.requests[0]!.steps[0]!.toolName, 'run_command');

    const inputBlob = writeTraceBlobAtomic(tracesDir, Buffer.from('完整派工 Brief，不是摘要', 'utf8'));
    const outputBlob = writeTraceBlobAtomic(tracesDir, Buffer.from('完整历史回复，不是截断摘要', 'utf8'));
    for (const blob of [inputBlob, outputBlob]) db.raw.prepare(`INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
      blob.sha256, blob.sha256, blob.bytes, blob.compressedBytes, blob.codec, 2000,
    );
    db.raw.prepare(`UPDATE messages_meta SET summary = '截断摘要', trace_id = ?, meta = ? WHERE id = 'old-turn'`).run(
      outputBlob.sha256, JSON.stringify({ model: 'cas-model', steps: [{ kind: 'tool', toolName: 'tool', callId: 'call-1' }] }),
    );
    db.raw.prepare(`UPDATE messages_meta SET turn_id = NULL, summary = '输入摘要', trace_id = ?, meta = '{}' WHERE id = 'old-input'`).run(inputBlob.sha256);
    const casHeader = listTraceTurns(db.raw, { messageId: 'old-turn' })[0]!;
    const casTurn = await readTraceTurn(db.raw, tracesDir, casHeader, { issueId: 'I100' });
    assert.equal(casTurn.manifest.requests[0]!.historyAndTools.messages[0]!.content, '完整派工 Brief，不是摘要');
    assert.equal(casTurn.manifest.requests[0]!.response, '完整历史回复，不是截断摘要');
    assert.equal(casTurn.manifest.requests[0]!.steps[0]!.callId, 'call-1');

    const oldDelivery = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('root', 'worker-old', 'report', ?, 2001, 2001) RETURNING seq`).get(
      JSON.stringify({ text: '历史外发汇报', issueId: 'I100' }),
    ) as { seq: number };
    const delivered = await readTraceTurn(db.raw, tracesDir, casHeader, { issueId: 'I100' });
    assert.equal(delivered.deliveries?.find((item) => item.seq === oldDelivery.seq)?.text, '历史外发汇报');

    const first = listTraceTurns(db.raw, { actorId: 'worker-old', limit: 1 });
    assert.equal(first.length, 1);
    const page = listTraceTurnsPage(db.raw, { actorId: 'worker-old', limit: 1, cursor: `${first[0]!.createdAt}:${(db.raw.prepare('SELECT rowid FROM messages_meta WHERE id=?').get(first[0]!.messageId) as { rowid: number }).rowid}` });
    assert.equal(page.turns.length, 1);
    assert.notEqual(page.turns[0]!.messageId, first[0]!.messageId);
  });
});
