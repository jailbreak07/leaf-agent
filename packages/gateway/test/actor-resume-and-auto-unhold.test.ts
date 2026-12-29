import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { KernelDb } from '../../kernel/src/index.ts';
import {
  clearCliOnboardingActionsForTests,
  type CliOnboardingActionJob,
  type GatewayCliOnboardingActionRunner,
} from '../src/index.ts';
import { fetchJson, loginOwner, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

afterEach(() => {
  clearCliOnboardingActionsForTests();
});

function seedActor(
  db: KernelDb,
  row: {
    id: string;
    kind: string;
    name: string;
    parentId?: string | null;
    status: string;
    holdReason?: string | null;
    statusLine?: string | null;
    model?: string | null;
    workDir?: string | null;
  },
): void {
  const now = Date.now();
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, status_line, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, 0, ?)`,
    )
    .run(
      row.id,
      row.kind,
      row.name,
      row.parentId ?? null,
      row.status,
      row.holdReason ?? null,
      row.statusLine ?? null,
      row.model ?? null,
      row.workDir ?? null,
      now,
    );
}

function getActorRow(
  db: KernelDb,
  id: string,
): { id: string; status: string; hold_reason: string | null; status_line: string | null; model: string | null } | undefined {
  return db.raw
    .prepare('SELECT id, status, hold_reason, status_line, model FROM actors WHERE id = ?')
    .get(id) as
    | { id: string; status: string; hold_reason: string | null; status_line: string | null; model: string | null }
    | undefined;
}

function makeFakeBins(tmp: string, bins: string[]): string {
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const bin of bins) {
    fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return binDir;
}

describe('POST /api/actors/:id/resume and automatic unhold on settings switch & reauth success', () => {
  it('enforces owner auth, method/error contracts, real Kernel actor.resume, and idempotent resume for idle/running actors', async (t) => {
    const ownerPassphrase = 'i5236-owner-secret-passphrase';
    const editorToken = 'i5236-editor-secret-token';

    const stack = await startGatewayStack({
      prefix: 'leaf-i5236-resume-route-',
      createWorkDir: true,
      seed: (db, paths) => {
        seedActor(db, {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: "[turn_failed] auth_required:agy: CLI 'agy' authentication required; log in and resume",
          model: 'agy-cli/default',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-running',
          kind: 'worker',
          name: 'Running Worker',
          parentId: 'agent1',
          status: 'running',
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-held',
          kind: 'worker',
          name: 'Held Worker',
          parentId: 'agent1',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: '[turn_failed] auth_required:codex',
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-killed',
          kind: 'worker',
          name: 'Killed Worker',
          parentId: 'agent1',
          status: 'killed',
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
      },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPassphrase,
        editorToken,
      },
    });
    t.after(() => stack.cleanup());

    // 1. Anonymous request -> 401 signin
    const anonRes = await postJson<{ code?: string }>(`${stack.baseUrl}/api/actors/root/resume`, {});
    assert.equal(anonRes.status, 401);
    assert.equal(anonRes.body.code, 'signin');

    // 2. Editor request -> 403 FORBIDDEN
    const editorRes = await postJson<{ code?: string }>(
      `${stack.baseUrl}/api/actors/root/resume`,
      {},
      { Authorization: `Bearer ${editorToken}` },
    );
    assert.equal(editorRes.status, 403);
    assert.equal(editorRes.body.code, 'FORBIDDEN');

    const ownerToken = await loginOwner(stack.baseUrl, ownerPassphrase);
    const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };

    // 3. Method not allowed -> 405 with Allow: POST
    const getRes = await fetchJson<{ code?: string }>(`${stack.baseUrl}/api/actors/root/resume`, {
      method: 'GET',
      headers: ownerHeaders,
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.body.code, 'METHOD_NOT_ALLOWED');
    assert.equal(getRes.headers.get('allow'), 'POST');

    // 4. Invalid resetCircuit -> 400 BAD_REQUEST
    const badBodyRes = await postJson<{ code?: string }>(
      `${stack.baseUrl}/api/actors/root/resume`,
      { resetCircuit: 'yes' },
      ownerHeaders,
    );
    assert.equal(badBodyRes.status, 400);
    assert.equal(badBodyRes.body.code, 'BAD_REQUEST');

    // 5. Unknown actor -> 404 NOT_FOUND
    const notFoundRes = await postJson<{ code?: string }>(
      `${stack.baseUrl}/api/actors/non-existent-actor/resume`,
      {},
      ownerHeaders,
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.body.code, 'NOT_FOUND');

    // 6. Terminal actor -> 409 CONFLICT
    const terminalRes = await postJson<{ code?: string }>(
      `${stack.baseUrl}/api/actors/worker-killed/resume`,
      {},
      ownerHeaders,
    );
    assert.equal(terminalRes.status, 409);
    assert.equal(terminalRes.body.code, 'CONFLICT');

    // 7. Normal resume of held root via "root" alias -> 200 { ok: true, resumed: true, status: 'idle' }
    const resumeRoot = await postJson<{
      ok: boolean;
      resumed: boolean;
      actorId: string;
      status: string;
      previousStatus: string;
      previousHoldReason: string | null;
      circuitReset: boolean;
      actor?: { id: string; status: string; hold_reason?: string | null };
    }>(`${stack.baseUrl}/api/actors/root/resume`, {}, ownerHeaders);
    assert.equal(resumeRoot.status, 200, resumeRoot.rawText);
    assert.equal(resumeRoot.body.ok, true);
    assert.equal(resumeRoot.body.resumed, true);
    assert.equal(resumeRoot.body.actorId, 'agent1');
    assert.equal(resumeRoot.body.status, 'idle');
    assert.equal(resumeRoot.body.previousStatus, 'held');
    assert.equal(resumeRoot.body.previousHoldReason, 'circuit_breaker');
    assert.equal(resumeRoot.body.circuitReset, true);
    assert.equal(resumeRoot.body.actor?.status, 'idle');

    const rootRow = getActorRow(stack.db, 'agent1');
    assert.equal(rootRow?.status, 'idle');
    assert.equal(rootRow?.hold_reason, null);
    assert.equal(rootRow?.status_line, null);

    // 8. Idempotent resume when already idle -> 200 { ok: true, resumed: false }
    const idempotentIdle = await postJson<{
      ok: boolean;
      resumed: boolean;
      actorId: string;
      status: string;
    }>(`${stack.baseUrl}/api/actors/agent1/resume`, {}, ownerHeaders);
    assert.equal(idempotentIdle.status, 200, idempotentIdle.rawText);
    assert.equal(idempotentIdle.body.ok, true);
    assert.equal(idempotentIdle.body.resumed, false);
    assert.equal(idempotentIdle.body.actorId, 'agent1');
    assert.equal(idempotentIdle.body.status, 'idle');

    // 9. Idempotent resume when already running -> 200 { ok: true, resumed: false }
    // Mark running after Kernel startup (Kernel resets stale running actors to idle on boot).
    stack.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'worker-running'`).run();
    const idempotentRunning = await postJson<{
      ok: boolean;
      resumed: boolean;
      actorId: string;
      status: string;
    }>(`${stack.baseUrl}/api/actors/worker-running/resume`, {}, ownerHeaders);
    assert.equal(idempotentRunning.status, 200, idempotentRunning.rawText);
    assert.equal(idempotentRunning.body.ok, true);
    assert.equal(idempotentRunning.body.resumed, false);
    assert.equal(idempotentRunning.body.status, 'running');

    // 10. Legacy POST /api/agents/:id/resume alias is retired (404); canonical POST /api/actors/:id/resume succeeds
    const retiredAlias = await postJson<{ code?: string }>(
      `${stack.baseUrl}/api/agents/worker-held/resume`,
      {},
      ownerHeaders,
    );
    assert.equal(retiredAlias.status, 404, retiredAlias.rawText);

    const workerResume = await postJson<{ ok: boolean; resumed: boolean; status: string }>(
      `${stack.baseUrl}/api/actors/worker-held/resume`,
      {},
      ownerHeaders,
    );
    assert.equal(workerResume.status, 200, workerResume.rawText);
    assert.equal(workerResume.body.ok, true);
    assert.equal(workerResume.body.resumed, true);
    assert.equal(workerResume.body.status, 'idle');
    assert.equal(getActorRow(stack.db, 'worker-held')?.status, 'idle');
  });

  it('auto-unholds fault-held root on PATCH/PUT /api/settings while preserving manual user holds', async (t) => {
    const home = makeTmpDir('leaf-i5236-settings-home-');
    const stack = await startGatewayStack({
      prefix: 'leaf-i5236-settings-unhold-',
      createWorkDir: true,
      seed: (db, paths) => {
        seedActor(db, {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: "[turn_failed] auth_required:agy: CLI 'agy' authentication required; log in and resume",
          model: 'agy-cli/default',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-manual',
          kind: 'worker',
          name: 'Manually Held Worker',
          parentId: 'agent1',
          status: 'held',
          holdReason: 'user',
          model: 'agy-cli/default',
          workDir: paths.workDir,
        });
        writeJson(paths.settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'agy-cli',
          projectRuntime: 'agy-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-antigravity', 'cli-codex'],
            primaryCodingCliId: 'cli-antigravity',
          },
        });
      },
      gatewayOptions: ({ dir }) => {
        const providerKeysPath = path.join(dir, 'provider-keys.json');
        writeJson(providerKeysPath, {
          version: 1,
          defaultProvider: 'openai',
          providers: {
            openai: {
              provider: 'openai',
              apiKey: 'sk-test-i5236-openai-key-1234567890',
              defaultModel: 'gpt-5',
              updatedAt: Date.now(),
            },
          },
        });
        return {
          requireAuth: false,
          providerKeysPath,
          env: { HOME: home, LEAF_DATA_DIR: dir },
          scanLocalOnboardingTools: async () => ({
            ok: true,
            platform: 'linux',
            scannedAt: new Date().toISOString(),
            scanLatencyMs: 3,
            codingClis: [
              {
                id: 'cli-codex',
                name: 'Codex CLI',
                binaryPath: '/usr/local/bin/codex',
                version: '0.98.0',
                readiness: 'ready',
                credential: { kind: 'oauth_session', locator: 'codex', uploaded: false },
              },
              {
                id: 'cli-antigravity',
                name: 'Antigravity',
                binaryPath: '/usr/local/bin/agy',
                version: '1.0.0',
                readiness: 'needs_sign_in',
                credential: null,
              },
            ],
            localModels: [],
          }),
        };
      },
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    // 1. Pure UI preference save MUST NOT unhold root
    const themeRes = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'dark' }),
    });
    assert.equal(themeRes.status, 200, themeRes.rawText);
    assert.equal(getActorRow(stack.db, 'agent1')?.status, 'held');

    // 2. PATCH /api/settings switching rootRuntime to ready Codex CLI auto-unholds root
    const switchCliRes = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rootRuntime: 'codex-cli',
        projectRuntime: 'codex-cli',
        'desktop.imports': {
          codingCliIds: ['cli-antigravity', 'cli-codex'],
          primaryCodingCliId: 'cli-codex',
        },
      }),
    });
    assert.equal(switchCliRes.status, 200, switchCliRes.rawText);
    assert.equal(switchCliRes.body.ok, true);

    const afterCliSwitch = getActorRow(stack.db, 'agent1');
    assert.equal(afterCliSwitch?.model, 'codex-cli/default');
    assert.equal(afterCliSwitch?.status, 'idle');
    assert.equal(afterCliSwitch?.hold_reason, null);
    assert.equal(afterCliSwitch?.status_line, null);
    assert.equal(getActorRow(stack.db, 'worker-manual')?.status, 'held');
    assert.equal(getActorRow(stack.db, 'worker-manual')?.hold_reason, 'user');

    // 3. Re-hold root with cli_not_authorized fault and switch to API via PUT /api/settings -> auto-unholds root
    stack.db.raw
      .prepare(
        `UPDATE actors SET status = 'held', hold_reason = 'circuit_breaker', status_line = '[turn_failed] cli_not_authorized: codex blocked' WHERE id = 'agent1'`,
      )
      .run();
    const switchApiRes = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'api',
          activeProviderKind: 'openai',
          'model.root': 'gpt-5',
        },
      }),
    });
    assert.equal(switchApiRes.status, 200, switchApiRes.rawText);
    const afterApiSwitch = getActorRow(stack.db, 'agent1');
    assert.equal(afterApiSwitch?.model, 'gpt-5');
    assert.equal(afterApiSwitch?.status, 'idle');
    assert.equal(afterApiSwitch?.hold_reason, null);

    // 4. Explicitly held by user (hold_reason = 'user') MUST NOT be auto-unheld by settings save
    stack.db.raw
      .prepare(`UPDATE actors SET status = 'held', hold_reason = 'user', status_line = NULL WHERE id = 'agent1'`)
      .run();
    const userHoldSave = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { 'model.root': 'gpt-5', rootRuntime: 'api', activeProviderKind: 'openai' } }),
    });
    assert.equal(userHoldSave.status, 200, userHoldSave.rawText);
    assert.equal(getActorRow(stack.db, 'agent1')?.status, 'held');
    assert.equal(getActorRow(stack.db, 'agent1')?.hold_reason, 'user');
  });

  it('auto-unholds matching CLI fault-held actors when in-place reauth succeeds without touching unrelated or user-held actors', async (t) => {
    const tmp = makeTmpDir('leaf-i5236-reauth-');
    const binDir = makeFakeBins(tmp, ['codex']);
    const seedHome = path.join(tmp, 'seed-codex');
    fs.mkdirSync(seedHome, { recursive: true });
    const now = Date.now();
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: {
        codex: {
          slots: [{ id: 'codex:default', enabled: true, seedHomeDir: seedHome }],
        },
      },
    });

    let finishAction!: (ok: boolean) => void;
    const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      callbacks.onOutput('Open https://auth.openai.com/codex/device\nCode: ABCD-1234\n');
      finishAction = (ok) => {
        callbacks.onFinish({ ok, exitCode: ok ? 0 : 1 });
      };
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      prefix: 'leaf-i5236-reauth-stack-',
      createWorkDir: true,
      seed: (db, paths) => {
        writeJson(path.join(paths.dir, 'runtime-state.json'), {
          version: 1,
          stateRevision: 1,
          updatedAt: now,
          runtimes: {
            'codex:default': {
              cooldownUntil: null,
              consecutive429s: 0,
              lastUsedAt: now - 5_000,
              last429At: null,
              authQuarantinedAt: now - 2_000,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 Unauthorized',
              authQuarantineErrorCode: 'AUTH_REQUIRED',
            },
          },
        });
        seedActor(db, {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: "[turn_failed] auth_required:codex: CLI 'codex' authentication required; log in and resume",
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-codex',
          kind: 'worker',
          name: 'Codex Worker',
          parentId: 'agent1',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: '[turn_failed] delegate_auth_required:codex',
          model: 'codex-cli/gpt-5',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-claude',
          kind: 'worker',
          name: 'Claude Worker',
          parentId: 'agent1',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: "[turn_failed] auth_required:claude: CLI 'claude' authentication required",
          model: 'claude-cli/sonnet',
          workDir: paths.workDir,
        });
        seedActor(db, {
          id: 'worker-user-held',
          kind: 'worker',
          name: 'User Held Worker',
          parentId: 'agent1',
          status: 'held',
          holdReason: 'user',
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
      },
      gatewayOptions: (paths) => ({
        requireAuth: false,
        env: {
          HOME: tmp,
          PATH: binDir,
          LEAF_DATA_DIR: paths.dir,
          LEAF_SLOT_POOLS_FILE: poolsFile,
        },
        runCliOnboardingAction: runner,
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const startRes = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(
      `${stack.baseUrl}/api/runtime-pools/local/codex:default/reauth`,
      {},
    );
    assert.equal(startRes.status, 200, startRes.rawText);
    assert.equal(startRes.body.ok, true);
    const jobId = startRes.body.job.jobId;

    // Complete login successfully -> onSucceeded clears auth quarantine AND auto-resumes held codex actors
    finishAction(true);

    let finalJob: CliOnboardingActionJob | null = null;
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetchJson<{ ok: boolean; job: CliOnboardingActionJob }>(
        `${stack.baseUrl}/api/runtime-pools/reauth/${encodeURIComponent(jobId)}`,
      );
      assert.equal(poll.status, 200, poll.rawText);
      if (poll.body.job.status !== 'running') {
        finalJob = poll.body.job;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.ok(finalJob, 'expected reauth job to finish');
    assert.equal(finalJob.status, 'succeeded');
    assert.equal(finalJob.authCleared, true);

    // Held codex actors (root + worker-codex) must now be idle
    const rootAfter = getActorRow(stack.db, 'agent1');
    assert.equal(rootAfter?.status, 'idle');
    assert.equal(rootAfter?.hold_reason, null);
    assert.equal(rootAfter?.status_line, null);

    const codexWorkerAfter = getActorRow(stack.db, 'worker-codex');
    assert.equal(codexWorkerAfter?.status, 'idle');
    assert.equal(codexWorkerAfter?.hold_reason, null);

    // Unrelated CLI held actor and user-held actor must remain held
    assert.equal(getActorRow(stack.db, 'worker-claude')?.status, 'held');
    assert.equal(getActorRow(stack.db, 'worker-user-held')?.status, 'held');
    assert.equal(getActorRow(stack.db, 'worker-user-held')?.hold_reason, 'user');
  });

  it('does not block settings save or reauth completion if Kernel actor.resume fails', async (t) => {
    const tmp = makeTmpDir('leaf-i5236-resilience-');
    const binDir = makeFakeBins(tmp, ['codex']);
    const seedHome = path.join(tmp, 'seed-codex');
    fs.mkdirSync(seedHome, { recursive: true });
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: { codex: { slots: [{ id: 'codex:default', enabled: true, seedHomeDir: seedHome }] } },
    });
    const now = Date.now();
    const providerKeysPath = path.join(tmp, 'provider-keys.json');
    writeJson(providerKeysPath, {
      version: 1,
      defaultProvider: 'openai',
      providers: {
        openai: {
          provider: 'openai',
          apiKey: 'sk-test-i5236-resilience-1234567890',
          defaultModel: 'gpt-5',
          updatedAt: now,
        },
      },
    });

    const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      queueMicrotask(() => {
        callbacks.onFinish({ ok: true, exitCode: 0 });
      });
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      prefix: 'leaf-i5236-resilience-stack-',
      createWorkDir: true,
      seed: (db, paths) => {
        writeJson(path.join(paths.dir, 'runtime-state.json'), {
          version: 1,
          stateRevision: 1,
          updatedAt: now,
          runtimes: {
            'codex:default': {
              cooldownUntil: null,
              consecutive429s: 0,
              lastUsedAt: now - 5_000,
              last429At: null,
              authQuarantinedAt: now - 2_000,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 Unauthorized',
              authQuarantineErrorCode: 'AUTH_REQUIRED',
            },
          },
        });
        seedActor(db, {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'held',
          holdReason: 'circuit_breaker',
          statusLine: '[turn_failed] auth_required:codex',
          model: 'codex-cli/default',
          workDir: paths.workDir,
        });
      },
      gatewayOptions: (paths) => ({
        requireAuth: false,
        providerKeysPath,
        env: {
          HOME: tmp,
          PATH: binDir,
          LEAF_DATA_DIR: paths.dir,
          LEAF_SLOT_POOLS_FILE: poolsFile,
        },
        runCliOnboardingAction: runner,
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    let resumeAttempts = 0;
    stack.gateway.bridge.resumeActor = async () => {
      resumeAttempts += 1;
      throw new Error('simulated kernel disconnect during auto-resume');
    };

    // 1. Settings save still returns 200 even when resumeActor throws
    const saveRes = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'api',
          activeProviderKind: 'openai',
          'model.root': 'gpt-5',
        },
      }),
    });
    assert.equal(saveRes.status, 200, saveRes.rawText);
    assert.equal(saveRes.body.ok, true);
    assert.equal(resumeAttempts, 1);

    // 2. Reauth still reaches succeeded + authCleared=true even when resumeActor throws
    const reauthStart = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(
      `${stack.baseUrl}/api/runtime-pools/local/codex:default/reauth`,
      {},
    );
    assert.equal(reauthStart.status, 200, reauthStart.rawText);
    let finalJob: CliOnboardingActionJob | null = null;
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetchJson<{ ok: boolean; job: CliOnboardingActionJob }>(
        `${stack.baseUrl}/api/runtime-pools/reauth/${encodeURIComponent(reauthStart.body.job.jobId)}`,
      );
      if (poll.body.job.status !== 'running') {
        finalJob = poll.body.job;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(finalJob);
    assert.equal(finalJob.status, 'succeeded');
    assert.equal(finalJob.authCleared, true);
    assert.equal(resumeAttempts, 2);
  });
});
