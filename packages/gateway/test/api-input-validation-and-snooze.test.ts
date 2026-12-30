import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseGatewayRequestUrl, parseOptionalInt } from '../src/routes/context.ts';
import { parsePriority } from '../src/routes/issues-verbs.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { resolveModelProviderFromEnv } from '../../runner/src/host-turn-env.ts';
import { providerRoute } from '../../runner/src/controlled-provider-proxy.ts';
import { startGatewayStack } from './helpers/stack.ts';

function rawHttpRequest(
  port: number,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Gateway API input validation, notes cap, settings bounds, and URL normalization', () => {
  it('enforces strict integer query parsing and normalizes leading //api/... paths', () => {
    assert.equal(parseOptionalInt(null), undefined);
    assert.equal(parseOptionalInt(''), undefined);
    assert.equal(parseOptionalInt('  '), undefined);
    assert.equal(parseOptionalInt('0'), 0);
    assert.equal(parseOptionalInt('42'), 42);
    assert.equal(parseOptionalInt(' -7 '), -7);
    assert.equal(parseOptionalInt('+12'), 12);
    assert.equal(parseOptionalInt('10abc'), undefined);
    assert.equal(parseOptionalInt('12.5'), undefined);
    assert.equal(parseOptionalInt('0x10'), undefined);
    assert.equal(parseOptionalInt('10 20'), undefined);
    assert.equal(parseOptionalInt('999999999999999999999999'), undefined);

    const parsed = parseGatewayRequestUrl({
      url: '//api/issues?limit=5',
      headers: { host: '127.0.0.1:3140' },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.pathname, '/api/issues');
      assert.equal(parsed.url.searchParams.get('limit'), '5');
    }

    const triple = parseGatewayRequestUrl({
      url: '///api/notes?offset=1',
      headers: { host: '127.0.0.1:3140' },
    });
    assert.equal(triple.ok, true);
    if (triple.ok) {
      assert.equal(triple.pathname, '/api/notes');
      assert.equal(triple.url.searchParams.get('offset'), '1');
    }

    assert.equal(parsePriority(0), 0);
    assert.equal(parsePriority(4), 4);
    assert.equal(parsePriority('0'), 0);
    assert.equal(parsePriority('4'), 4);
    assert.equal(parsePriority('p0'), 0);
    assert.equal(parsePriority('high'), 1);
    assert.equal(parsePriority(-1), null);
    assert.equal(parsePriority(5), null);
    assert.equal(parsePriority(1.5), null);
    assert.equal(parsePriority('5'), null);
    assert.equal(parsePriority('99'), null);
    assert.equal(parsePriority('invalid'), null);
  });

  it('validates issue priority bounds, provider-keys, notes cap & unpin, gatewayPort, and //api/... routing', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-api-validation-',
      createWorkDir: true,
      seed(db, paths) {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', ?, -1, 0, ?)`,
          )
          .run(paths.workDir, now);
      },
      gatewayOptions: (paths) => ({
        providerKeysPath: path.join(paths.dir, 'provider-keys.json'),
      }),
    });
    t.after(stack.cleanup);

    // 1. Issue priority bounds (0..4 integer or valid priority name)
    for (const badPriority of [-1, 5, 1.5, '99', 'unknown']) {
      const badCreate = await postJson(`${stack.baseUrl}/api/issues`, {
        title: 'Bad priority issue',
        priority: badPriority,
      });
      assert.equal(badCreate.status, 400, `Expected 400 for POST priority=${String(badPriority)}`);
    }

    const created = await postJson<{ ok: boolean; issue: { id: string; priority: number } }>(
      `${stack.baseUrl}/api/issues`,
      { title: 'Valid priority issue', priority: 0 },
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.issue.priority, 0);
    const issueId = created.body.issue.id;

    for (const badPriority of [-1, 5, 2.5, '5', 'bogus']) {
      const badUpdate = await fetchJson(`${stack.baseUrl}/api/issues/${encodeURIComponent(issueId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: badPriority }),
      });
      assert.equal(badUpdate.status, 400, `Expected 400 for PUT priority=${String(badPriority)}`);
    }

    const goodUpdate = await fetchJson<{ ok: boolean; issue: { priority: number } }>(
      `${stack.baseUrl}/api/issues/${encodeURIComponent(issueId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: 4 }),
      },
    );
    assert.equal(goodUpdate.status, 200);
    assert.equal(goodUpdate.body.issue.priority, 4);

    // 2. Deleted /snooze, /rate, /requests, and /requests/resolve endpoints return 404
    for (const [method, suffix] of [
      ['POST', 'snooze'],
      ['POST', 'rate'],
      ['GET', 'requests'],
      ['POST', 'requests/resolve'],
    ] as const) {
      const retired = await fetchJson(`${stack.baseUrl}/api/issues/${encodeURIComponent(issueId)}/${suffix}`, {
        method,
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      });
      assert.equal(retired.status, 404, `Expected 404 for retired ${method} /api/issues/:id/${suffix}`);
    }

    // 3. Unknown provider-keys returns 400
    for (const payload of [
      { provider: 'nonexistent', apiKey: 'sk-test-unknown-provider' },
      { protocol: 'bogus-proto', apiKey: 'sk-test-unknown-provider' },
      { providerKind: 'invalid-kind', apiKey: 'sk-test-unknown-provider' },
    ]) {
      const res = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, payload);
      assert.equal(res.status, 400, `Expected 400 for provider-keys=${JSON.stringify(payload)}`);
    }

    // 4. Notes 65,536-char cap and PUT systemPin: false
    const local = await postJson(stack.baseUrl + '/api/settings/provider-keys', {
      baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b',
    });
    assert.equal(local.status, 200);
    const { provider } = resolveModelProviderFromEnv({
      LEAF_PROVIDER_KEYS_FILE: path.join(stack.dir, 'provider-keys.json'),
      OPENAI_API_KEY: 'unrelated-cloud-key',
    });
    assert.ok(provider);
    const route = providerRoute(provider, 'qwen3:8b');
    assert.equal(route.localFree, true);
    assert.equal(route.endpoint.apiKey, '');
    assert.equal(await route.endpoint.resolveUrl(), 'http://127.0.0.1:11434/v1');

    const oversizedPost = await postJson(`${stack.baseUrl}/api/notes`, { text: 'a'.repeat(65_537) });
    assert.equal(oversizedPost.status, 413);

    const maxSizePost = await postJson<{ ok: boolean; id: string }>(`${stack.baseUrl}/api/notes`, {
      text: 'b'.repeat(65_536),
    });
    assert.equal(maxSizePost.status, 200);
    const noteId = maxSizePost.body.id;
    assert.ok(noteId);

    const oversizedPut = await fetchJson(`${stack.baseUrl}/api/notes/${encodeURIComponent(noteId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'c'.repeat(65_537) }),
    });
    assert.equal(oversizedPut.status, 413);

    const unpinPut = await fetchJson<{ ok: boolean; id: string }>(
      `${stack.baseUrl}/api/notes/${encodeURIComponent(noteId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Now unpinned note content', systemPin: false }),
      },
    );
    assert.equal(unpinPut.status, 200);
    assert.equal(unpinPut.body.id, noteId);

    const pinnedList = await fetchJson<{ notes: Array<{ id: string }> }>(`${stack.baseUrl}/api/notes?systemPin=true`);
    assert.equal(pinnedList.status, 200);
    assert.equal(
      pinnedList.body.notes.some((n) => n.id === noteId),
      false,
      'Note updated with PUT systemPin: false must no longer appear in pinned notes',
    );
    const noteDetail = await fetchJson<{ note: { id: string; text: string; systemPin?: boolean } }>(
      `${stack.baseUrl}/api/notes/${encodeURIComponent(noteId)}`,
    );
    assert.equal(noteDetail.status, 200);
    assert.equal(noteDetail.body.note.text, 'Now unpinned note content');
    assert.notEqual(noteDetail.body.note.systemPin, true);

    // 5. Settings gatewayPort 1..65535 validation
    for (const badPatch of [
      { gatewayPort: 0 },
      { gatewayPort: -1 },
      { gatewayPort: 65_536 },
      { gatewayPort: 3140.5 },
      { gatewayPort: '3140' },
      { 'gatewayPort::worker-1': 3140 },
    ]) {
      const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPatch),
      });
      assert.equal(res.status, 400, `Expected 400 for settings patch=${JSON.stringify(badPatch)}`);
    }

    for (const validPort of [1, 3140, 65_535]) {
      const res = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gatewayPort: validPort }),
      });
      assert.equal(res.status, 200, `Expected 200 for gatewayPort=${validPort}`);
    }

    // 6. Strict integer query params & //api/... normalization over live HTTP socket
    const slashRes = await rawHttpRequest(stack.port, '//api/issues?limit=10abc');
    assert.equal(slashRes.status, 200, `Expected 200 for //api/issues, got ${slashRes.status}: ${slashRes.body}`);
    const parsedIssues = JSON.parse(slashRes.body) as { issues: Array<{ id: string }> };
    assert.ok(Array.isArray(parsedIssues.issues));
    assert.ok(parsedIssues.issues.some((item) => item.id === issueId));
  });
});
