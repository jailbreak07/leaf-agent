import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { queryActorContextWatermark } from '../../store/src/index.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import type { ModelMessage, ModelProvider } from '../src/pi-core/provider.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import type { RunnerToolExecutor } from '../src/runner-loop.ts';

describe('pi-core tool-driven ctx compact post-compact watermark & view_entries cleanliness', () => {
  it('Step 1 tool-driven ctx compact leaves only the compact handoff active in view_entries and reports fresh post-compact watermark (null)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pi-cmp-step1-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'pi-cmp-step1', kind: 'root', name: 'PiStep1', status: 'idle', model: 'mock/v1' },
      });
      await kClient.request({
        op: 'note.create',
        note: { actorId: 'pi-cmp-step1', id: 'pre-note-1', content: 'Pre-compact working log' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'pi-cmp-step1',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Compact context in step 1 and conclude.' },
        },
      });

      const provider: ModelProvider = {
        kind: 'mock',
        generate: async () => ({
          text: 'Running ctx compact in step 1.',
          toolCalls: [{ callId: 'tc-s1-cmp', tool: 'bash', args: { command: 'ctx compact -m "handoff"' } }],
          usage: { inputTokens: 182_400, outputTokens: 210, costCents: 4 },
          stopReason: 'tool_calls',
        }),
      };

      const s1Env: Record<string, string | undefined> = {};
      const toolExecutor = {
        runtime: { env: s1Env },
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:s1:${tc.callId}`);
          const cmp = await kClient.request<{ compactNoteId: string }>({
            op: 'compact.commit',
            compact: {
              actorId: 'pi-cmp-step1',
              turnId: s1Env.LEAF_TURN_ID,
              leaseEpoch: Number(s1Env.LEAF_LEASE_EPOCH),
              notes: [{ id: 'cmp-step1-1', content: '## Goal\nStep 1 clean handoff', sources: ['pre-note-1'] }],
            },
          });
          const record = finishToolCall(batch, tc.callId, {
            text: `compacted:${cmp.compactNoteId}`,
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: true };
        },
      } satisfies RunnerToolExecutor;

      const summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'pi-cmp-step1',
        sessionId: 'sess-step1',
        runtimeMode: 'api',
        provider,
        toolExecutor,
      });
      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 1);

      const activeViews = (
        kdb.raw
          .prepare(
            `SELECT entry_id, entry_kind FROM view_entries
             WHERE actor_id = 'pi-cmp-step1' AND active = 1
             ORDER BY position ASC`,
          )
          .all() as Array<{ entry_id: string; entry_kind: string }>
      ).map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind }));
      assert.deepEqual(activeViews, [{ entry_id: 'cmp-step1-1', entry_kind: 'compact' }]);

      const a1Row = kdb.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-step1:a1'`)
        .get() as { meta: string } | undefined;
      assert.ok(a1Row, 'Step 1 assistant audit record must remain in messages_meta');
      const a1Meta = JSON.parse(a1Row.meta) as Record<string, unknown>;
      assert.equal(a1Meta.compactedInTurn, true);
      assert.equal(a1Meta.compactBoundaryId, 'cmp-step1-1');
      assert.equal(a1Meta.frozenHead, undefined, 'pre-compact frozenHead must be cleared on compacted step');

      const wm = queryActorContextWatermark(kdb.raw, 'pi-cmp-step1');
      assert.equal(wm.compactCount, 1);
      assert.equal(wm.activeEntries, 1);
      assert.equal(wm.contextWindowTokens, null);
      assert.equal(wm.isFreshPostCompactSession, true);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Step 2 tool-driven ctx compact (after pendingInboxPersist was already flushed on Step 1) detects compact, keeps view_entries clean, and reports fresh post-compact watermark (null)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pi-cmp-step2-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'pi-cmp-step2', kind: 'root', name: 'PiStep2', status: 'idle', model: 'mock/v1' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'pi-cmp-step2',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Inspect files in step 1, then compact in step 2.' },
        },
      });

      let stepCount = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        generate: async () => {
          stepCount += 1;
          if (stepCount === 1) {
            return {
              text: 'Step 1 grep.',
              toolCalls: [{ callId: 'tc-s1-rg', tool: 'bash', args: { command: 'rg foo' } }],
              usage: { inputTokens: 185_000, outputTokens: 140, costCents: 3 },
              stopReason: 'tool_calls',
            };
          }
          return {
            text: 'Step 2 compact and finish.',
            toolCalls: [{ callId: 'tc-s2-cmp', tool: 'bash', args: { command: 'ctx compact -m "step2"' } }],
            usage: { inputTokens: 189_200, outputTokens: 190, costCents: 4 },
            stopReason: 'tool_calls',
          };
        },
      };

      const s2Env: Record<string, string | undefined> = {};
      const toolExecutor = {
        runtime: { env: s2Env },
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:s2:${tc.callId}`);
          if (tc.callId === 'tc-s1-rg') {
            const record = finishToolCall(batch, tc.callId, {
              text: 'rg output line 1',
              isError: false,
              exitCode: 0,
            });
            return { record, outboundInbox: [], endTurn: false };
          }
          const cmp = await kClient.request<{ compactNoteId: string }>({
            op: 'compact.commit',
            compact: {
              actorId: 'pi-cmp-step2',
              turnId: s2Env.LEAF_TURN_ID,
              leaseEpoch: Number(s2Env.LEAF_LEASE_EPOCH),
              notes: [{ id: 'cmp-step2-1', content: '## Goal\nStep 2 handoff summary', sources: ['msg:sess-step2:a1'] }],
            },
          });
          const record = finishToolCall(batch, tc.callId, {
            text: `compacted:${cmp.compactNoteId}`,
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: true };
        },
      } satisfies RunnerToolExecutor;

      const summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'pi-cmp-step2',
        sessionId: 'sess-step2',
        runtimeMode: 'api',
        provider,
        toolExecutor,
      });
      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 2);

      const activeViews = (
        kdb.raw
          .prepare(
            `SELECT entry_id, entry_kind FROM view_entries
             WHERE actor_id = 'pi-cmp-step2' AND active = 1
             ORDER BY position ASC`,
          )
          .all() as Array<{ entry_id: string; entry_kind: string }>
      ).map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind }));
      assert.deepEqual(activeViews, [{ entry_id: 'cmp-step2-1', entry_kind: 'compact' }]);

      const a2Row = kdb.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-step2:a2'`)
        .get() as { meta: string } | undefined;
      assert.ok(a2Row);
      const a2Meta = JSON.parse(a2Row.meta) as Record<string, unknown>;
      assert.equal(a2Meta.compactedInTurn, true);
      assert.equal(a2Meta.compactBoundaryId, 'cmp-step2-1');
      assert.equal(a2Meta.frozenHead, undefined);

      const wm = queryActorContextWatermark(kdb.raw, 'pi-cmp-step2');
      assert.equal(wm.compactCount, 1);
      assert.equal(wm.activeEntries, 1);
      assert.equal(wm.contextWindowTokens, null);
      assert.equal(wm.isFreshPostCompactSession, true);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-hydrates modelMessages and rotates frozenHead when continuing from Step 2 ctx compact into Step 3 (!isFinalStep)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pi-cmp-cont-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'pi-cmp-cont', kind: 'root', name: 'PiCont', status: 'idle', model: 'mock/v1' },
      });
      // Give the post-compact baseline a stable, nonempty world even on a fresh host.
      await kClient.request({ op: 'actor.upsert', actor: {
        id: 'child', kind: 'worker', parentId: 'pi-cmp-cont', name: 'Child', status: 'running',
      } });
      const bloatedHistory = `BLOATED_PRE_COMPACT_PAYLOAD_${'x'.repeat(24_000)}`;
      await kClient.request({
        op: 'note.create',
        note: { actorId: 'pi-cmp-cont', id: 'bloated-note-1', content: bloatedHistory },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'pi-cmp-cont',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Grep in step 1, compact in step 2, and reply in step 3.' },
        },
      });

      const seenRequests: Array<{ sessionId: string; messages: ModelMessage[] }> = [];
      let wmAfterStep2BeforeStep3Finish: ReturnType<typeof queryActorContextWatermark> | null = null;
      const readCaptured = () => wmAfterStep2BeforeStep3Finish;

      const provider: ModelProvider = {
        kind: 'mock',
        generate: async (req) => {
          seenRequests.push({ sessionId: req.sessionId ?? '', messages: [...req.messages] });
          if (seenRequests.length === 1) {
            return {
              text: 'Step 1 grep.',
              toolCalls: [{ callId: 'tc-c1', tool: 'bash', args: { command: 'rg target' } }],
              usage: { inputTokens: 185_000, outputTokens: 100, costCents: 3 },
              stopReason: 'tool_calls',
            };
          }
          if (seenRequests.length === 2) {
            return {
              text: 'Step 2 compact without ending turn.',
              toolCalls: [{ callId: 'tc-c2', tool: 'bash', args: { command: 'ctx compact -m "handoff"' } }],
              usage: { inputTokens: 188_000, outputTokens: 120, costCents: 3 },
              stopReason: 'tool_calls',
            };
          }
          // Right at the start of Step 3 (after Step 2 committed, before Step 3 commits):
          wmAfterStep2BeforeStep3Finish = queryActorContextWatermark(kdb.raw, 'pi-cmp-cont');
          return {
            text: 'Step 3 post-compact final reply.',
            toolCalls: [],
            usage: { inputTokens: 2_350, outputTokens: 80, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      let activeLease: { turnId: string; leaseEpoch?: number } | null = null;
      const toolExecutor: RunnerToolExecutor & {
        setExecutionLease?: (lease: { turnId: string; leaseEpoch?: number } | null) => void;
      } = {
        setExecutionLease: (lease) => { activeLease = lease; },
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:cont:${tc.callId}`);
          if (tc.callId === 'tc-c1') {
            const record = finishToolCall(batch, tc.callId, { text: 'found 12 matches', isError: false, exitCode: 0 });
            return { record, outboundInbox: [], endTurn: false };
          }
          await kClient.request({
            op: 'compact.commit',
            compact: {
              actorId: 'pi-cmp-cont',
              ...(activeLease?.turnId ? { turnId: activeLease.turnId } : {}),
              ...(activeLease?.leaseEpoch !== undefined ? { leaseEpoch: activeLease.leaseEpoch } : {}),
              notes: [{ id: 'cmp-cont-1', content: '## Goal\nPost-compact clean state', sources: ['bloated-note-1'] }],
            },
          });
          const record = finishToolCall(batch, tc.callId, { text: 'compacted:cmp-cont-1', isError: false, exitCode: 0 });
          return { record, outboundInbox: [], endTurn: false };
        },
      };

      const summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'pi-cmp-cont',
        sessionId: 'sess-cont',
        runtimeMode: 'api',
        provider,
        toolExecutor,
      });
      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 3);
      assert.equal(seenRequests.length, 3);

      // Immediately after Step 2 committed (before Step 3 committed), watermark was fresh (null) with 1 active entry
      const watermark = readCaptured();
      assert.ok(watermark);
      assert.equal(watermark.contextWindowTokens, null);
      assert.equal(watermark.isFreshPostCompactSession, true);
      assert.equal(watermark.activeEntries, 1);

      // Step 3 rotated sessionId and re-hydrated modelMessages from post-compact view_entries (NO bloated 24KB payload!)
      assert.notEqual(seenRequests[2]!.sessionId, seenRequests[1]!.sessionId);
      assert.equal(seenRequests[2]!.messages.length, 2);
      assert.match(seenRequests[2]!.messages[1]!.content, /^<world>/);
      assert.equal(seenRequests[2]!.messages[0]!.role, 'user');
      assert.match(
        seenRequests[2]!.messages[0]!.content,
        /^<recovery-notice reason="compact_handoff" boundary="cmp-cont-1" ts="\d{2}-\d{2} \d{2}:\d{2}Z" \/>\n<compact-handoff>\n## Goal\nPost-compact clean state\n<\/compact-handoff>$/,
      );
      assert.equal(
        seenRequests[2]!.messages.some((m) => m.content.includes('BLOATED_PRE_COMPACT_PAYLOAD_')),
        false,
      );

      // After Step 3 settles, active view_entries has ONLY the compact handoff + Step 3 assistant reply,
      // and watermark reflects Step 3's fresh 2,350 contextTokens (not 188,000!)
      const activeViews = (
        kdb.raw
          .prepare(
            `SELECT entry_id, entry_kind FROM view_entries
             WHERE actor_id = 'pi-cmp-cont' AND active = 1
             ORDER BY position ASC`,
          )
          .all() as Array<{ entry_id: string; entry_kind: string }>
      ).map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind }));
      assert.deepEqual(activeViews, [
        { entry_id: 'cmp-cont-1', entry_kind: 'compact' },
        { entry_id: 'msg:sess-cont:a3', entry_kind: 'assistant' },
      ]);

      const finalWm = queryActorContextWatermark(kdb.raw, 'pi-cmp-cont');
      assert.equal(finalWm.contextWindowTokens, 2_350);
      assert.equal(finalWm.isFreshPostCompactSession, false);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
