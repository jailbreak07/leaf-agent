import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { captureCtx } from './helpers/stdio.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runCtxCli } from '../src/ctx/index.ts';

describe('CLI: ctx compact --keep / --keep-ids manifest compaction', () => {
  it('passes keepIds end-to-end, preserves kept active entries & traces, and reports kept count in CLI output', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-compact-keep-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const env: NodeJS.ProcessEnv = cleanCtxTestEnv({
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'proj-keep-cli',
    });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const kClient = new KernelClient(sockPath, { env });
    await kClient.connect();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-keep-cli', kind: 'root', name: 'KeepCLI', status: 'idle', model: 'gemini-4-neon' },
      });

      // Verify --help documents --keep
      const helpRes = await captureCtx(['compact', '--help'], env, dir);
      assert.equal(helpRes.code, 0);
      assert.ok(helpRes.out.includes('--keep'), `expected --help to mention --keep, got: ${helpRes.out}`);

      // Verify missing or blank --keep / --keep-ids values fail cleanly instead of silently wiping
      for (const badArgs of [
        ['compact', '--keep', '-m', 'Missing value'],
        ['compact', '--keep=', '-m', 'Equals empty'],
        ['compact', '--keep', '', '-m', 'Empty string'],
        ['compact', '--keep', ' , ', '-m', 'Comma whitespace only'],
        ['compact', '--keep-ids=', '-m', 'Alias equals empty'],
        ['compact', '--keep-ids', ' , ', '-m', 'Alias comma whitespace'],
      ]) {
        await assert.rejects(
          () => captureCtx(badArgs, env, dir),
          /Missing value for --keep/i,
          `expected ${JSON.stringify(badArgs)} to reject`,
        );
      }

      // Seed 4 entries via ctx note
      await captureCtx(['note', '--id', 'id1', '-m', 'Original goal 1'], env, dir);
      await captureCtx(['note', '--id', 'log1', '-m', 'Noisy trace 1'], env, dir);
      await captureCtx(['note', '--id', 'id2', '-m', 'Key decision 2'], env, dir);
      await captureCtx(['note', '--id', 'log2', '-m', 'Noisy trace 2'], env, dir);

      // 1. Comma-separated --keep id1,id2 without --sources
      const cmp1 = await captureCtx(
        ['compact', '--keep', 'id1,id2', '-m', 'Folded noisy traces 1 and 2'],
        env,
        dir,
      );
      assert.equal(cmp1.code, 0);
      assert.match(cmp1.out.trim(), /^compacted 2 entries \(kept 2\) -> note\d+$/);

      const active1 = db.raw
        .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'proj-keep-cli' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string }>;
      assert.equal(active1.length, 3);
      assert.equal(active1[0]?.entry_id, 'id1');
      assert.equal(active1[1]?.entry_id, 'id2');
      assert.equal(active1[2]?.entry_kind, 'compact');

      // 2. Repeated --keep and --keep-ids alias with --json
      await captureCtx(['note', '--id', 'id3', '-m', 'Milestone 3'], env, dir);
      await captureCtx(['note', '--id', 'log3', '-m', 'Noisy trace 3'], env, dir);

      const cmp2 = await captureCtx(
        ['compact', '--keep', 'id1,id2', '--keep-ids', 'id2,id3', '--sources', 'log3', '-m', 'Round 2 summary', '--json'],
        env,
        dir,
      );
      assert.equal(cmp2.code, 0);
      const parsed2 = JSON.parse(cmp2.out) as {
        keptIds: string[];
        keptCount: number;
        deactivated: number;
        compactNoteId: string;
        compactCount: number;
      };
      assert.deepEqual(parsed2.keptIds, ['id1', 'id2', 'id3']);
      assert.equal(parsed2.keptCount, 3);
      assert.equal(parsed2.deactivated, 2); // previous compact note + log3
      assert.equal(parsed2.compactCount, 2);

      const pinnedMap = Object.fromEntries(
        (db.raw.prepare(`SELECT id, pinned FROM trace_index`).all() as Array<{ id: string; pinned: number }>)
          .map((r) => [r.id, r.pinned]),
      );
      assert.equal(pinnedMap['id1'], 1);
      assert.equal(pinnedMap['id2'], 1);
      assert.equal(pinnedMap['id3'], 1);
      assert.equal(pinnedMap['log1'], 0);
      assert.equal(pinnedMap['log2'], 0);
      assert.equal(pinnedMap['log3'], 0);

      // 3. Same-turn undrained inbox:<actor>:<seq> works with BOTH ctx cat AND ctx compact --keep,
      //    while nonexistent keep IDs emit a clear stderr warning + JSON missingKeepIds.
      const inboxPosted = await kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-keep-cli',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Live in-flight inbox instruction line 1\nline 2' },
        },
      });
      const liveInboxId = `inbox:proj-keep-cli:${inboxPosted.inboxSeq}`;
      const catLive = await captureCtx(['show', `${liveInboxId}#L1-L20`], env, dir);
      assert.equal(catLive.code, 0);
      assert.equal(catLive.out.trim(), 'Live in-flight inbox instruction line 1\nline 2');

      const fenced = ['````md', '---', '```', '---', '````', '~~~', '---', '~~~'].join('\n');
      const cmpWarn = await captureCtx(
        ['compact', '--keep', `inbox:${inboxPosted.inboxSeq},typo-missing-99`, '-m', `${fenced}\n---\nRound 3 with warning`],
        env,
        dir,
      );
      assert.equal(cmpWarn.code, 0);
      assert.match(cmpWarn.out.trim(), /\(kept 1\)/);
      assert.match(cmpWarn.err, /warning:.*typo-missing-99/i);

      const active3 = db.raw
        .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'proj-keep-cli' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string }>;
      assert.equal(active3.length, 2);
      assert.equal(active3[0]?.entry_id, liveInboxId);
      assert.equal(active3[0]?.entry_kind, 'user');
      assert.equal(active3[1]?.entry_kind, 'compact');

      // 4. Passing an old compact note or a system-pinned note in --keep filters them out with a clear stderr warning
      const prevCompactId = active3[1]!.entry_id;
      const meta = db.raw.prepare('SELECT meta FROM messages_meta WHERE id = ?');
      const { compactSiblingIds } = JSON.parse(String(meta.get(prevCompactId)!.meta));
      assert.equal(compactSiblingIds.length, 1);
      assert.equal(JSON.parse(String(meta.get(compactSiblingIds[0])!.meta)).content, fenced);
      await kClient.request({
        op: 'note.create',
        note: {
          actorId: 'proj-keep-cli',
          id: 'syspin-rule-1',
          content: 'Global system rule',
          systemPin: true,
          scope: '*',
          topic: 'rule-1',
        },
      });
      const cmpFiltered = await captureCtx(
        ['compact', '--keep', `${liveInboxId},${prevCompactId},syspin-rule-1`, '-m', 'Round 4 hygiene', '--json'],
        env,
        dir,
      );
      assert.equal(cmpFiltered.code, 0);
      assert.match(cmpFiltered.err, /warning: --keep filtered 2 ineligible ID\(s\)/i);
      assert.match(cmpFiltered.err, new RegExp(`${prevCompactId} \\(compact handoff\\)`));
      assert.match(cmpFiltered.err, /syspin-rule-1 \(system-pinned in <memory>\)/);
      const parsedFiltered = JSON.parse(cmpFiltered.out) as {
        keptIds: string[];
        filteredKeepIds: string[];
        filteredKeepCount: number;
        filteredKeepReasons: Record<string, string>;
        missingKeepIds: string[];
      };
      assert.deepEqual(parsedFiltered.keptIds, [liveInboxId]);
      assert.deepEqual(parsedFiltered.filteredKeepIds, [prevCompactId, 'syspin-rule-1']);
      assert.equal(parsedFiltered.filteredKeepCount, 2);
      assert.deepEqual(parsedFiltered.filteredKeepReasons, {
        [prevCompactId]: 'compact',
        'syspin-rule-1': 'system_pin',
      });
      assert.deepEqual(parsedFiltered.missingKeepIds, []);
    } finally {
      await kClient.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
