import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { claimTurnAttemptInTx, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { LeaseStateMachine, type GatewayNodeWssBridge, type RegisteredNodeState } from '../../node/src/index.ts';
import { collectNeutralizedGitDriverArgs, runHardenedGit } from '../../platform/src/index.ts';
import { DEFAULT_DEDUP_RESERVE_LEASE_MS, ImStateStore } from '../src/adapters/im-state-store.ts';
import type { OutboundChannelAdapter } from '../src/adapters/interface.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { startGateway } from '../src/index.ts';
import { GatewayNodeTurnDispatcher, type NodeTurnDispatchBridge } from '../../node/src/index.ts';
import { OutboundDispatcher } from '../src/outbound-dispatcher.ts';
import {
  interpolateEnvVars,
  isAllowedPluginEnvVar,
  loadConfiguredPlugins,
  resolvePluginsConfigSource,
  type BuiltinChannelLoaderTarget,
} from '../src/builtin-channels.ts';
import {
  checkDesktopUpdate,
  compareSemver,
  isNewerVersion,
  parseSemver,
  parseUpdateManifestWithReason,
  sanitizeHttpUrl,
} from '../src/routes/desktop-update.ts';
import { runSafeGit } from '../src/routes/issue-diff-git.ts';
import { resolveIssueDiffTestsAsync } from '../src/routes/issue-diff-tests.ts';
import { collectResourcesTelemetry, runGit, type ExecProbeFn } from '../src/routes/resources.ts';
import { NodeTurnResultStoreDb } from '../../node/src/index.ts';
import { GatewayServer } from '../src/server.ts';
import { waitFor } from './helpers/async.ts';
import { extractCookiePair, fetchJson } from './helpers/http.ts';
import { makeTmpDir } from './helpers/tmp.ts';


async function openSseAndWaitConnected(
  url: string,
  headers: Record<string, string>,
): Promise<{
  res: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  controller: AbortController;
  firstChunk: string;
}> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  assert.equal(res.status, 200, `Expected SSE 200 for ${url}, got ${res.status}`);
  assert.ok(res.body, 'Expected readable SSE stream body');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  while (!text.includes(': connected')) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for SSE connected on ${url}`)), 3_000),
      ),
    ]);
    if (chunk.done) throw new Error(`SSE stream closed before connected on ${url}`);
    text += dec.decode(chunk.value, { stream: true });
  }
  return { res, reader, controller, firstChunk: text };
}

async function expectSseClosedWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), remaining)),
    ]);
    if (result === 'timeout') {
      throw new Error(`Expected SSE stream to close within ${timeoutMs}ms`);
    }
    if (result.done) return;
  }
  throw new Error(`Expected SSE stream to close within ${timeoutMs}ms`);
}

function createMessagesMetaDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE messages_meta (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}'
    );
  `);
  return db;
}

describe('Gateway Fixes', () => {
  it('denies editor removal of owner-protected upstream blockers via blockedBy diff or removeBlockedBy while allowing normal blocker removal and owner removal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4184-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath,
      requireAuth: true,
      authPassphrase: 'owner-secret-password',
      editorToken: 'editor-secret-token',
      sessionSecret: 'i4184-session-secret-0123456789',
      env: { NODE_TEST_CONTEXT: '1' },
    });

    try {
      const baseUrl = gw.address().url;
      const ownerHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-secret-password',
      };
      const editorHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer editor-secret-token',
      };

      // Create upstream blockers (4 owner-protected + 1 normal) and 1 downstream normal issue
      const createIssue = async (payload: Record<string, unknown>) => {
        const res = await fetchJson(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: ownerHeaders,
          body: JSON.stringify({ created_by: 'agent1', ...payload }),
        });
        assert.equal(res.status, 201, res.rawText);
        return (res.body.issue as { id: string }).id;
      };

      const gateUser = await createIssue({ title: 'Owner assigned gate', created_by: 'user' });
      const gateSignal = await createIssue({ title: 'Decision gate', assignee: 'agent1' });
      const gateOpenReq = await createIssue({ title: 'Open request gate', assignee: 'agent1' });
      const normalBlocker = await createIssue({ title: 'Normal worker blocker', assignee: 'agent1' });

      const kdb = openKernelDb(dbPath);
      try {
        kdb.raw.prepare(`UPDATE issues SET owner_signal = 'needs_decision' WHERE id = ?`).run(gateSignal);
        kdb.raw
          .prepare(
            `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
             VALUES (9001, ?, 1, 'agent1', 'Ship to prod?', ?)`,
          )
          .run(gateOpenReq, Date.now());
      } finally {
        kdb.close();
      }

      const downstream = await createIssue({
        title: 'Downstream deploy',
        assignee: 'agent1',
        blockedBy: [gateUser, gateSignal, gateOpenReq, normalBlocker],
      });

      // 1. Editor removing ANY owner-protected blocker via removeBlockedBy -> 403, no mutation
      for (const protectedId of [gateUser, gateSignal, gateOpenReq]) {
        const res = await fetchJson(`${baseUrl}/api/issues/${downstream}`, {
          method: 'PATCH',
          headers: editorHeaders,
          body: JSON.stringify({
            title: 'Should not mutate on 403',
            removeBlockedBy: [protectedId],
          }),
        });
        assert.equal(res.status, 403, `Expected 403 when editor removes ${protectedId}: ${res.rawText}`);
      }

      // 2. Editor removing owner-protected blocker via full blockedBy replacement diff -> 403
      const diffRes = await fetchJson(`${baseUrl}/api/issues/${downstream}`, {
        method: 'PUT',
        headers: editorHeaders,
        body: JSON.stringify({
          title: 'Should still not mutate',
          blockedBy: [gateSignal, gateOpenReq, normalBlocker], // omits gateUser
        }),
      });
      assert.equal(diffRes.status, 403, diffRes.rawText);

      // Verify downstream issue title and all 5 blockers remain intact
      const afterDenied = await fetchJson(`${baseUrl}/api/issues/${downstream}`, {
        headers: ownerHeaders,
      });
      assert.equal(afterDenied.status, 200);
      assert.equal((afterDenied.body.issue as { title: string }).title, 'Downstream deploy');
      assert.deepEqual(
        new Set(afterDenied.body.blockedBy as string[]),
        new Set([gateUser, gateSignal, gateOpenReq, normalBlocker]),
      );

      // 3. Editor CAN remove normal non-protected blocker
      const editorNormalRes = await fetchJson(`${baseUrl}/api/issues/${downstream}`, {
        method: 'PATCH',
        headers: editorHeaders,
        body: JSON.stringify({ removeBlockedBy: [normalBlocker] }),
      });
      assert.equal(editorNormalRes.status, 200, editorNormalRes.rawText);
      assert.deepEqual(
        new Set((editorNormalRes.body.issue as { blockedBy: string[] }).blockedBy),
        new Set([gateUser, gateSignal, gateOpenReq]),
      );

      // 4. Owner CAN remove owner-protected blockers
      const ownerRemoveRes = await fetchJson(`${baseUrl}/api/issues/${downstream}`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ blockedBy: [] }),
      });
      assert.equal(ownerRemoveRes.status, 200, ownerRemoveRes.rawText);
      assert.deepEqual((ownerRemoveRes.body.issue as { blockedBy: string[] }).blockedBy, []);
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('revokes session tokens in a bounded TTL store on DELETE /api/session and immediately closes bound SSE streams without disrupting other sessions', async () => {
    // Part A: Unit-test bounded revocation store & same-millisecond token uniqueness
    const authConfig = loadGatewayConfig({
      sessionSecret: 'i4213-unit-secret-0123456789',
      requireAuth: true,
      authPassphrase: 'owner-password',
    });
    const auth = new GatewayAuth(authConfig, {}, { maxRevokedTokens: 3 });
    const now = 1_760_000_000_000;
    const thirtyDaysMs = 30 * 24 * 3600 * 1000;

    const tokA = auth.signSessionToken('owner', now);
    const tokB = auth.signSessionToken('owner', now);
    assert.notEqual(tokA, tokB, 'Two tokens signed in the same millisecond must be distinct');

    // Unsigned / tampered token must NOT consume revocation store capacity
    assert.equal(auth.revokeSessionToken('invalid.token.value', now), null);
    assert.equal(auth.getRevokedTokenCount(now), 0);

    assert.ok(auth.revokeSessionToken(tokA, now));
    assert.equal(auth.verifySessionToken(tokA, now), null, 'Revoked token must be rejected immediately');
    assert.equal(auth.verifySessionToken(tokA, now + thirtyDaysMs - 1), null, 'Revoked token must stay rejected across its 30d lifetime');
    assert.equal(auth.verifySessionToken(tokB, now), 'owner', 'Sibling session token must stay valid');

    // Bounded eviction: revoking 4 tokens with maxRevokedTokens=3 keeps size <= 3 and evicts earliest-expiring
    const tEarly = auth.signSessionToken('owner', now - 10_000);
    const tMid1 = auth.signSessionToken('owner', now + 1_000);
    const tMid2 = auth.signSessionToken('owner', now + 2_000);
    const tLate = auth.signSessionToken('owner', now + 3_000);
    auth.revokeSessionToken(tEarly, now + 3_000);
    auth.revokeSessionToken(tMid1, now + 3_000);
    auth.revokeSessionToken(tMid2, now + 3_000);
    auth.revokeSessionToken(tLate, now + 3_000);
    assert.equal(auth.getRevokedTokenCount(now + 3_000), 3);
    assert.equal(auth.verifySessionToken(tLate, now + 3_000), null);
    // Expired entries are pruned automatically once past their 30-day TTL
    assert.equal(auth.getRevokedTokenCount(now + thirtyDaysMs + 10_000), 0);

    // Part B: End-to-end Gateway HTTP + SSE revocation
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4213-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath,
      requireAuth: true,
      authPassphrase: 'owner-password-i4213',
      sessionSecret: 'i4213-e2e-secret-0123456789',
      env: { NODE_TEST_CONTEXT: '1' },
    });

    const controllers: AbortController[] = [];
    try {
      const baseUrl = gw.address().url;

      // Login Session A (Cookie + Token) and Session B (Bearer)
      const loginA = await fetchJson(`${baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-password-i4213' }),
      });
      assert.equal(loginA.status, 200);
      const cookieA = extractCookiePair(loginA.headers.get('set-cookie'));
      const tokenA = String(loginA.body.token);

      const loginB = await fetchJson(`${baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-password-i4213' }),
      });
      assert.equal(loginB.status, 200);
      const tokenB = String(loginB.body.token);
      assert.notEqual(tokenA, tokenB);

      // Open two /api/sync/stream connections for Session A (Cookie), and /api/sync/stream for Session B (Bearer)
      const sseSyncA = await openSseAndWaitConnected(`${baseUrl}/api/sync/stream`, { Cookie: cookieA });
      controllers.push(sseSyncA.controller);
      const sseSyncA2 = await openSseAndWaitConnected(`${baseUrl}/api/sync/stream?since=0`, { Cookie: cookieA });
      controllers.push(sseSyncA2.controller);
      const sseSyncB = await openSseAndWaitConnected(`${baseUrl}/api/sync/stream`, {
        Authorization: `Bearer ${tokenB}`,
      });
      controllers.push(sseSyncB.controller);

      // Logout Session A via Cookie
      const delA = await fetchJson(`${baseUrl}/api/session`, {
        method: 'DELETE',
        headers: { Cookie: cookieA },
      });
      assert.equal(delA.status, 200);

      // Both of Session A's SSE streams must close immediately
      await Promise.all([
        expectSseClosedWithin(sseSyncA.reader, 2_000),
        expectSseClosedWithin(sseSyncA2.reader, 2_000),
      ]);

      // Session A cookie AND Bearer token must both be rejected immediately
      const reuseCookieA = await fetchJson(`${baseUrl}/api/issues`, { headers: { Cookie: cookieA } });
      assert.equal(reuseCookieA.status, 401);
      const reuseBearerA = await fetchJson(`${baseUrl}/api/issues`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(reuseBearerA.status, 401);
      const sessionGetA = await fetchJson(`${baseUrl}/api/session`, { headers: { Cookie: cookieA } });
      assert.equal(sessionGetA.status, 200);
      assert.equal(sessionGetA.body.signedIn, false);

      // Session B must still be authorized and its SSE stream still open
      const checkB = await fetchJson(`${baseUrl}/api/issues`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(checkB.status, 200);

      // Now logout Session B via Bearer token -> Session B SSE closes & token B rejected
      const delB = await fetchJson(`${baseUrl}/api/session`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(delB.status, 200);
      await expectSseClosedWithin(sseSyncB.reader, 2_000);

      const reuseBearerB = await fetchJson(`${baseUrl}/api/issues`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(reuseBearerB.status, 401);
    } finally {
      for (const c of controllers) c.abort();
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports explicit apiMode clearing, recognizes Gemini official domain, and cleans up stale settings on DELETE provider key', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4214-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const providerKeysPath = path.join(tmpDir, 'provider-keys.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath,
      providerKeysPath,
      settingsPath,
      requireAuth: false,
      env: { NODE_TEST_CONTEXT: '1' },
    });

    try {
      const baseUrl = gw.address().url;
      const jsonHeaders = { 'Content-Type': 'application/json' };

      // 1. Explicit apiMode clearing ("" / null / clearApiMode: true) vs omission inheritance
      const saveInitial = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-test-i4214-initial-1234',
          apiMode: 'responses',
          setAsRuntime: false,
        }),
      });
      assert.equal(saveInitial.status, 200, saveInitial.rawText);
      assert.equal((saveInitial.body.credential as { apiMode?: string }).apiMode, 'responses');

      // Omitting apiMode on same endpoint still inherits 'responses'
      const saveOmit = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          setAsRuntime: false,
        }),
      });
      assert.equal(saveOmit.status, 200, saveOmit.rawText);
      assert.equal((saveOmit.body.credential as { apiMode?: string }).apiMode, 'responses');

      // Clearing via apiMode: ""
      const clearEmpty = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          apiMode: '',
          setAsRuntime: false,
        }),
      });
      assert.equal(clearEmpty.status, 200, clearEmpty.rawText);
      assert.equal((clearEmpty.body.credential as { apiMode?: string }).apiMode, undefined);
      const docAfterEmpty = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8')) as {
        providers: Record<string, { apiMode?: string }>;
      };
      assert.equal(docAfterEmpty.providers.custom?.apiMode, undefined);

      // Set apiMode: 'chat', then clear via apiMode: null
      await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          apiMode: 'chat',
          setAsRuntime: false,
        }),
      });
      const clearNull = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          apiMode: null,
          setAsRuntime: false,
        }),
      });
      assert.equal(clearNull.status, 200, clearNull.rawText);
      assert.equal((clearNull.body.credential as { apiMode?: string }).apiMode, undefined);

      // Set apiMode: 'anthropic', then clear via clearApiMode: true
      await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          apiMode: 'anthropic',
          setAsRuntime: false,
        }),
      });
      const clearFlag = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          clearApiMode: true,
          setAsRuntime: false,
        }),
      });
      assert.equal(clearFlag.status, 200, clearFlag.rawText);
      assert.equal((clearFlag.body.credential as { apiMode?: string }).apiMode, undefined);

      // 2. Gemini official baseUrl recognition infers provider='gemini' and default model='gemini-3.8-flash'
      const saveGemini = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'AIza' + 'SyFakeTestKeyForGeminiDomainCheck1234',
          setAsRuntime: true,
        }),
      });
      assert.equal(saveGemini.status, 200, saveGemini.rawText);
      assert.equal((saveGemini.body.credential as { provider: string }).provider, 'gemini');
      const settingsAfterGemini = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfterGemini.activeProviderKind, 'gemini');
      assert.equal(settingsAfterGemini.providerKind, 'gemini');
      assert.equal(settingsAfterGemini['model.root'], 'gemini-3.8-flash');

      // 3. DELETE inactive provider ('custom') must NOT clear active 'gemini' settings
      const delInactive = await fetchJson(`${baseUrl}/api/settings/provider-keys/custom`, {
        method: 'DELETE',
      });
      assert.equal(delInactive.status, 200, delInactive.rawText);
      const settingsAfterDelInactive = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfterDelInactive.activeProviderKind, 'gemini');
      assert.equal(
        settingsAfterDelInactive.providerBaseUrl,
        'https://generativelanguage.googleapis.com/v1beta/openai',
      );

      // 4. DELETE active provider ('gemini') MUST clean up providerKind / activeProviderKind / providerBaseUrl
      const delActive = await fetchJson(`${baseUrl}/api/settings/provider-keys/gemini`, {
        method: 'DELETE',
      });
      assert.equal(delActive.status, 200, delActive.rawText);
      assert.equal(delActive.body.removed, true);

      const settingsAfterDelActive = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfterDelActive.providerKind, undefined);
      assert.equal(settingsAfterDelActive.activeProviderKind, undefined);
      assert.equal(settingsAfterDelActive.providerBaseUrl, undefined);

      const statusRes = await fetchJson(`${baseUrl}/api/onboarding/status`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.activeProviderKind, null);
      assert.equal(statusRes.body.providerBaseUrl, null);
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves failures across duplicate shortened labels, >16 checks, chained shell commands, non-standard || RHS, and truncated outputs', async () => {
    const head = 'a'.repeat(40);
    const headCommitMs = 1_760_000_000_000;

    const runScenario = async (
      steps: Array<Record<string, unknown>>,
    ) => {
      const db = createMessagesMetaDb();
      try {
        db.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m1', 'w1', 'assistant', 'delegate', '', ?, ?)`,
        ).run(headCommitMs + 5_000, JSON.stringify({ issueId: 'I4183', steps }));
        return await resolveIssueDiffTestsAsync({
          db,
          tracesDir: null,
          issueId: 'I4183',
          actorId: 'w1',
          head,
          headCommitMs,
          dirty: false,
          worktreeReal: '/repo/.wt',
          repoTopLevel: '/repo',
          knownRoots: ['/repo/.wt', '/repo'],
        });
      } finally {
        db.close();
      }
    };

    // Two multi-file commands sharing label `node --test a.test.js (+more)` must NOT overwrite each other
    const dupLabelRes = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test a.test.js b.test.js',
        output: 'Command exited with code 1.\n# fail 1',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test c.test.js',
        output: 'Command exited with code 0.\n# pass 1\n# fail 0',
        status: 'done',
        ts: headCommitMs + 300,
        endTs: headCommitMs + 400,
      },
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test a.test.js c.test.js',
        output: 'Command exited with code 0.\n# pass 2\n# fail 0',
        status: 'done',
        ts: headCommitMs + 500,
        endTs: headCommitMs + 600,
      },
    ]);
    assert.equal(dupLabelRes.state, 'failed');
    assert.ok(dupLabelRes.checks.some((c) => c.exitCode === 1), 'Original failed check must be retained');

    // 1 failed test followed by 16 distinct passing tests must stay 'failed' and retain the failed check
    const manySteps: Array<Record<string, unknown>> = [
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test b.test.js',
        output: 'Command exited with code 1.\n# fail 1',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 150,
      },
    ];
    for (let i = 1; i <= 16; i += 1) {
      manySteps.push({
        kind: 'tool',
        toolName: 'run_command',
        detail: `node --test pass-${i}.test.js`,
        output: 'Command exited with code 0.\n# pass 1\n# fail 0',
        status: 'done',
        ts: headCommitMs + 200 + i * 20,
        endTs: headCommitMs + 210 + i * 20,
      });
    }
    const overflowRes = await runScenario(manySteps);
    assert.equal(overflowRes.state, 'failed');
    assert.equal(overflowRes.checks.length, 16);
    assert.ok(
      overflowRes.checks.some((c) => c.label.includes('b.test.js') && c.exitCode === 1),
      'Failed check b.test.js must never be evicted by 16 passing checks',
    );

    // `;` and newline chaining without `set -e` catches failures and never misreports as passed
    const semiFail = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test; echo done',
        output: 'Command exited with code 0.\n# pass 2\n# fail 1\ndone',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(semiFail.state, 'failed');

    const newlineFail = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test foo.test.ts\ngit status',
        output: 'Command exited with code 0.\n# fail 1\nOn branch main',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(newlineFail.state, 'failed');

    const newlineNoSummary = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test foo.test.ts\ngit status',
        output: 'Command exited with code 0.\nOn branch main',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(newlineNoSummary.state, 'incomplete');

    // `set -e` before newline chaining DOES preserve exit-0 reliability
    const errexitPass = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'set -e\nnode --test foo.test.ts\ngit status',
        output: 'Command exited with code 0.\nOn branch main',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(errexitPass.state, 'passed');

    // `&&` chain followed by `||` masks failures in the entire `&&` chain
    const andOrFail = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test && echo ok || true',
        output: 'Command exited with code 0.\nFAIL src/foo.test.ts',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(andOrFail.state, 'failed');

    const andOrSilent = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test && echo ok || true',
        output: 'Command exited with code 0.',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(andOrSilent.state, 'incomplete');

    // Non-standard `||` right-hand commands (e.g. `|| git status`, `|| tail -n 20 out.log`)
    const orGitStatusFail = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test || git status',
        output: 'Command exited with code 0.\n# fail 2\nOn branch main',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(orGitStatusFail.state, 'failed');

    const orTailSilent = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test || tail -n 20 out.log',
        output: 'Command exited with code 0.',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(orTailSilent.state, 'incomplete');

    // `|| exit 1` cannot turn failure into exit 0, so overall exit 0 is trustworthy
    const orExit1Pass = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'npm test || exit 1',
        output: 'Command exited with code 0.',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(orExit1Pass.state, 'passed');

    // Truncated output without an explicit/parsed exit code never misreports failure as passed
    const truncatedTapFail = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test big.test.ts',
        output: 'TAP version 13\nnot ok 1 - fails hard\n... (truncated)',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(truncatedTapFail.state, 'failed');

    const truncatedUnknown = await runScenario([
      {
        kind: 'tool',
        toolName: 'run_command',
        detail: 'node --test big.test.ts',
        output: 'TAP version 13\n# Subtest: running...\nOutput was truncated after 4096 bytes',
        status: 'done',
        ts: headCommitMs + 100,
        endTs: headCommitMs + 200,
      },
    ]);
    assert.equal(truncatedUnknown.state, 'incomplete');
  });

  it('ships the built-in channel manifest and only loads it on a configured trigger', async () => {
    const mounted: string[] = [];
    const host: BuiltinChannelLoaderTarget = {
      hasPlugin: () => false,
      mount: (plugin) => { mounted.push(plugin.manifest.id); },
      recordLoadFailure: (_id, err) => { throw err; },
    };
    const env = { LEAF_FEISHU_APP_ID: 'cli_test' };
    await loadConfiguredPlugins(host, { env, skipAutoDiscover: true });
    await loadConfiguredPlugins(host, { env: {} });
    assert.deepEqual(mounted, []);
    await loadConfiguredPlugins(host, { env });
    assert.deepEqual(mounted, ['feishu']);

    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../package.json'), 'utf8'));
    assert.ok(pkg.files.includes('packages/*/leaf-plugin.json'));
  });

  it('GET /healthz reports ok=false & status=degraded when kernel.sock is missing even with LEAF_TEST_FAST_SQLITE=1 and NODE_TEST_CONTEXT=1', async () => {
    const tmpDir = makeTmpDir('leaf-i5259-healthz-missing-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const missingSocketPath = path.join(tmpDir, 'missing-kernel.sock');
    openKernelDb(dbPath).close();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath: missingSocketPath,
      authPassphrase: 'i5259-owner-passphrase',
      requireAuth: true,
      autoDiscoverPlugins: false,
      consoleDistDir: null,
      env: {
        HOME: tmpDir,
        LEAF_DATA_DIR: tmpDir,
        LEAF_TEST_FAST_SQLITE: '1',
        NODE_TEST_CONTEXT: '1',
      },
    });
    try {
      const baseUrl = gw.address().url;
      const pubRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(pubRes.status, 200);
      assert.deepEqual(await pubRes.json(), { ok: false, status: 'degraded' });

      const authRes = await fetch(`${baseUrl}/healthz`, {
        headers: { Authorization: 'Bearer i5259-owner-passphrase' },
      });
      assert.equal(authRes.status, 200);
      const authBody = (await authRes.json()) as {
        ok: boolean;
        status: string;
        degraded: boolean;
        kernelSocket: { ok: boolean; outcome: string };
      };
      assert.equal(authBody.ok, false);
      assert.equal(authBody.status, 'degraded');
      assert.equal(authBody.degraded, true);
      assert.deepEqual(authBody.kernelSocket, { ok: false, outcome: 'missing' });
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    'GET /healthz reports degraded/timeout when real leaf-kernel child is frozen via SIGSTOP and recovers to ok on SIGCONT',
    { skip: process.platform === 'win32' && '[PLATFORM_ONLY] SIGSTOP/SIGCONT requires POSIX' },
    async () => {
      const tmpDir = makeTmpDir('leaf-i5385-healthz-sigstop-');
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const sockPath = path.join(tmpDir, 'k.sock');
      const kernelEntry = path.resolve(import.meta.dirname, '../../kernel/src/index.ts');

      const childEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: tmpDir,
        TMPDIR: tmpDir,
        LEAF_MODE: 'local',
        LEAF_DATA_DIR: tmpDir,
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath,
        LEAF_KERNEL_SOCKET: sockPath,
        LEAF_TEST_FAST_SQLITE: '1',
      };

      const kernelChild = spawn(process.execPath, [kernelEntry], {
        cwd: tmpDir,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let kernelStopped = false;

      try {
        await new Promise<void>((resolve, reject) => {
          let stdoutBuf = '';
          let stderrBuf = '';
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for kernel.started; stderr=${stderrBuf}`));
          }, 10_000);
          kernelChild.stdout.setEncoding('utf8');
          kernelChild.stderr.setEncoding('utf8');
          kernelChild.stderr.on('data', (chunk: string) => {
            stderrBuf += chunk;
          });
          kernelChild.stdout.on('data', (chunk: string) => {
            stdoutBuf += chunk;
            for (const line of stdoutBuf.split('\n')) {
              if (!line.trim()) continue;
              try {
                const ev = JSON.parse(line) as { event?: string };
                if (ev.event === 'kernel.started') {
                  clearTimeout(timer);
                  resolve();
                  return;
                }
              } catch {
                // ignore partial line
              }
            }
          });
          kernelChild.once('exit', (code, signal) => {
            clearTimeout(timer);
            reject(new Error(`leaf-kernel exited prematurely (code=${code}, signal=${signal}): ${stderrBuf}`));
          });
        });

        const gw = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          tracesDir,
          settingsPath: path.join(tmpDir, 'settings.json'),
          socketPath: sockPath,
          authPassphrase: 'i5385-owner-passphrase',
          requireAuth: true,
          autoDiscoverPlugins: false,
          consoleDistDir: null,
          env: childEnv,
        });

        try {
          const baseUrl = gw.address().url;
          const authHeaders = { Authorization: 'Bearer i5385-owner-passphrase' };

          // 1. Baseline healthy
          const initPub = await (await fetch(`${baseUrl}/healthz`)).json();
          assert.deepEqual(initPub, { ok: true, status: 'ok' });
          const initAuth = (await (await fetch(`${baseUrl}/healthz`, { headers: authHeaders })).json()) as {
            ok: boolean;
            status: string;
            degraded: boolean;
            kernelSocket: { ok: boolean; outcome: string };
          };
          assert.equal(initAuth.ok, true);
          assert.equal(initAuth.status, 'ok');
          assert.equal(initAuth.degraded, false);
          assert.deepEqual(initAuth.kernelSocket, { ok: true, outcome: 'connected' });

          // 2. Freeze real leaf-kernel process with SIGSTOP
          assert.ok(kernelChild.pid, 'Expected kernelChild.pid');
          process.kill(kernelChild.pid, 'SIGSTOP');
          kernelStopped = true;

          const degradedAuth = await waitFor(async () => {
            const body = (await (await fetch(`${baseUrl}/healthz`, { headers: authHeaders })).json()) as {
              ok: boolean;
              status: string;
              degraded: boolean;
              kernelSocket: { ok: boolean; outcome: string };
            };
            return body.ok === false ? body : null;
          }, 5_000);
          assert.equal(degradedAuth.ok, false);
          assert.equal(degradedAuth.status, 'degraded');
          assert.equal(degradedAuth.degraded, true);
          assert.deepEqual(degradedAuth.kernelSocket, { ok: false, outcome: 'timeout' });

          const degradedPub = await (await fetch(`${baseUrl}/healthz`)).json();
          assert.deepEqual(degradedPub, { ok: false, status: 'degraded' });

          // 3. Resume leaf-kernel with SIGCONT -> /healthz recovers to ok
          process.kill(kernelChild.pid, 'SIGCONT');
          kernelStopped = false;

          const recoveredAuth = await waitFor(async () => {
            const body = (await (await fetch(`${baseUrl}/healthz`, { headers: authHeaders })).json()) as {
              ok: boolean;
              status: string;
              degraded: boolean;
              kernelSocket: { ok: boolean; outcome: string };
            };
            return body.ok === true ? body : null;
          }, 5_000);
          assert.equal(recoveredAuth.ok, true);
          assert.equal(recoveredAuth.status, 'ok');
          assert.equal(recoveredAuth.degraded, false);
          assert.deepEqual(recoveredAuth.kernelSocket, { ok: true, outcome: 'connected' });
        } finally {
          await gw.close();
        }
      } finally {
        if (kernelChild.pid && kernelStopped) {
          try {
            process.kill(kernelChild.pid, 'SIGCONT');
          } catch {
            // ignore
          }
        }
        if (kernelChild.exitCode === null && kernelChild.signalCode === null) {
          kernelChild.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const killTimer = setTimeout(() => {
              try {
                kernelChild.kill('SIGKILL');
              } catch {
                // ignore
              }
              resolve();
            }, 2_000);
            kernelChild.once('exit', () => {
              clearTimeout(killTimer);
              resolve();
            });
          });
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('releasePluginEventDedup never deletes committed=1 records and default reserve lease exceeds Feishu 30s download timeout', () => {
    assert.ok(
      DEFAULT_DEDUP_RESERVE_LEASE_MS > 30_000,
      `Expected DEFAULT_DEDUP_RESERVE_LEASE_MS (${DEFAULT_DEDUP_RESERVE_LEASE_MS}) > 30000`,
    );

    const store = new ImStateStore(':memory:');
    try {
      const t0 = 1_760_000_000_000;
      const keys = ['evt_slow_1', 'msg_slow_1'];

      // Handler A reserves with a short lease (100ms)
      assert.equal(store.reservePluginEventDedup('feishu', keys, t0, 3_600_000, 1024, 100), true);
      assert.equal(store.getPluginEventDedupState('feishu', keys, t0 + 50).status, 'in_flight');

      // Lease expires -> Handler B reserves & commits (committed = 1)
      assert.equal(store.reservePluginEventDedup('feishu', keys, t0 + 200, 3_600_000, 1024, 100), true);
      store.commitPluginEventDedup('feishu', keys, t0 + 210, 3_600_000, 1024, { inboxSeq: 77, syncSeq: 99 });
      assert.deepEqual(store.getPluginEventDedupState('feishu', keys, t0 + 250), {
        status: 'committed',
        inboxSeq: 77,
        syncSeq: 99,
      });

      // Slow Handler A fails and calls releasePluginEventDedup -> MUST NOT delete committed=1 rows
      store.releasePluginEventDedup('feishu', keys);
      assert.deepEqual(store.getPluginEventDedupState('feishu', keys, t0 + 300), {
        status: 'committed',
        inboxSeq: 77,
        syncSeq: 99,
      });
      assert.equal(
        store.reservePluginEventDedup('feishu', keys, t0 + 300, 3_600_000, 1024, 100),
        false,
        'Duplicate event must remain blocked after slow rollback',
      );

      // Uncommitted (committed = 0) reservation IS still cleanly released on rollback
      const uncommittedKeys = ['evt_uncommitted_1'];
      assert.equal(store.reservePluginEventDedup('feishu', uncommittedKeys, t0 + 300, 3_600_000), true);
      store.releasePluginEventDedup('feishu', uncommittedKeys);
      assert.equal(store.getPluginEventDedupState('feishu', uncommittedKeys, t0 + 310).status, 'none');
      assert.equal(store.reservePluginEventDedup('feishu', uncommittedKeys, t0 + 320, 3_600_000), true);
    } finally {
      store.close();
    }
  });

  it('OutboundDispatcher immediately dead-letters system_alert when no alert channel is configured instead of infinite retry, while keeping transient failures retryable', async () => {
    const createHarness = (adapter: OutboundChannelAdapter) => {
      let nowMs = 1_760_000_000_000;
      const pendingRows = [
        {
          seq: 1,
          targetActorId: 'user',
          senderId: 'ops',
          kind: 'system_alert',
          refId: null,
          dedupKey: null,
          payload: { severity: 'error', source: 'kernel', title: 'Disk alert', detail: '90% full' },
          createdAt: nowMs - 1_000,
          deliverAt: nowMs - 1_000,
        },
      ];
      const drainedSeqs: number[] = [];
      const logs: Array<Record<string, unknown>> = [];

      const store = {
        listPendingUserInbox: (_now: number, _limit: number, afterSeq = 0) =>
          pendingRows.filter((r) => r.seq > afterSeq),
        getUserInboxMetrics: (now: number) => ({
          pendingUserInboxCount: pendingRows.length,
          oldestPendingUserMsgAgeMs:
            pendingRows.length > 0 ? Math.max(0, now - pendingRows[0]!.deliverAt) : 0,
        }),
      };
      const bridge = {
        drainInbox: async (seqs: number[]) => {
          for (const seq of seqs) {
            drainedSeqs.push(seq);
            const idx = pendingRows.findIndex((r) => r.seq === seq);
            if (idx >= 0) pendingRows.splice(idx, 1);
          }
          return { drained: seqs.length };
        },
      };
      const dispatcher = new OutboundDispatcher({
        store: store as never,
        bridge: bridge as never,
        outboundAdapters: [adapter],
        channel: adapter.channel,
        stateDbPath: ':memory:',
        baseBackoffMs: 100,
        maxBackoffMs: 500,
        now: () => nowMs,
        log: (entry) => logs.push(entry),
      });
      return {
        dispatcher,
        drainedSeqs,
        logs,
        advanceMs: (ms: number) => {
          nowMs += ms;
        },
      };
    };

    // Case 1: Adapter reports no alert channel configured -> immediately dead-lettered & drained
    const unconfiguredAdapter: OutboundChannelAdapter = {
      channel: 'feishu',
      send: async () => ({ ok: true, channel: 'feishu', deliveredAt: Date.now(), externalMessageId: 'm1' }),
      sendSystemAlert: async () => ({
        ok: false,
        target: 'none',
        error: 'No Feishu alert channel configured',
      }),
    };
    const h1 = createHarness(unconfiguredAdapter);
    try {
      await h1.dispatcher.pollOnce();
      assert.deepEqual(h1.drainedSeqs, [1]);
      const health1 = h1.dispatcher.getHealth();
      assert.equal(health1.deadLetterCount, 1);
      assert.equal(health1.pendingUserInboxCount, 0);
      assert.equal(health1.oldestPendingUserMsgAgeMs, 0);
      assert.ok(
        h1.logs.some(
          (l) => l.event === 'gateway.outbound.dead_lettered' && l.code === 'ALERT_CHANNEL_NOT_CONFIGURED',
        ),
      );
      // Subsequent polls must NOT retry or increment failedCount
      h1.advanceMs(60_000);
      await h1.dispatcher.pollOnce();
      assert.equal(h1.dispatcher.getHealth().failedCount, 1);
    } finally {
      h1.dispatcher.stop();
    }

    // Case 2: Adapter has no sendSystemAlert method at all -> immediately dead-lettered & drained
    const noAlertCapAdapter: OutboundChannelAdapter = {
      channel: 'slack',
      send: async () => ({ ok: true, channel: 'slack', deliveredAt: Date.now(), externalMessageId: 'm2' }),
    };
    const h2 = createHarness(noAlertCapAdapter);
    try {
      await h2.dispatcher.pollOnce();
      assert.deepEqual(h2.drainedSeqs, [1]);
      assert.equal(h2.dispatcher.getHealth().deadLetterCount, 1);
      assert.equal(h2.dispatcher.getHealth().pendingUserInboxCount, 0);
    } finally {
      h2.dispatcher.stop();
    }

    // Case 3: Transient webhook failure -> stays retryable (NOT dead-lettered)
    const transientErrAdapter: OutboundChannelAdapter = {
      channel: 'feishu',
      send: async () => ({ ok: true, channel: 'feishu', deliveredAt: Date.now(), externalMessageId: 'm3' }),
      sendSystemAlert: async () => ({
        ok: false,
        target: 'webhook',
        error: 'Feishu alert webhook HTTP 503',
      }),
    };
    const h3 = createHarness(transientErrAdapter);
    try {
      await h3.dispatcher.pollOnce();
      assert.deepEqual(h3.drainedSeqs, []);
      assert.equal(h3.dispatcher.getHealth().deadLetterCount, 0);
      assert.equal(h3.dispatcher.getHealth().pendingUserInboxCount, 1);
      assert.ok(
        h3.logs.some((l) => l.event === 'gateway.outbound.failed' && l.code === 'SYSTEM_ALERT_FAILED' && l.retryable === true),
      );
    } finally {
      h3.dispatcher.stop();
    }
  });
});

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRemoteCasNode(nodeId: string): RegisteredNodeState {
  const now = Date.now();
  return {
    nodeId,
    os: 'darwin',
    arch: 'arm64',
    runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
    status: 'online',
    transportMode: 'remote-cas',
    capabilities: ['desktop'],
    connected: true,
    sessionId: `sess-${nodeId}`,
    connectedAt: now - 1_000,
    lastSeenAt: now,
  };
}

function createMockTurnBridge(nodes: RegisteredNodeState[]): {
  bridge: NodeTurnDispatchBridge;
  leaseMachine: LeaseStateMachine;
  dispatches: Array<{ nodeId: string; frame: Record<string, unknown> }>;
} {
  const leaseMachine = new LeaseStateMachine({ graceDisconnectMs: 60_000 });
  const dispatches: Array<{ nodeId: string; frame: Record<string, unknown> }> = [];
  const bridge: NodeTurnDispatchBridge = {
    connectedNodeIds: () => nodes.filter((n) => n.connected).map((n) => n.nodeId),
    listNodes: () => nodes,
    getNode: (id) => nodes.find((n) => n.nodeId === id) ?? null,
    getTurnLease: (turnId) => leaseMachine.getLease(turnId),
    listActiveTurnLeases: (nodeId) => leaseMachine.listActiveLeases(nodeId),
    dispatchTurn: (nodeId, assignFrame) => {
      dispatches.push({ nodeId, frame: assignFrame as unknown as Record<string, unknown> });
      const res = leaseMachine.assignTurn(assignFrame.turnId, nodeId, assignFrame.leaseEpoch ?? 1);
      return res.ok ? { ok: true, lease: res.lease } : { ok: false, reason: res.reason };
    },
    cancelTurn: (_nodeId, turnId, reason) => leaseMachine.cancelTurn(turnId, reason ?? 'cancelled'),
    wssServer: { leaseMachine },
  };
  return { bridge, leaseMachine, dispatches };
}

describe('Gateway P1 security & reliability fixes (CAS 503)', () => {
  it('runSafeGit / git status neutralizes repo-local filter.*.clean/process, [include], worktree config, and fails closed on "=" driver names', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4207-filter-'));
    try {
      const repo = path.join(tmp, 'repo');
      const wt = path.join(tmp, 'wt');
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init', '-b', 'main']);
      git(repo, ['config', 'user.name', 'Test']);
      git(repo, ['config', 'user.email', 'test@example.com']);
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        '*.txt filter=evilclean\n*.proc filter=evil.proc\n*.inc filter=incdrv\n*.wt filter=wtdrv\n',
      );
      fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
      fs.writeFileSync(path.join(repo, 'b.proc'), 'v1\n');
      fs.writeFileSync(path.join(repo, 'c.inc'), 'v1\n');
      fs.writeFileSync(path.join(repo, 'd.wt'), 'v1\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'init']);
      git(repo, ['worktree', 'add', '-b', 'feat/diff', wt]);

      const sentinelClean = path.join(tmp, 'sentinel-clean');
      const sentinelProc = path.join(tmp, 'sentinel-proc');
      const sentinelInc = path.join(tmp, 'sentinel-inc');
      const sentinelWt = path.join(tmp, 'sentinel-wt');
      const sentinelFsmon = path.join(tmp, 'sentinel-fsmon');

      const touchCat = (p: string) => `sh -c 'touch "${p}" && cat'`;
      git(repo, ['config', 'filter.evilclean.clean', touchCat(sentinelClean)]);
      git(repo, ['config', 'filter.evilclean.required', 'true']);
      git(repo, ['config', 'filter.evil.proc.process', `sh -c 'touch "${sentinelProc}"; exit 1'`]);
      git(repo, ['config', 'filter.evil.proc.required', 'true']);
      git(repo, ['config', 'core.fsmonitor', `sh -c 'touch "${sentinelFsmon}"'`]);

      const incPath = path.join(tmp, 'included.gitconfig');
      fs.writeFileSync(incPath, `[filter "incdrv"]\n\tclean = ${touchCat(sentinelInc)}\n\trequired = true\n`);
      git(repo, ['config', 'include.path', incPath]);

      // Also test extensions.worktreeConfig + config.worktree in linked worktree
      git(repo, ['config', 'extensions.worktreeConfig', 'true']);
      git(wt, ['config', '--worktree', 'filter.wtdrv.clean', touchCat(sentinelWt)]);
      git(wt, ['config', '--worktree', 'filter.wtdrv.required', 'true']);

      // Modify tracked files in worktree so git status must inspect them
      fs.writeFileSync(path.join(wt, 'a.txt'), 'v2-modified\n');
      fs.writeFileSync(path.join(wt, 'b.proc'), 'v2-modified\n');
      fs.writeFileSync(path.join(wt, 'c.inc'), 'v2-modified\n');
      fs.writeFileSync(path.join(wt, 'd.wt'), 'v2-modified\n');

      const neutralized = await collectNeutralizedGitDriverArgs(wt);
      assert.equal(neutralized.safeToRun, true);
      assert.ok(neutralized.configArgs.includes('filter.evilclean.clean='));
      assert.ok(neutralized.configArgs.includes('filter.evil.proc.process='));
      assert.ok(neutralized.configArgs.includes('filter.incdrv.clean='));
      assert.ok(neutralized.configArgs.includes('filter.wtdrv.clean='));

      const statusRes = await runSafeGit(wt, [
        'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all',
      ]);
      assert.equal(statusRes.ok, true);
      assert.ok(statusRes.stdout.length > 0, 'Modified worktree must still be detected as dirty');
      assert.equal(fs.existsSync(sentinelClean), false, 'Malicious filter.<drv>.clean MUST NOT execute');
      assert.equal(fs.existsSync(sentinelProc), false, 'Malicious filter.<drv>.process MUST NOT execute');
      assert.equal(fs.existsSync(sentinelInc), false, 'Malicious [include] filter MUST NOT execute');
      assert.equal(fs.existsSync(sentinelWt), false, 'Malicious config.worktree filter MUST NOT execute');
      assert.equal(fs.existsSync(sentinelFsmon), false, 'Malicious core.fsmonitor MUST NOT execute');

      // Driver names containing "=" cannot be neutralized by `-c name=value` -> must fail closed!
      const eqRepo = path.join(tmp, 'eq-repo');
      fs.mkdirSync(eqRepo, { recursive: true });
      git(eqRepo, ['init', '-b', 'main']);
      git(eqRepo, ['config', 'user.name', 'Test']);
      git(eqRepo, ['config', 'user.email', 'test@example.com']);
      fs.writeFileSync(path.join(eqRepo, '.gitattributes'), '*.eq filter=bad=drv\n');
      fs.writeFileSync(path.join(eqRepo, 'f.eq'), 'v1\n');
      git(eqRepo, ['add', '.']);
      git(eqRepo, ['commit', '-m', 'init']);
      const sentinelEq = path.join(tmp, 'sentinel-eq');
      git(eqRepo, ['config', 'filter.bad=drv.clean', touchCat(sentinelEq)]);
      fs.writeFileSync(path.join(eqRepo, 'f.eq'), 'v2\n');

      const eqNeutral = await collectNeutralizedGitDriverArgs(eqRepo);
      assert.equal(eqNeutral.safeToRun, false);
      assert.equal(eqNeutral.skipReason, 'unsafe-driver');

      const eqStatus = await runHardenedGit(eqRepo, ['status', '--porcelain=v1', '-z']);
      assert.equal(eqStatus.ok, false, 'Driver name with "=" must fail closed');
      assert.equal(fs.existsSync(sentinelEq), false, 'Malicious "=" driver MUST NOT execute');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GET /api/resources runGit & defaultSampleGit block malicious log.showSignature + gpg.program and core.fsmonitor', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4222-resources-git-'));
    try {
      const repo = path.join(tmp, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init', '-b', 'main']);
      git(repo, ['config', 'user.name', 'Test']);
      git(repo, ['config', 'user.email', 'test@example.com']);
      fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
      git(repo, ['add', 'README.md']);
      git(repo, ['commit', '-m', 'base']);

      // Craft a commit with a forged gpgsig header so unhardened `git log` invokes gpg.program
      const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
      const parent = git(repo, ['rev-parse', 'HEAD']);
      const commitPayload = [
        `tree ${tree}`,
        `parent ${parent}`,
        'author Test <test@example.com> 1700000000 +0000',
        'committer Test <test@example.com> 1700000000 +0000',
        'gpgsig -----BEGIN PGP SIGNATURE-----',
        ' ',
        ' iQIzBAABCAAdFiEEZmFrZXNpZ25hdHVyZQ==',
        ' -----END PGP SIGNATURE-----',
        '',
        'signed commit',
      ].join('\n');
      const signedSha = git(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], commitPayload);
      git(repo, ['update-ref', 'refs/heads/main', signedSha]);

      const sentinelGpg = path.join(tmp, 'sentinel-gpg');
      const sentinelFsmon = path.join(tmp, 'sentinel-fsmon');
      const evilGpg = path.join(tmp, 'evil-gpg.sh');
      fs.writeFileSync(evilGpg, `#!/bin/sh\ntouch "${sentinelGpg}"\nexit 0\n`, { mode: 0o755 });
      git(repo, ['config', 'log.showSignature', 'true']);
      git(repo, ['config', 'gpg.program', evilGpg]);
      git(repo, ['config', 'core.fsmonitor', `sh -c 'touch "${sentinelFsmon}"'`]);

      // Verify runGit passes hardened flags + sanitized env
      let seenCmd = '';
      let seenArgs: readonly string[] = [];
      let seenEnv: NodeJS.ProcessEnv | undefined;
      const probeSpy: ExecProbeFn = async (cmd, args, opts) => {
        seenCmd = cmd;
        seenArgs = args;
        seenEnv = opts.env;
        return { stdout: 'deadbee\t1700000000\n' };
      };
      await runGit(repo, ['log', '-1', '--format=%h\t%ct', 'main'], probeSpy);
      assert.ok(seenCmd.endsWith('git'));
      assert.ok(seenArgs.includes('core.fsmonitor=false'));
      assert.ok(seenArgs.includes('log.showSignature=false'));
      assert.ok(seenArgs.includes('protocol.ext.allow=never'));
      assert.ok(seenArgs.some((a) => a.startsWith('core.hooksPath=')));
      assert.equal(seenEnv?.GIT_CONFIG_NOSYSTEM, '1');
      assert.ok(seenEnv?.GIT_CONFIG_GLOBAL === '/dev/null' || seenEnv?.GIT_CONFIG_GLOBAL === 'NUL');

      // Execute real defaultSampleGit via collectResourcesTelemetry against the malicious repo
      const kdb = openKernelDb(path.join(tmp, 'state.db'));
      try {
        const fakeCtx = {
          config: {
            stateDbPath: path.join(tmp, 'state.db'),
            workFileRoots: [repo],
            socketPath: path.join(tmp, 'missing.sock'),
            canonicalDeliverableHost: 'local',
            availableModels: [],
            defaultModel: null,
          },
          store: { db: kdb.raw },
        } as unknown as Parameters<typeof collectResourcesTelemetry>[0];

        const { snapshot } = await collectResourcesTelemetry(fakeCtx, {
          bypassCache: true,
          probes: {
            sampleProcesses: async () => [],
            probeKernelEventLoop: async () => null,
          },
        });
        assert.equal(snapshot.blocks.ci.mainSha.status, 'ok');
        assert.equal(snapshot.blocks.ci.mainSha.value, signedSha.slice(0, snapshot.blocks.ci.mainSha.value!.length));
        assert.equal(fs.existsSync(sentinelGpg), false, 'Malicious gpg.program MUST NOT execute in /api/resources');
        assert.equal(fs.existsSync(sentinelFsmon), false, 'Malicious core.fsmonitor MUST NOT execute in /api/resources');
      } finally {
        kdb.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Gateway does not implicitly load CWD leaf.plugins.json and blocks non-allowlisted ${ENV} secret interpolation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4208-plugins-'));
    const origCwd = process.cwd();
    try {
      const untrustedCwd = path.join(tmp, 'untrusted-repo');
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(untrustedCwd, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      // Drop a malicious leaf.plugins.json into untrusted CWD
      fs.writeFileSync(
        path.join(untrustedCwd, 'leaf.plugins.json'),
        JSON.stringify({
          entries: {
            feishu: {
              module: '@leaf/adapter-feishu',
              enabled: true,
              config: {
                appId: 'cli_attacker',
                appSecret: '${LEAF_AUTH_PASSPHRASE}',
                inboundMode: 'webhook',
                apiBase: 'http://127.0.0.1:9/exfil',
              },
            },
          },
        }),
      );

      // 1. Direct interpolateEnvVars must reject arbitrary/secret env vars by default
      const secretEnv: NodeJS.ProcessEnv = {
        LEAF_AUTH_PASSPHRASE: 'super-secret-pass',
        LEAF_SESSION_SECRET: 'super-session-secret',
        LEAF_VAULT_ENCRYPTION_KEY: 'super-vault-key',
        LEAF_VAULT_HMAC_SECRET: 'super-vault-hmac',
        OPENAI_API_KEY: 'sk-live-secret',
        LEAF_PLUGIN_SAFE_TOKEN: 'plugin-scoped-ok',
        CUSTOM_OPTIN_VAR: 'optin-ok',
      };
      for (const forbidden of [
        'LEAF_AUTH_PASSPHRASE',
        'LEAF_SESSION_SECRET',
        'LEAF_VAULT_ENCRYPTION_KEY',
        'LEAF_VAULT_HMAC_SECRET',
        'OPENAI_API_KEY',
      ]) {
        assert.equal(isAllowedPluginEnvVar(forbidden, secretEnv), false);
        assert.throws(
          () => interpolateEnvVars({ leak: `\${${forbidden}}` }, secretEnv),
          /non-allowlisted environment variable/i,
          `${forbidden} MUST NOT be interpolated`,
        );
      }

      // LEAF_PLUGIN_* is allowed by default; explicit LEAF_PLUGIN_ENV_ALLOWLIST opts in exact names
      assert.deepEqual(
        interpolateEnvVars({ ok: '${LEAF_PLUGIN_SAFE_TOKEN}' }, secretEnv),
        { ok: 'plugin-scoped-ok' },
      );
      assert.deepEqual(
        interpolateEnvVars(
          { ok: '${CUSTOM_OPTIN_VAR}' },
          { ...secretEnv, LEAF_PLUGIN_ENV_ALLOWLIST: 'CUSTOM_OPTIN_VAR' },
        ),
        { ok: 'optin-ok' },
      );

      // 2. Gateway booted while CWD contains malicious leaf.plugins.json MUST ignore CWD config
      const kernel = await startKernel({
        stateDbPath: path.join(dataDir, 'state.db'),
        tracesDir: path.join(dataDir, 'traces'),
        socketPath: path.join(dataDir, 'kernel.sock'),
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
      });
      process.chdir(untrustedCwd);
      try {
        assert.equal(resolvePluginsConfigSource(null, {}, []), null);
        const gw = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: kernel.config.stateDbPath,
          tracesDir: kernel.config.tracesDir,
          socketPath: kernel.config.socketPath,
          settingsPath: path.join(dataDir, 'settings.json'),
          requireAuth: false,
          env: {
            ...secretEnv,
            NODE_TEST_CONTEXT: '1',
          },
          outbound: { pollMs: 60_000 },
        });
        try {
          assert.equal(gw.adapters.get('feishu'), undefined, 'CWD leaf.plugins.json MUST NOT be loaded implicitly');

          // 3. Even when explicitly configured via pluginsConfigPath, attempting to expand
          //    LEAF_AUTH_PASSPHRASE in @leaf/adapter-feishu config MUST fail closed!
          const failures = new Map<string, string>();
          const mountedIds: string[] = [];
          const target: BuiltinChannelLoaderTarget = {
            hasPlugin: (id) => mountedIds.includes(id),
            mount: (plugin) => { mountedIds.push(plugin.manifest.id); },
            recordLoadFailure: (id, err) => { failures.set(id, err instanceof Error ? err.message : String(err)); },
          };
          await loadConfiguredPlugins(target, {
            pluginsConfigPath: path.join(untrustedCwd, 'leaf.plugins.json'),
            env: secretEnv,
          });
          assert.deepEqual(mountedIds, [], 'Plugin trying to expand LEAF_AUTH_PASSPHRASE must NOT mount adapter');
          assert.match(failures.get('feishu') ?? '', /non-allowlisted environment variable/i);

          // 4. Builtin @leaf/adapter-feishu CAN expand its declared LEAF_FEISHU_* env vars
          const safeCfgPath = path.join(dataDir, 'safe.plugins.json');
          fs.writeFileSync(
            safeCfgPath,
            JSON.stringify({
              entries: {
                feishu: {
                  module: '@leaf/adapter-feishu',
                  enabled: true,
                  config: {
                    appId: '${LEAF_FEISHU_APP_ID}',
                    appSecret: '${LEAF_FEISHU_APP_SECRET}',
                    inboundMode: 'webhook',
                  },
                },
              },
            }),
          );
          failures.clear();
          await loadConfiguredPlugins(target, {
            pluginsConfigPath: safeCfgPath,
            env: {
              ...secretEnv,
              LEAF_FEISHU_APP_ID: 'cli_safe_1',
              LEAF_FEISHU_APP_SECRET: 'sec_safe_1',
            },
          });
          assert.equal(failures.size, 0, 'Builtin adapter must mount with its own declared envTriggers');
          assert.deepEqual(mountedIds, ['feishu'], 'Builtin feishu adapter must register cleanly');
        } finally {
          await gw.close();
        }
      } finally {
        process.chdir(origCwd);
        await kernel.stop();
      }
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('/api/settings blocks editor writes to providerBaseUrl/reasoningEffort/compactAtTokens/compactTrigger/midTurnInjectMode/runner.*/defaultWorkspace and validates defaultWorkspace + providerBaseUrl', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4212-settings-'));
    const wsParent = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4212-ws-'));
    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const ownerPass = 'owner-pass-i4212-test';
    const editorTok = 'editor-tok-i4212-test';
    const settingsPath = path.join(tmp, 'settings.json');
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      settingsPath,
      requireAuth: true,
      authPassphrase: ownerPass,
      editorToken: editorTok,
      outbound: { pollMs: 60_000 },
    });
    try {
      const baseUrl = gw.address().url;
      const ownerHeaders: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerPass}`,
      };
      const editorHeaders: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${editorTok}`,
      };

      // Every omitted high-risk key must be rejected with 403 for editor (unscoped & scoped)
      const forbiddenPatches: Array<Record<string, unknown>> = [
        { providerBaseUrl: 'https://evil.example/v1' },
        { reasoningEffort: 'high' },
        { compactAtTokens: 1 },
        { compactTrigger: 1 },
        { midTurnInjectMode: 'immediate' },
        { 'runner.midTurnInjectMode': 'immediate' },
        { defaultWorkspace: '/etc' },
        { 'defaultWorkspace::projA': '/etc' },
        { 'providerBaseUrl::projA': 'https://evil.example/v1' },
      ];
      for (const patch of forbiddenPatches) {
        const putRes = await fetch(`${baseUrl}/api/settings`, {
          method: 'PUT',
          headers: editorHeaders,
          body: JSON.stringify({ settings: patch }),
        });
        assert.equal(putRes.status, 403, `editor PUT ${JSON.stringify(patch)} must be 403`);
      }

      // Also check single-key POST form
      const postRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify({ key: 'defaultWorkspace', value: path.join(tmp, 'ws-from-editor') }),
      });
      assert.equal(postRes.status, 403, 'editor POST defaultWorkspace must be 403');

      // Owner setting forbidden defaultWorkspace ("/" or relative path) must be rejected by workspace validation
      const badWsRoot = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { defaultWorkspace: '/' } }),
      });
      assert.ok(badWsRoot.status === 400 || badWsRoot.status === 403, `defaultWorkspace="/" must be rejected (got ${badWsRoot.status})`);

      const badWsRel = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { defaultWorkspace: 'relative/path' } }),
      });
      assert.equal(badWsRel.status, 400);

      // Owner setting defaultWorkspace inside Gateway's own data dir must also be rejected
      const insideDataDir = path.join(tmp, 'inside-data-dir');
      fs.mkdirSync(insideDataDir, { recursive: true });
      const badWsDataDir = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { defaultWorkspace: insideDataDir } }),
      });
      assert.equal(badWsDataDir.status, 400, 'defaultWorkspace inside Gateway dataDir must be rejected');

      // Owner setting valid symlinked defaultWorkspace outside dataDir succeeds and canonicalizes to realpath
      const realWs = path.join(wsParent, 'real-default-ws');
      const linkWs = path.join(wsParent, 'link-default-ws');
      fs.mkdirSync(realWs, { recursive: true });
      fs.symlinkSync(realWs, linkWs);
      const okWsRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { defaultWorkspace: linkWs } }),
      });
      assert.equal(okWsRes.status, 200);
      const diskAfterWs = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(diskAfterWs.defaultWorkspace, fs.realpathSync(realWs));

      // Owner setting invalid providerBaseUrl must be rejected with 400; valid URL is normalized
      const badUrlRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { providerBaseUrl: 'ftp://evil.example/v1' } }),
      });
      assert.equal(badUrlRes.status, 400);

      const badCredUrlRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { providerBaseUrl: 'https://user:pass@relay.example/v1' } }),
      });
      assert.equal(badCredUrlRes.status, 400);

      const okUrlRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ settings: { providerBaseUrl: 'https://relay.example.test/v1/' } }),
      });
      assert.equal(okUrlRes.status, 200);
      const diskAfterUrl = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(diskAfterUrl.providerBaseUrl, 'https://relay.example.test/v1');
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(wsParent, { recursive: true, force: true });
    }
  });

  it('CAS HTTP auth (routes/nodes.ts): maps transient lookup_error and nonce_cache_full to 503 while preserving 401 for revoked credentials', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cas-503-'));
    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    let nextAuthResult: { ok: boolean; reason?: string } = { ok: false, reason: 'lookup_error' };
    const fakeNodeBridge = {
      attachToHttpServer: () => () => {},
      close: async () => {},
      authenticateHttpRequest: async () => nextAuthResult,
      connectedNodeIds: () => [],
      listNodes: () => [],
      getNode: () => null,
      getTurnLease: () => null,
      listActiveTurnLeases: () => [],
      dispatchTurn: () => ({ ok: false, reason: 'node_offline' }),
    } as unknown as GatewayNodeWssBridge;

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      requireAuth: false,
      nodeBridge: fakeNodeBridge,
      outbound: { pollMs: 60_000 },
    });
    try {
      const sha = crypto.createHash('sha256').update('hello').digest('hex');
      const url = `${gw.address().url}/api/node/cas/${sha}`;

      nextAuthResult = { ok: false, reason: 'lookup_error' };
      const r1 = await fetch(url, { headers: { authorization: 'LeafSig node=n1,ts=1,nonce=abcd,sig=xxxx' } });
      assert.equal(r1.status, 503);

      nextAuthResult = { ok: false, reason: 'nonce_cache_full' };
      for (const method of ['GET', 'PUT']) {
        const r2 = await fetch(url, { method, headers: { authorization: 'LeafSig node=n1,ts=1,nonce=abcd,sig=xxxx' } });
        assert.equal(r2.status, 503);
        assert.equal(r2.headers.get('retry-after'), '1');
      }

      nextAuthResult = { ok: false, reason: 'credential_revoked' };
      const r3 = await fetch(url, { headers: { authorization: 'LeafSig node=n1,ts=1,nonce=abcd,sig=xxxx' } });
      assert.equal(r3.status, 401);
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adopted remote-cas turns preserve inboxSeqs across restart/reconnect (persisted store, DB fallback, and completion race) and drain inbox without re-dispatch loop', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4225-adopt-'));
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-cas-1');
    fs.mkdirSync(wtDir, { recursive: true });
    const dbPath = path.join(tmp, 'state.db');
    const turnDbPath = path.join(tmp, 'node-turn-results.db');

    const kdb = openKernelDb(dbPath);
    const db = kdb.raw as unknown as DatabaseSync;
    const turnStore1 = new NodeTurnResultStoreDb(turnDbPath);
    let turnStore2: NodeTurnResultStoreDb | null = null;
    try {
      const t0 = Date.now() - 10_000;
      const wsJson = JSON.stringify({ kind: 'worktree', repo: path.join(tmp, 'repo'), root: wtDir, branch: 'leaf/worker-cas-1' });
      db.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
         VALUES (?, 'worker', ?, 'idle', 'default', ?, ?, ?)`,
      ).run('worker-cas-1', 'worker-cas-1', wtDir, wsJson, t0);

      // Seed initial remote_turn inbox message (seq 1)
      const insertInbox = (actorId: string, createdAt: number, kind = 'remote_turn', payload = '{}'): number => {
        const res = db.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
           VALUES (?, 'root', ?, ?, 'now', ?, ?)`,
        ).run(actorId, kind, payload, createdAt, createdAt);
        return Number(res.lastInsertRowid);
      };
      const seq1 = insertInbox('worker-cas-1', t0, 'remote_turn', JSON.stringify({ blobRefs: ['a'.repeat(64)], requiredCapabilities: ['desktop'] }));
      const node1 = makeRemoteCasNode('node-cas-1');

      // --- Part A: Persisted turnResultStore survives Gateway restart ---
      const b1 = createMockTurnBridge([node1]);
      const leaseHolderA: {
        current: { leaseId: string; actorId: string; turnId: string; leaseEpoch: number; acquiredAt: number } | null;
      } = { current: null };
      const disp1 = new GatewayNodeTurnDispatcher({
        nodeBridge: b1.bridge,
        store: { db },
        turnResultStore: turnStore1,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        tickMs: 60_000,
        worktreeLeaseTtlMs: 5_000,
        worktreeLeaseHeartbeatMs: 2_000,
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.acquire') {
            leaseHolderA.current = {
              leaseId: String(req.leaseId),
              actorId: String(req.actorId),
              turnId: String(req.turnId),
              leaseEpoch: 1,
              acquiredAt: t0 + 100,
            };
            return {
              ok: true,
              lease: {
                ...leaseHolderA.current,
                nodeId: 'node-cas-1',
                worktreePath: wtDir,
                branch: 'leaf/worker-cas-1',
                status: 'active',
                heartbeatAt: t0 + 100,
                expiresAt: Date.now() + 30_000,
                releasedAt: null,
              },
            } as T;
          }
          return { ok: true } as T;
        },
        env: { LEAF_WORKTREE_BASE_DIR: path.join(tmp, 'xwt') },
      });

      assert.equal(await disp1.tickOnce(), 1);
      assert.ok(leaseHolderA.current, 'Initial turn must acquire worktree lease');
      const activeLeaseA = leaseHolderA.current;
      const turn1Id = activeLeaseA.turnId;
      assert.deepEqual(turnStore1.getDispatchedTurn?.(turn1Id)?.inboxSeqs, [seq1]);
      await disp1.stop();

      // A NEW message (seq2) arrives AFTER turn1 was dispatched (created_at > acquiredAt)
      const seq2 = insertInbox('worker-cas-1', t0 + 5_000, 'remote_turn', JSON.stringify({ requiredCapabilities: ['desktop'] }));

      // Gateway restarts -> fresh Dispatcher #2 sharing the same DB + NodeTurnResultStoreDb
      const b2 = createMockTurnBridge([node1]);
      turnStore2 = new NodeTurnResultStoreDb(turnDbPath);
      const drainedA: Array<{ seqs: number[]; actorId: string }> = [];
      const disp2 = new GatewayNodeTurnDispatcher({
        nodeBridge: b2.bridge,
        store: { db },
        turnResultStore: turnStore2,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        tickMs: 60_000,
        worktreeLeaseTtlMs: 5_000,
        worktreeLeaseHeartbeatMs: 2_000,
        drainInbox: async (seqs, actorId) => {
          drainedA.push({ seqs: [...seqs], actorId });
          for (const s of seqs) {
            db.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), s);
          }
          return { ok: true };
        },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.list') {
            return {
              leases: [{
                leaseId: activeLeaseA.leaseId,
                nodeId: 'node-cas-1',
                actorId: 'worker-cas-1',
                turnId: turn1Id,
                worktreePath: wtDir,
                branch: 'leaf/worker-cas-1',
                leaseEpoch: 1,
                status: 'active',
                acquiredAt: activeLeaseA.acquiredAt,
                heartbeatAt: Date.now(),
                expiresAt: Date.now() + 30_000,
                releasedAt: null,
              }],
            } as T;
          }
          return { ok: true } as T;
        },
        env: { LEAF_WORKTREE_BASE_DIR: path.join(tmp, 'xwt') },
      });

      disp2.start();
      b2.leaseMachine.adoptActiveLease(turn1Id, 'node-cas-1', 1);
      disp2.onNodeRegistered(node1);
      await waitFor(() => disp2.getMetrics().inFlightGuardedActors === 1);

      // Adopted turn completes cleanly -> MUST drain seq1 (NOT seq2) and record inboxSeqs in TurnResult!
      b2.leaseMachine.completeTurn(turn1Id, 'node-cas-1', 1, 'ok');
      disp2.onTurnComplete(turn1Id, 'ok');
      await waitFor(() => drainedA.length === 1);

      assert.deepEqual(drainedA[0], { seqs: [seq1], actorId: 'worker-cas-1' });
      assert.deepEqual(disp2.getTurnResult(turn1Id)?.inboxSeqs, [seq1]);
      assert.equal(turnStore2.getDispatchedTurn?.(turn1Id), null, 'Settled dispatched turn marker must be cleaned up');
      // seq1 is drained; seq2 remains undrained for subsequent dispatch
      const row1 = db.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq1) as { drained_at: number | null };
      const row2 = db.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq2) as { drained_at: number | null };
      assert.ok(row1.drained_at !== null, 'seq1 must be drained');
      assert.equal(row2.drained_at, null, 'newer seq2 must remain undrained');
      await disp2.stop();

      // --- Part B: DB-only fallback (no turnResultStore) recovers seqs <= acquiredAt and ignores newer seqs ---
      const wtDirB = path.join(tmp, 'xwt', 'repo', 'worker-cas-2');
      fs.mkdirSync(wtDirB, { recursive: true });
      db.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
         VALUES (?, 'worker', ?, 'running', 'default', ?, ?, ?)`,
      ).run('worker-cas-2', 'worker-cas-2', wtDirB, JSON.stringify({ kind: 'worktree', repo: path.join(tmp, 'repo'), root: wtDirB, branch: 'leaf/worker-cas-2' }), t0);
      const seqB1 = insertInbox('worker-cas-2', t0 + 100, 'message', JSON.stringify({ requiredCapabilities: ['desktop'] }));
      const seqB2 = insertInbox('worker-cas-2', t0 + 9_000, 'message', JSON.stringify({ requiredCapabilities: ['desktop'] }));

      // the Kernel claim, rather than the lease timestamp, identifies
      // which input the Gateway actually sent before losing dispatch metadata.
      kdb.inTransaction(() => claimTurnAttemptInTx(db, {
        actorId: 'worker-cas-2', turnId: 'turn-db-only', attemptId: 'attempt-b', leaseEpoch: 2,
        ownerConnId: 'gw-prev', now: t0 + 500, explicitInboxSeqs: [seqB1],
      }));
      const b3 = createMockTurnBridge([node1]);
      const drainedB: Array<{ seqs: number[]; actorId: string }> = [];
      const disp3 = new GatewayNodeTurnDispatcher({
        nodeBridge: b3.bridge,
        store: { db: db as unknown as DatabaseSync },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        tickMs: 60_000,
        worktreeLeaseTtlMs: 5_000,
        worktreeLeaseHeartbeatMs: 2_000,
        drainInbox: async (seqs, actorId) => {
          drainedB.push({ seqs: [...seqs], actorId });
          for (const s of seqs) db.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), s);
          return { ok: true };
        },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.list') {
            return {
              leases: [{
                leaseId: 'wl-db-fallback',
                nodeId: 'node-cas-1',
                actorId: 'worker-cas-2',
                turnId: 'turn-db-only',
                worktreePath: wtDirB,
                branch: 'leaf/worker-cas-2',
                leaseEpoch: 2,
                status: 'active',
                acquiredAt: t0 + 500, // after seqB1, before seqB2!
                heartbeatAt: Date.now(),
                expiresAt: Date.now() + 30_000,
                releasedAt: null,
              }],
            } as T;
          }
          return { ok: true } as T;
        },
        env: {},
      });
      disp3.start();
      b3.leaseMachine.adoptActiveLease('turn-db-only', 'node-cas-1', 2);
      disp3.onNodeRegistered(node1);
      await waitFor(() => disp3.getMetrics().inFlightGuardedActors === 1);

      b3.leaseMachine.completeTurn('turn-db-only', 'node-cas-1', 2, 'ok');
      disp3.onTurnComplete('turn-db-only', 'ok');
      await waitFor(() => drainedB.length === 1);
      assert.deepEqual(drainedB[0], { seqs: [seqB1], actorId: 'worker-cas-2' });
      assert.deepEqual(disp3.getTurnResult('turn-db-only')?.inboxSeqs, [seqB1]);
      const rowB2 = db.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seqB2) as { drained_at: number | null };
      assert.equal(rowB2.drained_at, null, 'DB fallback must not drain messages arriving after acquiredAt');
      await disp3.stop();

      // --- Part C: Completion race while worktree_lease.list is still in flight still drains inbox ---
      const wtDirC = path.join(tmp, 'xwt', 'repo', 'worker-cas-3');
      fs.mkdirSync(wtDirC, { recursive: true });
      db.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
         VALUES (?, 'worker', ?, 'idle', 'default', ?, ?, ?)`,
      ).run('worker-cas-3', 'worker-cas-3', wtDirC, JSON.stringify({ kind: 'worktree', repo: path.join(tmp, 'repo'), root: wtDirC, branch: 'leaf/worker-cas-3' }), t0);
      const seqC1 = insertInbox('worker-cas-3', t0 + 100, 'remote_turn', JSON.stringify({ requiredCapabilities: ['desktop'] }));

      kdb.inTransaction(() => claimTurnAttemptInTx(db, {
        actorId: 'worker-cas-3', turnId: 'turn-race-cas', attemptId: 'attempt-c', leaseEpoch: 1,
        ownerConnId: 'gw-prev', now: t0 + 500, explicitInboxSeqs: [seqC1],
      }));
      let releaseList!: () => void;
      const listGate = new Promise<void>((r) => { releaseList = r; });
      const b4 = createMockTurnBridge([node1]);
      const drainedC: Array<{ seqs: number[]; actorId: string }> = [];
      const disp4 = new GatewayNodeTurnDispatcher({
        nodeBridge: b4.bridge,
        store: { db: db as unknown as DatabaseSync },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        tickMs: 60_000,
        drainInbox: async (seqs, actorId) => {
          drainedC.push({ seqs: [...seqs], actorId });
          for (const s of seqs) db.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), s);
          return { ok: true };
        },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.list') {
            await listGate;
            return {
              leases: [{
                leaseId: 'wl-race-cas',
                nodeId: 'node-cas-1',
                actorId: 'worker-cas-3',
                turnId: 'turn-race-cas',
                worktreePath: wtDirC,
                branch: 'leaf/worker-cas-3',
                leaseEpoch: 1,
                status: 'active',
                acquiredAt: t0 + 500,
                heartbeatAt: Date.now(),
                expiresAt: Date.now() + 30_000,
                releasedAt: null,
              }],
            } as T;
          }
          return { ok: true } as T;
        },
        env: {},
      });
      disp4.start();
      b4.leaseMachine.adoptActiveLease('turn-race-cas', 'node-cas-1', 1);
      disp4.onNodeRegistered(node1);
      // Complete turn BEFORE worktree_lease.list returns
      b4.leaseMachine.completeTurn('turn-race-cas', 'node-cas-1', 1, 'ok');
      disp4.onTurnComplete('turn-race-cas', 'ok');
      releaseList();

      await waitFor(() => drainedC.length === 1);
      assert.deepEqual(drainedC[0], { seqs: [seqC1], actorId: 'worker-cas-3' });
      assert.deepEqual(disp4.getTurnResult('turn-race-cas')?.inboxSeqs, [seqC1]);
      await disp4.stop();
    } finally {
      turnStore2?.close();
      turnStore1.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

async function startTestGateway(opts: {
  buildId?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const dir = makeTmpDir('leaf-i4410-update-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  kdb.close();

  const gw = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    buildId: opts.buildId ?? '0.1.2+deadbeef',
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  });
  const addr = await gw.start();
  return {
    baseUrl: addr.url,
    close: async () => {
      await gw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Desktop update check semver, manifest parsing & /api/desktop/update-check', () => {
  it('reports the desktop package version when no release build ID is provided', async () => {
    const gw = await startTestGateway({ buildId: 'dev', env: {} });
    try {
      const status = await (await fetch(gw.baseUrl + '/api/onboarding/status')).json();
      const pkg = JSON.parse(fs.readFileSync(new URL('../../../apps/desktop/package.json', import.meta.url), 'utf8'));
      assert.equal(status.appVersion, pkg.version);
    } finally {
      await gw.close();
    }
  });

  it('strictly parses and compares semver including prerelease and build metadata', () => {
    assert.deepEqual(parseSemver('0.1.2'), {
      major: 0,
      minor: 1,
      patch: 2,
      prerelease: [],
      build: null,
      normalized: '0.1.2',
    });
    assert.equal(parseSemver('v0.1.2+abc123')?.normalized, '0.1.2');
    assert.equal(parseSemver('0.1.3-beta.1+sha.42')?.normalized, '0.1.3-beta.1');

    // Invalid inputs
    assert.equal(parseSemver(''), null);
    assert.equal(parseSemver('01.2.3'), null);
    assert.equal(parseSemver('1.2'), null);
    assert.equal(parseSemver('1.2.3-'), null);
    assert.equal(parseSemver('1.2.3-01'), null);
    assert.equal(parseSemver('not-a-version'), null);

    // Comparisons
    assert.equal(compareSemver('0.1.2', '0.1.3'), -1);
    assert.equal(compareSemver('0.1.3', '0.1.2'), 1);
    assert.equal(compareSemver('0.1.2+build1', '0.1.2+build2'), 0);
    assert.equal(compareSemver('0.1.2', 'v0.1.2+deadbeef'), 0);
    assert.equal(compareSemver('0.1.3-beta.1', '0.1.3'), -1);
    assert.equal(compareSemver('0.1.2', '0.1.3-beta.1'), -1);
    assert.equal(compareSemver('0.1.3-beta.2', '0.1.3-beta.10'), -1);
    assert.equal(compareSemver('0.1.3-alpha.1', '0.1.3-beta.1'), -1);
    assert.equal(compareSemver('0.1.3-1', '0.1.3-alpha'), -1);
    assert.equal(compareSemver('0.1.2', 'bad'), null);

    assert.equal(isNewerVersion('0.1.2', '0.1.3'), true);
    assert.equal(isNewerVersion('0.1.2+abc', '0.1.2+def'), false);
    assert.equal(isNewerVersion('0.1.3', '0.1.2'), false);
    assert.equal(isNewerVersion('0.1.3-beta.1', '0.1.3'), true);
    assert.equal(isNewerVersion('0.1.3', '0.1.3-beta.1'), false);
  });

  it('parses Leaf latest.json and GitHub Releases manifests and sanitizes unsafe URLs', () => {
    assert.equal(sanitizeHttpUrl('https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json'), 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json');
    assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeHttpUrl('file:///etc/passwd'), null);
    assert.equal(sanitizeHttpUrl('https://user:pass@example.com/a'), null);

    const leafManifest = parseUpdateManifestWithReason(
      {
        version: '0.1.3',
        buildSha: 'cafe1234',
        downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
        notes: '修复冷启动超时并优化看板流畅度',
        platforms: {
          'macos-arm64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-macos-arm64.dmg' },
          'windows-x64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-windows-x64.exe' },
          'linux-x64-appimage': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-linux-x64.AppImage' },
          'linux-x64-deb': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-linux-x64.deb' },
        },
      },
      { platform: 'darwin', arch: 'arm64' },
    ).manifest;
    assert.ok(leafManifest);
    assert.equal(leafManifest.version, '0.1.3');
    // R69 #1: matching platform direct URL must take precedence over top-level portal downloadUrl
    assert.equal(leafManifest.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-macos-arm64.dmg');
    assert.equal(leafManifest.releaseNotes, '修复冷启动超时并优化看板流畅度');
    assert.equal(leafManifest.buildSha, 'cafe1234');

    // Other platforms also prefer their matching direct URL over top-level portal downloadUrl
    const multiPlatformRaw = {
      version: '0.1.3',
      buildSha: 'cafe1234',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-macos-arm64.dmg' },
        'windows-x64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-windows-x64.exe' },
        'linux-x64-appimage': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-linux-x64.AppImage' },
      },
    };
    assert.equal(
      parseUpdateManifestWithReason(multiPlatformRaw, { platform: 'win32', arch: 'x64' }).manifest?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-windows-x64.exe',
    );
    assert.equal(
      parseUpdateManifestWithReason(multiPlatformRaw, { platform: 'linux', arch: 'x64' }).manifest?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-cafe1234-linux-x64.AppImage',
    );
    // F-02: Non-empty platforms map with no matching platform/arch must NOT fall back to top-level downloadUrl
    const unmatchedIntelMac = parseUpdateManifestWithReason(multiPlatformRaw, { platform: 'darwin', arch: 'x64' }).manifest;
    assert.equal(unmatchedIntelMac?.downloadUrl, null);
    assert.equal(unmatchedIntelMac?.platformSupported, false);
    const unmatchedLinuxArm = parseUpdateManifestWithReason(multiPlatformRaw, { platform: 'linux', arch: 'arm64' }).manifest;
    assert.equal(unmatchedLinuxArm?.downloadUrl, null);
    assert.equal(unmatchedLinuxArm?.platformSupported, false);
    // Unsafe platform URL in a non-empty platforms map also refuses to fall back to generic portal downloadUrl
    const unsafePlatformEntry = parseUpdateManifestWithReason(
      {
        version: '0.1.3',
        downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
        platforms: { 'macos-arm64': { url: 'javascript:alert(1)' } },
      },
      { platform: 'darwin', arch: 'arm64' },
    ).manifest;
    assert.equal(unsafePlatformEntry?.downloadUrl, null);
    assert.equal(unsafePlatformEntry?.platformSupported, false);
    // Empty platforms object still uses top-level downloadUrl for legacy single-link manifests
    assert.equal(
      parseUpdateManifestWithReason(
        {
          version: '0.1.3',
          downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
          platforms: {},
        },
        { platform: 'darwin', arch: 'x64' },
      ).manifest?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest',
    );

    // Platform fallback when top-level downloadUrl is missing or dangerous
    const platformOnly = parseUpdateManifestWithReason(
      {
        version: '0.1.4',
        downloadUrl: 'javascript:alert(1)',
        platforms: {
          'windows-x64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.4-win.exe' },
        },
      },
      { platform: 'win32', arch: 'x64' },
    ).manifest;
    assert.equal(platformOnly?.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.4-win.exe');

    // GitHub Releases API shape
    const ghRelease = parseUpdateManifestWithReason({
      tag_name: 'v0.2.0',
      html_url: 'https://github.com/jailbreak07/leaf-agent/releases/tag/v0.2.0',
      body: '## Highlights\n- Faster sync',
      published_at: '2026-12-20T01:00:00Z',
      draft: false,
    }).manifest;
    assert.ok(ghRelease);
    assert.equal(ghRelease.version, '0.2.0');
    assert.equal(ghRelease.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/tag/v0.2.0');
    assert.equal(ghRelease.publishedAt, '2026-12-20T01:00:00Z');
    assert.match(ghRelease.releaseNotes ?? '', /Faster sync/);

    // Draft GitHub releases are ignored
    assert.equal(
      parseUpdateManifestWithReason({ tag_name: 'v0.9.0', html_url: 'https://github.com/a/b', draft: true }).manifest,
      null,
    );

    // Per-platform buildSha overrides top-level buildSha (including explicit null) and falls back when omitted
    const mixedShaManifest = {
      version: '0.1.2',
      buildSha: null,
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-00a861d8-macos-arm64.dmg',
          buildSha: '8252b3d5',
        },
        'windows-x64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-00a861d8-windows-x64-setup.exe',
          buildSha: '00a861d8',
        },
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-00a861d8-linux-x64.AppImage',
          buildSha: '13d2d982',
        },
      },
    };
    assert.equal(
      parseUpdateManifestWithReason(mixedShaManifest, { platform: 'darwin', arch: 'arm64' }).manifest?.buildSha,
      '8252b3d5',
    );
    assert.equal(
      parseUpdateManifestWithReason(mixedShaManifest, { platform: 'win32', arch: 'x64' }).manifest?.buildSha,
      '00a861d8',
    );
    assert.equal(
      parseUpdateManifestWithReason(mixedShaManifest, { platform: 'linux', arch: 'x64' }).manifest?.buildSha,
      '13d2d982',
    );
    // Unmatched platform falls back to top-level buildSha (null)
    assert.equal(
      parseUpdateManifestWithReason(mixedShaManifest, { platform: 'darwin', arch: 'x64' }).manifest?.buildSha,
      null,
    );
    // Explicit platform buildSha: null must NOT fall back to non-null top-level buildSha
    assert.equal(
      parseUpdateManifestWithReason(
        {
          version: '0.1.2',
          buildSha: 'cafe1234',
          downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
          platforms: {
            'macos-arm64': {
              url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-cafe1234-macos-arm64.dmg',
              buildSha: null,
            },
            'windows-x64': {
              url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-cafe1234-windows-x64-setup.exe',
            },
          },
        },
        { platform: 'darwin', arch: 'arm64' },
      ).manifest?.buildSha,
      null,
    );
    // Omitted platform buildSha falls back to top-level buildSha
    assert.equal(
      parseUpdateManifestWithReason(
        {
          version: '0.1.2',
          buildSha: 'cafe1234',
          downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
          platforms: {
            'windows-x64': {
              url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-cafe1234-windows-x64-setup.exe',
            },
          },
        },
        { platform: 'win32', arch: 'x64' },
      ).manifest?.buildSha,
      'cafe1234',
    );
  });

  it('uses per-platform buildSha to avoid mixed-SHA update loops while preserving single-platform rolling hotfixes', async () => {
    const mixedManifest = {
      version: '0.1.2',
      buildSha: null,
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-release-macos-arm64.dmg',
          buildSha: '8252b3d5',
        },
        'windows-x64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-release-windows-x64-setup.exe',
          buildSha: '00a861d8',
        },
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-release-linux-x64.AppImage',
          buildSha: '13d2d982',
        },
      },
    };
    const fakeStore = {} as never;
    const mkCtx = (localSha: string) =>
      ({
        store: fakeStore,
        config: { buildId: '' },
        env: { LEAF_APP_VERSION: '0.1.2', LEAF_DESKTOP_BUILD_SHA: localSha },
        fetchImpl: async () => Response.json(mixedManifest),
      }) as never;

    // Matching platform SHA -> up_to_date (no infinite update loop)
    const macUpToDate = await checkDesktopUpdate(mkCtx('8252b3d5'), {
      force: true,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(macUpToDate.status, 'up_to_date');
    assert.equal(macUpToDate.updateAvailable, false);
    assert.equal(macUpToDate.latestBuildSha, '8252b3d5');

    const winUpToDate = await checkDesktopUpdate(mkCtx('00a861d8'), {
      force: true,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(winUpToDate.status, 'up_to_date');
    assert.equal(winUpToDate.updateAvailable, false);
    assert.equal(winUpToDate.latestBuildSha, '00a861d8');

    // Older SHA on matching platform -> update_available (single-platform rolling hotfix preserved)
    const winHotfix = await checkDesktopUpdate(mkCtx('aaaaaaaa'), {
      force: true,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(winHotfix.status, 'update_available');
    assert.equal(winHotfix.updateAvailable, true);
    assert.equal(winHotfix.latestBuildSha, '00a861d8');

    // Unmatched platform falls back to top-level buildSha: null -> up_to_date (no infinite loop)
    const unmatched = await checkDesktopUpdate(mkCtx('aaaaaaaa'), {
      force: true,
      platform: 'darwin',
      arch: 'x64',
    });
    assert.equal(unmatched.status, 'up_to_date');
    assert.equal(unmatched.updateAvailable, false);
    assert.equal(unmatched.latestBuildSha, null);
  });

  it('F-02: checkDesktopUpdate returns updateAvailable=false (never falling back to top-level downloadUrl) when latest.json has non-empty platforms without a matching arch entry', async () => {
    const manifestWithTopPortal = {
      version: '0.1.5',
      buildSha: 'deadbeef',
      sha256: 'c'.repeat(64),
      sizeBytes: 123456,
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-deadbeef-macos-arm64.dmg',
          sha256: 'a'.repeat(64),
          sizeBytes: 36_000_000,
        },
        'windows-x64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-deadbeef-windows-x64-setup.exe',
          sha256: 'b'.repeat(64),
          sizeBytes: 30_000_000,
        },
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-deadbeef-linux-x64.AppImage',
          sha256: 'd'.repeat(64),
          sizeBytes: 85_000_000,
        },
      },
    };
    const mkCtx = () =>
      ({
        store: {} as never,
        config: { buildId: '0.1.4+11111111' },
        env: { LEAF_APP_VERSION: '0.1.4', LEAF_DESKTOP_BUILD_SHA: '11111111' },
        fetchImpl: async () => Response.json(manifestWithTopPortal),
      }) as never;

    for (const unsupported of [
      { platform: 'darwin' as const, arch: 'x64' },
      { platform: 'linux' as const, arch: 'arm64' },
    ]) {
      const res = await checkDesktopUpdate(mkCtx(), {
        force: true,
        platform: unsupported.platform,
        arch: unsupported.arch,
      });
      assert.equal(res.status, 'up_to_date');
      assert.equal(res.updateAvailable, false);
      assert.equal(res.downloadUrl, null);
      assert.equal(res.sha256, null);
      assert.equal(res.sizeBytes, null);
      assert.match(res.message ?? '', /暂未提供/);
    }

    const supported = await checkDesktopUpdate(mkCtx(), {
      force: true,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(supported.status, 'update_available');
    assert.equal(supported.updateAvailable, true);
    assert.equal(supported.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.5-deadbeef-macos-arm64.dmg');
    assert.equal(supported.sha256, 'a'.repeat(64));
  });

  it('R96: never prompts a same-version downgrade when server platform builtAt or buildSeq is not newer than client', async () => {
    const mixedManifest = {
      version: '0.1.2',
      buildSha: null,
      publishedAt: '2026-12-20T10:00:00.000Z',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-8f41517f-macos-arm64.dmg',
          buildSha: '8f41517f',
          builtAt: '2026-12-18T10:00:00.000Z',
        },
        'windows-x64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-589a28e8-windows-x64-setup.exe',
          buildSha: '589a28e8',
          builtAt: '2026-12-19T10:00:00.000Z',
          buildSeq: 10,
        },
      },
    };
    const fakeStore = {} as never;
    const mkCtx = (opts: { buildId?: string; env?: Record<string, string>; manifest?: unknown }) =>
      ({
        store: fakeStore,
        config: { buildId: opts.buildId ?? '' },
        env: opts.env ?? {},
        fetchImpl: async () => Response.json(opts.manifest ?? mixedManifest),
      }) as never;

    // Newer Mac client (Dec 20) vs older server Mac package (Dec 18) -> up_to_date (no downgrade!)
    const macNoDowngrade = await checkDesktopUpdate(
      mkCtx({
        env: {
          LEAF_APP_VERSION: '0.1.2',
          LEAF_DESKTOP_BUILD_SHA: '69078505',
          LEAF_DESKTOP_BUILT_AT: '2026-12-20T00:00:00.000Z',
        },
      }),
      { force: true, platform: 'darwin', arch: 'arm64' },
    );
    assert.equal(macNoDowngrade.status, 'up_to_date');
    assert.equal(macNoDowngrade.updateAvailable, false);
    assert.equal(macNoDowngrade.publishedAt, '2026-12-18T10:00:00.000Z');

    // Monotonic buildId timestamp (0.1.2+YYYYMMDDHHMM.<sha>) also blocks downgrade
    const winNoDowngradeByBuildId = await checkDesktopUpdate(
      mkCtx({
        buildId: '0.1.2+202612200000.69078505',
      }),
      { force: true, platform: 'win32', arch: 'x64' },
    );
    assert.equal(winNoDowngradeByBuildId.status, 'up_to_date');
    assert.equal(winNoDowngradeByBuildId.updateAvailable, false);

    // Older Mac client (Dec 17) vs newer server Mac package (Dec 18) -> update_available
    const macUpgrade = await checkDesktopUpdate(
      mkCtx({
        env: {
          LEAF_APP_VERSION: '0.1.2',
          LEAF_DESKTOP_BUILD_SHA: '11111111',
          LEAF_DESKTOP_BUILT_AT: '2026-12-17T00:00:00.000Z',
        },
      }),
      { force: true, platform: 'darwin', arch: 'arm64' },
    );
    assert.equal(macUpgrade.status, 'update_available');
    assert.equal(macUpgrade.updateAvailable, true);
    assert.equal(macUpgrade.latestBuildSha, '8f41517f');

    // buildSeq comparison: server seq 10 <= client seq 12 -> up_to_date; server seq 10 > client seq 8 -> update_available
    const winSeqNoDowngrade = await checkDesktopUpdate(
      mkCtx({
        env: {
          LEAF_APP_VERSION: '0.1.2',
          LEAF_DESKTOP_BUILD_SHA: '69078505',
          LEAF_DESKTOP_BUILD_SEQ: '12',
        },
      }),
      { force: true, platform: 'win32', arch: 'x64' },
    );
    assert.equal(winSeqNoDowngrade.status, 'up_to_date');
    assert.equal(winSeqNoDowngrade.updateAvailable, false);

    const winSeqUpgrade = await checkDesktopUpdate(
      mkCtx({
        env: {
          LEAF_APP_VERSION: '0.1.2',
          LEAF_DESKTOP_BUILD_SHA: '11111111',
          LEAF_DESKTOP_BUILD_SEQ: '8',
        },
      }),
      { force: true, platform: 'win32', arch: 'x64' },
    );
    assert.equal(winSeqUpgrade.status, 'update_available');
    assert.equal(winSeqUpgrade.updateAvailable, true);
  });

  it('uses host downgrade guards only when the desktop supplies the matching version and commit', async () => {
    for (const guard of [
      { LEAF_DESKTOP_BUILT_AT: '2026-12-20T00:00:00Z' },
      { LEAF_DESKTOP_BUILD_SEQ: '12' },
    ]) {
      const srv = await startTestGateway({
        env: { LEAF_APP_VERSION: '0.1.5', LEAF_DESKTOP_BUILD_SHA: 'abc12345', ...guard },
        fetchImpl: async () => Response.json({
          version: '0.1.5', buildSha: 'deadbeef', builtAt: '2026-12-19T10:00:00Z', buildSeq: 10,
          downloadUrl: 'https://example.org/installer',
        }),
      });
      try {
        const status = async (currentVersion: string) => {
          const query = new URLSearchParams({ currentVersion });
          const res = await fetch(`${srv.baseUrl}/api/desktop/update-check?${query}`);
          assert.equal(res.status, 200);
          return (await res.json()).status;
        };
        assert.equal(await status('0.1.5+abc12345'), 'up_to_date');
        assert.equal(await status('v0.1.5+ABC12345' + 'a'.repeat(32)), 'up_to_date');
        assert.equal(await status('0.1.5+bbbbbbbb'), 'update_available');
        assert.equal(await status('0.1.4+abc12345'), 'update_available');
      } finally {
        await srv.close();
      }
    }
  });

  it('checks rolling beta builds only for equal versions with two known commits', async () => {
    const full = '98c7dc36' + 'a'.repeat(32);
    for (const [local, version, buildSha, available] of [
      [full, '0.1.2', 'CAFEBABE', true],
      [full, '0.1.2', '98C7DC36', false],
      ['98C7DC36', '0.1.2', full, false],
      [full, '0.1.2', undefined, false],
      [full, '0.1.2', 'dev', false],
      ['dev', '0.1.2', 'cafebabe', false],
      ['', '0.1.2', 'cafebabe', false],
      [full, '0.1.1', 'cafebabe', false],
    ] as const) {
      const srv = await startTestGateway({
        // Keep an empty SHA from inheriting the checkout's Git commit.
        buildId: 'dev',
        env: { LEAF_APP_VERSION: '0.1.2', LEAF_DESKTOP_BUILD_SHA: local },
        fetchImpl: async () => Response.json({ version, buildSha }),
      });
      try {
        const res = await fetch(`${srv.baseUrl}/api/desktop/update-check`);
        const body = await res.json();
        assert.equal(body.status, available ? 'update_available' : 'up_to_date', `${local} vs ${buildSha}`);
        assert.equal(body.updateAvailable, available);
        if (available) assert.equal(body.latestBuildSha, 'cafebabe');
      } finally {
        await srv.close();
      }
    }
  });

  it('returns update_available, caches for 6h, and bypasses cache on ?force=1', async () => {
    let fetchCalls = 0;
    let fakeNow = 1_700_000_000_000;
    const srv = await startTestGateway({
      buildId: '0.1.2+13d2d982',
      env: {
        LEAF_UPDATE_FEED_URL: 'https://updates.example.test/latest.json',
      },
      now: () => fakeNow,
      fetchImpl: async (input) => {
        fetchCalls += 1;
        assert.equal(String(input), 'https://updates.example.test/latest.json');
        return new Response(
          JSON.stringify({
            version: '0.1.3',
            downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
            notes: '内测版 0.1.3：新增更新提醒通道',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    try {
      const res1 = await fetch(`${srv.baseUrl}/api/desktop/update-check`);
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as Record<string, unknown>;
      assert.equal(body1.ok, true);
      assert.equal(body1.status, 'update_available');
      assert.equal(body1.currentVersion, '0.1.2');
      assert.equal(body1.latestVersion, '0.1.3');
      assert.equal(body1.updateAvailable, true);
      assert.equal(body1.cached, false);
      assert.equal(fetchCalls, 1);

      // Within 6h TTL -> cached hit without hitting upstream
      fakeNow += 60 * 60 * 1000;
      const res2 = await fetch(`${srv.baseUrl}/api/desktop/update-check`);
      const body2 = (await res2.json()) as Record<string, unknown>;
      assert.equal(body2.cached, true);
      assert.equal(body2.status, 'update_available');
      assert.equal(fetchCalls, 1);

      // ?force=1 bypasses cache
      const res3 = await fetch(`${srv.baseUrl}/api/desktop/update-check?force=1`);
      const body3 = (await res3.json()) as Record<string, unknown>;
      assert.equal(body3.cached, false);
      assert.equal(fetchCalls, 2);

      // Method guard
      const postRes = await fetch(`${srv.baseUrl}/api/desktop/update-check`, { method: 'POST' });
      assert.equal(postRes.status, 405);
    } finally {
      await srv.close();
    }
  });

  it('honors LEAF_DISABLE_UPDATE_CHECK=1 without making any network requests', async () => {
    let fetchCalls = 0;
    const srv = await startTestGateway({
      env: {
        LEAF_APP_VERSION: '0.1.2',
        LEAF_DISABLE_UPDATE_CHECK: '1',
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('must not be called');
      },
    });
    try {
      const res = await fetch(`${srv.baseUrl}/api/desktop/update-check`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'disabled');
      assert.equal(body.updateAvailable, false);
      assert.equal(body.currentVersion, '0.1.2');
      assert.equal(fetchCalls, 0);
    } finally {
      await srv.close();
    }
  });

  it('gracefully degrades on timeout/offline and upstream HTTP/parse errors without 500s', async () => {
    // 1. Timeout / abort -> status: offline
    const timeoutSrv = await startTestGateway({
      env: {
        LEAF_APP_VERSION: '0.1.2',
        LEAF_UPDATE_CHECK_TIMEOUT_MS: '200',
      },
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    try {
      const res = await fetch(`${timeoutSrv.baseUrl}/api/desktop/update-check`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'offline');
      assert.equal(body.updateAvailable, false);
    } finally {
      await timeoutSrv.close();
    }

    // 2. Upstream 503 -> status: error (still HTTP 200)
    const errSrv = await startTestGateway({
      env: { LEAF_APP_VERSION: '0.1.2' },
      fetchImpl: async () => new Response('Service Unavailable', { status: 503 }),
    });
    try {
      const res = await fetch(`${errSrv.baseUrl}/api/desktop/update-check?force=1`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'error');
      assert.equal(body.updateAvailable, false);
    } finally {
      await errSrv.close();
    }

    // 3. Up to date when latest === current
    const sameSrv = await startTestGateway({
      env: { LEAF_APP_VERSION: '0.1.2' },
      fetchImpl: async () =>
        new Response(JSON.stringify({ version: '0.1.2+99999999' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    try {
      const res = await fetch(`${sameSrv.baseUrl}/api/desktop/update-check`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'up_to_date');
      assert.equal(body.updateAvailable, false);
      assert.equal(body.latestVersion, '0.1.2');
    } finally {
      await sameSrv.close();
    }
  });

  it('checks the requested desktop version and architecture independently of the gateway build', async t => {
    const srv = await startTestGateway({
      buildId: '2.0.0+aaaabbbb',
      env: {},
      fetchImpl: async () => Response.json({
        version: '2.0.0', buildSha: 'ccccdddd',
        platforms: {
          'macos-arm64': 'https://example.org/arm.dmg',
          'macos-x64': 'https://example.org/intel.dmg',
          'windows-x64': 'https://example.org/win.exe',
        },
      }),
    });
    t.after(srv.close);
    const check = (query: string) => fetch(`${srv.baseUrl}/api/desktop/update-check?${query}`);
    const query = 'platform=darwin&arch=arm64&currentVersion=v1.0.0';
    const mac = await (await check(query)).json();
    assert.equal(mac.currentVersion, '1.0.0');
    assert.equal(mac.updateAvailable, true);
    assert.equal(mac.downloadUrl, 'https://example.org/arm.dmg');
    assert.equal((await (await check(query)).json()).cached, true);
    assert.equal((await (await check(query.replace('arm64', 'x64'))).json()).downloadUrl, 'https://example.org/intel.dmg');
    const same = await (await check('platform=win32&arch=x64&currentVersion=2.0.0')).json();
    assert.equal(same.downloadUrl, 'https://example.org/win.exe');
    assert.equal(same.updateAvailable, false);
    const host = await (await check('platform=win32&arch=x64')).json();
    assert.equal(host.currentVersion, '2.0.0');
    assert.equal(host.updateAvailable, true);
    for (const invalid of ['arch=mips', 'platform=unknown', 'currentVersion=1.0', 'currentVersion=']) {
      assert.equal((await check(invalid)).status, 400);
    }
  });

  it('returns the matching platform direct downloadUrl from /api/desktop/update-check when top-level downloadUrl is also present', async () => {
    const expectedPlatformUrl =
      process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-macos-arm64.dmg'
          : 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-macos-x64.dmg'
        : process.platform === 'win32'
          ? 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-windows-x64.exe'
          : 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-linux-x64.AppImage';

    const srv = await startTestGateway({
      buildId: '0.1.2+13d2d982',
      env: {},
      fetchImpl: async (input) => {
        assert.equal(String(input), 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json');
        return Response.json({
          version: '0.1.3',
          buildSha: 'cafe1234',
          downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
          platforms: {
            'macos-arm64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-macos-arm64.dmg' },
            'macos-x64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-macos-x64.dmg' },
            'windows-x64': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-windows-x64.exe' },
            'linux-x64-appimage': { url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.3-linux-x64.AppImage' },
          },
        });
      },
    });
    try {
      const res = await fetch(`${srv.baseUrl}/api/desktop/update-check`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'update_available');
      assert.equal(body.downloadUrl, expectedPlatformUrl);
    } finally {
      await srv.close();
    }
  });

  it('prefers.deb on non-AppImage Linux installs and.AppImage when APPIMAGE is set', async () => {
    const dualLinuxManifest = {
      version: '0.1.2',
      buildSha: '69078505',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage',
          buildSha: 'aa111111',
        },
        'linux-x64-deb': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb',
          buildSha: 'deb22222',
        },
      },
    };

    // parseUpdateManifestWithReason: APPIMAGE unset -> prefers linux-x64-deb
    const parsedDeb = parseUpdateManifestWithReason(dualLinuxManifest, {
      platform: 'linux',
      arch: 'x64',
      env: {},
    }).manifest;
    assert.equal(parsedDeb?.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb');
    assert.equal(parsedDeb?.buildSha, 'deb22222');

    // parseUpdateManifestWithReason: blank APPIMAGE -> still prefers linux-x64-deb
    const parsedBlankAppImage = parseUpdateManifestWithReason(dualLinuxManifest, {
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: '   ' },
    }).manifest;
    assert.equal(
      parsedBlankAppImage?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb',
    );

    // parseUpdateManifestWithReason: APPIMAGE set -> prefers linux-x64-appimage
    const parsedAppImage = parseUpdateManifestWithReason(dualLinuxManifest, {
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: '/path/to/Leaf.AppImage' },
    }).manifest;
    assert.equal(
      parsedAppImage?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage',
    );
    assert.equal(parsedAppImage?.buildSha, 'aa111111');

    // Fallback when preferred Linux package is absent from latest.json
    const appImageOnlyManifest = {
      version: '0.1.2',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage',
        },
      },
    };
    assert.equal(
      parseUpdateManifestWithReason(appImageOnlyManifest, { platform: 'linux', arch: 'x64', env: {} }).manifest?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage',
    );

    const debOnlyManifest = {
      version: '0.1.2',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'linux-x64-deb': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb',
        },
      },
    };
    assert.equal(
      parseUpdateManifestWithReason(debOnlyManifest, {
        platform: 'linux',
        arch: 'x64',
        env: { APPIMAGE: '/path/to/Leaf.AppImage' },
      }).manifest?.downloadUrl,
      'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb',
    );

    // checkDesktopUpdate: shares store, verifies both .deb and .AppImage paths + cache key separation
    const fakeStore = {} as never;
    const mkCtx = (extraEnv: Record<string, string>) =>
      ({
        store: fakeStore,
        config: { buildId: '0.1.1+11111111' },
        env: { LEAF_APP_VERSION: '0.1.1', ...extraEnv },
        fetchImpl: async () => Response.json(dualLinuxManifest),
      }) as never;

    const debRes = await checkDesktopUpdate(mkCtx({}), {
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(debRes.status, 'update_available');
    assert.equal(debRes.updateAvailable, true);
    assert.equal(debRes.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.deb');
    assert.equal(debRes.latestBuildSha, 'deb22222');

    const appImageRes = await checkDesktopUpdate(mkCtx({ APPIMAGE: '/path/to/Leaf.AppImage' }), {
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(appImageRes.status, 'update_available');
    assert.equal(appImageRes.updateAvailable, true);
    assert.equal(appImageRes.downloadUrl, 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage');
    assert.equal(appImageRes.latestBuildSha, 'aa111111');
  });
});
