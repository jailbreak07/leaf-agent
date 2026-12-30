import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it, type TestContext } from 'node:test';
import { GatewayRoStore } from '../../gateway/src/ro-store.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeStoreEnv } = useTempDirs('leaf-scale-cache-');
const start = 1_800_000_000_000;

function fixture(t: TestContext) {
  const env = makeStoreEnv();
  const writer = openKernelDb(env.dbPath);
  const store = new GatewayRoStore(env);
  t.after(() => {
    store.close();
    writer.close();
  });
  const issue = writer.raw.prepare(
    `INSERT INTO issues(id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
     VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
  );
  const deliverable = writer.raw.prepare(
    `INSERT INTO deliverables(source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
       message_id, from_actor, at, title, human_exposed_at, removed_from_source)
     VALUES ('issue', ?, 0, ?, ?, 'html', 'embed', ?, 'root', ?, ?, ?, 0)`,
  );
  const inbox = writer.raw.prepare(
    `INSERT INTO inbox(target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  function addIssue(i: number, exposed: boolean, closed: boolean, extra = '') {
    const id = `topic-${i}`;
    const file = `deliverables/scale/report-${i}.html`;
    const ts = start + i;
    issue.run(id, i, `Topic ${i}`, `${extra}\n![[${file}|Report ${i}]]`, closed ? 'done' : 'doing', ts, ts, exposed ? ts : null);
    if (exposed) deliverable.run(id, file, `report-${i}.html`, `body:${id}`, ts, `Topic ${i}`, ts);
  }
  function post(target: string, sender: string, kind: string, id: string | null, text: string, at: number, due = at) {
    return Number(inbox.run(target, sender, kind, id, JSON.stringify({ text }), due, at).lastInsertRowid);
  }
  return { env, writer, store, addIssue, post };
}

function timed<T>(fn: () => T): [T, number] {
  const before = performance.now();
  const result = fn();
  return [result, performance.now() - before];
}

describe('artifact and Owner rail cache boundaries', () => {
  it('keeps a 5,000 issue, 50,000 inbox, 2,500 deliverable workspace hot after unrelated writes', t => {
    const { writer, store, addIssue, post } = fixture(t);
    writer.inTransaction(() => {
      const body = 'Review notes and supporting measurements. '.repeat(60);
      for (let i = 1; i <= 5_000; i++) addIssue(i, i <= 2_500, i > 1_250, body);
      for (let i = 1; i <= 35_000; i++) post('worker-b', 'worker-a', 'message', null, 'worker progress', start + i);
      for (let i = 1; i <= 15_000; i++) {
        const owner = i > 10_000;
        const text = i % 25 ? 'plain reply' : `![[deliverables/scale/reply-${i}.md]]`;
        post(owner ? 'root' : 'user', owner ? 'user' : 'root', 'issue_say', `topic-${1 + i % 2_500}`, text, start + i);
      }
    });

    const nowMs = start + 100_000;
    const page = { limit: 50, nowMs };
    const [first, cold] = timed(() => store.listHumanEmbeddedArtifacts(page));
    const [search, query] = timed(() => store.listHumanEmbeddedArtifacts({ ...page, q: 'report' }));
    const [match, lookup] = timed(() => store.listHumanEmbeddedArtifacts({ ...page, path: 'deliverables/scale/report-1300.html' }));
    assert.equal(first.length, 50);
    assert.equal(search.length, 50);
    assert.equal(match[0]?.issueId, 'topic-1300');
    const [rail, initialRail] = timed(() => store.getOwnerLeftRail({ nowMs }));
    assert.equal(rail.counts.totalExposed, 2_500);
    const railToken = store.getOwnerRailFreshnessToken();
    const railSamples: number[] = [];
    const artifactSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      post('worker-b', 'worker-a', 'message', null, 'internal update', nowMs + i);
      const [updated, elapsed] = timed(() => store.getOwnerLeftRail({ nowMs }));
      railSamples.push(elapsed);
      assert.deepStrictEqual(updated, rail);
      assert.equal(store.getOwnerRailFreshnessToken(), railToken);
    }
    writer.inTransaction(() => {
      writer.raw.prepare("UPDATE issues SET title = 'Internal update', updated_at = ? WHERE num = 5000").run(nowMs);
      writer.appendSyncAction('issue', 'topic-5000', 'upsert', {}, nowMs);
    });
    const [afterHiddenEdit, hiddenMs] = timed(() => store.getOwnerLeftRail({ nowMs }));
    assert.deepStrictEqual(afterHiddenEdit, rail);
    assert.equal(store.getOwnerRailFreshnessToken(), railToken);

    // Prime separately so no internal writes are charged to the chat append.
    assert.deepStrictEqual(store.listHumanEmbeddedArtifacts(page), first);
    const artifactToken = store.getHumanArtifactsFreshnessToken();
    for (let i = 0; i < 5; i++) {
      post('user', 'root', 'post', null, 'ordinary chat', nowMs + i);
      const [updated, elapsed] = timed(() => store.listHumanEmbeddedArtifacts(page));
      artifactSamples.push(elapsed);
      assert.deepStrictEqual(updated, first);
    }
    const median = (a: number[]) => a.sort((x, y) => x - y)[2]!;
    const workerMs = median(railSamples);
    const chatMs = median(artifactSamples);
    t.diagnostic(`ms: rail cold ${initialRail.toFixed(2)}, worker ${workerMs.toFixed(2)}, hidden edit ${hiddenMs.toFixed(2)}; ` +
      `gallery cold ${cold.toFixed(2)}, search ${query.toFixed(2)}, path ${lookup.toFixed(2)}, chat ${chatMs.toFixed(2)}`);
    assert.equal(store.getHumanArtifactsFreshnessToken(), artifactToken);
    assert.ok(workerMs < 2, `rail median after worker append was ${workerMs} ms`);
    assert.ok(chatMs < 5, `gallery median after plain chat was ${chatMs} ms`);
  });

  it('matches fresh stores after every step of a seeded mix of visibility, inbox and request changes', t => {
    const { writer, store, env, addIssue, post } = fixture(t);
    writer.inTransaction(() => {
      for (let n = 1; n <= 120; n++) {
        const shared = n === 1 || n === 100 ? `![[deliverables/scale/shared.html|Shared ${n}]]` : '';
        addIssue(n, n <= 100, n > 10, shared);
      }
    });
    let seed = 1729;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    function verify(nowMs: number, step: number) {
      const fresh = new GatewayRoStore(env);
      const label = `step ${step}`;
      try {
        // A read transaction bypasses both projection caches and the first-page shortcut.
        fresh.db.exec('BEGIN');
        const rail = { nowMs, limitRecent: 10 };
        assert.deepStrictEqual(store.getOwnerLeftRail(rail), fresh.getOwnerLeftRail(rail), label);
        for (const filter of [
          {}, { q: 'report' }, { path: 'deliverables/scale/shared.html' },
          { path: 'deliverables/scale/report-22.html' }, { status: 'pending' }, { offset: 77 },
        ]) {
          const opts = { ...filter, limit: 6, lookahead: true, nowMs };
          assert.deepStrictEqual(store.listHumanEmbeddedArtifacts(opts), fresh.listHumanEmbeddedArtifacts(opts),
            `${label} ${JSON.stringify(filter)}`);
        }
      } finally {
        fresh.close();
      }
    }
    verify(start + 200, -1);
    const first = store.listHumanEmbeddedArtifacts({ nowMs: start + 200, limit: 6 });
    assert.equal(first.find(item => item.name === 'shared.html')?.issueId, 'topic-1');
    for (let step = 0; step < 60; step++) {
      const at = start + 201 + step;
      const id = `topic-${1 + random(9)}`;
      const action = step < 10 ? step : random(10);
      writer.inTransaction(() => {
        if (action < 5) {
          const seq = action === 0 ? post('worker-b', 'worker-a', 'message', null, 'internal', at)
            : action === 1 ? post('user', 'root', 'post', null, 'chat', at)
            : action === 2 ? post('user', 'root', 'post', 'topic-120', 'exposes an existing report', at)
            : action === 3 ? post('root', 'user', 'issue_say', id, `deliverables/scale/reply-${step}.md`, at)
            : post('user', 'root', 'issue_say', id, `![[deliverables/scale/due-${step}.md]]`, at, at + 2);
          writer.appendSyncAction('inbox', String(seq), 'upsert', {}, at);
        } else if (action === 5) {
          const hidden = `topic-${101 + random(18)}`;
          writer.raw.prepare('UPDATE issues SET owner_exposed_at = ? WHERE id = ?').run(at, hidden);
          writer.appendSyncAction('issue', hidden, 'upsert', {}, at);
        } else {
          if (action === 6 || action === 7) {
            const status = action === 6 ? 'done' : 'doing';
            writer.raw.prepare('UPDATE issues SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id);
            if (status === 'done') writer.raw.prepare(
              "INSERT INTO issue_close_events(issue_id, status, summary, closed_by, created_at) VALUES (?, 'done', ?, 'root', ?)",
            ).run(id, `deliverables/scale/closed-${step}.md`, at);
          } else if (action === 8) {
            const seq = post('user', 'root', 'issue.request', id, 'confirm', at);
            writer.raw.prepare(
              "INSERT INTO owner_requests(inbox_seq, issue_id, request_num, sender_id, summary, created_at) VALUES (?, ?, ?, 'root', 'confirm', ?)",
            ).run(seq, id, step + 1, at);
          } else {
            writer.raw.prepare('UPDATE owner_requests SET resolved_at = ? WHERE issue_id = ?').run(at, id);
            writer.raw.prepare(
              `INSERT INTO owner_issue_state(issue_id, last_read_seq, last_read_at, updated_at)
               VALUES (?, (SELECT MAX(seq) FROM inbox), ?, ?)
               ON CONFLICT(issue_id) DO UPDATE SET last_read_seq = excluded.last_read_seq, last_read_at = excluded.last_read_at`,
            ).run(id, at, at);
          }
          writer.appendSyncAction('issue', id, 'upsert', {}, at);
        }
      });
      verify(at, step);
    }
  });
});
