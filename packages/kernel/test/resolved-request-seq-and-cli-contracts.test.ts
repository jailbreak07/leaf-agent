import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { runLeafDoctor } from '../../cli/src/doctor-setup.ts';
import { runNodeScanCli, type NodeScanCliJsonOutput } from '../../cli/src/node-scan.ts';
import { settleRunnerTurnSummary } from '../../cli/src/runner-turn-outcome.ts';
import { fetchJson, postJson } from '../../gateway/test/helpers/http.ts';
import { startGatewayStack } from '../../gateway/test/helpers/stack.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { BoundaryClient, ReadOnlyLocalStore } from '../../runner/src/index.ts';
import { makeTmpDir, seedRootActor, startTestKernel } from './helpers.ts';

it('advances the read cursor only through the highest explicitly answered request without seenSeq', async (t) => {
  const { client, db, cleanup } = await startTestKernel({ seed: (db) => seedRootActor(db) });
  t.after(cleanup);
  const { id } = await client.request<{ id: string }>({
    op: 'issue.create', issue: { title: 'Select build options', assigneeId: 'agent1' },
  });
  const ask = async (text: string) => {
    const { inboxSeq } = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', callerActorId: 'agent1',
      message: {
        targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: id,
        needsReply: true, payload: { text },
      },
    });
    return inboxSeq;
  };
  const first = await ask('Which target?');
  const second = await ask('Which branch?');
  const obsolete = await ask('Include debug output?');
  const pending = await ask('Publish the result?');
  await client.request({
    op: 'inbox.post',
    message: {
      targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: id,
      payload: { text: 'Build Linux from main.' },
      resolveRequests: [
        { requestSeq: second, reason: 'answered' },
        { requestSeq: first, reason: 'answered' },
        { requestSeq: obsolete, reason: 'obsolete' },
      ],
    },
  });
  const state = db.raw.prepare('SELECT last_read_seq FROM owner_issue_state WHERE issue_id = ?').get(id);
  assert.equal(state?.last_read_seq, second);
  const seen = db.raw.prepare('SELECT console_seen_at FROM inbox WHERE seq = ?');
  assert.ok(seen.get(second)?.console_seen_at);
  assert.equal(seen.get(pending)?.console_seen_at, null);
  const open = await client.request<{ inboxSeq: number }[]>({ op: 'issue.request.list', issueId: id, openOnly: true });
  assert.deepEqual(open.map((r) => r.inboxSeq), [pending]);
});

for (const warm of [false, true]) {
  it(`not_found blocks deferred onboarding without rescanning (${warm ? 'cached ready' : 'cold'})`, async (t) => {
    let scans = 0;
    const stack = await startGatewayStack({
      seed: (_, { dir, settingsPath }) => {
        fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'codex-cli', workspaceDir: dir, onboardingCompleted: false }));
      },
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir, PATH: dir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        probeCliModels: async () => ({ installationState: 'not_found', authState: 'unknown' }),
        scanLocalOnboardingTools: async () => {
          scans++;
          return {
            ok: true, platform: 'linux', scannedAt: new Date().toISOString(), scanLatencyMs: 1,
            codingClis: [{
              id: 'cli-codex', name: 'Codex', binaryPath: path.join(dir, 'codex'),
              version: null, readiness: 'ready', credential: null,
            }],
            localModels: [],
          };
        },
      }),
    });
    t.after(stack.cleanup);
    if (warm) {
      const initial = await fetchJson(stack.baseUrl + '/api/onboarding/status');
      assert.equal(initial.body.onboardingCompleted, true);
      assert.equal(scans, 1);
    }
    const probe = await postJson(stack.baseUrl + '/api/onboarding/cli-models', {
      cliId: 'cli-codex', workspaceDir: stack.dir,
    });
    assert.equal(probe.status, 200);
    assert.equal(probe.body.installationState, 'not_found');
    const status = await fetchJson(stack.baseUrl + '/api/onboarding/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.onboardingCompleted, false);
    assert.equal(scans, warm ? 1 : 0);
  });
}

it('routes a parentless worker budget alert to the actual root', async (t) => {
  const kernel = await startTestKernel({ seed: (db) => seedRootActor(db, 'coordinator') });
  const { dbPath, tracesDir, sockPath, dir } = kernel;
  const client = new BoundaryClient(sockPath);
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  t.after(async () => {
    store.close();
    await client.close();
    await kernel.cleanup();
  });
  await client.connect();
  const actorId = 'worker';
  await kernel.client.request({
    op: 'actor.upsert',
    actor: {
      id: actorId, kind: 'worker', name: 'Worker', status: 'idle',
      model: 'api:openai/gpt-5', budgetCents: 5, spentCents: 10,
    },
  });
  assert.equal(store.actors.get(actorId)?.parentId, null);
  await client.request({
    op: 'inbox.post', message: { targetActorId: actorId, senderId: 'coordinator', kind: 'message', payload: { text: 'Go' } },
  });
  const summary = await runFixtureTurn({
    dbPath, tracesDir, socketPath: sockPath, actorId, sessionId: 'budget-test',
    existingStore: store, existingClient: client, env: { HOME: dir, LEAF_DATA_DIR: dir }, reserveCents: 1,
    provider: { kind: 'custom', async generate() { throw new Error('Budget should block generation'); } },
  });
  assert.equal(summary.reason, 'budget_exceeded');
  await settleRunnerTurnSummary({
    summary, actorId, actorKind: 'worker', client, store, runnerId: 'runner', pollMs: 50, busySkipCooldownMs: 1000,
    state: { actorCooldownUntil: new Map(), actorErrorStatusVisible: new Set(), actorFailures: new Map() },
    flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    emit() {}, signalWakeup() {},
  });
  assert.equal(store.actors.get(actorId)?.status, 'held');
  const alerts = (id: string) => store.inbox.peek(id).filter((m) => m.payload.event === 'runner.actor.budget_held');
  assert.equal(alerts('coordinator').length, 1);
  assert.equal(alerts('user').length, 0);
});

it('doctor diagnoses a macOS tar stub and explains how to activate Command Line Tools',
  { skip: process.platform === 'win32' && 'The macOS tool probe uses POSIX shell fixtures' }, async (t) => {
    const dir = makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "git version 2.47"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'tar'), '#!/bin/sh\necho "xcrun: error: invalid active developer path" >&2\nexit 1\n', { mode: 0o755 });
    const report = await runLeafDoctor({
      dataDir: path.join(dir, 'data'), homeDir: dir, platform: 'darwin', skipLocalModels: true,
      env: { HOME: dir, PATH: dir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
      fetchFn: async () => { throw new Error('offline'); },
    });
    const tools = report.checks.find((check) => check.id === 'system_tools');
    assert.equal(tools?.status, 'warn');
    assert.match(tools.detail, /tar: macOS Command Line Tools stub inactive/);
    assert.doesNotMatch(tools.detail, /undefined/);
    assert.match(tools.fix ?? '', /xcode-select --install/);
  });

it('node scan JSON omits retired empty MCP/browser/Git/COW capability fields', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let output = '';
  const code = await runNodeScanCli(['--json', '--skip-local-models', '--data-dir', dir], {
    scanOverrides: { env: { HOME: dir, PATH: dir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' } },
    stdout: (chunk) => { output += chunk; },
  });
  assert.equal(code, 0);
  const result = JSON.parse(output) as NodeScanCliJsonOutput & Record<string, unknown>;
  assert.equal('pendingReviewMcpKeys' in result, false);
  assert.equal('degradedMcpKeys' in result, false);
  assert.equal('mcpServers' in result.scan, false);
  assert.equal('browserProfiles' in result.scan, false);
  assert.equal('gitRepos' in result.scan, false);
  assert.equal('mcpAllowlist' in result.config, false);
  for (const key of ['approvedMcps', 'pendingMcpKeys', 'degradedMcpKeys', 'browserProfiles', 'gitReposCount', 'cowHints']) {
    assert.equal(key in result.config.summary, false);
  }
  for (const key of ['approvedMcps', 'pendingMcpCount', 'degradedMcpKeys', 'browserProfiles', 'gitReposCount', 'cowHints']) {
    assert.equal(key in result.manifest, false);
  }
});
