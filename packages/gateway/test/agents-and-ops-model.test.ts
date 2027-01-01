import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCasGcAsync, type KernelDb } from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import {
  flushLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
  resolveLiveTelemetrySidecarDir,
} from '../../store/src/index.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

function seedNullModelActors(db: KernelDb): void {
  const now = Date.now();
  const insert = db.raw.prepare(
    `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
  );
  insert.run('agent1', 'root', 'Master', null, null, 'idle', now);
  insert.run('worker-1', 'worker', 'Worker 1', 'agent1', null, 'idle', now);
}

describe('Agent settings, controls and telemetry', () => {
  it('PUT /api/settings unifies policy.defaultModel, settings.json, and actors.model', async () => {
    let policyPath = '';
    let settingsPath = '';
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-i4980-model-truth-',
      seed: (db, paths) => {
        seedNullModelActors(db);
        settingsPath = paths.settingsPath;
      },
      gatewayOptions: (paths) => {
        policyPath = path.join(paths.dir, 'policy.json');
        fs.writeFileSync(
          policyPath,
          JSON.stringify({ schemaVersion: 1, defaultModel: 'gemini-2.5-pro' }),
          'utf8',
        );
        return {
          policyStore: new PolicyStore({ policyFilePath: policyPath, env: {} }),
          env: {},
        };
      },
    });

    try {
      // 1. PUT /api/settings clears stale policy.defaultModel and updates settings + root actor
      const putRes = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rootRuntime: 'agy-cli',
          'model.root': 'gemini-4-neon',
          'desktop.imports': { codingCliIds: ['cli-antigravity'], primaryCodingCliId: 'cli-antigravity' },
        }),
      });
      assert.equal(putRes.status, 200);
      const policyAfterPut = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as { defaultModel?: string };
      assert.equal(policyAfterPut.defaultModel, undefined, 'PUT /api/settings must clear stale policy.defaultModel');
      const settingsAfterPut = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfterPut['model.root'], 'gemini-4-neon');
      const actorAfterPut = await fetchJson<{ agent: { model: string | null } }>(`${stack.baseUrl}/api/agents/agent1`);
      assert.equal(actorAfterPut.body.agent.model, 'agy-cli/gemini-4-neon');

      // 2. A settings save remains the supported model-switch path and clears
      // stale policy defaults while syncing the root actor.
      new PolicyStore({ policyFilePath: policyPath, env: {} }).update({ defaultModel: 'gemini-2.5-pro' }, { actorId: 'legacy' });
      const switchRes = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rootRuntime: 'agy-cli',
          'model.root': 'gemini-4-carbon-high',
          'desktop.imports': { codingCliIds: ['cli-antigravity'], primaryCodingCliId: 'cli-antigravity' },
        }),
      });
      assert.equal(switchRes.status, 200, switchRes.rawText);
      const settingsAfterSwitch = await fetchJson<{ settings: Record<string, unknown> }>(`${stack.baseUrl}/api/settings`);
      assert.equal(settingsAfterSwitch.body.settings.rootRuntime, 'agy-cli');
      assert.equal(settingsAfterSwitch.body.settings['model.root'], 'gemini-4-carbon-high');
      const actorAfterSwitch = await fetchJson<{ agent: { model: string | null } }>(`${stack.baseUrl}/api/agents/agent1`);
      assert.equal(actorAfterSwitch.body.agent.model, 'agy-cli/gemini-4-carbon-high');
      const persistedAfterSwitch = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(persistedAfterSwitch.rootRuntime, 'agy-cli');
      assert.equal(persistedAfterSwitch['model.root'], 'gemini-4-carbon-high');
      const policyAfterSwitch = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as { defaultModel?: string };
      assert.equal(policyAfterSwitch.defaultModel, undefined);
    } finally {
      await stack.cleanup();
    }
  });

  it('rejects a direct stop of the root by id, alias or name and keeps chat available', async (t) => {
    const { baseUrl, db, cleanup } = await startGatewayStack({ seed: seedNullModelActors });
    t.after(cleanup);
    for (const target of ['agent1', 'root', 'Master', '%20agent1%20']) {
      const stop = await postJson(`${baseUrl}/api/agents/${target}/stop`, { reason: 'stopped_from_managed_services_panel' });
      assert.equal(stop.status, 409, stop.rawText);
      assert.equal(stop.body.code, 'CONFLICT');
      assert.match(String(stop.body.error), /主对话不能直接停用，如需打断当前回复请点击停止生成/);
    }
    assert.equal(db.raw.prepare("SELECT status FROM actors WHERE id = 'agent1'").get()?.status, 'idle');
    const say = await postJson(`${baseUrl}/api/say`, { to: 'agent1', text: 'still available' });
    assert.equal(say.status, 200, say.rawText);
  });

  it('rounds distinguish a held worker from an idle one after resume', async (t) => {
    const { baseUrl, db, cleanup } = await startGatewayStack({ seed: seedNullModelActors });
    t.after(cleanup);
    db.raw.prepare("UPDATE actors SET status = 'held', hold_reason = 'user' WHERE id = 'worker-1'").run();
    const rounds = () => fetchJson(`${baseUrl}/api/agents/worker-1/rounds`);
    assert.equal((await rounds()).body.status, 'held');
    assert.equal((await postJson(`${baseUrl}/api/actors/worker-1/resume`, {})).status, 200);
    assert.equal((await rounds()).body.status, 'idle');
  });

  it('POST /api/agents/:id/stop invalidates /api/resources 4s cache so immediate refresh never resurrects stopped workers', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-i5166-resources-stop-cache-',
      seed: (db) => {
        const now = Date.now();
        const ins = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
        );
        ins.run('agent1', 'root', 'Master', null, null, null, 'idle', now);
        ins.run('worker-vite-1', 'worker', 'fix-vite-preview', 'agent1', null, 'I5166', 'running', now);
        ins.run('worker-issue-2', 'worker', 'storybook-check', 'agent1', null, 'I5166', 'running', now);
      },
      gatewayOptions: (paths) => ({
        policyStore: new PolicyStore({ policyFilePath: path.join(paths.dir, 'policy.json'), env: {} }),
        env: {},
      }),
    });

    type ResourcesRes = {
      cached: boolean;
      blocks: { projects: { items: Array<{ id: string; status: string }> } };
    };

    try {
      // Mark workers running after kernel startup recovery has completed
      stack.db.raw
        .prepare(`UPDATE actors SET status = 'running' WHERE id IN ('worker-vite-1', 'worker-issue-2')`)
        .run();

      // 1. Prime /api/resources cache and verify warm hit within 4s TTL
      const first = await fetchJson<ResourcesRes>(`${stack.baseUrl}/api/resources`);
      assert.equal(first.status, 200);
      assert.equal(first.body.cached, false);
      assert.ok(first.body.blocks.projects.items.some((w) => w.id === 'worker-vite-1' && w.status === 'running'));

      const warm = await fetchJson<ResourcesRes>(`${stack.baseUrl}/api/resources`);
      assert.equal(warm.status, 200);
      assert.equal(warm.body.cached, true);

      // 2. Stop single worker -> must clear resources cache immediately
      const stopOne = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/agents/worker-vite-1/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'owner_stop_worker' }),
      });
      assert.equal(stopOne.status, 200);
      assert.equal(stopOne.body.ok, true);

      // 3. Immediate refresh within 4s TTL returns uncached fresh state with worker-vite-1 gone
      const afterOne = await fetchJson<ResourcesRes>(`${stack.baseUrl}/api/resources`);
      assert.equal(afterOne.status, 200);
      assert.equal(afterOne.body.cached, false);
      assert.equal(
        afterOne.body.blocks.projects.items.some((w) => w.id === 'worker-vite-1'),
        false,
        'stopped worker must not reappear from stale 4s resources cache',
      );
      assert.ok(afterOne.body.blocks.projects.items.some((w) => w.id === 'worker-issue-2' && w.status === 'running'));

      // 4. Stop issue workersOnly path -> must also clear resources cache immediately
      const stopIssue = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/agents/agent1/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'owner_stop_worker', issueId: 'I5166', workersOnly: true }),
      });
      assert.equal(stopIssue.status, 200);
      assert.equal(stopIssue.body.ok, true);

      const afterIssue = await fetchJson<ResourcesRes>(`${stack.baseUrl}/api/resources`);
      assert.equal(afterIssue.status, 200);
      assert.equal(afterIssue.body.cached, false);
      assert.equal(afterIssue.body.blocks.projects.items.some((w) => w.id === 'worker-issue-2'), false);
    } finally {
      await stack.cleanup();
    }
  });

  it('unifies /api/agents and /api/agents/:id with recursive subtreeSpent (incl. api_spend.remainder), unknown/failed counts, liveness/context, live telemetry cache invalidation, and runCasGcAsync sidecar sweep', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-i5353-agents-telemetry-',
      seed: (db) => {
        const now = Date.now();
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, -1, ?, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, null, null, 'idle', 50, now);
        insActor.run('w-parent', 'worker', 'ParentWorker', 'agent1', null, 'I5353', 'idle', 120, now);
        insActor.run('w-child', 'worker', 'ChildWorker', 'w-parent', null, 'I5353', 'exited', 350, now);
        insActor.run('w-grandchild', 'worker', 'GrandchildWorker', 'w-child', null, 'I5353', 'exited', 30, now);

        const insSpend = db.raw.prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        insSpend.run('sp-p-1', 'w-parent', 0, 0, 250_000, now - 200, JSON.stringify({ billingMode: 'billed', pricingUnknown: true }));
        insSpend.run('sp-c-1', 'w-child', 400_000, 0, 400_000, now - 100, JSON.stringify({ billingMode: 'billed' }));

        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, ?, ?, 'assistant', 'assistant', 'resumable turn', 100, 0, ?, ?)`,
        );
        insMsg.run(
          'msg:p:1',
          'w-parent',
          'turn-p-0',
          now - 5_000,
          JSON.stringify({ contextTokens: 20_000, contextWindowTokens: 200_000, externalSessionId: 'sess-p-resumable' }),
        );
      },
      gatewayOptions: (paths) => ({
        policyStore: new PolicyStore({ policyFilePath: path.join(paths.dir, 'policy.json'), env: {} }),
        env: {},
      }),
    });

    type EnrichedAgent = {
      id: string;
      spent: number;
      subtreeSpent: number;
      unknown: number;
      subtreeUnknown: number;
      subtreeFailed: number;
      kids: number;
      ended: number;
      requests: number;
      sent: number;
      final: { name: string; at: number; kind: string; end: boolean };
      liveness?: {
        processState: string;
        activeTurnId: string | null;
        sessionId: string | null;
        sessionResumable: boolean;
      };
      context?: {
        used: number | null;
        cap: number;
        ctx: string;
        utilizationPct: number | null;
      };
    };

    try {
      const now = Date.now();
      // Mark w-parent running + active turn attempt and child failed turn attempt AFTER kernel startup recovery
      stack.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-parent'`).run();
      stack.db.raw
        .prepare(
          `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, updated_at)
           VALUES ('att-p-1', 'w-parent', 'turn-p-1', 1, 1, 3, 'running', ?, ?)`,
        )
        .run(now, now);
      stack.db.raw
        .prepare(
          `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, settled_at, updated_at)
           VALUES ('att-c-1', 'w-child', 'turn-c-1', 1, 1, 3, 'failed', ?, ?, ?),
                  ('att-gc-1', 'w-grandchild', 'turn-gc-1', 1, 1, 3, 'failed', ?, ?, ?)`,
        )
        .run(now - 500, now - 400, now - 400, now - 300, now - 200, now - 200);

      // Prime /api/agents cache BEFORE live telemetry is written
      const beforeLive = await fetchJson<{ agents: EnrichedAgent[] }>(`${stack.baseUrl}/api/agents`);
      assert.equal(beforeLive.status, 200);
      const beforeParent = beforeLive.body.agents.find((a) => a.id === 'w-parent')!;
      assert.equal(beforeParent.context?.used, 20_000);
      assert.equal(beforeParent.context?.cap, 157_232);

      // Record live in-flight context telemetry (88,500 tokens) and verify immediate visibility on BOTH endpoints
      recordLiveActorContextTelemetry({
        actorId: 'w-parent',
        dbPath: stack.dbPath,
        contextTokens: 88_500,
        contextWindowTokens: 200_000,
        compactBoundary: 'genesis',
        turnId: 'turn-p-1',
        nowMs: now,
        env: {},
      });
      await flushLiveActorContextTelemetry();

      const listRes = await fetchJson<{ agents: EnrichedAgent[] }>(`${stack.baseUrl}/api/agents`);
      assert.equal(listRes.status, 200);
      const listParent = listRes.body.agents.find((a) => a.id === 'w-parent')!;
      assert.ok(listParent, 'w-parent must be in /api/agents');

      const singleRes = await fetchJson<{ agent: EnrichedAgent }>(`${stack.baseUrl}/api/agents/w-parent`);
      assert.equal(singleRes.status, 200);
      const singleParent = singleRes.body.agent;

      for (const [label, agent] of [
        ['GET /api/agents', listParent],
        ['GET /api/agents/:id', singleParent],
      ] as const) {
        assert.equal(agent.spent, 1.2025, `${label} spent must include api_spend.remainder`);
        assert.equal(
          agent.subtreeSpent,
          5.0065,
          `${label} subtreeSpent must recursively sum parent (1.2025) + child (3.504) + grandchild (0.30)`,
        );
        assert.equal(agent.unknown, 1, `${label} unknown pricing count`);
        assert.equal(agent.subtreeUnknown, 1, `${label} subtreeUnknown count`);
        assert.equal(agent.subtreeFailed, 2, `${label} subtreeFailed count (1 failed attempt + 1 failed grandchild)`);
        assert.equal(agent.kids, 1, `${label} kids`);
        assert.equal(agent.ended, 1, `${label} ended`);
        assert.equal(agent.requests, 1, `${label} requests`);
        assert.equal(agent.liveness?.activeTurnId, 'turn-p-1', `${label} activeTurnId`);
        assert.equal(agent.liveness?.sessionId, 'sess-p-resumable', `${label} sessionId`);
        assert.equal(agent.liveness?.sessionResumable, true, `${label} sessionResumable`);
        assert.equal(agent.context?.used, 88_500, `${label} live in-flight context.used`);
        assert.equal(agent.context?.cap, 157_232, `${label} model-clamped T100 context.cap`);
        assert.equal(agent.context?.ctx, '88500/157232', `${label} context.ctx`);
      }

      // verify runCasGcAsync sweeps expired sidecars & stale.json.tmp.* files
      const oldTs = now - 48 * 60 * 60 * 1000;
      for (const staleId of ['w-expired-1', 'w-expired-2']) {
        recordLiveActorContextTelemetry({
          actorId: staleId,
          dbPath: stack.dbPath,
          contextTokens: 12_000,
          turnId: `t-${staleId}`,
          nowMs: oldTs,
          env: {},
        });
        markLiveActorContextTelemetrySettled({ actorId: staleId, dbPath: stack.dbPath, turnId: `t-${staleId}`, env: {} });
      }
      await flushLiveActorContextTelemetry();
      const sidecarDir = resolveLiveTelemetrySidecarDir(stack.dbPath)!;
      const tmpFile = path.join(sidecarDir, 'stale0000000000000000000.json.tmp.77777.abcdef01');
      fs.writeFileSync(tmpFile, '{partial', 'utf8');
      fs.utimesSync(tmpFile, new Date(oldTs), new Date(oldTs));

      await runCasGcAsync(stack.db, path.join(stack.dir, 'traces'), { now: now + 30 * 86_400_000 });
      assert.deepEqual(
        fs.readdirSync(sidecarDir),
        [],
        'runCasGcAsync (+30d) must sweep all expired live-context-telemetry sidecars and stale .json.tmp.* files',
      );
    } finally {
      resetLiveActorContextTelemetryMemoryForTests();
      await stack.cleanup();
    }
  });

  it('filters worker history by exact issue and session bindings before pagination and caching', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-worker-history-',
      seed: (db) => {
        seedNullModelActors(db);
        const add = db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, updated_at)
          VALUES (?, 'worker', ?, 'agent1', ?, ?, ?)`);
        add.run('other', 'Other', 'I20', 'running', 400);
        add.run('multi', 'Shared', 'I1,I2', 'running', 300);
        add.run('review', 'Review', 'I1', 'exited', 200);
        add.run('legacy', 'Legacy', null, 'idle', 100);
        db.raw.exec(`
          INSERT INTO actor_issue_sessions(actor_id, issue_id, role, created_at)
            VALUES ('review', 'I2', 'ephemeral', 1), ('multi', 'I2', 'lead', 1);
          INSERT INTO actor_issues VALUES ('legacy', 'I2', 1);
        `);
      },
    });
    try {
      const page = async (issue: string, suffix = '') => {
        const res = await fetchJson<{ agents: { id: string; issueId: string }[]; total: number; nextCursor: string }>(
          `${stack.baseUrl}/api/agents?kind=worker&issueId=${issue}&limit=2${suffix}`);
        assert.equal(res.status, 200);
        return res.body;
      };
      const first = await page('I2');
      assert.equal(first.total, 3);
      assert.deepEqual(first.agents.map(a => [a.id, a.issueId]), [['multi', 'I1,I2'], ['review', 'I1,I2']]);
      const last = await page('I2', '&cursor=' + encodeURIComponent(first.nextCursor));
      assert.deepEqual(last.agents.map(a => [a.id, a.issueId]), [['legacy', 'I2']]);
      assert.deepEqual((await page('I20')).agents.map(a => a.id), ['other']);
      assert.equal((await page('I_')).total, 0);
    } finally {
      await stack.cleanup();
    }
  });

  it('scopes /api/agents spend aggregation without expanding root historical descendants and keeps terminal status pages cached across live telemetry ticks', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-agents-root-scope-',
      seed: (db) => {
        const now = Date.now();
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, -1, ?, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, null, null, 'idle', 75, now);
        insActor.run('w-active', 'worker', 'ActiveWorker', 'agent1', null, null, 'running', 100, now - 10);
        const insSpend = db.raw.prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < 30; i += 1) {
          const wid = `w-hist-${i}`;
          insActor.run(wid, 'worker', `Hist ${i}`, 'agent1', null, null, 'exited', 200, now - 100_000 - i);
          insSpend.run(
            `sp-hist-${i}`,
            wid,
            0,
            0,
            250_000,
            now - 100_000 - i,
            JSON.stringify({ billingMode: 'billed', pricingUnknown: true }),
          );
        }
      },
      gatewayOptions: (paths) => ({
        policyStore: new PolicyStore({ policyFilePath: path.join(paths.dir, 'policy.json'), env: {} }),
        env: {},
      }),
    });

    try {
      const pageRes = await fetchJson<{
        agents: Array<{ id: string; spent: number; subtreeSpent: number; unknown: number; subtreeUnknown: number }>;
      }>(`${stack.baseUrl}/api/agents?limit=2`);
      assert.equal(pageRes.status, 200);
      const rootAgent = pageRes.body.agents.find((a) => a.id === 'agent1');
      assert.ok(rootAgent, 'root actor must be present on page 1');
      assert.equal(rootAgent.spent, 0.75);
      assert.equal(
        rootAgent.subtreeSpent,
        0.75,
        'root actor on /api/agents must not scan and sum all historical descendant workers',
      );
      assert.equal(rootAgent.subtreeUnknown, 0);

      // Prime cached terminal-only page and verify unrelated live telemetry tick preserves HTTP ETag (304)
      const firstExited = await fetch(`${stack.baseUrl}/api/agents?status=exited&limit=10`);
      assert.equal(firstExited.status, 200);
      const etag = firstExited.headers.get('etag');
      assert.ok(etag, 'terminal /api/agents?status=exited must emit an ETag');
      await firstExited.text();

      recordLiveActorContextTelemetry({
        actorId: 'w-active',
        dbPath: stack.dbPath,
        contextTokens: 42_000,
        contextWindowTokens: 200_000,
        compactBoundary: 'genesis',
        turnId: 'turn-live-tick',
        nowMs: Date.now(),
        env: {},
      });
      await flushLiveActorContextTelemetry();

      const secondExited = await fetch(`${stack.baseUrl}/api/agents?status=exited&limit=10`, {
        headers: { 'If-None-Match': etag },
      });
      assert.equal(
        secondExited.status,
        304,
        'unrelated live telemetry tick must not thrash cached terminal /api/agents?status=exited responses',
      );
    } finally {
      resetLiveActorContextTelemetryMemoryForTests();
      await stack.cleanup();
    }
  });
});
