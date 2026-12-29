import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  readTrace,
} from '../../kernel/src/index.ts';
import { sanitizeOutboundText } from '../../node/src/index.ts';
import {
  findSecretViolation,
  redactSecrets,
} from '../../platform/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function queryFtsCount(db: ReturnType<typeof openKernelDb>, term: string): number {
  const escaped = term.replace(/"/g, '""');
  const row = db.raw
    .prepare(`SELECT COUNT(*) AS n FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
    .get(`"${escaped}"`) as { n: number };
  return Number(row.n);
}

describe('secret-guard leaf_session/Cookie/Authorization:Token + Kernel messages_meta/FTS5 redaction E2E', () => {
  it('keeps executable HTML PIN expressions intact while redacting real numeric PINs', () => {
    const html = [
      '<script>const a={pin:{x:.22,y:.28}};</script>',
      '<script>const b={pin:{x:r.width?Math.min(1,.5):.5,y:Math.max(0,.2)}};</script>',
      '<script>const c=`pin=${Math.round((n.pin?.x||.5)*100)}%`;</script>',
    ].join('');
    assert.equal(redactSecrets(html), html);

    for (const input of [
      'pin=1234',
      'pin=123456789012',
      'PIN: \'049281\'',
      'pin="049281"',
      '{"pin":839201}',
      '{"pin":"839201"}',
      '?pin=123456&mode=compact',
      'X-Pin: 123456',
    ]) {
      const redacted = redactSecrets(input);
      assert.equal(redacted.includes('[REDACTED]'), true, `PIN must redact: ${input}`);
      assert.equal(findSecretViolation(redacted), null);
    }
    for (const source of ['pin=.22', 'pin=-1', 'pin===value', 'pin=[1,2,3]', 'pin=(x + y)', 'pin=123', 'pin=1234567890123']) {
      assert.equal(redactSecrets(source), source, `inline source must remain intact: ${source}`);
    }
  });

  it('GatewayAuth.signSessionToken tokens, Cookie/Set-Cookie headers, and Authorization: Token are blocked and redacted across secret-guard and sanitizeOutboundText', () => {
    const tmpDir = makeTmpDir('leaf-i5341-auth-');
    try {
      const cfg = loadGatewayConfig(
        {
          stateDbPath: path.join(tmpDir, 'state.db'),
          requireAuth: true,
          authPassphrase: 'i5341-test-owner-passphrase',
          editorToken: 'i5341-test-editor-token',
          sessionSecret: 'i5341-test-session-secret-0123456789abcdef',
        },
        { LEAF_DATA_DIR: tmpDir },
      );
      const auth = new GatewayAuth(cfg, {});
      const ownerToken = auth.signSessionToken('owner');
      const editorToken = auth.signSessionToken('editor');
      const authToken = 'tok_live_0123456789abcdef0123456789';

      assert.match(ownerToken, /^owner\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
      assert.match(editorToken, /^editor\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);

      const cases: ReadonlyArray<{
        label: string;
        input: string;
        secret: string;
        expectedRedacted: string;
      }> = [
        {
          label: 'Cookie header with real owner leaf_session',
          input: `Cookie: leaf_session=${ownerToken}`,
          secret: ownerToken,
          expectedRedacted: 'Cookie: leaf_session=[REDACTED]',
        },
        {
          label: 'Set-Cookie header with real owner leaf_session',
          input: `Set-Cookie: leaf_session=${ownerToken}; Path=/; HttpOnly; SameSite=Lax`,
          secret: ownerToken,
          expectedRedacted: 'Set-Cookie: leaf_session=[REDACTED]; Path=/; HttpOnly; SameSite=Lax',
        },
        {
          label: 'Set-Cookie header with real editor leaf_session',
          input: `Set-Cookie: leaf_session=${editorToken}; Path=/; HttpOnly; SameSite=Lax`,
          secret: editorToken,
          expectedRedacted: 'Set-Cookie: leaf_session=[REDACTED]; Path=/; HttpOnly; SameSite=Lax',
        },
        {
          label: 'Bare leaf_session= assignment',
          input: `leaf_session=${ownerToken}`,
          secret: ownerToken,
          expectedRedacted: 'leaf_session=[REDACTED]',
        },
        {
          label: 'Standalone real leaf_session token',
          input: `debug token ${editorToken} end`,
          secret: editorToken,
          expectedRedacted: 'debug token [REDACTED] end',
        },
        {
          label: 'Generic Cookie multi-pair header',
          input: 'Cookie: session=abc123def456; csrf=xyz789 | Status: 200',
          secret: 'abc123def456',
          expectedRedacted: 'Cookie: session=[REDACTED]; csrf=[REDACTED] | Status: 200',
        },
        {
          label: 'Generic Set-Cookie header',
          input: 'Set-Cookie: sid=secret999; HttpOnly; SameSite=Lax',
          secret: 'secret999',
          expectedRedacted: 'Set-Cookie: sid=[REDACTED]; HttpOnly; SameSite=Lax',
        },
        {
          label: 'Authorization: Token header',
          input: `Authorization: Token ${authToken}`,
          secret: authToken,
          expectedRedacted: 'Authorization: Token [REDACTED]',
        },
      ];

      for (const tc of cases) {
        const violation = findSecretViolation(tc.input);
        assert.ok(violation, `${tc.label}: findSecretViolation must reject`);

        const redacted = redactSecrets(tc.input);
        assert.equal(redacted, tc.expectedRedacted, `${tc.label}: unexpected redactSecrets output`);
        assert.equal(redacted.includes(tc.secret), false, `${tc.label}: raw secret leaked in redactSecrets`);
        assert.equal(findSecretViolation(redacted), null, `${tc.label}: redacted output must be clean`);

        const outbound = sanitizeOutboundText(tc.input);
        assert.equal(outbound, tc.expectedRedacted, `${tc.label}: unexpected sanitizeOutboundText output`);
        assert.equal(outbound.includes(tc.secret), false, `${tc.label}: raw secret leaked in sanitizeOutboundText`);
      }

      // Benign non-credential controls pass cleanly without false positives
      for (const benign of [
        'Auth design note: cookie: SameSite=Lax; HttpOnly prevents CSRF.',
        'Set-Cookie: leaf_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
        'Authorization: Token required',
        'cookie_name=leaf_session leaf_session_ttl_ms=2592000000',
      ]) {
        assert.equal(findSecretViolation(benign), null);
        assert.equal(redactSecrets(benign), benign);
        assert.equal(sanitizeOutboundText(benign), benign);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('real KernelServer note.create/pin/unpin, compact.commit, and boundary.commit redact secrets before persisting to CAS, messages_meta, and messages_meta_fts_v2', async () => {
    const tmpDir = makeTmpDir('leaf-i5340-kernel-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    const cfg = loadGatewayConfig(
      {
        stateDbPath: dbPath,
        requireAuth: true,
        authPassphrase: 'i5340-test-owner-passphrase',
        sessionSecret: 'i5340-test-session-secret-0123456789abcdef',
      },
      { LEAF_DATA_DIR: tmpDir },
    );
    const auth = new GatewayAuth(cfg, {});
    const ownerSessionToken = auth.signSessionToken('owner');
    const mockAnthropicKey = 'sk-ant-' + 'api03-TESTMOCKSECRET1234567890ABCDEF';
    const mockAuthToken = 'tok_live_0123456789abcdef0123456789';
    const mockNestedSecret = 'nested_custom_secret_val_998877';

    const assertNoSecrets = (text: string, label: string): void => {
      for (const secret of [ownerSessionToken, mockAnthropicKey, mockAuthToken, mockNestedSecret]) {
        assert.equal(text.includes(secret), false, `${label}: raw secret leaked (${secret.slice(0, 14)}...)`);
      }
    };

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });

      // 1. note.create (including systemPin with secret in content & explicit topic) + note.pin/unpin
      const noteContent = [
        'I5340NoteMarker: captured debug credentials',
        `Anthropic=${mockAnthropicKey}`,
        `Cookie: leaf_session=${ownerSessionToken}`,
        `Authorization: Token ${mockAuthToken}`,
      ].join('\n');
      const createdNote = (await client.request({
        op: 'note.create',
        note: {
          actorId: 'agent1',
          content: noteContent,
          sources: [],
          systemPin: true,
          scope: 'global',
          topic: `KeyTopic ${mockAnthropicKey}`,
        },
      })) as { id: string; traceId: string | null; topic?: string };

      assert.ok(createdNote.id);
      assert.equal(createdNote.topic?.includes(mockAnthropicKey), false, 'note.create response topic leaked raw secret');
      assert.ok(createdNote.topic?.includes('[REDACTED]'));

      const noteCas = readTrace(db.raw, tracesDir, createdNote.id);
      assert.equal(noteCas.hit, true);
      assertNoSecrets(noteCas.content, 'note.create CAS');
      assert.ok(noteCas.content.includes('[REDACTED]'));

      const noteRow = db.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(createdNote.id) as { summary: string; meta: string };
      assertNoSecrets(noteRow.summary, 'note.create messages_meta.summary');
      assertNoSecrets(noteRow.meta, 'note.create messages_meta.meta');
      assert.ok(noteRow.summary.includes('[REDACTED]'));
      const parsedNoteMeta = JSON.parse(noteRow.meta) as { content: string; topic?: string };
      assert.ok(parsedNoteMeta.content.includes('I5340NoteMarker'));
      assert.ok(parsedNoteMeta.content.includes('[REDACTED]'));
      assert.equal(parsedNoteMeta.topic?.includes(mockAnthropicKey), false);

      // Unpin with secret in reason -> must also redact unpinReason in messages_meta
      await client.request({
        op: 'note.unpin',
        actorId: 'agent1',
        noteId: createdNote.id,
        reason: `rotated ${mockAnthropicKey}`,
      });
      const unpinnedRow = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
        .get(createdNote.id) as { meta: string };
      assertNoSecrets(unpinnedRow.meta, 'note.unpin messages_meta.meta');
      assert.ok((JSON.parse(unpinnedRow.meta) as { unpinReason?: string }).unpinReason?.includes('[REDACTED]'));

      // Re-pin with secret in explicit topic -> must redact topic in messages_meta & response
      const repinned = (await client.request({
        op: 'note.pin',
        actorId: 'agent1',
        noteId: createdNote.id,
        scope: 'global',
        topic: `RePinTopic Authorization: Token ${mockAuthToken}`,
      })) as { topic: string };
      assertNoSecrets(repinned.topic, 'note.pin response topic');
      assert.ok(repinned.topic.includes('[REDACTED]'));
      const repinnedRow = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
        .get(createdNote.id) as { meta: string };
      assertNoSecrets(repinnedRow.meta, 'note.pin messages_meta.meta');

      // 2. compact.commit (including a pending inbox keepId containing a secret)
      const inboxPost = (await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: `I5340KeepInboxMarker Set-Cookie: leaf_session=${ownerSessionToken}; Path=/; HttpOnly` },
        },
      })) as { inboxSeq: number };
      const keepInboxId = `inbox:agent1:${inboxPost.inboxSeq}`;

      const compactRes = (await client.request({
        op: 'compact.commit',
        compact: {
          actorId: 'agent1',
          keepIds: [keepInboxId],
          notes: [
            {
              content: `I5340CompactMarker key=${mockAnthropicKey} Set-Cookie: leaf_session=${ownerSessionToken}; Path=/; HttpOnly Authorization: Token ${mockAuthToken}`,
              sources: [createdNote.id],
            },
          ],
        },
      })) as { compactNoteId: string };

      const compactCas = readTrace(db.raw, tracesDir, compactRes.compactNoteId);
      assert.equal(compactCas.hit, true);
      assertNoSecrets(compactCas.content, 'compact.commit CAS');
      assert.ok(compactCas.content.includes('[REDACTED]'));

      const compactRow = db.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(compactRes.compactNoteId) as { summary: string; meta: string };
      assertNoSecrets(compactRow.summary, 'compact.commit messages_meta.summary');
      assertNoSecrets(compactRow.meta, 'compact.commit messages_meta.meta');
      assert.ok(compactRow.summary.includes('[REDACTED]'));
      const parsedCompactMeta = JSON.parse(compactRow.meta) as { content: string };
      assert.ok(parsedCompactMeta.content.includes('I5340CompactMarker'));
      assert.ok(parsedCompactMeta.content.includes('[REDACTED]'));

      const keptInboxRow = db.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(keepInboxId) as { summary: string; meta: string };
      assertNoSecrets(keptInboxRow.summary, 'compact.commit keepIds inbox summary');
      assertNoSecrets(keptInboxRow.meta, 'compact.commit keepIds inbox meta');
      assert.ok(keptInboxRow.summary.includes('I5340KeepInboxMarker'));
      assert.ok(keptInboxRow.summary.includes('[REDACTED]'));

      // 3. boundary.commit (with externalized steps:<msgId>, stepFriction, meta.text, nested secret keys, unclosed PEM)
      const lease = (await client.request({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-i5340-1',
      })) as { leaseEpoch: number };

      const msgId = 'msg-i5340-boundary-1';
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-i5340-1',
          leaseEpoch: lease.leaseEpoch,
          messages: [
            {
              id: msgId,
              role: 'assistant',
              kind: 'assistant',
              summary: `I5340BoundarySummaryMarker ${mockAnthropicKey} Cookie: leaf_session=${ownerSessionToken}`,
              tokenCount: 42,
              meta: {
                text: [
                  `I5340BoundaryTextMarker Authorization: Token ${mockAuthToken}`,
                  `${'-----BEGIN '}PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC`,
                ].join('\n'),
                headers: {
                  Cookie: `leaf_session=${ownerSessionToken}; sid=secret999`,
                  Authorization: `Token ${mockAuthToken}`,
                },
                debugConfig: {
                  apiKey: mockNestedSecret,
                },
                usage: {
                  inputTokens: 1200,
                  outputTokens: 300,
                },
                steps: [
                  {
                    toolName: 'bash',
                    status: 'error',
                    detail: `curl -H "Cookie: leaf_session=${ownerSessionToken}" -H "Authorization: Token ${mockAuthToken}" https://api.example.com`,
                    output: `error: rejected key ${mockAnthropicKey}`,
                    args: { apiKey: mockNestedSecret },
                  },
                ],
              },
            },
          ],
          viewEntries: [
            {
              entryId: msgId,
              entryKind: 'assistant',
              tokenCount: 42,
              active: true,
            },
          ],
        },
      });

      const stepsCas = readTrace(db.raw, tracesDir, `steps:${msgId}`);
      assert.equal(stepsCas.hit, true);
      assertNoSecrets(stepsCas.content, 'boundary.commit steps CAS');
      assert.ok(stepsCas.content.includes('[REDACTED]'));
      assert.ok(Array.isArray(JSON.parse(stepsCas.content)), 'steps CAS must stay valid JSON');

      const boundaryRow = db.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(msgId) as { summary: string; meta: string };
      assertNoSecrets(boundaryRow.summary, 'boundary.commit messages_meta.summary');
      assertNoSecrets(boundaryRow.meta, 'boundary.commit messages_meta.meta');
      assert.ok(boundaryRow.summary.includes('[REDACTED]'));
      const parsedBoundaryMeta = JSON.parse(boundaryRow.meta) as {
        text: string;
        headers: { Cookie: string; Authorization: string };
        debugConfig: { apiKey: string };
        usage: { inputTokens: number; outputTokens: number };
        stepsCasSha256?: string;
        stepsCount?: number;
      };
      assert.ok(parsedBoundaryMeta.text.includes('I5340BoundaryTextMarker'));
      assert.ok(parsedBoundaryMeta.text.includes('[REDACTED_PRIVATE_KEY]'));
      assert.equal(parsedBoundaryMeta.headers.Cookie, 'leaf_session=[REDACTED]; sid=[REDACTED]');
      assert.equal(parsedBoundaryMeta.headers.Authorization, 'Token [REDACTED]');
      assert.equal(parsedBoundaryMeta.debugConfig.apiKey, '[REDACTED]');
      assert.equal(parsedBoundaryMeta.usage.inputTokens, 1200);
      assert.equal(parsedBoundaryMeta.usage.outputTokens, 300);
      assert.equal(parsedBoundaryMeta.stepsCount, 1);
      assert.ok(parsedBoundaryMeta.stepsCasSha256);

      // 4. Verify FTS5 messages_meta_fts_v2 contains ZERO raw secrets while indexing benign markers
      assert.equal(queryFtsCount(db, mockAnthropicKey), 0, 'FTS5 must not match raw Anthropic API key');
      assert.equal(queryFtsCount(db, ownerSessionToken), 0, 'FTS5 must not match raw leaf_session token');
      assert.equal(queryFtsCount(db, mockAuthToken), 0, 'FTS5 must not match raw Authorization: Token');
      assert.equal(queryFtsCount(db, mockNestedSecret), 0, 'FTS5 must not match raw nested apiKey');
      assert.equal(queryFtsCount(db, 'I5340NoteMarker'), 1, 'FTS5 must still index benign note text');
      assert.equal(queryFtsCount(db, 'I5340CompactMarker'), 1, 'FTS5 must still index benign compact text');
      assert.equal(queryFtsCount(db, 'I5340BoundaryTextMarker'), 1, 'FTS5 must still index benign boundary text');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('boundary.commit inline steps fallback (when tracesDir is omitted) also redacts inline steps before messages_meta & FTS5', async () => {
    const tmpDir = makeTmpDir('leaf-i5340-inline-steps-');
    const dbPath = path.join(tmpDir, 'state.db');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir: null,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const mockAnthropicKey = 'sk-ant-' + 'api03-TESTMOCKSECRET1234567890ABCDEF';
    const mockAuthToken = 'tok_live_0123456789abcdef0123456789';

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      const lease = (await client.request({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-inline-1',
      })) as { leaseEpoch: number };

      const msgId = 'msg-i5340-inline-1';
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-inline-1',
          leaseEpoch: lease.leaseEpoch,
          messages: [
            {
              id: msgId,
              role: 'assistant',
              kind: 'assistant',
              summary: `I5340InlineMarker ${mockAnthropicKey}`,
              tokenCount: 16,
              meta: {
                steps: [
                  {
                    toolName: 'http',
                    detail: `Authorization: Token ${mockAuthToken}`,
                    output: `Set-Cookie: sid=inline_secret_123; HttpOnly`,
                  },
                ],
              },
            },
          ],
          viewEntries: [{ entryId: msgId, entryKind: 'assistant', tokenCount: 16, active: true }],
        },
      });

      const row = db.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(msgId) as { summary: string; meta: string };
      assert.equal(row.summary.includes(mockAnthropicKey), false);
      assert.equal(row.meta.includes(mockAuthToken), false);
      assert.equal(row.meta.includes('inline_secret_123'), false);
      const parsed = JSON.parse(row.meta) as { steps: Array<{ detail: string; output: string }> };
      assert.equal(parsed.steps[0]?.detail, 'Authorization: Token [REDACTED]');
      assert.equal(parsed.steps[0]?.output, 'Set-Cookie: sid=[REDACTED]; HttpOnly');
      assert.equal(queryFtsCount(db, mockAnthropicKey), 0);
      assert.equal(queryFtsCount(db, mockAuthToken), 0);
      assert.equal(queryFtsCount(db, 'I5340InlineMarker'), 1);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
