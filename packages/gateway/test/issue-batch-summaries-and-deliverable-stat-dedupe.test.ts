import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inspectDeliverableMeta } from '../src/deliverables/readers.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

interface FsSyscallCounts {
  realpathSync: number;
  readdirSync: number;
  readFileSync: number;
}

async function measureFsCalls<T>(fn: () => Promise<T>): Promise<{ result: T; counts: FsSyscallCounts }> {
  const counts: FsSyscallCounts = { realpathSync: 0, readdirSync: 0, readFileSync: 0 };
  const origRealpath = fs.realpathSync;
  const origReaddir = fs.readdirSync;
  const origReadFile = fs.readFileSync;
  fs.realpathSync = Object.assign(
    ((...args: Parameters<typeof fs.realpathSync>) => {
      counts.realpathSync += 1;
      return origRealpath(...args);
    }) as typeof fs.realpathSync,
    origRealpath,
  );
  fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
    counts.readdirSync += 1;
    return origReaddir(...args);
  }) as typeof fs.readdirSync;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    counts.readFileSync += 1;
    return origReadFile(...args);
  }) as typeof fs.readFileSync;
  try {
    const result = await fn();
    return { result, counts };
  } finally {
    fs.realpathSync = origRealpath;
    fs.readdirSync = origReaddir;
    fs.readFileSync = origReadFile;
  }
}

describe('Batch lightweight issue summaries and request-scoped deliverable stat dedupe', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function bootMultiRootStack(prefix: string): Promise<{
    stack: GatewayStackHandle;
    roots: string[];
    outsideDir: string;
  }> {
    const baseDir = makeTmpDir(prefix);
    const roots = [
      path.join(baseDir, 'work-root-1'),
      path.join(baseDir, 'work-root-2'),
      path.join(baseDir, 'work-root-3'),
      path.join(baseDir, 'work-root-4'),
      path.join(baseDir, 'work-root-5'),
    ];
    for (const root of roots) {
      fs.mkdirSync(path.join(root, 'Master'), { recursive: true });
      fs.mkdirSync(path.join(root, 'sibling-a'), { recursive: true });
      fs.mkdirSync(path.join(root, 'sibling-b'), { recursive: true });
    }
    const outsideDir = path.join(baseDir, 'outside-secret-zone');
    fs.mkdirSync(outsideDir, { recursive: true });

    const stack = await startGatewayStack({
      prefix: `${prefix}stack-`,
      kernelOptions: { groupCommitMs: 2 },
      gatewayOptions: {
        authPassphrase: 'owner-secret',
        workFileRoots: roots,
      },
    });
    cleanups.push(async () => {
      await stack.cleanup();
      fs.rmSync(baseDir, { recursive: true, force: true });
    });
    return { stack, roots, outsideDir };
  }

  it('GET /api/issues?ids=... serves 20 starred closed summaries with zero realpathSync, minimal SQL, and strict visibility parity', async () => {
    const { stack, roots } = await bootMultiRootStack('leaf-batch-http-');
    const authHeaders = { Authorization: 'Bearer owner-secret' };
    const now = Date.now() - 120_000;
    const oldTime = new Date(Date.now() - 5_000);

    const longBody = `# Detailed Report\n\n${'Comprehensive benchmark summary line for testing payload size. '.repeat(60)}\n`;
    assert.ok(longBody.length > 3_500);

    stack.db.inTransaction(() => {
      stack.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?),
                ('w1', 'worker', 'Worker', 'idle', -1, 0, ?)`,
      ).run(now, now);

      const insIssue = stack.db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insState = stack.db.raw.prepare(
        `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at)
         VALUES (?, 1, ?, 0, 1, '{}', ?)`,
      );

      for (let i = 1; i <= 20; i += 1) {
        const id = `I${i}`;
        const delivDir = path.join(roots[0]!, 'Master', 'deliverables', id);
        fs.mkdirSync(delivDir, { recursive: true });
        const filePath = path.join(delivDir, 'report.html');
        fs.writeFileSync(filePath, `<!doctype html><title>Report ${i}</title><h1>Report ${i}</h1>`, 'utf8');
        fs.utimesSync(filePath, oldTime, oldTime);

        const body = `${longBody}![[deliverables/${id}/report.html]]`;
        insIssue.run(id, i, `Starred closed ${i}`, body, 'done', 2, 'root', 'user', now + i, now + i + 10, now + i, '{}');
        insState.run(id, now + i + 10, now + i + 10);
      }

      // Internal unexposed issue (must be excluded by state=handled)
      insIssue.run('I21', 21, 'Internal hidden issue', 'internal only', 'done', 2, 'w1', 'root', now + 500, now + 510, null, '{}');
      // Open owner-exposed issue
      insIssue.run('I22', 22, 'Active open issue', 'open body', 'doing', 1, 'root', 'user', now + 600, now + 610, now + 600, '{}');
    });

    const ids20 = Array.from({ length: 20 }, (_, i) => `I${i + 1}`);

    // Measure 20 individual detail calls (old N+1 pattern)
    const detailMeasure = await measureFsCalls(async () => {
      let totalBytes = 0;
      for (const id of ids20) {
        const res = await fetch(`${stack.baseUrl}/api/issues/${id}?replies=none`, { headers: authHeaders });
        assert.equal(res.status, 200);
        const text = await res.text();
        totalBytes += Buffer.byteLength(text, 'utf8');
      }
      return totalBytes;
    });

    // Measure 1 batch summary call (new lightweight endpoint)
    const batchMeasure = await measureFsCalls(async () => {
      const res = await fetch(`${stack.baseUrl}/api/issues?ids=${ids20.join(',')}`, { headers: authHeaders });
      assert.equal(res.status, 200);
      const text = await res.text();
      return { text, json: JSON.parse(text) as { issues: Array<Record<string, unknown>>; total: number; counts: { open: number; closed: number } } };
    });

    assert.equal(batchMeasure.result.json.issues.length, 20);
    assert.equal(batchMeasure.result.json.total, 20);
    assert.deepEqual(batchMeasure.result.json.counts, { open: 1, closed: 21 });
    assert.equal(batchMeasure.counts.realpathSync, 0, 'Batch summaries must perform zero realpathSync calls');
    assert.equal(batchMeasure.counts.readdirSync, 0, 'Batch summaries must perform zero readdirSync calls');
    assert.equal(batchMeasure.counts.readFileSync, 0, 'Batch summaries must perform zero readFileSync calls');

    for (const item of batchMeasure.result.json.issues) {
      assert.equal(item.body, undefined, 'Batch summary must omit full body by default');
      assert.equal(item.bodies, undefined);
      assert.equal(item.issue, undefined);
      assert.equal(item.starred, true);
    }

    const batchBytes = Buffer.byteLength(batchMeasure.result.text, 'utf8');
    assert.ok(
      detailMeasure.result >= batchBytes * 10,
      `Expected batch payload (${batchBytes} B) to be >=10x smaller than 20 individual detail payloads (${detailMeasure.result} B)`,
    );

    // Visibility & scope filter parity (exact match against GET /api/issues?state=handled)
    const handledListRes = await fetchJson(`${stack.baseUrl}/api/issues?state=handled&limit=100`, { headers: authHeaders });
    assert.equal(handledListRes.status, 200);
    const handledListIds = new Set((handledListRes.body.issues as Array<{ id: string }>).map((it) => it.id));
    const handledRes = await fetchJson(`${stack.baseUrl}/api/issues?ids=I1,I21,I22&state=handled`, { headers: authHeaders });
    assert.equal(handledRes.status, 200);
    assert.deepEqual(
      (handledRes.body.issues as Array<{ id: string }>).map((it) => it.id),
      ['I1', 'I21', 'I22'].filter((id) => handledListIds.has(id)),
      'state=handled batch query must match GET /api/issues?state=handled visibility exactly',
    );
    assert.deepEqual(
      (handledRes.body.issues as Array<{ id: string }>).map((it) => it.id),
      ['I1'],
      'state=handled batch query must exclude internal unexposed I21 and unhandled open I22',
    );

    const openOnlyRes = await fetchJson(`${stack.baseUrl}/api/issues?ids=I1,I22&state=open`, { headers: authHeaders });
    assert.equal(openOnlyRes.status, 200);
    assert.deepEqual((openOnlyRes.body.issues as Array<{ id: string }>).map((it) => it.id), ['I22']);

    const closedOnlyRes = await fetchJson(`${stack.baseUrl}/api/issues?ids=I1,I22&state=closed`, { headers: authHeaders });
    assert.equal(closedOnlyRes.status, 200);
    assert.deepEqual((closedOnlyRes.body.issues as Array<{ id: string }>).map((it) => it.id), ['I1']);

    // Validation bounds & auth
    const emptyIds = await fetchJson(`${stack.baseUrl}/api/issues?ids=`, { headers: authHeaders });
    assert.equal(emptyIds.status, 400);

    const badId = await fetchJson(`${stack.baseUrl}/api/issues?ids=I1,../etc/passwd`, { headers: authHeaders });
    assert.equal(badId.status, 400);

    const tooManyIds = Array.from({ length: 101 }, (_, i) => `I${i + 1}`).join(',');
    const overLimit = await fetchJson(`${stack.baseUrl}/api/issues?ids=${tooManyIds}`, { headers: authHeaders });
    assert.equal(overLimit.status, 400);

    const unauth = await fetchJson(`${stack.baseUrl}/api/issues?ids=I1`);
    assert.equal(unauth.status, 401);
  });

  it('GET /api/issues/:id?replies=none deduplicates realpathSync & readdirSync >5x on 80 deliverables with identical payload, fresh edits, and traversal rejection', async () => {
    const { stack, roots, outsideDir } = await bootMultiRootStack('leaf-detail-dedupe-');
    const authHeaders = { Authorization: 'Bearer owner-secret' };
    const now = Date.now() - 120_000;
    const settledTime = new Date(Date.now() - 5_000);

    const delivDir = path.join(roots[0]!, 'Master', 'deliverables', 'I80');
    fs.mkdirSync(delivDir, { recursive: true });

    const filePaths: string[] = [];
    const embedLines: string[] = [];
    for (let i = 1; i <= 80; i += 1) {
      const name = `report-${String(i).padStart(2, '0')}.html`;
      const abs = path.join(delivDir, name);
      fs.writeFileSync(abs, `<!doctype html><title>Deliverable ${i}</title><p>Content ${i}</p>`, 'utf8');
      fs.utimesSync(abs, settledTime, settledTime);
      filePaths.push(abs);
      embedLines.push(`![[deliverables/I80/${name}]]`);
    }

    // Add outside secret file + traversal & symlink escape attempts inside the issue body
    const secretFile = path.join(outsideDir, 'secret.html');
    fs.writeFileSync(secretFile, '<!doctype html><title>TOP SECRET</title><p>DO NOT LEAK</p>', 'utf8');
    fs.utimesSync(secretFile, settledTime, settledTime);

    const escapeLink = path.join(delivDir, 'escape-symlink.html');
    fs.symlinkSync(secretFile, escapeLink);

    const body = [
      '# Multi-deliverable benchmark issue',
      ...embedLines,
      '![[deliverables/I80/../../outside-secret-zone/secret.html]]',
      '![[deliverables/I80/escape-symlink.html]]',
    ].join('\n');

    stack.db.inTransaction(() => {
      stack.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?)`,
      ).run(now);
      stack.db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES ('I80', 80, '80 deliverables issue', ?, 'doing', 1, 'root', 'user', ?, ?, ?, '{}')`,
      ).run(body, now, now, now);
    });

    // 1. Measure un-memoized standalone baseline across the 80 files (simulating pre-fix per-file inspectMeta)
    const baseline = await measureFsCalls(async () => {
      const metas = [];
      for (let i = 1; i <= 80; i += 1) {
        const rel = `deliverables/I80/report-${String(i).padStart(2, '0')}.html`;
        metas.push(inspectDeliverableMeta(rel, 'html', { roots }));
      }
      return metas;
    });

    // 2. Measure cold HTTP GET /api/issues/I80?replies=none with request-scoped dedupe
    const cold = await measureFsCalls(async () => {
      const res = await fetchJson(`${stack.baseUrl}/api/issues/I80?replies=none`, { headers: authHeaders });
      assert.equal(res.status, 200);
      return res.body;
    });

    // 3. Measure warm cached re-fetch HTTP GET /api/issues/I80?replies=none
    const warm = await measureFsCalls(async () => {
      const res = await fetchJson(`${stack.baseUrl}/api/issues/I80?replies=none`, { headers: authHeaders });
      assert.equal(res.status, 200);
      return res.body;
    });

    // Verify >5x reduction on both realpathSync and readdirSync (both cold and warm vs baseline)
    assert.ok(
      baseline.counts.realpathSync >= cold.counts.realpathSync * 5,
      `Expected cold realpathSync (${cold.counts.realpathSync}) to be >5x fewer than un-memoized baseline (${baseline.counts.realpathSync})`,
    );
    assert.ok(
      baseline.counts.readdirSync >= cold.counts.readdirSync * 5,
      `Expected cold readdirSync (${cold.counts.readdirSync}) to be >5x fewer than un-memoized baseline (${baseline.counts.readdirSync})`,
    );
    assert.ok(
      baseline.counts.realpathSync >= warm.counts.realpathSync * 5,
      `Expected warm realpathSync (${warm.counts.realpathSync}) to be >5x fewer than un-memoized baseline (${baseline.counts.realpathSync})`,
    );
    assert.ok(
      baseline.counts.readdirSync >= warm.counts.readdirSync * 5,
      `Expected warm readdirSync (${warm.counts.readdirSync}) to be >5x fewer than un-memoized baseline (${baseline.counts.readdirSync})`,
    );

    // Verify 100% identical payload metadata for all 80 valid deliverables
    const coldFiles = cold.result.files as Array<{ target: string; hash?: string; size?: number; fileMtime?: number }>;
    const warmFiles = warm.result.files as Array<{ target: string; hash?: string; size?: number; fileMtime?: number }>;
    assert.deepEqual(warmFiles, coldFiles);

    for (let i = 1; i <= 80; i += 1) {
      const target = `deliverables/I80/report-${String(i).padStart(2, '0')}.html`;
      const expected = baseline.result[i - 1]!;
      const actual = coldFiles.find((f) => f.target === target);
      assert.ok(actual, `Missing file entry for ${target}`);
      assert.equal(actual.hash, expected.hash);
      assert.equal(actual.size, expected.size);
      assert.equal(actual.fileMtime, expected.mtimeMs);
    }

    // Security: traversal and escaping symlink MUST NOT resolve to any hash/size/mtime
    const escapeEntry = coldFiles.find((f) => f.target.includes('escape-symlink.html'));
    assert.ok(escapeEntry, 'Escaping symlink link still appears as raw embed entry without inspected metadata');
    assert.equal(escapeEntry.hash, undefined, 'Escaping symlink must never be inspected');
    assert.equal(escapeEntry.size, undefined, 'Escaping symlink must never expose outside file size');

    const traversalEntry = coldFiles.find((f) => f.target.includes('outside-secret-zone'));
    if (traversalEntry) {
      assert.equal(traversalEntry.hash, undefined, 'Traversal path must never be inspected');
      assert.equal(traversalEntry.size, undefined, 'Traversal path must never expose outside file size');
    }

    // Freshness across separate requests:
    // A) In-place edit of report-01.html is immediately reflected on the very next request
    const editedPath = filePaths[0]!;
    const oldHash = coldFiles.find((f) => f.target === 'deliverables/I80/report-01.html')!.hash!;
    const newContent = '<!doctype html><title>Updated 01</title><p>Updated body payload for freshness check</p>';
    fs.writeFileSync(editedPath, newContent, 'utf8');
    const newerSettledTime = new Date(Date.now() - 2_000);
    fs.utimesSync(editedPath, newerSettledTime, newerSettledTime);

    const afterEdit = await fetchJson(`${stack.baseUrl}/api/issues/I80?replies=none`, { headers: authHeaders });
    assert.equal(afterEdit.status, 200);
    const editedFileEntry = (afterEdit.body.files as Array<{ target: string; hash?: string; size?: number }>)
      .find((f) => f.target === 'deliverables/I80/report-01.html');
    assert.ok(editedFileEntry?.hash && editedFileEntry.hash !== oldHash, 'In-place edit must invalidate detail cache immediately');
    assert.equal(editedFileEntry.size, Buffer.byteLength(newContent, 'utf8'));

    // B) Deleting report-02.html is immediately reflected on the very next request
    fs.unlinkSync(filePaths[1]!);
    const afterDelete = await fetchJson(`${stack.baseUrl}/api/issues/I80?replies=none`, { headers: authHeaders });
    assert.equal(afterDelete.status, 200);
    const deletedFileEntry = (afterDelete.body.files as Array<{ target: string; hash?: string; size?: number }>)
      .find((f) => f.target === 'deliverables/I80/report-02.html');
    assert.equal(deletedFileEntry?.hash, undefined, 'Deleted file must no longer report cached hash');
    assert.equal(deletedFileEntry?.size, undefined, 'Deleted file must no longer report cached size');

    // C) Replacing report-03.html with an escaping symlink is immediately rejected on the very next request
    fs.unlinkSync(filePaths[2]!);
    fs.symlinkSync(secretFile, filePaths[2]!);
    const afterSymlinkSwap = await fetchJson(`${stack.baseUrl}/api/issues/I80?replies=none`, { headers: authHeaders });
    assert.equal(afterSymlinkSwap.status, 200);
    const swappedFileEntry = (afterSymlinkSwap.body.files as Array<{ target: string; hash?: string; size?: number }>)
      .find((f) => f.target === 'deliverables/I80/report-03.html');
    assert.equal(swappedFileEntry?.hash, undefined, 'Symlink swap to outside file must be immediately rejected');
    assert.equal(swappedFileEntry?.size, undefined, 'Symlink swap to outside file must not leak file size');

    // D) Switching workFileRoots between requests resolves against the new root without cross-request leakage
    const altRoot = roots[1]!;
    const altDir = path.join(altRoot, 'Master', 'deliverables', 'I80');
    fs.mkdirSync(altDir, { recursive: true });
    const altFile = path.join(altDir, 'report-04.html');
    const altContent = '<!doctype html><title>Alt Root 04</title><p>Switched workspace root content</p>';
    fs.writeFileSync(altFile, altContent, 'utf8');
    fs.utimesSync(altFile, settledTime, settledTime);

    const switchedDetail = stack.gateway.store.getIssueDetail('I80', {
      workFileRoots: [altRoot],
      repliesMode: 'none',
    });
    assert.ok(switchedDetail);
    const switchedEntry = (switchedDetail.files as Array<{ target?: string; hash?: string; size?: number }>)
      .find((f) => f.target === 'deliverables/I80/report-04.html');
    assert.equal(switchedEntry?.size, Buffer.byteLength(altContent, 'utf8'));
    const unswitchedOnlyEntry = (switchedDetail.files as Array<{ target?: string; hash?: string; size?: number }>)
      .find((f) => f.target === 'deliverables/I80/report-05.html');
    assert.equal(unswitchedOnlyEntry?.hash, undefined, 'Files only in previous root must not leak after workspace switch');
  });
});
