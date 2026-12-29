import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  MANAGED_RUNTIME_HOST_LABEL,
  detectClientLocality,
  extractAssistantRowTokens,
  inferRootRuntimeFromModel,
  isManagedRuntimeForbiddenSettingKey,
  isManagedRuntimeMode,
  readManagedQuotaStatus,
  utc8DayStartMs,
  type ManagedQuotaStatus,
} from '../src/index.ts';
import { redactManagedLiveEvent } from '../src/routes/sync-and-sse.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { createTmpDirTracker, writeJson } from './helpers/tmp.ts';

const stacks: GatewayStackHandle[] = [];
const { makeTmpDir, cleanup: cleanupTmpDirs } = createTmpDirTracker('leaf-gw-managed-');

afterEach(async () => {
  while (stacks.length > 0) {
    await stacks.pop()!.cleanup().catch(() => undefined);
  }
  cleanupTmpDirs();
});

function patchJson<T = Record<string, unknown>>(url: string, body: unknown) {
  return fetchJson<T>(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function putJson<T = Record<string, unknown>>(url: string, body: unknown) {
  return fetchJson<T>(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeFakeReq(opts: {
  host?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
  encrypted?: boolean;
}): IncomingMessage {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.host) headers.host = opts.host;
  return {
    headers,
    socket: {
      remoteAddress: opts.remoteAddress ?? '127.0.0.1',
      ...(opts.encrypted ? { encrypted: true } : {}),
    },
  } as unknown as IncomingMessage;
}

function insertMessageMeta(
  db: ReturnType<typeof openKernelDb>,
  row: { id: string; actorId?: string; role: string; kind?: string; tokenCount?: number; createdAt: number; meta: unknown },
): void {
  db.raw
    .prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, NULL, ?, ?, '', ?, 0, ?, ?)`,
    )
    .run(
    row.id,
    row.actorId ?? 'agent1',
    row.role,
    row.kind ?? row.role,
    row.tokenCount ?? 0,
    row.createdAt,
    typeof row.meta === 'string' ? row.meta : JSON.stringify(row.meta),
  );
}

describe('Managed runtime helpers & quota telemetry', () => {
  it('parses managed runtime flag, infers CLI rootRuntime from model prefix, and classifies forbidden keys', () => {
    assert.equal(isManagedRuntimeMode({ LEAF_MANAGED_RUNTIME: '1' }), true);
    assert.equal(isManagedRuntimeMode({ LEAF_MANAGED_RUNTIME: 'true' }), true);
    assert.equal(isManagedRuntimeMode({ LEAF_MANAGED_RUNTIME: ' TRUE ' }), true);
    assert.equal(isManagedRuntimeMode({ LEAF_MANAGED_RUNTIME: '0' }), false);
    assert.equal(isManagedRuntimeMode({ LEAF_MANAGED_RUNTIME: 'false' }), false);
    assert.equal(isManagedRuntimeMode({}), false);

    assert.equal(inferRootRuntimeFromModel('agy-cli/gemini-4-neon'), 'agy-cli');
    assert.equal(inferRootRuntimeFromModel('codex-cli/gpt-5'), 'codex-cli');
    assert.equal(inferRootRuntimeFromModel('claude-cli/claude-sonnet-4-5'), 'claude-cli');
    assert.equal(inferRootRuntimeFromModel('gpt-5'), null);
    assert.equal(inferRootRuntimeFromModel('mock/test'), null);
    assert.equal(inferRootRuntimeFromModel(null), null);

    assert.equal(isManagedRuntimeForbiddenSettingKey('workspaceDir'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('rootRuntime'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('runtime.root'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('runtimeMode::agent1'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('cliBinaryPath'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('providerKind'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('providerApiKey'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('desktop.imports'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('theme'), false);
    assert.equal(isManagedRuntimeForbiddenSettingKey('uiPrefs'), false);
    assert.equal(isManagedRuntimeForbiddenSettingKey('defaultModel'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('model.root'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('worker'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('clearDefaultModel'), true);
    assert.equal(isManagedRuntimeForbiddenSettingKey('reasoningEffort'), false);

    const liveEvent = redactManagedLiveEvent({
      actorId: 'agent1', kind: 'status', ts: 1,
      meta: { workDir: '/host/work', workspaceTotals: 3 },
    });
    assert.equal(liveEvent.meta?.workDir, null);
    assert.equal(liveEvent.meta?.workspaceTotals, 3);
  });

  it('extracts assistant turn tokens accurately without double-counting thinkingTokens or codex cached input', () => {
    // Explicit totalTokens takes precedence
    assert.equal(
      extractAssistantRowTokens(100, { usage: { totalTokens: 5432, inputTokens: 1000, outputTokens: 200 } }),
      5432,
    );

    // Additive provider with thinkingTokens already included in outputTokens (must NOT double-add thinkingTokens)
    assert.equal(
      extractAssistantRowTokens(0, {
        engine: 'agy-cli',
        usage: {
          inputTokens: 1000,
          cacheReadTokens: 250,
          cacheWriteTokens: 50,
          outputTokens: 463,
          thinkingTokens: 461,
        },
      }),
      1763,
    );

    // Codex: inputTokens already includes cache tokens
    assert.equal(
      extractAssistantRowTokens(0, {
        engine: 'codex-cli',
        usage: {
          inputTokens: 1000,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          outputTokens: 200,
        },
      }),
      1200,
    );

    // Explicit inputTokensIncludesCache flag with cache sum exceeding inputTokens
    assert.equal(
      extractAssistantRowTokens(0, {
        usage: {
          inputTokens: 400,
          cacheReadTokens: 500,
          cacheWriteTokens: 100,
          outputTokens: 150,
          inputTokensIncludesCache: true,
        },
      }),
      750,
    );

    // Fallback to row.token_count when meta has no usage fields or invalid JSON
    assert.equal(extractAssistantRowTokens(321, '{}'), 321);
    assert.equal(extractAssistantRowTokens(654, 'not-json'), 654);
  });

  it('computes daily (UTC+8 midnight) and rolling 1h assistant token sums from SQLite readOnly', () => {
    const tmp = makeTmpDir('leaf-quota-db-');
    const dbPath = path.join(tmp, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      // 2026-12-28T16:30:00.000Z === 2026-12-29 00:30:00+08:00 (Asia/Shanghai)
      const nowMs = Date.parse('2026-12-28T16:30:00.000Z');
      assert.equal(utc8DayStartMs(nowMs), Date.parse('2026-12-28T16:00:00.000Z'));

      // 40 minutes ago: 2026-12-28T15:50:00.000Z (previous UTC+8 day, STILL inside rolling 1h window!)
      insertMessageMeta(db, {
        id: 'm-prev-day-in-hour',
        role: 'assistant',
        createdAt: Date.parse('2026-12-28T15:50:00.000Z'),
        meta: { usage: { inputTokens: 1000, cacheReadTokens: 200, outputTokens: 300, thinkingTokens: 290 } },
      });

      // 20 minutes ago: 2026-12-28T16:10:00.000Z (current UTC+8 day AND rolling 1h window)
      insertMessageMeta(db, {
        id: 'm-today-in-hour',
        role: 'assistant',
        createdAt: Date.parse('2026-12-28T16:10:00.000Z'),
        meta: { engine: 'codex-cli', usage: { inputTokens: 2000, cacheReadTokens: 1500, outputTokens: 400 } },
      });

      // User row inside current window must be ignored
      insertMessageMeta(db, {
        id: 'm-user-ignored',
        role: 'user',
        tokenCount: 99999,
        createdAt: Date.parse('2026-12-28T16:20:00.000Z'),
        meta: { usage: { totalTokens: 99999 } },
      });

      // Older row (3 hours ago, previous UTC+8 day) must be ignored in both windows
      insertMessageMeta(db, {
        id: 'm-old-ignored',
        role: 'assistant',
        tokenCount: 50000,
        createdAt: Date.parse('2026-12-28T13:00:00.000Z'),
        meta: { usage: { totalTokens: 50000 } },
      });

      // Unconfigured limits -> null
      assert.equal(readManagedQuotaStatus(dbPath, {}, nowMs), null);

      // Missing DB file -> null
      assert.equal(
        readManagedQuotaStatus(path.join(tmp, 'missing.db'), { LEAF_MANAGED_DAILY_TOKENS: '100000' }, nowMs),
        null,
      );

      // Crossing midnight: hourly includes prev-day-in-hour (1500) + today-in-hour (2400) = 3900; daily includes only today-in-hour (2400)
      const atMidnight = readManagedQuotaStatus(
        dbPath,
        { LEAF_MANAGED_DAILY_TOKENS: '350000000', LEAF_MANAGED_HOURLY_TOKENS: '175000000' },
        nowMs,
      );
      assert.deepEqual(atMidnight, {
        dailyLimitTokens: 350_000_000,
        hourlyLimitTokens: 175_000_000,
        dailyUsedTokens: 2400,
        hourlyUsedTokens: 3900,
        dayResetTz: 'Asia/Shanghai',
      });

      // Later in the same UTC+8 day (2026-12-28T20:00:00.000Z = 2026-12-29 04:00:00+08:00):
      // m-today-in-hour is still in daily, no longer in rolling 1h; add a fresh row inside rolling 1h
      const laterMs = Date.parse('2026-12-28T20:00:00.000Z');
      insertMessageMeta(db, {
        id: 'm-later-fallback',
        role: 'assistant',
        tokenCount: 777,
        createdAt: Date.parse('2026-12-28T19:45:00.000Z'),
        meta: {},
      });
      const laterStatus = readManagedQuotaStatus(dbPath, { LEAF_MANAGED_DAILY_TOKENS: '1000000' }, laterMs);
      assert.deepEqual(laterStatus, {
        dailyLimitTokens: 1_000_000,
        hourlyLimitTokens: null,
        dailyUsedTokens: 2400 + 777,
        hourlyUsedTokens: 777,
        dayResetTz: 'Asia/Shanghai',
      });
    } finally {
      db.close();
    }
  });

  it('detectClientLocality classifies reverse-proxied loopback requests as remote', () => {
    const localCfg = { config: { trustProxy: false } } as Parameters<typeof detectClientLocality>[1];
    const proxyCfg = { config: { trustProxy: true } } as Parameters<typeof detectClientLocality>[1];

    // Direct local loopback without proxy headers stays local
    assert.deepEqual(
      detectClientLocality(makeFakeReq({ host: '127.0.0.1:13140', remoteAddress: '127.0.0.1' }), localCfg),
      { clientLocality: 'local', publicOrigin: null },
    );

    // Reverse proxy headers classify loopback requests as remote even when Host/peer is 127.0.0.1
    for (const headers of [
      { 'x-forwarded-for': '203.0.113.10' },
      { 'remote-user': 'member-01' },
      { 'x-forwarded-proto': 'https' },
      { 'x-forwarded-host': 'workspace.example.com' },
      { 'cf-connecting-ip': '198.51.100.22' },
    ]) {
      assert.equal(
        detectClientLocality(makeFakeReq({ host: '127.0.0.1:13140', remoteAddress: '127.0.0.1', headers }), localCfg)
          .clientLocality,
        'remote',
        `expected remote for headers ${JSON.stringify(headers)}`,
      );
    }

    // Trusted proxy with X-Forwarded-Host still preserves publicOrigin
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({
          host: '127.0.0.1:13140',
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'workspace.example.com' },
        }),
        proxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: 'https://workspace.example.com' },
    );
  });
});

describe('Gateway managed runtime HTTP route enforcement and redaction', () => {
  it('enforces redaction, quota telemetry, rootRuntime inference, and 403 guards under LEAF_MANAGED_RUNTIME=1', async () => {
    const tmp = makeTmpDir('leaf-managed-stack-');
    const seedAlpha = path.join(tmp, 'seeds', 'slot-alpha-secret-home');
    const seedBeta = path.join(tmp, 'seeds', 'slot-beta-secret-home');
    fs.mkdirSync(seedAlpha, { recursive: true });
    fs.mkdirSync(seedBeta, { recursive: true });

    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      version: 1,
      pools: {
        agy: {
          slots: [
            {
              id: 'shared-acct-alpha',
              enabled: true,
              seedHomeDir: seedAlpha,
              upstreamProxyUrl: 'http://127.0.0.1:18080',
            },
            {
              id: 'shared-acct-beta',
              enabled: true,
              seedHomeDir: seedBeta,
            },
          ],
        },
      },
    });

    const nowMs = Date.now();
    const stack = await startGatewayStack({
      prefix: 'leaf-managed-gw-',
      createWorkDir: true,
      seed(db, paths) {
        // Seed root actor with server work_dir and an assistant message for quota telemetry
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Master', 'idle', 'agy-cli/gemini-4-neon', ?, 0, 0, ?)`,
          )
          .run(paths.workDir, nowMs - 5_000);
        insertMessageMeta(db, {
          id: 'm-managed-1',
          role: 'assistant',
          createdAt: nowMs - 60_000,
          meta: {
            engine: 'agy-cli',
            usage: { inputTokens: 10_000, cacheReadTokens: 2_000, outputTokens: 500, thinkingTokens: 480 },
          },
        });
        // settings.json intentionally omits rootRuntime while specifying defaultModel with CLI prefix
        writeJson(paths.settingsPath, {
          defaultModel: 'agy-cli/gemini-4-neon',
          workspaceDir: paths.workDir,
        });
      },
      gatewayOptions: () => ({
        env: {
          ...process.env,
          LEAF_MANAGED_RUNTIME: '1',
          LEAF_MANAGED_DAILY_TOKENS: '350000000',
          LEAF_MANAGED_HOURLY_TOKENS: '175000000',
          LEAF_SLOT_POOLS_FILE: poolsFile,
          OPENAI_API_KEY: 'sk-should-not-leak-in-managed-mode',
        },
        scanLocalOnboardingTools: async () => ({
          ok: true as const,
          platform: 'linux' as const,
          scannedAt: new Date(nowMs).toISOString(),
          scanLatencyMs: 5,
          codingClis: [
            {
              id: 'cli-antigravity' as const,
              name: 'Antigravity CLI',
              binaryPath: '/opt/fake-host-bin/agy',
              version: '1.0.0',
              readiness: 'ready' as const,
              credential: { kind: 'oauth_session' as const, locator: '/home/secret/.gemini', uploaded: false as const },
              ideInstallPath: '/Applications/Antigravity.app',
            },
          ],
          localModels: [
            {
              id: 'rt-ollama' as const,
              runtime: 'ollama' as const,
              endpoint: 'http://127.0.0.1:11434',
              reachable: true,
              models: ['llama3'],
            },
          ],
        }),
      }),
    });
    stacks.push(stack);

    const base = stack.baseUrl;
    stack.db.appendSyncAction('actor', 'agent1', 'upsert', { workDir: stack.workDir }, Date.now());
    stack.db.appendSyncAction('issue', 'managed-meta', 'upsert', { workspaceTotals: 7, workspaceId: 'keep-me' }, Date.now() + 1);

    // 1. GET /api/settings
    const settingsRes = await fetch(`${base}/api/settings`);
    assert.equal(settingsRes.status, 200);
    const settingsText = await settingsRes.text();
    const settingsBody = JSON.parse(settingsText) as {
      managedRuntime?: boolean;
      managedQuota?: ManagedQuotaStatus;
      settings: Record<string, unknown>;
      fields: Array<{ key: string; value: unknown }>;
      credentials: unknown[];
    };
    assert.equal(settingsBody.managedRuntime, true);
    assert.deepEqual(settingsBody.managedQuota, {
      dailyLimitTokens: 350_000_000,
      hourlyLimitTokens: 175_000_000,
      dailyUsedTokens: 12_500,
      hourlyUsedTokens: 12_500,
      dayResetTz: 'Asia/Shanghai',
    });
    assert.equal(settingsBody.settings.rootRuntime, 'agy-cli');
    assert.equal(settingsBody.fields.find((f) => f.key === 'rootRuntime')?.value, 'agy-cli');
    assert.equal(settingsBody.settings.workspaceDir, undefined);
    assert.deepEqual(settingsBody.credentials, []);
    assert.equal(settingsText.includes(stack.workDir), false, 'GET /api/settings must not leak server workspaceDir');

    // 2. GET /api/bootstrap
    const bootRes = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const bootText = await bootRes.text();
    const bootBody = JSON.parse(bootText) as {
      managedRuntime?: boolean;
      managedQuota?: ManagedQuotaStatus;
      onboardingDone: boolean;
      actors: Array<{ id: string; workDir: string | null }>;
    };
    assert.equal(bootBody.managedRuntime, true);
    assert.equal(bootBody.onboardingDone, true);
    assert.equal(bootBody.managedQuota?.dailyUsedTokens, 12_500);
    assert.equal(bootBody.managedQuota?.hourlyUsedTokens, 12_500);
    assert.equal(bootBody.actors.every((a) => a.workDir === null), true);
    assert.equal(bootText.includes(stack.workDir), false, 'GET /api/bootstrap must not leak server workDir');

    // Agent and incremental-sync projections apply the same host path policy.
    for (const endpoint of ['/api/agents', '/api/agents/agent1', '/api/sync']) {
      const projectionRes = await fetch(`${base}${endpoint}`);
      assert.equal(projectionRes.status, 200, endpoint);
      const projectionText = await projectionRes.text();
      assert.equal(projectionText.includes(stack.workDir), false, `${endpoint} must not leak server workDir`);
    }
    const syncBody = (await (await fetch(`${base}/api/sync?since=0`)).json()) as {
      actions?: Array<{ entityType?: string; payload?: Record<string, unknown> }>;
    };
    const actorAction = syncBody.actions?.find((action) => action.entityType === 'actor');
    const issueAction = syncBody.actions?.find((action) => action.entityType === 'issue' && action.payload?.workspaceId === 'keep-me');
    assert.equal(actorAction?.payload?.workDir, null);
    assert.equal(issueAction?.payload?.workspaceTotals, 7);
    assert.equal(issueAction?.payload?.workspaceId, 'keep-me');

    const streamAbort = new AbortController();
    const streamRes = await fetch(`${base}/api/sync/stream?since=0`, { signal: streamAbort.signal });
    assert.equal(streamRes.status, 200);
    const streamReader = streamRes.body!.getReader();
    const streamDecoder = new TextDecoder();
    let streamText = '';
    for (let i = 0; i < 8 && !streamText.includes('event: sync'); i += 1) {
      const chunk = await streamReader.read();
      if (chunk.done) break;
      streamText += streamDecoder.decode(chunk.value, { stream: true });
    }
    await streamReader.cancel();
    streamAbort.abort();
    assert.match(streamText, /event: sync/);
    assert.equal(streamText.includes(stack.workDir), false, 'GET /api/sync/stream must not leak server workDir');

    for (const path of ['/api/nodes', '/api/diagnostics/export']) {
      const { status, body } = await fetchJson<Record<string, unknown>>(base + path);
      assert.equal(status, 403, path);
      assert.equal(body.code, 'MANAGED_RUNTIME_FORBIDDEN');
      assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'ok']);
      assert.doesNotMatch(JSON.stringify(body), /bindHost|lanAddresses|\bport\b|\[CLI\]|\[Runtime\]/);
    }

    const lanConfigRes = await postJson<{ code?: string }>(`${base}/api/nodes/lan-config`, { enabled: false });
    assert.equal(lanConfigRes.status, 403);
    assert.equal(lanConfigRes.body.code, 'FORBIDDEN');

    // 3. Settings mutations: dangerous keys -> 403 FORBIDDEN, safe preferences -> 200
    for (const [label, res] of [
      ['workspaceDir', await patchJson(`${base}/api/settings`, { workspaceDir: tmp })],
      ['rootRuntime', await patchJson(`${base}/api/settings`, { rootRuntime: 'codex-cli' })],
      ['cliBinaryPath', await postJson(`${base}/api/settings`, { key: 'cliBinaryPath', value: '/usr/bin/fake' })],
      ['providerApiKey', await postJson(`${base}/api/settings`, { key: 'providerApiKey', value: 'sk-1234567890abcdef' })],
      ['providerBaseUrl', await patchJson(`${base}/api/settings`, { providerBaseUrl: 'https://api.example.com' })],
      ['daily budget', await putJson(`${base}/api/settings`, { settings: { dailyBudgetCents: 100 } })],
      ['clear monthly budget', await patchJson(`${base}/api/settings`, { monthlyBudgetCents: null })],
      ['scoped daily budget', await postJson(`${base}/api/settings`, { key: 'dailyBudgetCents', scope: 'root', value: null })],
      ['scoped monthly budget', await putJson(`${base}/api/settings`, { settings: { 'monthlyBudgetCents::root': 500 } })],
      ['replace=true', await putJson(`${base}/api/settings`, { replace: true, theme: 'dark' })],
    ] as const) {
      assert.equal(res.status, 403, `expected 403 for ${label}`);
      assert.equal((res.body as { code?: string }).code, 'FORBIDDEN', `expected FORBIDDEN code for ${label}`);
    }

    const themeRes = await patchJson<{ ok: boolean; settings: Record<string, unknown> }>(`${base}/api/settings`, {
      theme: 'dark',
    });
    assert.equal(themeRes.status, 200);
    assert.equal(themeRes.body.settings.theme, 'dark');

    const modelRes = await patchJson<{ code?: string }>(`${base}/api/settings`, {
      defaultModel: 'agy-cli/gemini-4-carbon',
    });
    assert.equal(modelRes.status, 403);
    assert.equal(modelRes.body.code, 'FORBIDDEN');

    const autopilotRes = await postJson<{ ok: boolean; mode: string }>(`${base}/api/autopilot`, { action: '2h' });
    assert.equal(autopilotRes.status, 200);
    assert.equal(autopilotRes.body.mode, 'timed');

    // 4. /api/runtime-pools: redacted GET + 403 on all mutations
    const poolsRes = await fetch(`${base}/api/runtime-pools`, {
      headers: { 'x-forwarded-for': '203.0.113.5' },
    });
    assert.equal(poolsRes.status, 200);
    const poolsText = await poolsRes.text();
    const poolsBody = JSON.parse(poolsText) as {
      managedRuntime?: boolean;
      clientLocality: string;
      reauthSupported?: boolean;
      clearAuthSupported?: boolean;
      slots: unknown[];
      pools: Array<{
        cli: string;
        totalSlots: number;
        healthySlots: number;
        reauthSupported?: boolean;
        clearAuthSupported?: boolean;
        slots: unknown[];
      }>;
    };
    assert.equal(poolsBody.managedRuntime, true);
    assert.equal(poolsBody.clientLocality, 'remote');
    assert.equal(poolsBody.reauthSupported, false);
    assert.equal(poolsBody.clearAuthSupported, false);
    assert.deepEqual(poolsBody.slots, []);
    assert.equal(poolsBody.pools.length, 1);
    assert.equal(poolsBody.pools[0]!.cli, 'agy');
    assert.equal(poolsBody.pools[0]!.totalSlots, 2);
    assert.equal(poolsBody.pools[0]!.reauthSupported, false);
    assert.equal(poolsBody.pools[0]!.clearAuthSupported, false);
    assert.deepEqual(poolsBody.pools[0]!.slots, []);
    for (const leaked of ['shared-acct-alpha', 'shared-acct-beta', seedAlpha, seedBeta, '18080']) {
      assert.equal(poolsText.includes(leaked), false, `GET /api/runtime-pools must not leak "${leaked}"`);
    }

    for (const poolPath of [
      '/api/runtime-pools/local/shared-acct-alpha/reauth',
      '/api/runtime-pools/local/shared-acct-alpha/clear-auth',
      '/api/runtime-pools/local/shared-acct-alpha/quarantine',
      '/api/runtime-pools/local/shared-acct-alpha/unquarantine',
      '/api/runtime-pools/reauth/job-123/cancel',
    ]) {
      const mutRes = await postJson<{ code?: string; message?: string }>(`${base}${poolPath}`, {});
      assert.equal(mutRes.status, 403, `expected 403 for POST ${poolPath}`);
      assert.equal(mutRes.body.code, 'FORBIDDEN');
      assert.equal(mutRes.body.message, '托管在线工作台不支持修改共享账号池');
    }

    // 5. /api/onboarding/* & provider-keys
    const statusRes = await fetch(`${base}/api/onboarding/status`);
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    const statusBody = JSON.parse(statusText) as {
      managedRuntime?: boolean;
      configured: boolean;
      onboardingCompleted: boolean;
      configuredRuntimeCount: number;
      rootRuntime: string;
      workspaceDir: string | null;
      suggestedWorkspaceDir: string | null;
      defaultWorkspaceDir: string | null;
      workspaceQuickPaths: unknown[];
      providers: unknown[];
    };
    assert.equal(statusBody.managedRuntime, true);
    assert.equal(statusBody.configured, true);
    assert.equal(statusBody.onboardingCompleted, true);
    assert.ok(statusBody.configuredRuntimeCount >= 1);
    assert.equal(statusBody.rootRuntime, 'agy-cli');
    assert.equal(statusBody.workspaceDir, null);
    assert.equal(statusBody.suggestedWorkspaceDir, null);
    assert.equal(statusBody.defaultWorkspaceDir, null);
    assert.deepEqual(statusBody.workspaceQuickPaths, []);
    assert.deepEqual(statusBody.providers, []);
    assert.equal(statusText.includes(stack.workDir), false, 'GET /api/onboarding/status must not leak workspaceDir');

    const localToolsRes = await fetch(`${base}/api/onboarding/local-tools?quick=1`);
    assert.equal(localToolsRes.status, 200);
    const localToolsText = await localToolsRes.text();
    const localToolsBody = JSON.parse(localToolsText) as {
      managedRuntime?: boolean;
      codingClis: Array<Record<string, unknown>>;
      localModels: unknown[];
    };
    assert.equal(localToolsBody.managedRuntime, true);
    assert.equal(localToolsBody.codingClis.length, 1);
    assert.equal('binaryPath' in localToolsBody.codingClis[0]!, false);
    assert.equal('ideInstallPath' in localToolsBody.codingClis[0]!, false);
    assert.equal(localToolsBody.codingClis[0]!.credential, null);
    assert.deepEqual(localToolsBody.localModels, []);
    assert.equal(localToolsText.includes('/opt/fake-host-bin/agy'), false);
    assert.equal(localToolsText.includes('/home/secret/.gemini'), false);

    assert.equal((await fetch(`${base}/api/onboarding/discovery`)).status, 403);
    assert.equal((await postJson(`${base}/api/onboarding/discovery`, { selected: [] })).status, 403);
    assert.equal(
      (await postJson(`${base}/api/onboarding/cli-action`, { cliId: 'cli-antigravity', action: 'login' })).status,
      403,
    );
    assert.equal((await fetch(`${base}/api/onboarding/cli-action/job-123`)).status, 403);
    assert.equal((await postJson(`${base}/api/onboarding/cli-action/job-123/cancel`, {})).status, 403);
    assert.equal(
      (await postJson(`${base}/api/onboarding/verify-provider`, { provider: 'openai', apiKey: 'sk-test' })).status,
      403,
    );
    assert.equal(
      (await postJson(`${base}/api/settings/provider-keys`, { provider: 'openai', apiKey: 'sk-test' })).status,
      403,
    );
    assert.equal((await fetch(`${base}/api/settings/provider-keys/openai`, { method: 'DELETE' })).status, 403);

    // 6. GET /api/resources: hostname redacted & work_dir cleared while worker telemetry works
    const resRes = await fetch(`${base}/api/resources`);
    assert.equal(resRes.status, 200);
    const resText = await resRes.text();
    const resBody = JSON.parse(resText) as {
      managedRuntime?: boolean;
      machines: Array<{ id: string; host: string; actors: { total: number } }>;
      actors: { items: Array<{ id: string; work_dir: string | null }> };
      blocks: {
        host: { hostname: string };
        projects: { activeWorkers: { value: number | null; status: string } };
      };
    };
    assert.equal(resBody.managedRuntime, true);
    assert.equal(resBody.blocks.host.hostname, MANAGED_RUNTIME_HOST_LABEL);
    assert.equal(resBody.machines[0]!.host, MANAGED_RUNTIME_HOST_LABEL);
    assert.equal(resBody.machines[0]!.id, 'managed');
    assert.ok(resBody.machines[0]!.actors.total >= 1);
    assert.equal(resBody.blocks.projects.activeWorkers.status, 'ok');
    assert.equal(resBody.actors.items.every((item) => item.work_dir === null), true);
    assert.equal(resText.includes(stack.workDir), false, 'GET /api/resources must not leak server work_dir');
    const hostName = os.hostname();
    if (hostName && hostName !== MANAGED_RUNTIME_HOST_LABEL) {
      assert.equal(resBody.blocks.host.hostname === hostName, false);
      assert.equal(resBody.machines[0]!.host === hostName, false);
    }
  });

  it('keeps default self-hosted behavior unchanged when LEAF_MANAGED_RUNTIME is unset while still inferring CLI rootRuntime', async () => {
    const tmp = makeTmpDir('leaf-unmanaged-stack-');
    const seedAlpha = path.join(tmp, 'seeds', 'slot-alpha');
    fs.mkdirSync(seedAlpha, { recursive: true });
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      version: 1,
      pools: {
        agy: {
          slots: [{ id: 'local-slot-1', enabled: true, seedHomeDir: seedAlpha }],
        },
      },
    });

    const cleanEnv = { ...process.env };
    delete cleanEnv.LEAF_MANAGED_RUNTIME;
    delete cleanEnv.LEAF_MANAGED_DAILY_TOKENS;
    delete cleanEnv.LEAF_MANAGED_HOURLY_TOKENS;
    cleanEnv.LEAF_SLOT_POOLS_FILE = poolsFile;

    const stack = await startGatewayStack({
      prefix: 'leaf-unmanaged-gw-',
      createWorkDir: true,
      seed(_db, paths) {
        writeJson(paths.settingsPath, {
          defaultModel: 'agy-cli/gemini-4-neon',
          workspaceDir: paths.workDir,
        });
      },
      gatewayOptions: () => ({
        env: cleanEnv,
      }),
    });
    stacks.push(stack);

    const base = stack.baseUrl;

    const settingsBody = (await (await fetch(`${base}/api/settings`)).json()) as {
      managedRuntime?: boolean;
      managedQuota?: unknown;
      settings: Record<string, unknown>;
    };
    assert.equal(settingsBody.managedRuntime, undefined);
    assert.equal(settingsBody.managedQuota, undefined);
    assert.equal(settingsBody.settings.rootRuntime, 'agy-cli');
    assert.equal(settingsBody.settings.workspaceDir, stack.workDir);

    const bootBody = (await (await fetch(`${base}/api/bootstrap`)).json()) as {
      managedRuntime?: boolean;
      managedQuota?: unknown;
    };
    assert.equal(bootBody.managedRuntime, undefined);
    assert.equal(bootBody.managedQuota, undefined);

    const poolsBody = (await (await fetch(`${base}/api/runtime-pools`)).json()) as {
      managedRuntime?: boolean;
      slots: Array<{ slotId: string; reauthSupported: boolean }>;
    };
    assert.equal(poolsBody.managedRuntime, undefined);
    assert.equal(poolsBody.slots.some((s) => s.slotId === 'local-slot-1'), true);

    const resourcesBody = (await (await fetch(`${base}/api/resources`)).json()) as {
      managedRuntime?: boolean;
      blocks: { host: { hostname: string } };
    };
    assert.equal(resourcesBody.managedRuntime, undefined);
    assert.equal(resourcesBody.blocks.host.hostname, os.hostname());
  });
});
