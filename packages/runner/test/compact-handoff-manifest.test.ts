import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runCtxCli } from '../../cli/src/ctx/index.ts';
import { assembleCompactHandoff } from '../src/compact-handoff.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { type AgyCliProcessExecutor } from '../src/index.ts';
import type { ModelProvider } from '../src/pi-core/provider.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import type { RunnerToolExecutor } from '../src/runner-loop.ts';

describe('compact-handoff multi-block assembly & multi-round manifest preservation', () => {
  it('assembles multi-round kept blocks + compact note in chronological order, expands embeds, and preserves original IDs without photocopy drift', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-handoff-manifest-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-h1', kind: 'root', name: 'HandoffProj', status: 'idle', model: 'gemini-4-neon' },
      });

      // Seed an embed target note (will be deactivated, but still readable from CAS via ![[embed-ref]])
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'proj-h1',
          id: 'embed-ref',
          content: 'Line 1: exact schema spec\nLine 2: keepIds must be non-empty strings\nLine 3: trailing detail',
        },
      });
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'proj-h1',
          id: 'entry-A',
          content: 'Owner constraint A: never rewrite original requirement IDs.',
        },
      });
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'proj-h1',
          id: 'log-1',
          content: 'Verbose compile output from round 1 that should be folded away.',
        },
      });
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'proj-h1',
          id: 'entry-B',
          content: 'Decision B references spec:\n![[embed-ref#L1-L2]]',
        },
      });

      // Round 1 compact: keep A & B, fold embed-ref & log-1 into cmp-1 (which also embeds embed-ref)
      const r1 = await client.request<{ compactCount: number; compactNoteId: string; keptIds: string[] }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-h1',
          keepIds: ['entry-A', 'entry-B'],
          notes: [{ id: 'cmp-1', content: 'Round 1 summary folded log-1. Full ref:\n![[embed-ref]]', sources: ['log-1', 'embed-ref'] }],
        },
      });
      assert.equal(r1.compactCount, 1);
      assert.deepEqual(r1.keptIds, ['entry-A', 'entry-B']);

      const ro1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const handoff1 = assembleCompactHandoff(ro1, 'proj-h1', 'cmp-1');
        assert.ok(handoff1, 'Round 1 handoff must not be null');
        const idxA = handoff1.indexOf('<entry id="entry-A" kind="note">');
        const idxB = handoff1.indexOf('<entry id="entry-B" kind="note">');
        const idxCmp1 = handoff1.indexOf('<entry id="cmp-1" kind="compact">');
        assert.ok(idxA >= 0 && idxB > idxA && idxCmp1 > idxB, 'blocks must appear in exact active-view chronological order');
        assert.ok(handoff1.includes('Owner constraint A: never rewrite original requirement IDs.'));
        assert.ok(handoff1.includes('Line 1: exact schema spec\nLine 2: keepIds must be non-empty strings'), 'line-range embed in kept block must expand');
        assert.ok(handoff1.includes('Line 3: trailing detail'), 'full embed in compact note must expand');
        assert.ok(!handoff1.includes('Verbose compile output from round 1'), 'unkept log-1 must not appear verbatim');
      } finally {
        ro1.close();
      }

      // Add entry-C and log-2, then Round 2 compact keeping A, B & C
      await client.request({
        op: 'note.create',
        note: { actorId: 'proj-h1', id: 'entry-C', content: 'Status C: Slice 1B kernel tests green.' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'proj-h1', id: 'log-2', content: 'Verbose round 2 trace noise.' },
      });

      const r2 = await client.request<{ compactCount: number; compactNoteId: string; keptIds: string[] }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-h1',
          keepIds: ['entry-A', 'entry-B', 'entry-C'],
          notes: [{ id: 'cmp-2', content: 'Round 2 local summary of log-2.', sources: ['cmp-1', 'log-2'] }],
        },
      });
      assert.equal(r2.compactCount, 2);
      assert.deepEqual(r2.keptIds, ['entry-A', 'entry-B', 'entry-C']);

      // Add a post-compact turn entry AFTER cmp-2 (must NOT leak into <compact-handoff>)
      await client.request({
        op: 'note.create',
        note: { actorId: 'proj-h1', id: 'post-compact-turn', content: 'Post-compact message after boundary' },
      });

      const ro2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const handoff2 = assembleCompactHandoff(ro2, 'proj-h1', 'cmp-2');
        assert.ok(handoff2, 'Round 2 handoff must not be null');
        const idxA = handoff2.indexOf('<entry id="entry-A" kind="note">');
        const idxB = handoff2.indexOf('<entry id="entry-B" kind="note">');
        const idxC = handoff2.indexOf('<entry id="entry-C" kind="note">');
        const idxCmp2 = handoff2.indexOf('<entry id="cmp-2" kind="compact">');
        assert.ok(idxA >= 0 && idxB > idxA && idxC > idxB && idxCmp2 > idxC, 'A, B, C, cmp-2 must be ordered chronologically');
        assert.ok(handoff2.includes('Owner constraint A: never rewrite original requirement IDs.'), 'entry-A preserved verbatim across 2 rounds');
        assert.ok(handoff2.includes('Status C: Slice 1B kernel tests green.'));
        assert.ok(handoff2.includes('Round 2 local summary of log-2.'));
        assert.ok(!handoff2.includes('cmp-1'), 'superseded cmp-1 must not be included');
        assert.ok(!handoff2.includes('Verbose round 2 trace noise'), 'unkept log-2 must not appear');
        assert.ok(!handoff2.includes('Post-compact message after boundary'), 'post-compact entries must stop at boundary');
      } finally {
        ro2.close();
      }
    } finally {
      await client.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to legacy compactHandoff when messages_meta has a compact row without active view_entries', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-handoff-legacy-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('legacy-actor', 'worker', 'Legacy', 'idle', ?)`)
        .run(now);
      // Insert compact row into messages_meta ONLY (zero rows in view_entries)
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('cmp-legacy-1', 'legacy-actor', NULL, 'system', 'compact', 'Short summary', NULL, 20, 0, ?, ?)`,
        )
        .run(now, JSON.stringify({ content: 'Full legacy compact handoff body from meta.content', compact: true }));

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Explicit fallbackHandoff wins when view_entries is empty
        const withFallback = assembleCompactHandoff(ro, 'legacy-actor', 'cmp-legacy-1', {
          fallbackHandoff: 'Explicit priorNative legacy handoff',
        });
        assert.equal(withFallback, 'Explicit priorNative legacy handoff');

        // Even without explicit fallbackHandoff, loads full meta.content from messages_meta
        const fromMeta = assembleCompactHandoff(ro, 'legacy-actor', 'cmp-legacy-1');
        assert.equal(fromMeta, 'Full legacy compact handoff body from meta.content');

        // Pre-compact genesis returns null
        assert.equal(assembleCompactHandoff(ro, 'legacy-actor', 'genesis'), null);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires multi-block <compact-handoff> into agy-cli fresh post-compact turns and runtime-switch recovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-handoff-agy-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const prevSeed = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
      { id: 'slotA', seedHomeDir: tmpDir },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
    });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-agy-m', kind: 'root', name: 'AgyManifest', status: 'idle', model: 'gemini-4-neon' },
      });

      await kClient.request({
        op: 'note.create',
        note: { actorId: 'proj-agy-m', id: 'spec-1', content: 'Keep this exact original specification intact.' },
      });
      await kClient.request({
        op: 'note.create',
        note: { actorId: 'proj-agy-m', id: 'noise-1', content: 'Temporary noisy log to fold.' },
      });
      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-agy-m',
          keepIds: ['spec-1'],
          notes: [{ id: 'cmp-agy-1', content: 'Folded noise-1 cleanly.', sources: ['noise-1'] }],
        },
      });

      const seenPrompts: string[] = [];
      let callNum = 0;
      const fakeExec: AgyCliProcessExecutor = async (req) => {
        callNum += 1;
        const parsedStdin = req.stdin
          ? (JSON.parse(req.stdin.trim()) as { content?: string; message?: { content?: string } })
          : {};
        const prompt = parsedStdin.message?.content ?? parsedStdin.content ?? '';
        seenPrompts.push(prompt);
        req.onEvent({ type: 'session', sessionId: `agy-sess-${callNum}` });
        // Simulate formal `ctx post --to user` delivery so legitimate root turns do not trigger zeroDeliveryGuard folding
        await kClient.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'proj-agy-m',
            kind: 'message',
            payload: { text: `Delivered reply #${callNum}` },
          },
        });
        req.onEvent({ type: 'result', text: `Reply #${callNum} acknowledged`, sessionId: `agy-sess-${callNum}` });
        return { exitCode: 0, stderr: '', durationMs: 5 };
      };

      // Turn 1 (fresh post-compact turn): must inject multi-block <compact-handoff> with uniform <entry id="..." kind="...">
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-agy-m', senderId: 'user', kind: 'input', payload: { text: 'Proceed after compact' } },
      });
      const t1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-agy-m', sessionId: 'mh-1', settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(t1.status, 'completed');
      const p1 = seenPrompts[0] ?? '';
      assert.ok(p1.includes('<compact-handoff>'));
      assert.ok(p1.includes('<entry id="spec-1" kind="note">\nKeep this exact original specification intact.\n</entry>'));
      assert.ok(p1.includes('<entry id="cmp-agy-1" kind="compact">\nFolded noise-1 cleanly.\n</entry>'));
      assert.ok(!p1.includes('Temporary noisy log to fold.'));

      // Turn 2 (runtime switch): switch host runtime slotA -> slotB -> must STILL restore multi-block <compact-handoff> + post-compact history
      process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
        { id: 'slotB', seedHomeDir: tmpDir },
      ]);

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-agy-m', senderId: 'user', kind: 'input', payload: { text: 'Follow up after runtime switch' } },
      });
      const t2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-agy-m', sessionId: 'mh-2', settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(t2.status, 'completed');

      const p2 = seenPrompts[1] ?? '';
      assert.ok(p2.includes('<compact-handoff>'));
      assert.ok(p2.includes('<entry id="spec-1" kind="note">\nKeep this exact original specification intact.\n</entry>'));
      assert.ok(p2.includes('<entry id="cmp-agy-1" kind="compact">\nFolded noise-1 cleanly.\n</entry>'));
      assert.ok(p2.includes('<session-continuity-recovery>'));
      assert.ok(p2.includes('Reply #1 acknowledged'), 'post-compact turn history must be restored in continuity recovery');
    } finally {
      if (prevAccounts === undefined) delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
      else process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      if (prevSeed !== undefined) process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeed;
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits plain single-note compact body directly (no <entry> wrapper), shares embed dedup + 32k budget across blocks, and supports cross-kind keepIds in both agy-cli & pi-core', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-handoff-dedup-xkind-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-xk', kind: 'root', name: 'CrossKind', status: 'idle', model: 'gemini-4-neon' },
      });

      // 1. Plain single-note compact (no kept entries) emits compact body directly without <entry> double-wrap
      await kClient.request({ op: 'note.create', note: { actorId: 'proj-xk', id: 'drop-plain', content: 'Drop me' } });
      await kClient.request({
        op: 'compact.commit',
        compact: { actorId: 'proj-xk', notes: [{ id: 'cmp-plain', content: 'Plain compact summary body', sources: ['drop-plain'] }] },
      });
      const roPlain = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(assembleCompactHandoff(roPlain, 'proj-xk', 'cmp-plain'), 'Plain compact summary body');
      } finally {
        roPlain.close();
      }

      // 2. Cross-kind keepIds (user inbox + assistant reply + note7) + shared embed dedup + 32k budget
      const hugeChunk = Array.from({ length: 1200 }, (_, i) => `chunk-line-${i + 1}: ${'A'.repeat(90)}`).join('\n');
      await kClient.request({ op: 'note.create', note: { actorId: 'proj-xk', id: 'big-a', content: hugeChunk } });
      await kClient.request({ op: 'note.create', note: { actorId: 'proj-xk', id: 'big-b', content: hugeChunk } });

      // Seed cross-kind entries via boundary.commit (user + assistant) and note.create (note7)
      await kClient.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'proj-xk',
          messages: [
            { id: 'inbox:proj-xk:10', role: 'user', kind: 'user', summary: 'Owner spec verbatim', meta: { senderId: 'user' } },
            { id: 'msg:s1:a1', role: 'assistant', kind: 'assistant', summary: 'Verified fix in packages/runner' },
          ],
          viewEntries: [
            { entryId: 'inbox:proj-xk:10', entryKind: 'user', active: true },
            { entryId: 'msg:s1:a1', entryKind: 'assistant', active: true },
          ],
        },
      });
      await kClient.request({
        op: 'note.create',
        note: { actorId: 'proj-xk', id: 'note7', content: 'Kept decision 7 with big embed:\n![[big-a]]' },
      });

      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-xk',
          keepIds: ['inbox:proj-xk:10', 'msg:s1:a1', 'note7'],
          notes: [{
            id: 'cmp-xk',
            content: 'Summary cites kept note7 ![[note7]] and second huge embed ![[big-b]]',
            sources: ['cmp-plain', 'big-a', 'big-b'],
          }],
        },
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // agy-cli assembleCompactHandoff
        const handoff = assembleCompactHandoff(ro, 'proj-xk', 'cmp-xk');
        assert.ok(handoff);
        const iUser = handoff.indexOf('<entry id="inbox:proj-xk:10" kind="owner" from="user">\nOwner spec verbatim\n</entry>');
        const iAsst = handoff.indexOf('<entry id="msg:s1:a1" kind="assistant">\nVerified fix in packages/runner\n</entry>');
        const iNote = handoff.indexOf('<entry id="note7" kind="note">');
        const iCmp = handoff.indexOf('<entry id="cmp-xk" kind="compact">');
        assert.ok(iUser >= 0 && iAsst > iUser && iNote > iAsst && iCmp > iNote, 'all 3 cross-kind kept entries + compact note must appear in chronological order');
        assert.ok(
          handoff.includes('[note7: already in your context]'),
          'kept note7 referenced via ![[note7]] inside compact note must deduplicate cleanly instead of duplicating verbatim',
        );
        assert.ok(
          handoff.includes('32k embed budget reached') || handoff.includes('embed truncated at'),
          'shared 32k token embed budget must bound total expanded embeds across blocks',
        );

        // pi-core hydrateTurnContext on the exact same cross-kind kept view
        const hydrated = hydrateTurnContext({
          store: ro,
          actorId: 'proj-xk',
          peekedInbox: [],
          readTraceBodies: {},
        });
        assert.equal(hydrated.modelMessages.length, 4);
        assert.equal(hydrated.modelMessages[0]?.role, 'user');
        assert.match(hydrated.modelMessages[0]!.content, /^<ch:owner id="inbox:proj-xk:10" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nOwner spec verbatim\n<\/ch:owner>$/);
        assert.deepEqual({ role: hydrated.modelMessages[1]?.role, content: hydrated.modelMessages[1]?.content }, { role: 'assistant', content: 'Verified fix in packages/runner' });
        assert.equal(hydrated.modelMessages[2]?.role, 'user');
        const note = hydrated.modelMessages[2]!.content;
        assert.match(note, /^<sys kind="note" id="note7" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nKept decision 7 with big embed:\n<embed id="big-a" kind="note">\nchunk-line-1:/);
        assert.ok(note.endsWith('</embed>\n</sys>'));
        assert.equal(hydrated.modelMessages[3]?.role, 'user');
        const compact = hydrated.modelMessages[3]!.content;
        assert.match(compact, /^<recovery-notice reason="compact_handoff" boundary="cmp-xk" ts="\d{2}-\d{2} \d{2}:\d{2}Z" \/>\n<compact-handoff>\nSummary cites kept note7 \[note7: already in your context\]/);
        assert.match(compact, /embed truncated at|32k embed budget reached/);
        assert.ok(compact.endsWith('\n</compact-handoff>'));
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves same-turn inbox:<actor>:<seq> on ctx compact --keep in BOTH agy-cli and pi-core without duplicate rows', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-same-turn-keep-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();

    try {
      // --- Part A: agy-cli same-turn ctx show + ctx compact --keep inbox:<actor>:<seq> ---
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-st-agy', kind: 'root', name: 'SameTurnAgy', status: 'idle', model: 'gemini-4-neon' },
      });
      await kClient.request({ op: 'note.create', note: { actorId: 'proj-st-agy', id: 'old-noise', content: 'Old noise' } });
      const agyPost1 = await kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'proj-st-agy', senderId: 'user', kind: 'input', payload: { text: 'Same-turn Owner directive for agy' } },
      });
      const agyInboxId = `inbox:proj-st-agy:${agyPost1.inboxSeq}`;

      const agyPrompts: string[] = [];
      let agyCall = 0;
      const agyExec: AgyCliProcessExecutor = async (req) => {
        agyCall += 1;
        const parsedStdin = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
        agyPrompts.push(parsedStdin.message?.content ?? '');
        if (agyCall === 1) {
          // Simulate model running ctx show & ctx compact --keep inbox:<actor>:<seq> during Turn 1!
          const cliEnv = { ...req.env, LEAF_KERNEL_SOCK: sockPath, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_ACTOR_ID: 'proj-st-agy' };
          assert.equal(await runCtxCli(['show', agyInboxId], cliEnv, tmpDir), 0);
          assert.equal(
            await runCtxCli(['compact', '--keep', agyInboxId, '-m', 'Compacted old-noise during Turn 1'], cliEnv, tmpDir),
            0,
          );
        }
        req.onEvent({ type: 'session', sessionId: `st-sess-${agyCall}` });
        req.onEvent({ type: 'result', text: `Agy turn ${agyCall} done`, sessionId: `st-sess-${agyCall}` });
        return { exitCode: 0, stderr: '', durationMs: 5 };
      };

      const agyT1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-st-agy', sessionId: 'st-agy-1', settingsPath, agyCliExecutor: agyExec,
      });
      assert.equal(agyT1.status, 'completed', agyT1.reason);

      const agyViewAfterT1 = kdb.raw
        .prepare(`SELECT entry_id, entry_kind, active FROM view_entries WHERE actor_id = 'proj-st-agy' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string; active: number }>;
      assert.equal(agyViewAfterT1.length, 2);
      assert.equal(agyViewAfterT1[0]?.entry_id, agyInboxId);
      assert.equal(agyViewAfterT1[1]?.entry_kind, 'compact');
      const agyDupCount = (kdb.raw
        .prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = 'proj-st-agy' AND entry_id = ?`)
        .get(agyInboxId) as { c: number }).c;
      assert.equal(agyDupCount, 1, 'agy-cli Turn 1 commit must not duplicate kept inbox row');

      // Turn 2 on agy-cli must render kept inbox:<actor>:<seq> verbatim inside <compact-handoff>
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-st-agy', senderId: 'user', kind: 'input', payload: { text: 'Turn 2 follow-up' } },
      });
      const agyT2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-st-agy', sessionId: 'st-agy-2', settingsPath, agyCliExecutor: agyExec,
      });
      assert.equal(agyT2.status, 'completed');
      const agyPrompt2 = agyPrompts[1] ?? '';
      assert.ok(
        agyPrompt2.includes(`<entry id="${agyInboxId}" kind="owner" from="user" type="input">\nSame-turn Owner directive for agy\n</entry>`),
        `Turn 2 prompt must emit kept same-turn inbox entry verbatim, got:\n${agyPrompt2}`,
      );

      // --- Part B: pi-core same-turn Step 1 tool calling compact.commit --keep inbox:<actor>:<seq> ---
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-st-pi', kind: 'worker', name: 'SameTurnPi', status: 'idle', model: 'mock/v1' },
      });
      await kClient.request({ op: 'note.create', note: { actorId: 'worker-st-pi', id: 'pi-old-1', content: 'Old pi log' } });
      const piPost1 = await kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-st-pi', senderId: 'user', kind: 'input', payload: { text: 'Same-turn directive for pi-core' } },
      });
      const piInboxId = `inbox:worker-st-pi:${piPost1.inboxSeq}`;

      let piStep = 0;
      const piProviderT1: ModelProvider = {
        kind: 'mock',
        generate: async () => {
          piStep += 1;
          if (piStep === 1) {
            return {
              text: 'Compacting now.',
              toolCalls: [{ callId: 'c-cmp-1', tool: 'bash', args: { command: `ctx compact --keep ${piInboxId}` } }],
              usage: { inputTokens: 100, outputTokens: 10, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          return { text: 'Compacted and done.', toolCalls: [], usage: { inputTokens: 80, outputTokens: 8, costCents: 1 }, stopReason: 'stop' };
        },
      };
      const piToolRuntimeEnv: Record<string, string | undefined> = {};
      const piToolExec = {
        runtime: { env: piToolRuntimeEnv },
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:st-pi:${tc.callId}`);
          const res = await kClient.request<{ keptIds: string[]; compactNoteId: string }>({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-st-pi',
              turnId: piToolRuntimeEnv.LEAF_TURN_ID,
              leaseEpoch: Number(piToolRuntimeEnv.LEAF_LEASE_EPOCH),
              keepIds: [piInboxId],
              notes: [{ id: 'cmp-pi-1', content: 'Folded pi-old-1 in step 1', sources: ['pi-old-1'] }],
            },
          });
          assert.deepEqual(res.keptIds, [piInboxId]);
          const record = finishToolCall(batch, tc.callId, { text: `compacted -> ${res.compactNoteId}`, isError: false, exitCode: 0 });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const piT1 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'worker-st-pi', sessionId: 'st-pi-1',
        runtimeMode: 'api', provider: piProviderT1, toolExecutor: piToolExec,
      });
      assert.equal(piT1.status, 'completed');

      const piInboxViewRows = kdb.raw
        .prepare(`SELECT entry_id, active FROM view_entries WHERE actor_id = 'worker-st-pi' AND entry_id = ?`)
        .all(piInboxId) as Array<{ entry_id: string; active: number }>;
      assert.equal(piInboxViewRows.length, 1, 'pi-core Step 1 commit must not duplicate kept inbox row');
      assert.equal(piInboxViewRows[0]?.active, 1);

      // Turn 2 on pi-core must hydrate kept inbox:<actor>:<seq> verbatim BEFORE cmp-pi-1
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-st-pi', senderId: 'user', kind: 'input', payload: { text: 'Turn 2 pi check' } },
      });
      let seenPiT2Messages: Array<{ role: string; content: string }> = [];
      const piProviderT2: ModelProvider = {
        kind: 'mock',
        generate: async (req) => {
          seenPiT2Messages = req.messages.map((m) => ({ role: m.role, content: m.content }));
          return { text: 'Turn 2 ok', toolCalls: [], usage: { inputTokens: 60, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
        },
      };
      const piT2 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'worker-st-pi', sessionId: 'st-pi-2',
        runtimeMode: 'api', provider: piProviderT2,
      });
      assert.equal(piT2.status, 'completed');
      assert.match(seenPiT2Messages[0]!.content, new RegExp(`^<ch:owner id="${piInboxId}" ts="\\d{2}-\\d{2} \\d{2}:\\d{2}Z">\\nSame-turn directive for pi-core\\n</ch:owner>$`));
      assert.match(seenPiT2Messages[1]!.content, /^<recovery-notice reason="compact_handoff" boundary="cmp-pi-1" ts="\d{2}-\d{2} \d{2}:\d{2}Z" \/>\n<compact-handoff>\nFolded pi-old-1 in step 1\n<\/compact-handoff>$/);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
