import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  indexInboxInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
} from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx search CLI domain contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-search-');
  afterEach(() => tmp.cleanup());

  function makeReadOnlyEnv(dir: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    return cleanCtxTestEnv({
      LEAF_STATE_DB: path.join(dir, 'state.db'),
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_KERNEL_SOCK: path.join(dir, 'nonexistent-kernel.sock'),
      ...extra,
    });
  }

  function seedTemporalIssuesFixture(count: number, customize?: (db: DatabaseSync) => void) {
    const start = 1_700_000_000_000;
    const cwd = tmp.makeDir('leaf-query-');
    const dbPath = path.join(cwd, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      db.raw.exec('BEGIN');
      const insert = db.raw.prepare(
        `INSERT INTO issues (id,num,title,body,status,priority,created_at,updated_at,meta,parent_id)
         VALUES (?,?,'orchid','','todo',1,?,?,'{}',?)`,
      );
      for (let n = 1; n <= count; n++) {
        const id = 'I' + n;
        const rowid = Number(insert.run(id, n, start + n, start + n, n === 2 ? 'I1' : null).lastInsertRowid);
        indexIssueInTx(db.raw, { rowid, id, title: 'orchid', body: '' });
      }
      customize?.(db.raw);
      db.raw.exec('COMMIT');
    } finally {
      db.close();
    }
    const env = makeReadOnlyEnv(cwd);
    const run = async (...args: string[]) => {
      const result = await runCtxMain(args, { cwd, env });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout;
    };
    return { start, run };
  }

  it('registers search in ctx --help and prints dedicated ctx search --help', async () => {
    const cleanHelpEnv = cleanCtxTestEnv();
    const mainHelp = await runCtxMain(['--help'], { env: cleanHelpEnv });
    assert.equal(mainHelp.exitCode, 0);
    assert.ok(mainHelp.stdout.includes('search <query>'), 'ctx --help must mention search');

    const cmdHelp = await runCtxMain(['search', '--help'], { env: cleanHelpEnv });
    assert.equal(cmdHelp.exitCode, 0);
    assert.ok(cmdHelp.stdout.includes('ctx search <query>'));
    assert.ok(cmdHelp.stdout.includes('--scope'));
    assert.ok(cmdHelp.stdout.includes('--limit'));
    assert.ok(cmdHelp.stdout.includes('--json'));
  });

  it('searches issues, memories, deliverables, docs, inbox, and messages without kernel UDS', async () => {
    const dir = tmp.makeDir('leaf-i970-ctx-search-');
    const wsRoot = path.join(dir, 'workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    const env = makeReadOnlyEnv(dir);
    const dbPath = env.LEAF_STATE_DB!;

    const sha = 'c2385808d8020e756846cee8f35913a26b8b0dc0';
    const release = `发布版本 ${sha} PrefixMiddleSuffix a%_b x"y`;
    const token = `星云检索锚点 ${release}`;
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, project_id, status, work_dir, updated_at)
           VALUES ('root', 'root', 'Root', NULL, 'idle', ?, ?)`,
        )
        .run(wsRoot, now);
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I970', 970, '统一搜索接入', ?, 'doing', 1, ?, ?, '{}')`,
        )
        .run(`Issue body mentioning ${token} for unified CLI verification.`, now, now);
      db.raw
        .prepare(
          `INSERT INTO messages_meta
            (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('mem-2970', 'root', NULL, 'system', 'note', '检索设计记忆', NULL, 24, 0, ?, ?)`,
        )
        .run(
          now,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: '检索设计记忆',
            content: `Memory note about ${token} and trigram indexing.`,
          }),
        );
      db.raw
        .prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES ('issue', 'I970', 0, 'reports/nebula.md', 'nebula.md', 'md', 'link', 'body:I970', 'root', ?, 0, ?)`,
        )
        .run(now, `Deliverable summary for ${token}`);
      fs.writeFileSync(
        path.join(wsRoot, 'design-i970.md'),
        `# 统一文档索引规范\n\n正文包含 ${token} 以及低延迟 read-only 检索方案。`,
        'utf8',
      );
      db.raw
        .prepare(
          `INSERT INTO messages_meta
            (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('msg-2970', 'worker-search', NULL, 'assistant', 'report', ?, NULL, 42, 0, ?, '{}')`,
        )
        .run(`Worker report confirming ${token} indexing complete.`, now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('proj-search', 'worker-search', 'issue_say', 'I970', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: `Issue comment verifying ${token} in inbox scope.` }), now, now);
      rebuildAllSearchIndexesInTx(db.raw);
    } finally {
      db.close();
    }

    const allJson = await runCtxMain(['search', '星云检索锚点', '--json'], { env, cwd: dir });
    assert.equal(allJson.exitCode, 0, allJson.stderr);
    const parsedAll = JSON.parse(allJson.stdout) as {
      query: string;
      count: number;
      truncated: boolean;
      hits: Array<{ kind: string; id: string; title: string; file_path?: string }>;
    };
    assert.equal(parsedAll.query, '星云检索锚点');
    assert.equal(parsedAll.count, 6);
    assert.equal(parsedAll.truncated, false);
    const kinds = new Set(parsedAll.hits.map((h) => h.kind));
    assert.deepEqual([...kinds].sort(), ['deliverable', 'docs', 'inbox', 'issue', 'message']);
    assert.ok(parsedAll.hits.some((h) => h.id === 'mem-2970'), 'expected systemPin memory note mem-2970 in search hits');

    const allHuman = await runCtxMain(['search', '星云检索锚点'], { env, cwd: dir });
    assert.equal(allHuman.exitCode, 0, allJson.stderr);
    for (const tag of ['[issue]', '[inbox]', '[deliverable]', '[docs]', '[message]']) {
      assert.ok(allHuman.stdout.includes(tag), `human output missing ${tag}:\n${allHuman.stdout}`);
    }
    assert.ok(allHuman.stdout.includes('mem-2970'));
    assert.ok(allHuman.stdout.includes('design-i970.md'));

    const scopedJson = await runCtxMain(
      ['search', '星云检索锚点', '--scope', 'docs,issues', '--json'],
      { env, cwd: dir },
    );
    assert.equal(scopedJson.exitCode, 0, scopedJson.stderr);
    const parsedScoped = JSON.parse(scopedJson.stdout) as { hits: Array<{ kind: string }> };
    assert.equal(parsedScoped.hits.length, 2);
    assert.deepEqual(parsedScoped.hits.map((h) => h.kind).sort(), ['docs', 'issue']);

    const limitedHuman = await runCtxMain(['search', '星云检索锚点', '--limit', '2'], { env, cwd: dir });
    assert.equal(limitedHuman.exitCode, 0, limitedHuman.stderr);
    assert.ok(limitedHuman.stdout.includes('truncated at 2 hits'));

    const shortRes = await runCtxMain(['search', '星云', '-s', 'doc', '-l', '5', '--json'], { env, cwd: dir });
    assert.equal(shortRes.exitCode, 0, shortRes.stderr);
    const parsedShort = JSON.parse(shortRes.stdout) as { hits: Array<{ kind: string; file_name?: string }> };
    assert.equal(parsedShort.hits.length, 1);
    assert.equal(parsedShort.hits[0]!.kind, 'docs');
    assert.equal(parsedShort.hits[0]!.file_name, 'design-i970.md');

    const extra = openKernelDb(dbPath);
    const now = Date.now();
    try {
      extra.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('note4521', 'root', 'assistant', 'note', 'release', 10, 0, ?, ?)`,
        )
        .run(now, JSON.stringify({ content: release }));
      extra.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I521', 521, 'Short SHA', ?, 'todo', 2, ?, ?, '{}')`,
        )
        .run(sha.slice(0, 9), now, now);
      rebuildAllSearchIndexesInTx(extra.raw);
    } finally {
      extra.close();
    }
    for (const needle of [sha.slice(0, 7), sha.slice(0, 9), sha, 'Middle', '布版', '%_', 'a%_b', 'x"y']) {
      const result = await runCtxMain(['search', needle, '-F', '--json'], { env, cwd: dir });
      assert.equal(result.exitCode, 0, result.stderr);
      const fixed = JSON.parse(result.stdout) as typeof parsedAll;
      assert.equal(fixed.truncated, false);
      assert.deepEqual(new Set(fixed.hits.map((h) => h.kind)), kinds, needle);
      assert.deepEqual(
        fixed.hits.filter((h) => h.kind === 'issue').map((h) => h.id).sort(),
        sha.slice(0, 9).includes(needle) ? ['I521', 'I970'] : ['I970'],
        needle,
      );
      assert.deepEqual(
        fixed.hits.filter((h) => h.kind === 'message').map((h) => h.id).sort(),
        ['mem-2970', 'msg-2970', 'note4521'],
        needle,
      );
    }

    const noMatch = await runCtxMain(['search', 'definitely-no-such-term-xyz'], { env, cwd: dir });
    assert.equal(noMatch.exitCode, 0);
    assert.ok(noMatch.stdout.includes('No matches'));

    const missingQuery = await runCtxMain(['search'], { env, cwd: dir });
    assert.equal(missingQuery.exitCode, 1);
    assert.ok(missingQuery.stderr.includes('Missing search query'));

    const badScope = await runCtxMain(['search', 'foo', '--scope', 'bogus'], { env, cwd: dir });
    assert.equal(badScope.exitCode, 1);
    assert.ok(badScope.stderr.includes('Invalid --scope'));

    const badLimit = await runCtxMain(['search', 'foo', '--limit', '999'], { env, cwd: dir });
    assert.equal(badLimit.exitCode, 1);
    assert.ok(badLimit.stderr.includes('Invalid --limit'));

    const unknownFlag = await runCtxMain(['search', 'foo', '--bogus'], { env, cwd: dir });
    assert.equal(unknownFlag.exitCode, 2);
    assert.ok(unknownFlag.stderr.includes('Unknown flag'));
  });

  it('supports rg-grade flags (-w, -F, -i, -g, -C, --path, --all-workspaces) and --scope inbox', async () => {
    const dir = tmp.makeDir('leaf-i3574-');
    const activeWs = path.join(dir, 'active-ws');
    const oldWorkerWs = path.join(dir, 'old-worker-ws');
    const customPath = path.join(dir, 'custom-dir');
    for (const d of [activeWs, oldWorkerWs, customPath]) fs.mkdirSync(d, { recursive: true });
    const env = makeReadOnlyEnv(dir);

    const db = openKernelDb(env.LEAF_STATE_DB!);
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, project_id, status, work_dir, updated_at)
           VALUES ('root', 'root', 'Root', NULL, 'idle', ?, ?)`,
        )
        .run(activeWs, now);
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, project_id, status, work_dir, updated_at)
           VALUES ('old-worker', 'worker', 'OldWorker', 'root', 'exited', ?, ?)`,
        )
        .run(oldWorkerWs, now - 5000);
      const issRes = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I3574', 3574, 'Search stack', 'Implement raft consensus search.', 'doing', 1, ?, ?, '{}')`,
        )
        .run(now, now);
      indexIssueInTx(db.raw, {
        rowid: Number(issRes.lastInsertRowid),
        id: 'I3574',
        title: 'Search stack',
        body: 'Implement raft consensus search.',
      });
      const ibRes = db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('root', 'worker-1', 'issue_say', 'I3574', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'Verified raft quorum comment in inbox.' }), now, now);
      indexInboxInTx(db.raw, {
        seq: Number(ibRes.lastInsertRowid),
        senderId: 'worker-1',
        targetActorId: 'root',
        refId: 'I3574',
        kind: 'issue_say',
        payload: { text: 'Verified raft quorum comment in inbox.' },
      });
      fs.writeFileSync(path.join(activeWs, 'algo.ts'), 'before line\nconst mode = "raft"; // [literal]\nafter line\n', 'utf8');
      fs.writeFileSync(path.join(activeWs, 'notes.md'), 'blog draft and craft\n', 'utf8');
      fs.writeFileSync(path.join(oldWorkerWs, 'archive.txt'), 'raft in historical worker\n', 'utf8');
      fs.writeFileSync(path.join(customPath, 'custom.rs'), 'fn RAFT_fn() {}\n', 'utf8');
    } finally {
      db.close();
    }

    const inboxJson = await runCtxMain(['search', 'quorum', '--scope', 'inbox', '--json'], { env, cwd: activeWs });
    assert.equal(inboxJson.exitCode, 0, inboxJson.stderr);
    const parsedInbox = JSON.parse(inboxJson.stdout) as { hits: Array<{ kind: string; ref_id?: string }> };
    assert.equal(parsedInbox.hits.length, 1);
    assert.equal(parsedInbox.hits[0]!.kind, 'inbox');
    assert.equal(parsedInbox.hits[0]!.ref_id, 'I3574');

    const inboxHuman = await runCtxMain(['search', 'quorum', '--scope', 'inbox'], { env, cwd: activeWs });
    assert.equal(inboxHuman.exitCode, 0, inboxHuman.stderr);
    assert.ok(inboxHuman.stdout.includes('[inbox]'));
    assert.ok(inboxHuman.stdout.includes('I3574'));

    const wordGlobCtx = await runCtxMain(
      ['search', 'raft', '--scope', 'docs', '-w', '-g', '*.ts', '-C', '1', '--json'],
      { env, cwd: activeWs },
    );
    assert.equal(wordGlobCtx.exitCode, 0, wordGlobCtx.stderr);
    const wgParsed = JSON.parse(wordGlobCtx.stdout) as { hits: Array<{ file_name: string; snippet: string }> };
    assert.equal(wgParsed.hits.length, 1);
    assert.equal(wgParsed.hits[0]!.file_name, 'algo.ts');
    assert.ok(wgParsed.hits[0]!.snippet.includes('before line'));
    assert.ok(wgParsed.hits[0]!.snippet.includes('after line'));

    const fixedRes = await runCtxMain(['search', '[literal]', '--scope', 'docs', '-F', '--json'], { env, cwd: activeWs });
    assert.equal(fixedRes.exitCode, 0, fixedRes.stderr);
    assert.equal((JSON.parse(fixedRes.stdout) as { count: number }).count, 1);

    const pathRes = await runCtxMain(
      ['search', 'raft_fn', '--scope', 'docs', '-i', '--path', customPath, '--json'],
      { env, cwd: activeWs },
    );
    assert.equal(pathRes.exitCode, 0, pathRes.stderr);
    const pathHits = (JSON.parse(pathRes.stdout) as { hits: Array<{ file_name: string }> }).hits;
    assert.equal(pathHits.length, 1);
    assert.equal(pathHits[0]!.file_name, 'custom.rs');

    const allWsRes = await runCtxMain(
      ['search', 'historical worker', '--scope', 'docs', '--all-workspaces', '--json'],
      { env, cwd: activeWs },
    );
    assert.equal(allWsRes.exitCode, 0, allWsRes.stderr);
    const allWsHits = (JSON.parse(allWsRes.stdout) as { hits: Array<{ file_name: string }> }).hits;
    assert.equal(allWsHits.length, 1);
    assert.equal(allWsHits[0]!.file_name, 'archive.txt');
  });

  it('excludes the caller turn from messages and inbox search unless --include-self is set', async () => {
    const dir = tmp.makeDir('leaf-search-self-');
    const env = makeReadOnlyEnv(dir, { LEAF_ACTOR_ID: 'worker-self', LEAF_TURN_ID: 'turn-current' });
    const db = openKernelDb(env.LEAF_STATE_DB!);
    try {
      const now = Date.now();
      db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
        VALUES ('root', 'root', 'Root', NULL, 'idle', ?),
               ('worker-self', 'worker', 'Worker', 'root', 'running', ?)
      `).run(now, now);
      const insertMessage = db.raw.prepare(`
        INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
        VALUES (?, 'worker-self', ?, 'user', 'input', ?, ?, '{}')
      `);
      const currentMessage = insertMessage.run('msg-current-input', 'turn-current', 'self-loop-token current', now);
      const oldMessage = insertMessage.run('msg-old-input', 'turn-old', 'self-loop-token old', now - 1);
      indexMessageMetaInTx(db.raw, {
        rowid: Number(currentMessage.lastInsertRowid), id: 'msg-current-input', actorId: 'worker-self',
        role: 'user', kind: 'input', summary: 'self-loop-token current',
      });
      indexMessageMetaInTx(db.raw, {
        rowid: Number(oldMessage.lastInsertRowid), id: 'msg-old-input', actorId: 'worker-self',
        role: 'user', kind: 'input', summary: 'self-loop-token old',
      });
      const insertInbox = db.raw.prepare(`
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
        VALUES ('worker-self', 'user', 'user_message', ?, ?, ?)
      `);
      const currentInbox = insertInbox.run(JSON.stringify({ body: 'self-loop-token current inbox' }), now, now);
      const oldInbox = insertInbox.run(JSON.stringify({ body: 'self-loop-token old inbox' }), now - 1, now - 1);
      indexInboxInTx(db.raw, {
        seq: Number(currentInbox.lastInsertRowid), targetActorId: 'worker-self', senderId: 'user',
        kind: 'user_message', payload: { body: 'self-loop-token current inbox' },
      });
      indexInboxInTx(db.raw, {
        seq: Number(oldInbox.lastInsertRowid), targetActorId: 'worker-self', senderId: 'user',
        kind: 'user_message', payload: { body: 'self-loop-token old inbox' },
      });
      db.raw.prepare(`
        INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
        VALUES ('attempt-current', 'worker-self', 'turn-current', 1, 'running', ?, ?)
      `).run(now, now);
      db.raw.prepare(`
        INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
        VALUES ('attempt-current', 'worker-self', ?, 1, 'running', ?)
      `).run(Number(currentInbox.lastInsertRowid), now);
      rebuildAllSearchIndexesInTx(db.raw);
    } finally {
      db.close();
    }

    const normal = await runCtxMain(['search', 'self-loop-token', '--scope', 'messages,inbox', '--json'], { env, cwd: dir });
    assert.equal(normal.exitCode, 0, normal.stderr);
    const normalHits = (JSON.parse(normal.stdout) as { hits: Array<{ id: string }> }).hits;
    assert.ok(normalHits.some((hit) => hit.id === 'msg-old-input'));
    assert.ok(normalHits.some((hit) => hit.id === 'inbox:2'));
    assert.ok(!normalHits.some((hit) => hit.id === 'msg-current-input'));
    assert.ok(!normalHits.some((hit) => hit.id === 'inbox:1'));

    const actorOnly = await runCtxMain(['search', 'self-loop-token', '--scope', 'messages,inbox', '--json'], {
      env: { ...env, LEAF_TURN_ID: undefined }, cwd: dir,
    });
    assert.equal(actorOnly.exitCode, 0, actorOnly.stderr);
    assert.deepEqual(JSON.parse(actorOnly.stdout).hits, normalHits);
    const included = await runCtxMain(
      ['search', 'self-loop-token', '--scope', 'messages,inbox', '--include-self', '--json'],
      { env, cwd: dir },
    );
    assert.equal(included.exitCode, 0, included.stderr);
    const includedHits = (JSON.parse(included.stdout) as { hits: Array<{ id: string }> }).hits;
    assert.ok(includedHits.some((hit) => hit.id === 'msg-current-input'));
    assert.ok(includedHits.some((hit) => hit.id === 'inbox:1'));
  });

  it('queries memories via ctx search --scope memories while removed ctx memory fails fast', async () => {
    const dir = tmp.makeDir('leaf-i3574-mem-');
    const env = makeReadOnlyEnv(dir);
    const db = openKernelDb(env.LEAF_STATE_DB!);
    try {
      const metaObj = {
        systemPin: true,
        scope: 'target-proj',
        topic: 'single note',
        content: 'mentions raft once',
      };
      const targetRes = db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        )
        .run('mem-target', 'single note', 100, JSON.stringify(metaObj));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(targetRes.lastInsertRowid),
        id: 'mem-target',
        actorId: 'root',
        role: 'system',
        kind: 'note',
        summary: 'single note',
        meta: metaObj,
        isNew: true,
      });
    } finally {
      db.close();
    }

    const searchRes = await runCtxMain(['search', 'raft', '--scope', 'memories', '--json'], { env, cwd: dir });
    assert.equal(searchRes.exitCode, 0, searchRes.stderr);
    assert.match(searchRes.stdout, /mem-target/);

    const removedRes = await runCtxMain(
      ['memory', 'list', '--scope', 'target-proj', '--grep', 'raft', '--limit', '5', '--json'],
      { env, cwd: dir },
    );
    assert.equal(removedRes.exitCode, 2);
    assert.match(JSON.parse(removedRes.stderr).error, /Unknown ctx command: memory/);
  });

  it('supports --as-of bitemporal recall, 1-hop parent issue recall, and --include-invalidated', async () => {
    const dir = tmp.makeDir('leaf-i3707-cli-trackb-');
    const env = makeReadOnlyEnv(dir);
    const T0 = 1_780_000_000_000;
    const T1 = T0 + 10_000;
    const T2 = T0 + 20_000;
    const T3 = T0 + 30_000;

    const db = openKernelDb(env.LEAF_STATE_DB!);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, project_id, status, work_dir, updated_at)
           VALUES ('root', 'root', 'Root', NULL, 'idle', ?, ?)`,
        )
        .run(dir, T0);
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, ?, '{}')`,
      );
      const rP = insIssue.run('I700', 700, 'Parent Epic Anchor', 'High-level roadmap', null, T0, T0);
      const rC = insIssue.run('I701', 701, 'TrackBCliToken Child', 'Details for TrackBCliToken', 'I700', T1, T1);
      const rF = insIssue.run('I702', 702, 'TrackBCliToken Future', 'Created at T3', null, T3, T3);
      indexIssueInTx(db.raw, { rowid: Number(rP.lastInsertRowid), id: 'I700', title: 'Parent Epic Anchor', body: 'High-level roadmap' });
      indexIssueInTx(db.raw, { rowid: Number(rC.lastInsertRowid), id: 'I701', title: 'TrackBCliToken Child', body: 'Details for TrackBCliToken' });
      indexIssueInTx(db.raw, { rowid: Number(rF.lastInsertRowid), id: 'I702', title: 'TrackBCliToken Future', body: 'Created at T3' });

      const rNote = db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('note701', 'root', NULL, 'system', 'note', 'TrackBCliToken note', NULL, 10, 0, ?, ?)`,
        )
        .run(T0, JSON.stringify({ content: 'TrackBCliToken note', supersededAt: T3 }));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rNote.lastInsertRowid),
        id: 'note701',
        actorId: 'root',
        role: 'system',
        kind: 'note',
        summary: 'TrackBCliToken note',
        meta: { content: 'TrackBCliToken note', supersededAt: T3 },
      });
    } finally {
      db.close();
    }

    const liveRes = await runCtxMain(
      ['search', 'TrackBCliToken', '--scope', 'issues,messages', '--json'],
      { env, cwd: dir },
    );
    assert.equal(liveRes.exitCode, 0, liveRes.stderr);
    const liveJson = JSON.parse(liveRes.stdout) as {
      query: string;
      scope: string[];
      count: number;
      hits: Array<{ kind: string; id: string }>;
    };
    assert.equal(liveJson.query, 'TrackBCliToken');
    assert.deepEqual(liveJson.scope, ['issues', 'messages']);
    assert.equal(liveJson.count, liveJson.hits.length);
    assert.ok(liveJson.hits.some((h) => h.id === 'I701'));
    assert.ok(liveJson.hits.some((h) => h.id === 'I700'), '1-hop parent issue I700 recalled in ctx search');
    assert.ok(liveJson.hits.some((h) => h.id === 'I702'));
    assert.ok(!liveJson.hits.some((h) => h.id === 'note701'), 'default ctx search must filter superseded note701');

    const incRes = await runCtxMain(
      ['search', 'TrackBCliToken', '--scope', 'messages', '--include-invalidated', '--json'],
      { env, cwd: dir },
    );
    assert.equal(incRes.exitCode, 0, incRes.stderr);
    assert.ok((JSON.parse(incRes.stdout) as { hits: Array<{ id: string }> }).hits.some((h) => h.id === 'note701'));

    const histRes = await runCtxMain(
      ['search', 'TrackBCliToken', '--scope', 'issues,messages', '--as-of', String(T2), '--json'],
      { env, cwd: dir },
    );
    assert.equal(histRes.exitCode, 0, histRes.stderr);
    const histHits = (JSON.parse(histRes.stdout) as { hits: Array<{ id: string }> }).hits;
    assert.ok(histHits.some((h) => h.id === 'I701'));
    assert.ok(histHits.some((h) => h.id === 'note701'), '--as-of T2 (< T3) must recall historically valid note701');
    assert.ok(!histHits.some((h) => h.id === 'I702'), '--as-of T2 must exclude future I702');

    const badAsOf = await runCtxMain(['search', 'TrackBCliToken', '--as-of', '-5'], { env, cwd: dir });
    assert.equal(badAsOf.exitCode, 1);
    assert.match(badAsOf.stderr, /Invalid --as-of/);
  });

  it('supports ctx note unpin --superseded-by and --invalid-at end-to-end with ctx search filtering', async () => {
    const dir = tmp.makeDir('leaf-i3707-cli-unpin-');
    const kernel = await startCtxKernel({ dir, serverOptions: { groupCommitMs: 2 } });
    const env = kernel.envFor('root');
    try {
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(Date.now());

      const n1 = await runCtxMain(
        ['note', '-m', 'CliSupersedeToken v1 rule', '--system-pin', '--scope', 'global', '--topic', 'Rule v1', '--json'],
        { env, cwd: dir },
      );
      assert.equal(n1.exitCode, 0, n1.stderr);
      const n1Id = (JSON.parse(n1.stdout) as { id: string }).id;

      const n2 = await runCtxMain(
        ['note', '-m', 'CliSupersedeToken v2 rule', '--system-pin', '--scope', 'global', '--topic', 'Rule v2', '--json'],
        { env, cwd: dir },
      );
      assert.equal(n2.exitCode, 0, n2.stderr);
      const n2Id = (JSON.parse(n2.stdout) as { id: string }).id;

      const invalidAt = Date.now();
      const unpin = await runCtxMain(
        ['note', 'unpin', n1Id, '--superseded-by', n2Id, '--invalid-at', String(invalidAt), '--reason', 'replaced', '--json'],
        { env, cwd: dir },
      );
      assert.equal(unpin.exitCode, 0, unpin.stderr);
      const unpinJson = JSON.parse(unpin.stdout) as { unpinned: boolean; supersededBy?: string; invalidAt?: number };
      assert.equal(unpinJson.unpinned, true);
      assert.equal(unpinJson.supersededBy, n2Id);
      assert.equal(unpinJson.invalidAt, invalidAt);

      const searchLive = await runCtxMain(['search', 'CliSupersedeToken', '--scope', 'messages', '--json'], { env, cwd: dir });
      assert.equal(searchLive.exitCode, 0, searchLive.stderr);
      assert.deepEqual((JSON.parse(searchLive.stdout) as { hits: Array<{ id: string }> }).hits.map((h) => h.id), [n2Id]);
    } finally {
      await kernel.close();
    }
  });

  it('filters future issues before limiting historical --as-of search', async () => {
    const { start, run } = seedTemporalIssuesFixture(220);
    for (const n of [2, 20, 0]) {
      const args = ['search', 'orchid', '--scope', 'issues', '--limit', '200', '--as-of', String(start + n)];
      const json = JSON.parse(await run(...args, '--json'));
      const ids = json.hits.map((h: { id: string }) => h.id);
      assert.deepEqual(ids.slice().sort(), Array.from({ length: n }, (_, i) => 'I' + (i + 1)).sort());
      assert.equal(json.truncated, false);
      const text = await run(...args);
      assert.deepEqual([...text.matchAll(/\[issue\] (I\d+)/g)].map((m) => m[1]), ids);
      assert.equal(text.includes('No matches'), n === 0);
      assert.doesNotMatch(text, /truncated/);
    }
  });

  it('honors explicit valid time and falls back to creation time without an FTS index', async () => {
    const start = 1_700_000_000_000;
    const { run } = seedTemporalIssuesFixture(40, (db) => {
      db.exec(`DROP TABLE issues_fts_v2;
               DELETE FROM search_temporal WHERE entity_kind = 'issue';
               INSERT INTO search_temporal(entity_kind, entity_id, valid_at, updated_at)
               VALUES ('issue', 'I1', ${start + 10}, ${start + 10})`);
    });
    const json = JSON.parse(
      await run('search', 'orchid', '--scope', 'issues', '--limit', '20', '--as-of', String(start + 2), '--json'),
    );
    assert.deepEqual(json.hits.map((h: { id: string }) => h.id), ['I2']);
  });

  it('proxy mode RRF-fuses DB and local docs without starving exact workspace hits and paginates via unified --cursor', async () => {
    const dir = tmp.makeDir('leaf-i5327-proxy-rrf-');
    const wsDir = path.join(dir, 'workspace');
    const docsDir = path.join(wsDir, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });

    const kernel = await startCtxKernel({ dir, serverOptions: { groupCommitMs: 2 } });
    try {
      const now = 1_780_000_000_000;
      kernel.db.inTransaction(() => {
        kernel.db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
             VALUES ('root', 'root', 'Root', 'idle', ?, ?)`,
          )
          .run(wsDir, now);
        kernel.db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES ('worker-proxy', 'worker', 'WorkerProxy', 'root', 'idle', ?, ?)`,
          )
          .run(wsDir, now);
        const insIssue = kernel.db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        for (let i = 1; i <= 32; i += 1) {
          const id = `I${8000 + i}`;
          const title = `架构评审记录 #${i}`;
          const body = `第 ${i} 期架构评审历史纪要，用于验证代理模式分页与融合。`;
          const r = insIssue.run(id, 8000 + i, title, body, now - i * 1000, now - i * 1000);
          indexIssueInTx(kernel.db.raw, { rowid: Number(r.lastInsertRowid), id, title, body });
        }
      });

      for (let i = 1; i <= 6; i += 1) {
        const f = path.join(docsDir, `review-doc-${i}.md`);
        fs.writeFileSync(f, `# 本地架构评审文档 ${i}\n\n这里包含架构评审要点 ${i}。\n`, 'utf8');
        const tsSec = (now + i * 1000) / 1000;
        fs.utimesSync(f, tsSec, tsSec);
      }
      const exactDoc = path.join(docsDir, 'exact-proxy-target.md');
      fs.writeFileSync(
        exactDoc,
        '# 唯一精确命中文档\n\n架构评审 EXACT_DOC_STARVATION_TARGET 精确命中测试。\n',
        'utf8',
      );
      const exactSec = (now + 10_000) / 1000;
      fs.utimesSync(exactDoc, exactSec, exactSec);

      // Simulate sandboxed worker: state.db unreadable locally, forced through LEAF_CTX_PROXY_SOCK
      const proxyEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: path.join(dir, 'unreadable-sandbox', 'state.db'),
        LEAF_TRACES_DIR: path.join(dir, 'traces'),
        LEAF_ACTOR_ID: 'worker-proxy',
        LEAF_CTX_PROXY_SOCK: kernel.socketPath,
      });

      // 1. Broad query with full DB (>= limit): docs must be RRF-interleaved, never starved to 0
      const broadRes = await runCtxMain(['search', '架构评审', '--limit', '20', '--json'], {
        env: proxyEnv,
        cwd: wsDir,
      });
      assert.equal(broadRes.exitCode, 0, broadRes.stderr);
      const broadJson = JSON.parse(broadRes.stdout) as {
        hits: Array<{ kind: string; id: string; score?: number }>;
        next: string | null;
        truncated: boolean;
      };
      assert.equal(broadJson.hits.length, 20);
      assert.equal(broadJson.truncated, true);
      assert.ok(broadJson.next && /^f20t\d+$/.test(broadJson.next), `expected unified cursor f20t..., got ${broadJson.next}`);
      const broadDocHits = broadJson.hits.filter((h) => h.kind === 'docs');
      assert.ok(broadDocHits.length > 0, 'proxy mode scope=all must interleave local docs hits via RRF');

      // 2. Multi-term query where DB only matches via Pass-3 OR while local file matches BOTH terms:
      //    exact local file must rank #1 instead of being starved behind 20 DB OR-fallback rows.
      const exactRes = await runCtxMain(
        ['search', '架构评审 EXACT_DOC_STARVATION_TARGET', '--limit', '20', '--json'],
        { env: proxyEnv, cwd: wsDir },
      );
      assert.equal(exactRes.exitCode, 0, exactRes.stderr);
      const exactJson = JSON.parse(exactRes.stdout) as {
        hits: Array<{ kind: string; id: string; file_name?: string; score?: number }>;
      };
      assert.ok(exactJson.hits.length > 0);
      assert.equal(exactJson.hits[0]!.kind, 'docs', 'exact local workspace match must outrank DB Pass-3 OR hits');
      assert.equal(exactJson.hits[0]!.file_name, 'exact-proxy-target.md');

      // 3. Unified cursor pagination across all fused DB + docs hits without duplicates or starvation
      const seenKeys = new Set<string>();
      const collectedDocs = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      while (pages < 10) {
        const args = ['search', '架构评审', '--limit', '10', '--json', ...(cursor ? ['--cursor', cursor] : [])];
        const pageRes = await runCtxMain(args, { env: proxyEnv, cwd: wsDir });
        assert.equal(pageRes.exitCode, 0, pageRes.stderr);
        const pageJson = JSON.parse(pageRes.stdout) as {
          hits: Array<{ kind: string; id: string; file_name?: string }>;
          next: string | null;
          truncated: boolean;
        };
        pages += 1;
        for (const h of pageJson.hits) {
          const key = `${h.kind}:${h.id}`;
          assert.ok(!seenKeys.has(key), `duplicate hit across pages: ${key}`);
          seenKeys.add(key);
          if (h.kind === 'docs' && h.file_name) collectedDocs.add(h.file_name);
        }
        if (!pageJson.next) {
          assert.equal(pageJson.truncated, false);
          break;
        }
        cursor = pageJson.next;
      }
      assert.equal(seenKeys.size, 32 + 7, 'unified pagination must reach all 32 DB issues + 7 local docs');
      assert.equal(collectedDocs.size, 7, 'all 7 local docs must be reachable via unified pagination');
      assert.ok(collectedDocs.has('exact-proxy-target.md'));

      // 4. Docs-only cursor pagination in proxy mode
      const docsP1 = JSON.parse(
        (await runCtxMain(['search', '架构评审', '--scope', 'docs', '--limit', '3', '--json'], { env: proxyEnv, cwd: wsDir })).stdout,
      ) as { hits: Array<{ id: string }>; next: string | null; truncated: boolean };
      assert.equal(docsP1.hits.length, 3);
      assert.equal(docsP1.truncated, true);
      assert.ok(docsP1.next && /^f3t\d+$/.test(docsP1.next));
      const docsP2 = JSON.parse(
        (await runCtxMain(['search', '架构评审', '--scope', 'docs', '--limit', '10', '--cursor', docsP1.next!, '--json'], { env: proxyEnv, cwd: wsDir })).stdout,
      ) as { hits: Array<{ id: string }>; next: string | null; truncated: boolean };
      assert.equal(docsP2.hits.length, 4);
      assert.equal(docsP2.truncated, false);
      assert.equal(docsP2.next, null);
    } finally {
      await kernel.close();
    }
  });
it('accepts a dashed query before trailing search options', async () => {
  const dir = tmp.makeDir('leaf-dashed-query-');
  const db = openKernelDb(path.join(dir, 'state.db'));
  try {
    db.raw.exec('BEGIN');
    const now = Date.now();
    const rowid = Number(db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta) VALUES ('dash-query', 999, '--keep', '', 'todo', 2, ?, ?, '{}')`).run(now, now).lastInsertRowid);
    indexIssueInTx(db.raw, { rowid, id: 'dash-query', title: '--keep', body: '' });
    db.raw.exec('COMMIT');
  } finally { db.close(); }
  const env = makeReadOnlyEnv(dir);
  const result = await runCtxMain(['search', '--keep', '-F', '--scope', 'issues', '--json'], { env, cwd: dir });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok((JSON.parse(result.stdout) as { hits: Array<{ id: string }> }).hits.some(hit => hit.id === 'dash-query'));
});

  it('echoes cli_history source and project path in ctx search and structured header in ctx show', async () => {
    const dir = tmp.makeDir('leaf-cli-history-provenance-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const createdAt = Date.parse('2026-12-28T09:30:00.000Z');
    const historyId = 'cli-history-provenance001';
    const bodyText = 'Investigate websocket backpressure drain\n\n助手结论：Added bounded queue watermark.\n\n涉及文件：src/ws/drain.ts';
    try {
      db.raw.exec('BEGIN');
      const meta = JSON.stringify({
        source: 'codex',
        projectPath: '/work/realtime-hub',
        projectName: 'realtime-hub',
        sessionId: 'codex-s1',
        content: bodyText,
      });
      const rowid = Number(
        db.raw.prepare(`
          INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
          VALUES (?, 'root', NULL, 'system', 'cli_history', ?, NULL, ?, ?)
        `).run(historyId, 'realtime-hub: Investigate websocket backpressure drain', createdAt, meta).lastInsertRowid,
      );
      indexMessageMetaInTx(db.raw, {
        rowid,
        id: historyId,
        role: 'system',
        kind: 'cli_history',
        actorId: 'root',
        summary: 'realtime-hub: Investigate websocket backpressure drain',
        meta,
        isNew: true,
      });
      db.raw.exec('COMMIT');
    } finally {
      db.close();
    }

    const env = makeReadOnlyEnv(dir);
    const searchRes = await runCtxMain(['search', 'backpressure', '--scope', 'messages'], { env, cwd: dir });
    assert.equal(searchRes.exitCode, 0, searchRes.stderr);
    assert.match(searchRes.stdout, /\[message\] cli-history-provenance001 \(cli_history\) \[codex · \/work\/realtime-hub\]/);

    const showText = await runCtxMain(['show', historyId], { env, cwd: dir });
    assert.equal(showText.exitCode, 0, showText.stderr);
    assert.ok(showText.stdout.includes('Source: codex'));
    assert.ok(showText.stdout.includes('Project: /work/realtime-hub'));
    assert.ok(showText.stdout.includes('Timestamp: 2026-12-28T09:30:00.000Z'));
    assert.ok(showText.stdout.includes('Added bounded queue watermark.'));

    const showJson = await runCtxMain(['show', historyId, '--json'], { env, cwd: dir });
    assert.equal(showJson.exitCode, 0, showJson.stderr);
    const parsed = JSON.parse(showJson.stdout) as {
      id: string;
      kind?: string;
      source?: string;
      projectPath?: string;
      createdAt?: number;
      content: string;
    };
    assert.equal(parsed.id, historyId);
    assert.equal(parsed.kind, 'cli_history');
    assert.equal(parsed.source, 'codex');
    assert.equal(parsed.projectPath, '/work/realtime-hub');
    assert.equal(parsed.createdAt, createdAt);
    assert.equal(parsed.content, bodyText);
  });

  it('finds >10,000-char user message and issue reply tails via default ctx search without -F', async () => {
    const dir = tmp.makeDir('leaf-cli-long-prose-tail-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const now = Date.parse('2026-12-29T10:00:00.000Z');
    let mainSeq = 0;
    let replySeq = 0;
    try {
      db.raw.exec('BEGIN');
      const longChat = `${'长篇会议背景与讨论记录明细。'.repeat(800)}\n最终拍板：撤销南岸上线 CLI_SOUTH_REVOKE_99。`;
      const longReply = `${'工单长回复评审与风险排查记录。'.repeat(800)}\n终审决定：拒绝青藤试点 CLI_QINGTENG_REJECT_99。`;
      assert.ok(longChat.length > 10_000);
      assert.ok(longReply.length > 10_000);

      const chatPayload = JSON.stringify({ text: longChat });
      mainSeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
             VALUES ('user', 'root', 'user_message', NULL, ?, ?, ?)`,
          )
          .run(chatPayload, now, now).lastInsertRowid,
      );
      indexInboxInTx(db.raw, {
        seq: mainSeq,
        senderId: 'user',
        targetActorId: 'root',
        refId: null,
        kind: 'user_message',
        payload: chatPayload,
      });

      const replyPayload = JSON.stringify({ text: longReply });
      replySeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
             VALUES ('user', 'root', 'issue_say', 'I99', ?, ?, ?)`,
          )
          .run(replyPayload, now + 1, now + 1).lastInsertRowid,
      );
      indexInboxInTx(db.raw, {
        seq: replySeq,
        senderId: 'user',
        targetActorId: 'root',
        refId: 'I99',
        kind: 'issue_say',
        payload: replyPayload,
      });
      db.raw.exec('COMMIT');
    } finally {
      db.close();
    }

    const env = makeReadOnlyEnv(dir);
    for (const [q, expectedId] of [
      ['撤销南岸上线', `inbox:${mainSeq}`],
      ['CLI_SOUTH_REVOKE_99', `inbox:${mainSeq}`],
      ['拒绝青藤试点', `inbox:${replySeq}`],
      ['CLI_QINGTENG_REJECT_99', `inbox:${replySeq}`],
    ] as const) {
      const jsonRes = await runCtxMain(['search', q, '--scope', 'inbox', '--json'], { env, cwd: dir });
      assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout) as { hits: Array<{ id: string; snippet: string }> };
      assert.deepEqual(parsed.hits.map((h) => h.id), [expectedId], `default ctx search --scope inbox missed ${q}`);
      assert.ok(parsed.hits[0]!.snippet.includes(q), `default ctx search snippet missed ${q}: ${parsed.hits[0]!.snippet}`);

      const textRes = await runCtxMain(['search', q], { env, cwd: dir });
      assert.equal(textRes.exitCode, 0, textRes.stderr);
      assert.ok(textRes.stdout.includes(expectedId), `default ctx search text output missed ${expectedId} for ${q}`);
      assert.ok(textRes.stdout.includes(q), `default ctx search text output missed snippet ${q}`);
    }
  });

});
