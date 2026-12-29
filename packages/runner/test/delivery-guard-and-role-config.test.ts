import { assertRecord } from './helpers/records.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  HarnessDriverRegistry,
  ModelConfirmationError,
  UnsupportedOptionError,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
  type ResolvedPromptInput,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { isSyntheticInboxKind } from '../../platform/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import { createHarnessContextGuard } from '../src/harness-context-guard.ts';
import { formatChannelEnvelope } from '../src/harness-inbox-format.ts';
import { findPriorAgySession } from '../src/harness-session-continuity.ts';
import { runDelegateTurn, type DelegateExecutionRequest } from '../src/harness-turn-runner.ts';
import { buildRuntimeAuthRequiredAlert } from '../src/harness-turn-settlement.ts';
import {
  ReadOnlyLocalStore,
  buildFatalHaltAlerts,
  buildRetryExhaustedAlert,
  estimateRequestTokens,
  recordAllCooldownSpinAndMaybeBuildAlert,
  runTurnLoop,
} from '../src/index.ts';
import { resolveCompactThresholds } from '../src/pi-core/compact.ts';
import {
  isReasoningModel,
  resolveGoogleThinkingOption,
  resolveModelDefaultContextWindow,
  resolveOpenAiReasoningEffort,
  resolveOutputAndThinkingBudget,
} from '../src/pi-core/model-capabilities.ts';
import { createModelProvider, type ModelProvider } from '../src/pi-core/provider.ts';
import { resolveEffort } from '../src/pi-core/provider-adapter.ts';
import type { ActorRecord, InboxRecord } from '../src/store-ro.ts';
import {
  DELIVERY_HINT_INBOX_KIND,
  evaluateApiRootPlainTextFallback,
  evaluateApiWorkerParentFallback,
  evaluateZeroDeliveryGuard,
  inspectCompletedIssueMutationSteps,
  sanitizeApiPlainTextReply,
} from '../src/turn-retry-policy.ts';
import { createFakePiAiRuntime, makeStubDriver, makeStubSpi as makeStubSpiBase } from './helpers/drivers.ts';
import { waitFor } from './helpers/async.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { resolveEffectiveTurnIssueId } from '../src/turn-telemetry.ts';
import { makeInbox } from './helpers/records.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const FORBIDDEN_USER_JARGON: readonly RegExp[] = [
  /\bALERT:/,
  /\bCRITICAL:/,
  /zero-delivery guard/i,
  /Unposted turn output:/i,
  /Writeback error detail:/i,
  /exitCode=0/i,
  /\(agent1\)/,
  /\(root\)/,
  /\bhalted_fatal\b/,
  /\bmaxSteps\b/,
  /\bctx (?:actor )?hold\b/,
  /\bctx (?:actor )?resume\b/,
  /\bnon-retryable\b/i,
];

function assertNaturalChineseUserAlert(text: string, label: string): void {
  assert.ok(text.trim().length > 0, `${label}: alert text must be non-empty`);
  assert.match(text, /[\u4e00-\u9fff]/, `${label}: alert text must be natural Chinese`);
  for (const pat of FORBIDDEN_USER_JARGON) {
    assert.equal(
      pat.test(text),
      false,
      `${label}: user alert must NOT match forbidden dev jargon ${pat}; got: ${text}`,
    );
  }
}

function makeStubSpi(opts: {
  driverId: string;
  externalSessionId: string;
  onPrompt: (args: {
    inputId: string;
    text: string;
    sessionId: string;
    emit: (rec: RawRecord) => void;
    nextSeq: () => number;
  }) => Promise<{ ok: boolean }> | { ok: boolean };
}): HarnessSessionSpi {
  return makeStubSpiBase(opts).spi;
}

function makeSpyDriver(
  id: string,
  openCalls: HarnessOpenOptions[],
  onPrompt: Parameters<typeof makeStubSpi>[0]['onPrompt'],
): HarnessDriver {
  let sessionCount = 0;
  return makeStubDriver(
    id,
    async (options) => {
      openCalls.push(options);
      sessionCount += 1;
      return makeStubSpi({
        driverId: id,
        externalSessionId: `${id}-sess-${sessionCount}`,
        onPrompt,
      });
    },
    { supportsNativeSandbox: true },
  );
}

const TEST_CAPABILITIES: HarnessCapabilities = {
  transport: 'in-process',
  supportsResume: true,
  supportsFork: false,
  supportsSteer: 'none',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: false,
  supportsLiveModelSwitch: false,
  supportsLiveEffortSwitch: false,
  supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false,
  supportsPersistentSession: false,
  attribution: 'attributed',
  queue: { durable: false },
  refusedOptions: {},
};

function makeSingleDriverRegistry(driver: HarnessDriver): HarnessDriverRegistry {
  return {
    register: () => {},
    resolve: () => driver,
    require: () => driver,
    list: () => [driver],
    listBindings: () => [],
    probeAll: async () => [],
  } as unknown as HarnessDriverRegistry;
}

describe('zero-delivery guard boundaries (<fyi> CC / issue ops) & natural Chinese user alerts', () => {
  const rootActor = { id: 'agent1', name: 'Leaf Agent', kind: 'root' as const, parentId: null };

  it('ignores passive CC, but a mutation alone does not reply to a direct Owner message', () => {
    const fyiIssueSay = makeInbox({
      seq: 101,
      targetActorId: 'agent1',
      senderId: 'user',
      kind: 'issue_say',
      refId: 'I3775',
      payload: { cc: true, issueId: 'I3775', text: 'Owner comment on I3775 routed to worker' },
    });
    const fyiApproval = makeInbox({
      seq: 102,
      targetActorId: 'agent1',
      senderId: 'user',
      kind: 'issue.approved',
      refId: 'I3775',
      payload: { cc: true, issueId: 'I3775', text: 'Approved' },
    });
    const directOwnerIssue = makeInbox({
      seq: 103,
      targetActorId: 'agent1',
      senderId: 'user',
      kind: 'issue_say',
      refId: 'I3775',
      payload: { issueId: 'I3775', text: 'Update I3775 status' },
    });
    const directOwnerMainChat = makeInbox({
      seq: 104,
      targetActorId: 'agent1',
      senderId: 'user',
      kind: 'user',
      payload: { text: '帮我看下进度' },
    });

    // 1. <fyi> CC + ctx issue set -> MUST NOT trigger
    const fyiWithIssueSet = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-fyi-set',
      peekedInbox: [fyiIssueSay],
      pendingDrainSeqs: [101],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue set I3775 --status done --assignee none' },
      ],
      replyText: '已静默更新 I3775 状态，无需在主聊打扰 Owner。',
      issueId: 'I3775',
    });
    assert.equal(fyiWithIssueSet.triggered, false, '<fyi> CC + ctx issue set must NOT trigger zero-delivery guard');

    // 2. <fyi> CC + clean read-only empty return -> MUST NOT trigger
    const fyiReadOnly = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-fyi-ro',
      peekedInbox: [fyiIssueSay, fyiApproval],
      pendingDrainSeqs: [101, 102],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [{ kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx show I3775' }],
      replyText: '仅抄送，无需回复。',
    });
    assert.equal(fyiReadOnly.triggered, false, '<fyi> CC read-only exit must NOT trigger zero-delivery guard');

    // 3. Detect completed mutations without treating them as direct replies
    assert.equal(
      inspectCompletedIssueMutationSteps([
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'rg "ctx issue set" packages/' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue list' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue set I3775 --status done' },
      ]),
      false,
      'read-only grep/list and failed ctx issue set must NOT count as completed issue mutation',
    );
    assert.equal(
      inspectCompletedIssueMutationSteps([
        { kind: 'tool', status: 'done', toolName: 'bash', detail: "cd /repo && ctx issue set I3775 --file - <<'EOF'\nupdated\nEOF" },
      ]),
      true,
    );
    assert.equal(
      inspectCompletedIssueMutationSteps([
        { kind: 'tool', status: 'done', toolName: 'issue_close', detail: '{"issueId":"I3775"}' },
      ]),
      true,
    );

    const directIssueHandled = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-issue-set',
      peekedInbox: [directOwnerIssue],
      pendingDrainSeqs: [103],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue set I3775 --status doing --assignee del-1' },
      ],
      issueId: 'I3775',
    });
    assert.equal(directIssueHandled.reason, 'zero_delivery_clean_exit');
    assert.equal(directIssueHandled.deliveryHint?.refId, 'I3775');

    // 4. Positive guard preservation: <fyi> CC where actor explicitly attempted ctx post --to user and it FAILED -> MUST trigger
    const fyiWritebackFailed = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-fyi-fail-post',
      peekedInbox: [fyiIssueSay],
      pendingDrainSeqs: [101],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "重要提醒"', output: 'connect EPERM' },
      ],
      replyText: '重要提醒内容',
    });
    assert.equal(fyiWritebackFailed.triggered, true, 'explicit failed ctx post on <fyi> turn must still alert');
    assert.equal(fyiWritebackFailed.reason, 'zero_delivery_after_tool_error');
    assertNaturalChineseUserAlert(String(assertRecord(fyiWritebackFailed.alerts?.[0]?.payload).text ?? ''), 'fyiWritebackFailed');

    // 5. Positive guard preservation: completed ctx issue set + FAILED ctx post --to user -> MUST trigger writeback_delivery_failed
    const issueSetPlusFailedPost = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-set-fail-post',
      peekedInbox: [directOwnerMainChat],
      pendingDrainSeqs: [104],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue set I3775 --status done' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "已更新"', output: 'connect EPERM' },
      ],
      replyText: '已把 I3775 标记为完成。',
    });
    assert.equal(issueSetPlusFailedPost.triggered, true);
    assert.equal(issueSetPlusFailedPost.reason, 'writeback_delivery_failed');
    const maskedText = String(assertRecord(issueSetPlusFailedPost.alerts?.[0]?.payload).text ?? '');
    assertNaturalChineseUserAlert(maskedText, 'issueSetPlusFailedPost');
    assert.equal(maskedText.includes('已把 I3775 标记为完成'), false, '2A: must not forward unposted draft excerpt to Owner');
    assert.equal(maskedText.includes('附：本轮生成的内容'), false);

    // 6. Direct main-chat Owner message with clean exit and zero delivery -> internal delivery_hint to model, ZERO user system alert
    const directCleanZero = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-i3820-direct-zero',
      peekedInbox: [directOwnerMainChat],
      pendingDrainSeqs: [104],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [],
      replyText: '这是整理好的进度说明。',
    });
    assert.equal(directCleanZero.triggered, true);
    assert.equal(directCleanZero.reason, 'zero_delivery_clean_exit');
    assert.equal(directCleanZero.alerts, undefined, 'I5104: clean-exit miss must never inject a user-facing alert');
    assert.equal(directCleanZero.deliveryHint?.targetActorId, 'agent1');
    assert.equal(directCleanZero.deliveryHint?.readUrgency, 'now');
    const hintText = String(assertRecord(directCleanZero.deliveryHint?.payload).text ?? '');
    assert.match(hintText, /ctx post --to user/);
    assert.equal(hintText.includes('这是整理好的进度说明。'), false, '2A: must not forward unposted draft excerpt');
  });

  it('all user-facing system alerts use clear natural Chinese without English dev jargon or internal IDs', async () => {
    const tmp = makeTmpDir('leaf-i3820-alerts-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      const sampleInbox = [
        makeInbox({ seq: 5, targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: '帮我部署发布包' } }),
      ];

      // 1. Retry exhausted (normal + circuit breaker) -> user
      const retryUser = buildRetryExhaustedAlert({
        actor: rootActor,
        targetActorId: 'user',
        reason: 'agy_cli_exit_code:1',
        detail: 'stderr failure',
        attempts: 3,
        maxAttempts: 3,
        peekedInbox: sampleInbox,
      });
      assertNaturalChineseUserAlert(String(assertRecord(retryUser.payload).text ?? ''), 'buildRetryExhaustedAlert(user)');
      assert.ok(String(assertRecord(retryUser.payload).text ?? '').includes('帮我部署发布包'));

      const retryBreakerUser = buildRetryExhaustedAlert({
        actor: rootActor,
        targetActorId: 'user',
        reason: 'agy_cli_auth_required',
        attempts: 2,
        maxAttempts: 3,
        peekedInbox: sampleInbox,
        circuitBreakerTripped: true,
        consecutiveSameErrorCount: 2,
      });
      assertNaturalChineseUserAlert(String(assertRecord(retryBreakerUser.payload).text ?? ''), 'buildRetryExhaustedAlert(user,breaker)');

      // 2. All-slots 429 spin guard -> user
      const tracker = new Map();
      const t0 = 1_700_000_000_000;
      let spinAlertText = '';
      for (let i = 0; i < 4; i += 1) {
        const res = recordAllCooldownSpinAndMaybeBuildAlert({
          store,
          actor: { ...rootActor, model: null },
          engine: 'pool:agy',
          rawCli: 'agy',
          modelFamily: 'claude',
          resolvedModel: 'claude-opus',
          retryAfterMs: 120_000,
          nowMs: t0 + i * 6 * 60_000,
          tracker,
          env: {},
        });
        if (res.alert) {
          assert.equal(res.alert.targetActorId, 'user');
          spinAlertText = String(assertRecord(res.alert.payload).text ?? '');
        }
      }
      assertNaturalChineseUserAlert(spinAlertText, 'recordAllCooldownSpin(user)');

      const longReset = recordAllCooldownSpinAndMaybeBuildAlert({
        store,
        actor: { ...rootActor, model: null },
        engine: 'pool:agy',
        rawCli: 'agy',
        modelFamily: 'claude',
        resolvedModel: 'claude-opus',
        retryAfterMs: 5 * 60 * 60_000,
        nowMs: t0 + 30_000,
        tracker: new Map(),
        env: {},
      });
      assert.ok(longReset.alert, 'a sole user runtime with a long reset needs an immediate explanation');
      assert.equal(longReset.consecutiveHits, 1);
      assert.match(String(assertRecord(longReset.alert?.payload).text ?? ''), /设置中切换|新增其他运行时/);

      // 3. Fatal halt alerts -> user
      const fakeClient = {
        async haltEngine(input: Record<string, unknown>) {
          return {
            engine: String(input.engine),
            state: 'halted_fatal' as const,
            trippedAt: t0,
            siblingActorIds: [],
          };
        },
      } as unknown as BoundaryClient;
      const fatalAlerts = await buildFatalHaltAlerts({
        client: fakeClient,
        actor: { id: 'agent1', parentId: null },
        engine: 'pool:agy',
        accountFatal: { reason: 'HTTP 403 account suspended', errorCode: 'ACCOUNT_FATAL_403' },
      });
      assert.equal(fatalAlerts.length, 1);
      assertNaturalChineseUserAlert(String(assertRecord(fatalAlerts[0]!.payload).text ?? ''), 'buildFatalHaltAlerts(user)');

      // 4. Runtime auth required alerts (partial + exhausted) -> user
      const authPartial = buildRuntimeAuthRequiredAlert({
        actor: rootActor,
        engine: 'pool:agy',
        rawCli: 'agy',
        runtimeId: 'agy-01',
        reason: 'session expired',
        errorCode: 'AUTH_REQUIRED',
        remainingHealthy: 2,
        quarantinedUntil: t0 + 60_000,
        poolExhausted: false,
      });
      assertNaturalChineseUserAlert(String(assertRecord(authPartial.payload).text ?? ''), 'buildRuntimeAuthRequiredAlert(partial)');

      const authExhausted = buildRuntimeAuthRequiredAlert({
        actor: rootActor,
        engine: 'pool:agy',
        rawCli: 'agy',
        runtimeId: 'agy-01',
        reason: 'session expired',
        errorCode: 'AUTH_REQUIRED',
        remainingHealthy: 0,
        quarantinedUntil: t0 + 60_000,
        poolExhausted: true,
      });
      assertNaturalChineseUserAlert(String(assertRecord(authExhausted.payload).text ?? ''), 'buildRuntimeAuthRequiredAlert(exhausted)');
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('E2E (real Kernel + runTurnLoop): only direct input needs a reply after issue mutation (Harness CC and API direct)', async () => {
    const tmp = makeTmpDir('leaf-i3820-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const admin = new KernelClient(socketPath);
    const boundary = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;
    try {
      await admin.connect();
      await boundary.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Leaf Agent', status: 'idle', model: 'agy-cli/test', workDir: tmp },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root-api', kind: 'root', name: 'Leaf Agent', status: 'idle', model: 'api:openai/gpt-4o', workDir: tmp },
      });

      // Harness mode: <fyi> CC message + ctx issue set (exitCode=0, no ctx post) -> ZERO alerts to user!
      let seq = 0;
      const fyiCaps = {
        transport: 'stdio' as const,
        supportsPersistentSession: false,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'cancel_resend' as const,
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        attribution: 'none' as const,
        queue: { durable: false },
        refusedOptions: {},
      };
      const fyiDriver: HarnessDriver = {
        id: 'agy-stream-json',
        continuationKey: 'agy',
        transport: 'stdio',
        probe: async () => ({ driverId: 'agy-stream-json', transport: 'stdio', available: true }),
        capabilities: () => fyiCaps,
        async open() {
          const observers = new Set<(rec: RawRecord) => void>();
          const emit = (rec: RawRecord) => {
            for (const o of [...observers]) o(rec);
          };
          const spi: HarnessSessionSpi = {
            driverId: 'agy-stream-json',
            externalSessionId: 'sess-fyi-1',
            capabilities: fyiCaps,
            setInteractionHandler() {}, records: () => [],
            subscribeRaw(o) {
              observers.add(o);
              return () => { observers.delete(o); };
            },
            async prompt(input) {
              queueMicrotask(() => {
                emit({
                  kind: 'frame', sessionId: 'sess-fyi-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId: input.inputId }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-fyi-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/tool_start', native: {},
                  events: [{ type: 'tool_started', callId: 't1', toolName: 'bash', input: { raw: { command: 'ctx issue set I3775 --status done' } } }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-fyi-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/tool_end', native: {},
                  events: [{ type: 'tool_ended', callId: 't1', toolName: 'bash', output: { raw: 'updated I3775', isError: false } }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-fyi-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/result', native: {},
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'I3775 已处理完毕，无需打扰主聊。' }],
                });
              });
              return { ok: true, requestId: input.inputId };
            },
            async queue(input) { return { ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }; },
            async withdraw(id) { return { ok: false, code: 'not_queued', message: 'not_queued', requestId: id }; },
            async abort() { return { ok: true, requestId: 'control' }; },
            async dispose() { observers.clear(); },
          };
          return spi;
        },
      };
      const reg = new HarnessDriverRegistry();
      reg.register(fyiDriver);

      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3775',
          readUrgency: 'now',
          payload: { cc: true, issueId: 'I3775', text: 'FYI Owner message on I3775' },
        },
      });
      const harnessSummary = await runTurnLoop({
        actorId: 'agent1',
        sessionId: 'sess-i3820-fyi-harness',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        harnessRegistry: reg,
        env: { ...process.env, HOME: tmp },
      });
      assert.equal(harnessSummary.status, 'completed');

      // API mode: direct Owner issue message handled by successful `issue_set` tool alone still needs a reply.
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root-api',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3775',
          readUrgency: 'now',
          payload: { issueId: 'I3775', text: 'Please mark I3775 done' },
        },
      });
      let apiStep = 0;
      const issueMutatingProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          apiStep += 1;
          if (apiStep === 1) {
            return {
              text: '',
              stopReason: 'tool_calls', toolCalls: [{ callId: 'tc-set', tool: 'issue_set', args: { issueId: 'I3775', status: 'done' } }],
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, costCents: 1 },
            };
          }
          return {
            text: '工单状态已更新。',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 80, outputTokens: 10, totalTokens: 90, costCents: 1 },
          };
        },
      };
      const apiSummary = await runTurnLoop({
        actorId: 'root-api',
        sessionId: 'sess-i3820-issue-api',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store,
        existingClient: boundary,
        provider: issueMutatingProvider,
        toolExecutor: {
          async executeCall(batch, tc) {
            return {
              record: {
                id: `tr-${tc.callId}`,
                assistantId: batch.assistantId,
                callId: tc.callId,
                tool: tc.tool,
                text: 'updated',
                isError: false,
                meta: { assistantId: batch.assistantId, callId: tc.callId, tool: tc.tool, outcome: 'ok', exitCode: 0 },
              },
              outboundInbox: [],
              endTurn: false,
            };
          },
        },
        env: { ...process.env, HOME: tmp },
      });
      assert.equal(apiSummary.status, 'completed', `unexpected apiSummary: ${JSON.stringify(apiSummary)}`);

      const db = openKernelDb(dbPath);
      try {
        const userAlerts = db.raw
          .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND payload LIKE '%turn.zero_delivery_guard%'`)
          .all() as Array<{ kind: string; sender_id: string; payload: string }>;
        assert.deepEqual(userAlerts, [], 'I5104: clean-exit zero delivery must not inject user-facing alert');
        const hints = store.inbox.peek('root-api');
        assert.deepEqual(hints.map(row => [row.kind, row.readUrgency, row.refId]), [['delivery_hint', 'now', 'I3775']]);
        assert.equal(hints[0]!.payload.issueId, 'I3775');
      } finally {
        db.close();
      }
    } finally {
      await boundary.close().catch(() => {});
      await admin.close().catch(() => {});
      store?.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('one-shot readUrgency=next delivery_hint on zero_delivery_clean_exit', () => {
  const rootActor = { id: 'agent1', name: 'Master', kind: 'root' as const, parentId: null };

  it('a passive worker report cannot supply the issue for main chat', () => {
    const report = makeInbox({
      seq: 1, targetActorId: 'agent1', senderId: 'worker', kind: 'message', readUrgency: 'next', refId: 'I99', payload: { issueId: 'I99' },
    });
    const main = makeInbox({ seq: 2, targetActorId: 'agent1', senderId: 'user', kind: 'user_message' });
    const issue = makeInbox({ seq: 3, targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I42' });
    assert.equal(resolveEffectiveTurnIssueId({ peekedInbox: [report, main] }), null);
    assert.equal(resolveEffectiveTurnIssueId({ peekedInbox: [report, issue] }), 'I42');
    assert.equal(resolveEffectiveTurnIssueId({ peekedInbox: [main, issue] }), null);
  });

  it('passive hints never attribute a turn or redirect a main-chat fallback', () => {
    const hint = makeInbox({
      seq: 1, targetActorId: 'agent1', senderId: 'system', kind: 'delivery_hint',
      readUrgency: 'next', refId: 'I1', payload: { issueId: 'I1' },
    });
    const main = makeInbox({ seq: 2, targetActorId: 'agent1', senderId: 'user', kind: 'user_message' });
    assert.equal(resolveEffectiveTurnIssueId({ peekedInbox: [hint] }), null);
    assert.equal(resolveEffectiveTurnIssueId({ peekedInbox: [hint, main] }), null);
    const result = evaluateZeroDeliveryGuard({
      actor: rootActor, turnId: 'main', peekedInbox: [main, hint], pendingDrainSeqs: [1, 2],
      sentDuringTurn: [], pendingOutboundInbox: [], replyText: 'main', toolErrorCount: 0, issueId: 'I1',
    });
    assert.equal(result.alerts, undefined);
    assert.ok(result.deliveryHint);
    assert.equal(result.deliveryHint.refId, undefined);
    assert.equal(assertRecord(result.deliveryHint.payload).issueId, undefined);
    assert.equal(result.deliveryHint.readUrgency, 'next', 'prior delivery_hint in peekedInbox downgrades next hint to non-waking');
  });

  it('consecutive API plain-text replies follow I1 → main → main → I2 with real piggybacked hints', async () => {
    const k = await createTestKernel('leaf-r95-routing-', { idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ ...rootActor, status: 'idle', model: 'openai/gpt-4o', workDir: k.workDir });
      let priorHint: number | undefined;
      for (const [index, issueId] of ['I1', null, null, 'I2'].entries()) {
        const input = await k.client.postInbox({
          targetActorId: 'agent1', senderId: 'user', kind: issueId ? 'issue_say' : 'user_message',
          ...(issueId ? { refId: issueId } : {}), payload: { text: 'question ' + index }, readUrgency: 'now',
        });
        const result = await runTurnLoop({
          actorId: 'agent1', runtimeMode: 'api', sessionId: 'chat-' + index,
          dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
          provider: { kind: 'openai', async generate() {
            return { text: 'answer ' + index, stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
          } },
        });
        assert.equal(result.status, 'completed', result.reason);
        assert.ok(result.drainedInboxSeqs.includes(input.inboxSeq));
        if (priorHint) assert.ok(result.drainedInboxSeqs.includes(priorHint));
        const alerts = k.store.inbox.peek('user', 20).filter(m => m.payload.event === 'turn.zero_delivery_guard');
        assert.equal(alerts.length, 0, 'I5104: clean-exit plain-text misses must never inject user-facing alerts');
        const hints = k.store.inbox.peek('agent1', 20).filter(m => m.kind === 'delivery_hint');
        assert.equal(hints.length, 1);
        priorHint = hints[0]!.seq;
        assert.equal(hints[0]!.readUrgency, index === 0 ? 'now' : 'next');
        assert.equal(hints[0]!.refId, issueId);
        assert.equal(hints[0]!.payload.issueId ?? null, issueId);
      }
    } finally {
      await k.cleanup();
    }
  });

  it('only a visible reply after the question covers that thread', () => {
    const owner = { targetActorId: 'agent1', senderId: 'user' };
    const main = makeInbox({ ...owner, kind: 'user_message', seq: 1 });
    const issue = makeInbox({ ...owner, kind: 'issue_say', seq: 2, refId: 'I42' });
    const later = makeInbox({ ...issue, seq: 5 });
    const reply = { targetActorId: 'user', kind: 'issue_say', refId: 'I42' };
    const params = {
      actor: rootActor, turnId: 'mixed', peekedInbox: [main, issue, later], pendingDrainSeqs: [1, 2, 5],
      toolErrorCount: 0, sentDuringTurn: [{ ...reply, seq: 3 }, { ...reply, targetActorId: 'worker' },
        { ...reply, payload: { signal: 'quiet' } }, { ...reply, payload: { cc: true } },
        { ...reply, deliverAt: Date.now() + 60_000 }, { ...reply, refId: 'I43' }],
    };
    const result = evaluateZeroDeliveryGuard({ ...params, pendingOutboundInbox: [] });
    assert.equal(result.alerts, undefined);
    assert.deepEqual(
      (assertRecord(result.deliveryHint?.payload).unansweredThreads as Array<{ issueId: string | null; inboxSeqs: number[] }>)
        .map(t => [t.issueId, t.inboxSeqs]),
      [[null, [1]], ['I42', [5]]],
    );
    const chatReply = { targetActorId: 'user', kind: 'message', refId: null, payload: { replyTo: 'inbox:1', body: 'Chat' } };
    for (const hidden of [
      { ...chatReply, refId: 'inbox:1' },
      { ...chatReply, payload: { body: 'Hidden', about: 'inbox:1' } },
      { ...chatReply, targetActorId: 'owner' },
      ...['issue.request', 'alert', 'engine_halt_alert', 'system_alert'].map(kind => ({ ...chatReply, kind })),
    ]) {
      const missing = evaluateZeroDeliveryGuard({ ...params, pendingOutboundInbox: [hidden, reply] });
      assert.equal(missing.alerts, undefined);
      assert.deepEqual(
        (assertRecord(missing.deliveryHint?.payload).unansweredThreads as Array<{ issueId: string | null; inboxSeqs: number[] }>)
          .map(t => t.inboxSeqs),
        [[1]],
      );
    }
    for (const kind of ['issue_say', 'message']) {
      const covered = evaluateZeroDeliveryGuard({ ...params, pendingOutboundInbox: [chatReply, { ...reply, kind }] });
      assert.equal(covered.triggered, false);
    }
  });

  it('CLI work for a worker cannot suppress alerts on main chat and two unanswered issues', async () => {
    const k = await createTestKernel('leaf-i4793-cli-', { idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ ...rootActor, status: 'idle', workDir: k.workDir });
      await k.client.upsertActor({ id: 'worker', name: 'Worker', kind: 'worker', parentId: 'agent1', status: 'idle' });
      await k.client.createIssue({ id: 'I4613', title: 'Delegated work', createdBy: 'agent1', assigneeId: 'agent1' });
      const seqs: number[] = [];
      for (const refId of [null, 'I4613', 'I4613', 'I4747']) {
        const row = await k.client.postInbox({ targetActorId: 'agent1', senderId: 'user',
          kind: refId ? 'issue_say' : 'user_message', refId, payload: { text: 'question' } });
        seqs.push(row.inboxSeq);
      }
      const result = await runTurnLoop({
        actorId: 'agent1', runtimeMode: 'agy-cli', sessionId: 'cli-mixed',
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        agyCliExecutor: async req => {
          for (const kind of ['delegate', 'message', 'issue_say']) {
            await k.client.postInbox({ targetActorId: 'worker', senderId: 'agent1',
              kind, refId: 'I4613', payload: { text: 'internal' } });
          }
          req.onEvent({ type: 'result', sessionId: 'mixed', text: 'private draft', ts: Date.now() });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };
        },
      });
      assert.equal(result.status, 'completed', result.reason);
      assert.deepEqual(result.drainedInboxSeqs, seqs);
      const alerts = k.store.inbox.peek('user').filter(m => m.payload.event === 'turn.zero_delivery_guard');
      assert.deepEqual(alerts, [], 'I5104: clean-exit worker dispatch & missed threads never inject user-facing alerts');
      const hints = k.store.inbox.peek('agent1');
      assert.deepEqual(hints.map(m => [m.kind, m.readUrgency, m.refId]), [['delivery_hint', 'now', null]]);
      // Worker dispatch on one issue defers ONLY that issue; main chat and other unanswered issues remain hinted to model.
      assert.deepEqual(hints[0]!.payload.unansweredThreads, [
        { issueId: null, inboxSeqs: [seqs[0]] },
        { issueId: 'I4747', inboxSeqs: [seqs[3]] },
      ]);
      assert.doesNotMatch(JSON.stringify(hints), /private draft/);
    } finally {
      await k.cleanup();
    }
  });

  it('API final post covers only its issue, including when another question was sampled mid-turn', async () => {
    const k = await createTestKernel('leaf-api-mixed-', { idleSweepIntervalMs: 0 });
    const subscriber = new KernelClient(k.sockPath);
    try {
      await subscriber.connect();
      const scopes: unknown[] = [];
      subscriber.onLive(event => {
        if (event.kind === 'status' && event.text === 'running') scopes.push(event.meta?.issueIds);
      });
      await subscriber.request({ op: 'live.subscribe' });
      const [first, second, third] = [1, 2, 3].map(n => 'I' + n);
      await k.client.upsertActor({ ...rootActor, status: 'idle', model: 'openai/gpt-4o', workDir: k.workDir });
      const ask = async (refId: string | null) => (await k.client.postInbox({
        targetActorId: 'agent1', senderId: 'user', kind: refId ? 'issue_say' : 'user_message',
        refId, payload: { text: 'question' },
      })).inboxSeq;
      const main = await ask(null);
      const missing = await ask(first);
      const replied = await ask(second);
      let mid = 0;
      let step = 0;
      const result = await runTurnLoop({
        actorId: 'agent1', runtimeMode: 'api', sessionId: 'api-mixed', midTurnInjectMode: 'tool_result_note',
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        provider: { kind: 'mock', async generate() {
          step++;
          return { text: '', stopReason: 'tool_calls',
            toolCalls: [{ callId: 'reply-' + step, tool: 'post', args: { to: 'user', text: 'reply' } }],
            usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
        } },
        toolExecutor: { async executeCall(batch, tc) {
          if (step === 1) mid = await ask(third);
          return {
            record: { id: tc.callId, assistantId: batch.assistantId, callId: tc.callId, tool: tc.tool,
              text: 'sent', isError: false, meta: { assistantId: batch.assistantId, callId: tc.callId, tool: tc.tool, outcome: 'ok' } },
            outboundInbox: [{ targetActorId: 'user', senderId: 'agent1', payload: { text: 'reply' },
              kind: step === 1 ? 'message' : 'issue_say', refId: step === 1 ? null : second }],
            endTurn: step === 2,
          };
        } },
      });
      assert.equal(result.status, 'completed', result.reason);
      assert.deepEqual([...result.drainedInboxSeqs].sort((a, b) => a - b), [main, missing, replied, mid]);
      await waitFor(() => scopes.length >= 2);
      assert.deepEqual(scopes, [[first, second], [first, second, third]]);
      const alerts = k.store.inbox.peek('user').filter(m => m.payload.event === 'turn.zero_delivery_guard');
      assert.deepEqual(alerts, []);
      const hints = k.store.inbox.peek('agent1');
      assert.deepEqual(hints.map(m => m.kind), ['delivery_hint']);
      assert.deepEqual(hints[0]!.payload.unansweredThreads, [
        { issueId: first, inboxSeqs: [missing] },
        { issueId: third, inboxSeqs: [mid] },
      ]);
    } finally {
      await subscriber.close();
      await k.cleanup();
    }
  });

  it('unit: emits both user fallback alert and actor self delivery_hint (readUrgency=next, dedupKey) ONLY on zero_delivery_clean_exit', () => {
    const ownerMsg = makeInbox({
      seq: 1,
      targetActorId: 'agent1',
      senderId: 'user',
      kind: 'user_message',
      payload: { text: '你好' },
    });

    // 1. Plain-text clean exit with zero delivery -> triggers both alert and deliveryHint
    const cleanZero = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-clean-zero',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [1],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: '你好，我在的。',
      toolErrorCount: 0,
      toolSteps: [],
    });
    assert.equal(cleanZero.triggered, true);
    assert.equal(cleanZero.reason, 'zero_delivery_clean_exit');
    assert.equal(cleanZero.alerts, undefined, 'I5104: clean-exit miss must NOT emit user-facing system alert');
    assert.ok(cleanZero.deliveryHint, 'deliveryHint must be emitted on zero_delivery_clean_exit');
    assert.equal(cleanZero.deliveryHint.targetActorId, 'agent1');
    assert.equal(cleanZero.deliveryHint.senderId, 'system');
    assert.equal(cleanZero.deliveryHint.kind, DELIVERY_HINT_INBOX_KIND);
    assert.equal(cleanZero.deliveryHint.readUrgency, 'now');
    assert.equal(cleanZero.deliveryHint.dedupKey, 'delivery_hint:agent1');
    const hintPayload = cleanZero.deliveryHint.payload as { text?: string };
    assert.match(String(hintPayload.text), /ctx post --to user/);
    assert.doesNotMatch(String(hintPayload.text), /你好，我在的/);

    // 2. Normal delivery via ctx post --to user -> neither alert nor deliveryHint
    const normalUserPost = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-normal-post',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [2],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      replyText: 'done',
      toolErrorCount: 0,
      toolSteps: [],
    });
    assert.equal(normalUserPost.triggered, false);
    assert.equal(normalUserPost.deliveryHint, undefined);

    // 3. Normal delivery via ctx issue say -> neither alert nor deliveryHint
    const normalIssueSay = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-normal-issue',
      peekedInbox: [{ ...ownerMsg, kind: 'issue_say', refId: 'I4236' }],
      pendingDrainSeqs: [3],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'issue_say', refId: 'I4236' }],
      pendingOutboundInbox: [],
      replyText: 'done',
      toolErrorCount: 0,
      toolSteps: [],
    });
    assert.equal(normalIssueSay.triggered, false);
    assert.equal(normalIssueSay.deliveryHint, undefined);

    // 4. Tool-error zero delivery -> alert only, NO deliveryHint
    const toolErrZero = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-tool-err',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [4],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: 'failed',
      toolErrorCount: 1,
      toolSteps: [{ kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user -m hi' }],
    });
    assert.equal(toolErrZero.triggered, true);
    assert.equal(toolErrZero.reason, 'zero_delivery_after_tool_error');
    assert.equal(toolErrZero.deliveryHint, undefined);
  });

  it('unit: renders delivery_hint as <sys kind="delivery_hint"> and treats it as synthetic non-delivery', () => {
    assert.equal(isSyntheticInboxKind('delivery_hint'), true);

    const hintItem = makeInbox({
      seq: 9,
      targetActorId: 'agent1',
      senderId: 'system',
      kind: 'delivery_hint',
      readUrgency: 'next',
      dedupKey: 'delivery_hint:agent1',
      payload: {
        text: 'Previous turn replied in plain text; use `ctx post --to user` or `ctx issue say`.',
      },
    });
    const rendered = formatChannelEnvelope(hintItem, String(hintItem.payload.text), {
      actor: { id: 'agent1', kind: 'root', parentId: null, projectId: null },
    });
    assert.match(rendered, /^<sys kind="delivery_hint" ts="[^"]+">\n/);
    assert.match(rendered, /ctx post --to user/);
    assert.match(rendered, /ctx issue say/);
    assert.match(rendered, /\n<\/sys>$/);

    // Presence of delivery_hint alone in peekedInbox never triggers zero-delivery guard
    const syntheticOnly = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-hint-only',
      peekedInbox: [hintItem],
      pendingDrainSeqs: [9],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: '',
      toolErrorCount: 0,
      toolSteps: [],
    });
    assert.equal(syntheticOnly.triggered, false);

    // Presence of delivery_hint in sentDuringTurn never masks missing delivery for an Owner message
    const maskedAttempt = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 'turn-hint-not-delivery',
      peekedInbox: [
        makeInbox({ seq: 10, targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text: 'hi' } }),
      ],
      pendingDrainSeqs: [10],
      sentDuringTurn: [{ targetActorId: 'agent1', kind: 'delivery_hint', refId: null }],
      pendingOutboundInbox: [],
      replyText: 'bare reply',
      toolErrorCount: 0,
      toolSteps: [],
    });
    assert.equal(maskedAttempt.triggered, true);
    assert.equal(maskedAttempt.reason, 'zero_delivery_clean_exit');
  });

  it('E2E: Turn 1 zero_delivery_clean_exit writes non-waking delivery_hint; Turn 2 injects <sys kind="delivery_hint"> on next Owner wake and emits none after formal delivery', async () => {
    const tmp = makeTmpDir('leaf-i4236-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(sockPath);

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: 'agy-cli/gemini-3-pro',
          workDir: tmp,
          budgetCents: -1,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: '第一轮打个招呼' },
        },
      });

      const receivedPrompts: string[] = [];
      const openCalls: HarnessOpenOptions[] = [];
      let turnCounter = 0;
      const registry = new HarnessDriverRegistry();
      registry.register(
        makeSpyDriver('agy', openCalls, async ({ inputId, text, sessionId, emit, nextSeq }) => {
          receivedPrompts.push(text);
          turnCounter += 1;
          const thisTurn = turnCounter;
          if (thisTurn === 2) {
            // Turn 2 properly delivers via formal ctx post --to user
            await kClient.request({
              op: 'inbox.post',
              message: {
                targetActorId: 'user',
                senderId: 'agent1',
                kind: 'message',
                readUrgency: 'now',
                payload: { text: '第二轮正式发送回复' },
              },
            });
          }
          queueMicrotask(() => {
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'agy/turn_started',
              native: {},
              events: [{ type: 'turn_started', inputId }],
            });
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'agy/result',
              native: {},
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: thisTurn === 1 ? '纯文本偷懒回复' : 'done' }],
            });
          });
          return { ok: true };
        }),
        { aliases: ['agy-cli', 'agy-stream-json'] },
      );

      // Turn 1: bare text reply -> triggers zero_delivery_clean_exit
      const res1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'sess-i4236-1',
        harnessRegistry: registry,
        env: {},
      });
      assert.equal(res1.status, 'completed');

      const userAlerts = kernel.db.raw
        .prepare(`SELECT kind, read_urgency, payload FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC`)
        .all() as Array<{ kind: string; read_urgency: string; payload: string }>;
      assert.equal(userAlerts.length, 0, 'I5104: clean-exit bare text reply must NEVER leak a system alert to user');

      const selfHints1 = kernel.db.raw
        .prepare(`SELECT sender_id, kind, read_urgency, dedup_key, drained_at FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'delivery_hint'`)
        .all() as Array<{ sender_id: string; kind: string; read_urgency: string; dedup_key: string; drained_at: number | null }>;
      assert.equal(selfHints1.length, 1);
      assert.equal(selfHints1[0]!.sender_id, 'system');
      assert.equal(selfHints1[0]!.read_urgency, 'now');
      assert.equal(selfHints1[0]!.dedup_key, 'delivery_hint:agent1');
      assert.equal(selfHints1[0]!.drained_at, null);

      // Verify 1-shot self-heal wake: delivery_hint (readUrgency=now) immediately wakes agent1 on Turn 2
      assert.equal(
        kernel.server.scheduler.hasPendingInbox('agent1', Date.now()),
        true,
        'first-miss delivery_hint (readUrgency=now) must wake agent1 once to self-heal',
      );
      const res2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'sess-i4236-2',
        harnessRegistry: registry,
        env: {},
      });
      assert.equal(res2.status, 'completed');
      assert.equal(receivedPrompts.length, 2);
      assert.match(receivedPrompts[1]!, /<sys kind="delivery_hint" ts="[^"]+">/);
      assert.match(receivedPrompts[1]!, /ctx post --to user/);

      // After formal delivery on Turn 2, old delivery_hint is drained, NO new delivery_hint exists,
      // and user receives ONLY the formal reply with ZERO system alerts.
      const undrainedHints2 = kernel.db.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'delivery_hint' AND drained_at IS NULL`)
        .all();
      assert.equal(undrainedHints2.length, 0);
      const userRows2 = kernel.db.raw
        .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC`)
        .all() as Array<{ kind: string; payload: string }>;
      assert.equal(userRows2.length, 1);
      assert.equal(userRows2[0]!.kind, 'message');
      assert.match(userRows2[0]!.payload, /第二轮正式发送回复/);
      const idleProbe = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'sess-i4236-idle-probe',
        harnessRegistry: registry,
        env: {},
      });
      assert.equal(idleProbe.status, 'idle');
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('regression: 65 readUrgency=next rows preceding 1 waking row never starve or livelock runTurnLoop', async () => {
    const tmp = makeTmpDir('leaf-i4236-65-next-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(sockPath);

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: 'agy-cli/gemini-3-pro',
          workDir: tmp,
          budgetCents: -1,
        },
      });

      // Enqueue 65 readUrgency='next' rows (exceeding the 64-row claim batch limit)
      for (let i = 1; i <= 65; i += 1) {
        await kClient.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: 'system',
            kind: 'memory.changed',
            readUrgency: 'next',
            payload: { text: `passive-next-${i}` },
          },
        });
      }

      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(roStore.inbox.hasWaking('agent1'), false, '65 next rows alone must not be waking');

        // Append 1 waking Owner message after the 65 next rows
        const wakingPosted = await kClient.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: 'user',
            kind: 'user_message',
            readUrgency: 'now',
            payload: { text: '第66条唤醒消息' },
          },
        });
        assert.equal(roStore.inbox.hasWaking('agent1'), true, 'waking row past 65 next rows must be detected');

        const seenPrompts: string[] = [];
        const openCalls: HarnessOpenOptions[] = [];
        const registry = new HarnessDriverRegistry();
        registry.register(
          makeSpyDriver('agy', openCalls, async ({ inputId, text, sessionId, emit, nextSeq }) => {
            seenPrompts.push(text);
            await kClient.request({
              op: 'inbox.post',
              message: {
                targetActorId: 'user',
                senderId: 'agent1',
                kind: 'message',
                readUrgency: 'now',
                payload: { text: '收到第66条消息' },
              },
            });
            queueMicrotask(() => {
              emit({
                kind: 'frame',
                sessionId,
                agentPath: [],
                seq: nextSeq(),
                receivedAt: Date.now(),
                frameType: 'agy/turn_started',
                native: {},
                events: [{ type: 'turn_started', inputId }],
              });
              emit({
                kind: 'frame',
                sessionId,
                agentPath: [],
                seq: nextSeq(),
                receivedAt: Date.now(),
                frameType: 'agy/result',
                native: {},
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'done' }],
              });
            });
            return { ok: true };
          }),
          { aliases: ['agy-cli', 'agy-stream-json'] },
        );

        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: 'sess-i4236-65-next',
          harnessRegistry: registry,
          env: {},
        });
        assert.equal(res.status, 'completed', 'must NOT return idle when a waking row exists past 64 next rows');
        assert.equal(seenPrompts.length, 1);
        assert.match(seenPrompts[0]!, /第66条唤醒消息/);
        assert.ok(
          res.drainedInboxSeqs.includes(wakingPosted.inboxSeq),
          'waking row past 64 next rows must be drained on commit',
        );
        assert.equal(roStore.inbox.hasWaking('agent1'), false, 'no waking rows should remain after commit');

        // Subsequent turn with only the remaining 1 next row must cleanly return idle
        const afterIdle = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: 'sess-i4236-65-next-after',
          harnessRegistry: registry,
          env: {},
        });
        assert.equal(afterIdle.status, 'idle');
        assert.equal(seenPrompts.length, 1);
      } finally {
        roStore.close();
      }
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('roleModels production wiring in harness-turn-runner & runTurnLoop', () => {
  it('applies roleModels.root.{model,effort,sandboxMode=read_only} in native harness-turn-runner and preserves read_only + explicit override precedence', async () => {
    const tmp = makeTmpDir('leaf-i4112-native-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const policyPath = path.join(tmp, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(
      policyPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          defaultModel: 'api:openai/gpt-4.1',
          roleModels: {
            root: {
              model: 'codex/gpt-5.3-codex',
              effort: 'xhigh',
              sandboxMode: 'read_only',
            },
          },
        },
        null,
        2,
      ),
    );
    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(sockPath);

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: null,
          workDir: tmp,
          budgetCents: -1,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: '检查仓库状态' },
        },
      });

      const codexOpenCalls: HarnessOpenOptions[] = [];
      const claudeOpenCalls: HarnessOpenOptions[] = [];
      const registry = new HarnessDriverRegistry();
      registry.register(
        makeSpyDriver('codex', codexOpenCalls, async ({ inputId, sessionId, emit, nextSeq }) => {
          await kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              readUrgency: 'now',
              payload: { text: 'ok' },
            },
          });
          queueMicrotask(() => {
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'codex/turn_started',
              native: {},
              events: [{ type: 'turn_started', inputId }],
            });
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'codex/result',
              native: {},
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok' }],
            });
          });
          return { ok: true };
        }),
        { aliases: ['codex-cli', 'oar-codex'] },
      );
      registry.register(
        makeSpyDriver('claude', claudeOpenCalls, async ({ inputId, sessionId, emit, nextSeq }) => {
          await kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              readUrgency: 'now',
              payload: { text: 'ok-claude' },
            },
          });
          queueMicrotask(() => {
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'claude/turn_started',
              native: {},
              events: [{ type: 'turn_started', inputId }],
            });
            emit({
              kind: 'frame',
              sessionId,
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'claude/result',
              native: {},
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok-claude' }],
            });
          });
          return { ok: true };
        }),
        { aliases: ['claude-cli', 'claude-code', 'oar-claude'] },
      );

      // Case A: actor.model=null, caller tries sandboxMode='full_access' + LEAF_MODEL_PROVIDER='openai'
      // roleModels.root must select codex/gpt-5.3-codex, effort=xhigh, and CLAMP sandboxMode to read_only (permissionMode=auto, never full_access)!
      const resA = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'sess-i4112-a',
        policyFilePath: policyPath,
        sandboxMode: 'full_access',
        harnessRegistry: registry,
        env: { LEAF_MODEL_PROVIDER: 'openai' },
      });
      assert.equal(resA.status, 'completed');
      assert.equal(codexOpenCalls.length, 1);
      assert.equal(codexOpenCalls[0]!.model, 'gpt-5.3-codex');
      assert.equal(codexOpenCalls[0]!.effort, 'xhigh');
      assert.equal(codexOpenCalls[0]!.sandboxMode, 'read_only');
      assert.equal(codexOpenCalls[0]!.permissionMode, 'auto');

      // Case B: actor-level model + explicit single-call effort override roleModels,
      // while roleModels.root.sandboxMode='read_only' STILL cannot be silently relaxed
      await kClient.request({
        op: 'actor.patch',
        actorId: 'agent1',
        patch: { model: 'claude/claude-opus-4-6' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: '第二轮用显式模型和低思考深度' },
        },
      });
      const resB = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'sess-i4112-b',
        policyFilePath: policyPath,
        reasoningEffort: 'low',
        sandboxMode: 'workspace_write',
        harnessRegistry: registry,
        env: { LEAF_MODEL_PROVIDER: 'openai' },
      });
      assert.equal(resB.status, 'completed');
      assert.equal(claudeOpenCalls.length, 1);
      assert.equal(claudeOpenCalls[0]!.model, 'claude-opus-4-6');
      assert.equal(claudeOpenCalls[0]!.effort, 'low');
      assert.equal(claudeOpenCalls[0]!.sandboxMode, 'read_only');
      assert.equal(claudeOpenCalls[0]!.permissionMode, 'auto');
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const inherit of [false, true]) it(inherit
    ? 'I4366: worker inherits settings effort when reviewer policy omits it'
    : 'applies roleModels.reviewer.{model,effort,sandboxMode=read_only} in delegate harness-turn-runner and enforces precedence', async () => {

    const tmp = makeTmpDir('leaf-i4112-delegate-');
    fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ reasoningEffort: 'max' }));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const policyPath = path.join(tmp, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(
      policyPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          roleModels: {
            reviewer: {
              model: 'codex/gpt-5.3-codex',
              ...(inherit ? {} : { effort: 'high' }),
              sandboxMode: 'read_only',
            },
          },
        },
        null,
        2,
      ),
    );
    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(sockPath);

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: 'agy-cli/gemini-3-pro',
          workDir: tmp,
          budgetCents: -1,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-rev',
          kind: 'worker',
          name: 'codex:rev',
          parentId: 'agent1',
          projectId: null,
          status: 'idle',
          model: 'delegate:codex',
          workDir: tmp,
          budgetCents: -1,
        },
      });
      const createdIssue = await kClient.request<{ id: string }>({
        op: 'issue.create',
        actorId: 'agent1',
        issue: { title: 'Test I4112 reviewer delegate', status: 'doing', body: 'test' },
      });
      const posted = await kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-rev',
          senderId: 'agent1',
          kind: 'delegate',
          refId: createdIssue.id,
          readUrgency: 'now',
          payload: {
            cli: 'codex',
            goal: 'Review changes read-only',
            workDir: tmp,
            role: 'reviewer',
          },
        },
      });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const bClient = new BoundaryClient(sockPath);
      const capturedReqs: DelegateExecutionRequest[] = [];
      try {
        await bClient.connect();
        const actor = store.actors.get('del-model-rev') as ActorRecord;
        const peeked = store.inbox.peek('del-model-rev', 10);
        assert.equal(peeked.length, 1);
        assert.equal(peeked[0]!.seq, posted.inboxSeq);
        const acquired = await bClient.acquireTurn('del-model-rev', 'turn-del-rev-1');
        assert.ok(acquired.ok, 'turn.acquire #1 must succeed');
        assert.equal(typeof acquired.leaseEpoch, 'number');

        const summary = await runDelegateTurn({
          actor,
          peekedInbox: peeked,
          store,
          client: bClient,
          tracesDir,
          sessionId: 'sess-del-rev-1',
          turnId: 'turn-del-rev-1',
          leaseEpoch: acquired.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(bClient, 'del-model-rev', 'turn-del-rev-1'),
          policyFilePath: policyPath,
          dbPath,
          sandboxMode: 'full_access',
          env: {},
          delegateExecutor: {
            async runDelegate(req) {
              capturedReqs.push(req);
              return { exitCode: 0, text: 'review complete', stderr: '', durationMs: 5 };
            },
          },
        });
        assert.equal(summary.status, 'completed');
        assert.equal(capturedReqs.length, 1);
        assert.equal(capturedReqs[0]!.model, 'gpt-5.3-codex');
        assert.equal(capturedReqs[0]!.effort, inherit ? 'max' : 'high');
        assert.equal(capturedReqs[0]!.sandboxMode, 'read_only');
        assert.match(capturedReqs[0]!.prompt, /Write scope: read-only/);

        // Explicit actor model & explicit per-call effort override roleModels, while read_only stays clamped
        await bClient.releaseTurn('del-model-rev', 'turn-del-rev-1', acquired.leaseEpoch);
        const posted2 = await kClient.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'del-model-rev',
            senderId: 'agent1',
            kind: 'message',
            readUrgency: 'now',
            payload: { text: 'Follow-up check' },
          },
        });
        const peeked2 = store.inbox.peek('del-model-rev', 10);
        assert.equal(peeked2[0]!.seq, posted2.inboxSeq);
        const acquired2 = await bClient.acquireTurn('del-model-rev', 'turn-del-rev-2');
        assert.ok(acquired2.ok, 'turn.acquire #2 must succeed');
        assert.equal(typeof acquired2.leaseEpoch, 'number');
        const summary2 = await runDelegateTurn({
          actor: { ...actor, model: 'delegate:codex/o3-mini' },
          peekedInbox: peeked2,
          store,
          client: bClient,
          tracesDir,
          sessionId: 'sess-del-rev-2',
          turnId: 'turn-del-rev-2',
          leaseEpoch: acquired2.leaseEpoch,
          reserveCents: 0,
          committedSeq: 1,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(bClient, 'del-model-rev', 'turn-del-rev-2'),
          policyFilePath: policyPath,
          dbPath,
          effort: 'low',
          sandboxMode: 'workspace_write',
          env: {},
          delegateExecutor: {
            async runDelegate(req) {
              capturedReqs.push(req);
              return { exitCode: 0, text: 'follow-up complete', stderr: '', durationMs: 5 };
            },
          },
        });
        assert.equal(summary2.status, 'completed');
        assert.equal(capturedReqs.length, 2);
        assert.equal(capturedReqs[1]!.model, 'o3-mini');
        assert.equal(capturedReqs[1]!.effort, 'low');
        assert.equal(capturedReqs[1]!.sandboxMode, 'read_only');
      } finally {
        await bClient.close().catch(() => {});
        store.close();
      }
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('capability-aware API effort/output, context windows, and deterministic config rejection', () => {
  it('gates reasoning/thinking by model capability, bounds maxTokens/thinkingBudget, and maps OpenAI/Google efforts cleanly', async () => {
    // 1. Capability gating (never short-circuited by caller effort)
    assert.equal(isReasoningModel('openai-completions', 'gpt-4o', 'high'), false);
    assert.equal(isReasoningModel('openai-completions', 'gpt-4.1', 'high'), false);
    assert.equal(isReasoningModel('anthropic-messages', 'claude-3-5-sonnet-20241022', 'high'), false);
    assert.equal(isReasoningModel('google-generative-ai', 'gemini-2.0-flash', 'high'), false);
    assert.equal(isReasoningModel('openai-completions', 'qwen2.5:7b', 'high'), false);

    assert.equal(isReasoningModel('openai-completions', 'o3', null), true);
    assert.equal(isReasoningModel('openai-responses', 'gpt-5', null), true);
    assert.equal(isReasoningModel('anthropic-messages', 'claude-opus-4-20250514', null), true);
    assert.equal(isReasoningModel('anthropic-messages', 'agy-cli/gemini-4-neon', null), true);
    assert.equal(isReasoningModel('google-generative-ai', 'gemini-2.5-pro', null), true);

    // 2. resolveEffort defaults & unknown string safety
    assert.equal(
      resolveEffort({ model: 'gpt-5', system: '', messages: [], tools: [] }, {}, 'custom'),
      null,
      'custom provider must not inject default medium effort',
    );
    assert.equal(
      resolveEffort({ model: 'gemini-2.0-flash', system: '', messages: [], tools: [] }, {}, 'gemini'),
      null,
      'non-reasoning gemini-2.0-flash must not default to medium effort',
    );
    assert.equal(
      resolveEffort({ model: 'gemini-2.5-pro', system: '', messages: [], tools: [] }, {}, 'gemini'),
      'medium',
    );
    assert.equal(
      resolveEffort(
        { model: 'gpt-5', system: '', messages: [], tools: [], reasoningEffort: 'bogus' as any },
        {},
        'openai',
      ),
      null,
    );
    assert.equal(
      resolveEffort(
        { model: 'gemini-3-flash', system: '', messages: [], tools: [], reasoningEffort: 'minimal' },
        {},
        'gemini',
      ),
      'minimal',
    );

    // 3. Output cap & thinkingBudget clamping (no 36864 overflow on <=32k models)
    const opus4Max = resolveOutputAndThinkingBudget({
      api: 'anthropic-messages',
      modelId: 'claude-opus-4-20250514',
      rawThinkingBudget: 32_768,
    });
    assert.equal(opus4Max.maxTokens, 32_000);
    assert.ok(opus4Max.thinkingBudget !== undefined && opus4Max.thinkingBudget < opus4Max.maxTokens);
    assert.equal(opus4Max.thinkingBudget, 32_000 - 4_096);

    const unknownMax = resolveOutputAndThinkingBudget({
      api: 'anthropic-messages',
      modelId: 'my-custom-thinking-model',
      rawThinkingBudget: 32_768,
    });
    assert.equal(unknownMax.maxTokens, 32_768);
    assert.equal(unknownMax.thinkingBudget, 32_768 - 4_096);

    const gpt4oCap = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'gpt-4o',
    });
    assert.equal(gpt4oCap.maxTokens, 16_384);

    // 4. OpenAI effort clamping
    assert.equal(resolveOpenAiReasoningEffort('o3', 'xhigh'), 'high');
    assert.equal(resolveOpenAiReasoningEffort('o3', 'minimal'), 'low');
    assert.equal(resolveOpenAiReasoningEffort('gpt-5', 'max'), 'high');
    assert.equal(resolveOpenAiReasoningEffort('gpt-5', 'minimal'), 'minimal');
    assert.equal(resolveOpenAiReasoningEffort('gpt-5.2', 'xhigh'), 'xhigh');
    assert.equal(resolveOpenAiReasoningEffort('gpt-6.3-astra', 'xhigh'), 'xhigh');

    // 5. Google thinking options
    assert.deepEqual(resolveGoogleThinkingOption('gemini-2.0-flash', 'high', undefined), {});
    assert.deepEqual(resolveGoogleThinkingOption('gemini-3-flash', 'minimal', undefined), {
      thinking: { enabled: true, level: 'MINIMAL' },
    });
    assert.deepEqual(resolveGoogleThinkingOption('gemini-3-pro', 'minimal', undefined), {
      thinking: { enabled: true, level: 'LOW' },
    });
    assert.deepEqual(resolveGoogleThinkingOption('gemini-3-pro', 'xhigh', undefined), {
      thinking: { enabled: true, level: 'HIGH' },
    });
    assert.deepEqual(resolveGoogleThinkingOption('gemini-3-pro', null, undefined), {
      thinking: { enabled: true, level: 'LOW' },
    });
    assert.deepEqual(resolveGoogleThinkingOption('gemini-2.5-pro', null, undefined), {
      thinking: { enabled: true, budgetTokens: 128 },
    });
    assert.deepEqual(resolveGoogleThinkingOption('gemini-2.5-flash', null, undefined), {
      thinking: { enabled: false },
    });

    // 6. Wire-level PiAiModelProvider checks across providers
    const { runtime, calls } = createFakePiAiRuntime();

    const openaiChat = createModelProvider({ kind: 'openai', apiKey: 'sk-1', apiMode: 'chat', retry: false, piAiRuntime: runtime });
    await openaiChat.generate({ model: 'gpt-4o', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'high' });
    assert.equal(calls.at(-1)!.model.reasoning, false);
    assert.equal(calls.at(-1)!.model.maxTokens, 16_384);
    assert.equal((calls.at(-1)!.model.compat as { supportsReasoningEffort?: boolean })?.supportsReasoningEffort, false);
    assert.equal(calls.at(-1)!.options.reasoningEffort, undefined);

    await openaiChat.generate({ model: 'o3', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'xhigh' });
    assert.equal(calls.at(-1)!.model.reasoning, true);
    assert.equal(calls.at(-1)!.options.reasoningEffort, 'high');

    const openaiResp = createModelProvider({ kind: 'openai', apiKey: 'sk-1', apiMode: 'responses', retry: false, piAiRuntime: runtime });
    await openaiResp.generate({ model: 'gpt-5', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] });
    assert.deepEqual(calls.at(-1)!.model.thinkingLevelMap, { off: null });
    assert.equal(calls.at(-1)!.options.reasoningEffort, undefined);

    await openaiResp.generate({ model: 'gpt-5.2', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'none' });
    assert.equal(calls.at(-1)!.model.thinkingLevelMap, undefined);

    const anthropic = createModelProvider({ kind: 'anthropic', apiKey: 'sk-ant', retry: false, piAiRuntime: runtime });
    await anthropic.generate({ model: 'claude-3-5-sonnet-20241022', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'high' });
    assert.equal(calls.at(-1)!.model.reasoning, false);
    assert.equal(calls.at(-1)!.model.maxTokens, 8_192);
    assert.equal(calls.at(-1)!.options.thinkingEnabled, undefined);

    await anthropic.generate({
      model: 'claude-opus-4-20250514',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
      toolChoice: 'required',
      reasoningEffort: 'high',
    });
    assert.equal(calls.at(-1)!.options.thinkingEnabled, false, 'Anthropic forced tool_choice must disable thinking');

    const gemini = createModelProvider({ kind: 'gemini', apiKey: 'gem-1', retry: false, piAiRuntime: runtime });
    await gemini.generate({ model: 'gemini-2.0-flash', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'high' });
    assert.equal(calls.at(-1)!.model.reasoning, false);
    assert.equal(calls.at(-1)!.options.thinking, undefined);
    assert.equal(calls.at(-1)!.model.maxTokens, 8_192);

    await gemini.generate({ model: 'gemini-2.5-flash', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort: 'max' });
    assert.deepEqual(calls.at(-1)!.options.thinking, { enabled: true, budgetTokens: 24_576 });
  });

  it('resolves model-aware context windows, unlocks explicit >400k compactAtTokens, scales small local windows, and propagates live driver contextWindow', async () => {
    // 1. Model-aware default context windows
    assert.equal(resolveModelDefaultContextWindow('gemini', 'gemini-2.5-pro'), 1_000_000);
    assert.equal(resolveModelDefaultContextWindow('gemini', 'gemini-1.5-pro'), 2_000_000);
    assert.equal(resolveModelDefaultContextWindow('openai', 'gpt-4.1'), 1_000_000);
    assert.equal(resolveModelDefaultContextWindow('openai', 'gpt-4o'), 128_000);
    assert.equal(resolveModelDefaultContextWindow('anthropic', 'claude-sonnet-4'), 200_000);
    assert.equal(resolveModelDefaultContextWindow('anthropic', 'claude-sonnet-4-1m'), 1_000_000);
    assert.equal(resolveModelDefaultContextWindow('custom', 'qwen2.5:7b'), 32_768);
    assert.equal(resolveModelDefaultContextWindow('custom', 'my-local-model', { baseUrl: 'http://127.0.0.1:11434/v1' }), 32_768);

    // 2. Threshold resolution: default 400k policy preserved, explicit >400k unlocked, small local models scaled safely
    const defaultCap = resolveCompactThresholds({ contextWindowTokens: 1_000_000 });
    assert.equal(defaultCap.policyWindow, 400_000);
    assert.equal(defaultCap.auto100Tokens, 200_000);

    const policyCeilingCap = resolveCompactThresholds({ contextWindowTokens: 1_000_000, compactAtTokens: 340_000 });
    assert.equal(policyCeilingCap.policyWindow, 400_000);
    assert.equal(policyCeilingCap.auto100Tokens, 340_000);

    const largeExplicit = resolveCompactThresholds({ contextWindowTokens: 1_000_000, compactAtTokens: 800_000 });
    assert.equal(largeExplicit.policyWindow, 1_000_000);
    assert.equal(largeExplicit.auto100Tokens, 800_000);
    assert.equal(largeExplicit.warn65Tokens, Math.floor(800_000 * 0.65));

    const smallLocal = resolveCompactThresholds({ contextWindowTokens: 32_768, compactAtTokens: 128_000 });
    assert.equal(smallLocal.policyWindow, 32_768);
    assert.ok(smallLocal.auto100Tokens > 20_000 && smallLocal.auto100Tokens <= Math.floor(32_768 * 0.85));

    // 3. Mid-turn context guard dynamically updates thresholds when driver reports real 1M window
    const guard = createHarnessContextGuard({
      scopeKey: 'test-i4110-dynamic-window',
      compactBoundary: 'genesis',
      compactAtTokens: 700_000,
      isCompactedInTurn: () => false,
    });
    const abortAc = new AbortController();
    const attempt = guard.beginAttempt({ attemptAbort: abortAc, initialResumeSessionId: 'sid-1' });
    attempt.onStepContextTokens(380_000, 'msg-1', 1_000_000);
    assert.equal(guard.thresholds.policyWindow, 1_000_000);
    assert.equal(guard.thresholds.auto100Tokens, 700_000);
    assert.equal(attempt.wasContextInterrupted(), false, '380k tokens in a 1M window with compactAt=700k must NOT trigger hard limit');
    attempt.dispose();

    // 4. End-to-end runHarnessTurn persists driver-reported contextWindowTokens and restores it on Turn 2
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4110-ctx-win-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(sockPath);

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-ctx-1m',
          kind: 'worker',
          name: 'Ctx1M',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-ctx-1m', senderId: 'user', kind: 'user', payload: { text: 'analyze repo' } },
      });

      const windowDriver: HarnessDriver = {
        id: 'agy',
        transport: 'in-process',
        continuationKey: 'agy',
        probe: async () => ({ driverId: 'agy', transport: 'in-process', available: true }),
        capabilities: () => TEST_CAPABILITIES,
        async open(): Promise<HarnessSessionSpi> {
          const observers = new Set<(rec: RawRecord) => void>();
          let seq = 0;
          return {
            driverId: 'agy',
            rootSessionId: 'root-1m',
            externalSessionId: 'ext-1m-session',
            capabilities: TEST_CAPABILITIES,
            setInteractionHandler() {},
            records: () => [],
            subscribeRaw(obs) {
              observers.add(obs);
              return () => observers.delete(obs);
            },
            queue: async (q) => ({ ok: false, code: 'unsupported', requestId: q.inputId }),
            abort: async () => ({ ok: true, requestId: 'a' }),
            dispose: async () => { observers.clear(); },
            async prompt(input: ResolvedPromptInput) {
              queueMicrotask(() => {
                const emit = (rec: RawRecord) => { for (const o of observers) o(rec); };
                emit({
                  seq: ++seq, sessionId: 'root-1m', agentPath: [], receivedAt: Date.now(), kind: 'frame', frameType: 'agy/init', native: {},
                  events: [{ type: 'session_opened', externalSessionId: 'ext-1m-session', resumed: false }],
                });
                emit({
                  seq: ++seq, sessionId: 'root-1m', agentPath: [], receivedAt: Date.now(), kind: 'frame', frameType: 'agy/step', native: { contextTokens: 380_000 },
                  events: [{
                    type: 'usage_updated',
                    usage: { inputTokens: 380_000, outputTokens: 1_200, contextTokens: 380_000, usageKind: 'step' },
                    usageKind: 'step',
                    contextTokens: 380_000,
                    contextWindow: 1_000_000,
                  }],
                });
                emit({
                  seq: ++seq, sessionId: 'root-1m', agentPath: [], receivedAt: Date.now(), kind: 'frame', frameType: 'agy/text', native: {},
                  events: [{ type: 'text_delta', text: 'Analysis done', provisional: false }],
                });
                emit({
                  seq: ++seq, sessionId: 'root-1m', agentPath: [], receivedAt: Date.now(), kind: 'frame', frameType: 'stream-json/turn_ended', native: { exitCode: 0, inputId: input.inputId },
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'Analysis done' }],
                });
              });
              return { ok: true, requestId: input.inputId };
            },
          };
        },
      };

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-ctx-1m',
          sessionId: 'sess-1m-1',
          runtimeMode: 'agy-cli',
          compactAtTokens: 700_000,
          harnessRegistry: makeSingleDriverRegistry(windowDriver),
          env: {},
        });
        assert.equal(res.status, 'completed');

        const prior = findPriorAgySession(store, 'w-ctx-1m', 'agy');
        assert.equal(prior?.sessionId, 'ext-1m-session');
        assert.equal(prior?.lastInputTokens, 380_000);
        assert.equal(prior?.lastContextWindowTokens, 1_000_000, 'persisted contextWindowTokens must round-trip for Turn 2');
      } finally {
        store.close();
      }
    } finally {
      await client.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves UnsupportedOptionError, ModelConfirmationError, and effort refusal as non-retryable attempt-1 failures while keeping transient errors retryable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4111-failfast-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(sockPath);

    try {
      await client.connect();
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

      const runCase = async (opts: {
        actorId: string;
        openFn: (openOpts: HarnessOpenOptions) => Promise<HarnessSessionSpi>;
      }) => {
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: opts.actorId,
            kind: 'worker',
            name: opts.actorId,
            status: 'idle',
            model: 'codex/o3',
            workDir: tmpDir,
            budgetCents: 10_000,
          },
        });
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: opts.actorId, senderId: 'user', kind: 'user', payload: { text: 'hello' } },
        });
        const driver: HarnessDriver = {
          id: 'codex',
          transport: 'in-process',
          continuationKey: 'codex',
          probe: async () => ({ driverId: 'codex', transport: 'in-process', available: true }),
          capabilities: () => TEST_CAPABILITIES,
          open: opts.openFn,
        };
        const summary = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: opts.actorId,
          sessionId: `sess-${opts.actorId}`,
          runtimeMode: 'codex-cli',
          harnessRegistry: makeSingleDriverRegistry(driver),
          env: {},
        });
        const remainingInbox = store.inbox.peek(opts.actorId, 10);
        const msgs = store.messages.listByActor(opts.actorId);
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
        return { summary, remainingInbox, lastAssistantMeta: lastAssistant?.meta ?? null };
      };

      try {
        // Case A: UnsupportedOptionError on driver.open() -> fail fast, 0 retries, inbox drained
        const unsupported = await runCase({
          actorId: 'w-unsupported-opt',
          openFn: async () => {
            throw new UnsupportedOptionError('codex', 'reasoningEffort', 'codex does not accept effort=persistent');
          },
        });
        assert.equal(unsupported.summary.status, 'failed');
        assert.match(unsupported.summary.reason ?? '', /^unsupported_option:reasoningEffort:/);
        assert.equal(unsupported.summary.retryAttempt, undefined, 'deterministic UnsupportedOptionError must NOT schedule turn retries');
        assert.equal(unsupported.remainingInbox.length, 0, 'non-retryable config failure must drain inbox on attempt 1');
        assert.equal(unsupported.lastAssistantMeta?.nonRetryable, true);
        assert.equal(unsupported.lastAssistantMeta?.configRejectionCode, 'unsupported_option:reasoningEffort');

        // Case B: ModelConfirmationError on driver.open() -> fail fast, 0 retries
        const modelMismatch = await runCase({
          actorId: 'w-model-confirm',
          openFn: async () => {
            throw new ModelConfirmationError('codex', 'requested model "o3", but runtime confirmed "gpt-4o"', {
              requested: 'o3',
              reported: 'gpt-4o',
            });
          },
        });
        assert.equal(modelMismatch.summary.status, 'failed');
        assert.match(modelMismatch.summary.reason ?? '', /^model_confirmation_failed:/);
        assert.equal(modelMismatch.summary.retryAttempt, undefined);
        assert.equal(modelMismatch.remainingInbox.length, 0);
        assert.equal(modelMismatch.lastAssistantMeta?.nonRetryable, true);
        assert.equal(modelMismatch.lastAssistantMeta?.configRejectionCode, 'model_confirmation_failed');

        // Case C: Effort refusal emitted in turn_ended failure frame -> fail fast with unsupported_effort
        const effortRefusal = await runCase({
          actorId: 'w-effort-refusal',
          openFn: async () => {
            const observers = new Set<(rec: RawRecord) => void>();
            let seq = 0;
            return {
              driverId: 'codex',
              rootSessionId: 'root-refusal',
              externalSessionId: null,
              capabilities: TEST_CAPABILITIES,
              setInteractionHandler() {},
              records: () => [],
              subscribeRaw(obs) { observers.add(obs); return () => observers.delete(obs); },
              queue: async (q) => ({ ok: false, code: 'unsupported', requestId: q.inputId }),
              abort: async () => ({ ok: true, requestId: 'a' }),
              dispose: async () => { observers.clear(); },
              async prompt(input) {
                queueMicrotask(() => {
                  const rec: RawRecord = {
                    seq: ++seq, sessionId: 'root-refusal', agentPath: [], receivedAt: Date.now(), kind: 'frame',
                    frameType: 'stream-json/turn_ended', native: { exitCode: 1, inputId: input.inputId },
                    events: [{
                      type: 'turn_ended',
                      outcome: 'failed',
                      failure: {
                        kind: 'unknown',
                        message: 'session/set_config_option reasoning_effort=xhigh was refused by runtime',
                        retryable: false,
                      },
                    }],
                  };
                  for (const o of observers) o(rec);
                });
                return { ok: true, requestId: input.inputId };
              },
            };
          },
        });
        assert.equal(effortRefusal.summary.status, 'failed');
        assert.match(effortRefusal.summary.reason ?? '', /^unsupported_effort:/);
        assert.equal(effortRefusal.summary.retryAttempt, undefined);
        assert.equal(effortRefusal.remainingInbox.length, 0);
        assert.equal(effortRefusal.lastAssistantMeta?.nonRetryable, true);

        // Case D: Control — transient error STILL retries cleanly and holds inbox item
        const transient = await runCase({
          actorId: 'w-transient-err',
          openFn: async () => {
            throw new Error('upstream connection reset by peer');
          },
        });
        assert.equal(transient.summary.status, 'failed');
        assert.equal(transient.summary.retryAttempt, 1, 'transient runtime error must still schedule retry attempt 1');
        assert.equal(transient.summary.retryExhausted, false);
        assert.equal(transient.remainingInbox.length, 1, 'retryable transient failure must keep inbox item for retry');
      } finally {
        store.close();
      }
    } finally {
      await client.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps maxTokens below contextWindow with input headroom on small/local models to avoid strict input+max_tokens<=context_window 400s', async () => {
    // 1. Unit checks on resolveOutputAndThinkingBudget across small and large windows
    const local32kDefault = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      contextWindow: 32_768,
      estimatedInputTokens: 2_000,
    });
    assert.equal(local32kDefault.maxTokens, 8_192, '32K window default maxTokens must scale to 25% (8192), never 32768');
    assert.ok(2_000 + local32kDefault.maxTokens <= 32_768);

    const local16kDefault = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:4b',
      contextWindow: 16_384,
      estimatedInputTokens: 1_000,
    });
    assert.equal(local16kDefault.maxTokens, 4_096);

    const local8kDefault = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'llama3.2:3b',
      contextWindow: 8_192,
      estimatedInputTokens: 500,
    });
    assert.equal(local8kDefault.maxTokens, 2_048);

    // Near-capacity input on 32K window shrinks maxTokens to fit with safety margin
    const local32kHighInput = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      contextWindow: 32_768,
      estimatedInputTokens: 26_000,
    });
    assert.ok(local32kHighInput.maxTokens < 8_192);
    assert.ok(Math.ceil(26_000 * 1.15) + local32kHighInput.maxTokens <= 32_768);

    // Very high input close to window ceiling shrinks smoothly without collapsing to 1
    const local32kNearFull = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      contextWindow: 32_768,
      estimatedInputTokens: 30_000,
    });
    assert.ok(local32kNearFull.maxTokens > 500 && local32kNearFull.maxTokens <= 32_768 - 30_000);

    // Explicit requestedMaxTokens / LEAF_MAX_OUTPUT_TOKENS >= contextWindow is still clamped safely
    const explicitTooLarge = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      requestedMaxTokens: 32_768,
      envMaxOutputTokens: '32768',
      contextWindow: 32_768,
      estimatedInputTokens: 3_000,
    });
    assert.ok(explicitTooLarge.maxTokens <= Math.floor(32_768 * 0.75));
    assert.ok(3_000 + explicitTooLarge.maxTokens <= 32_768);

    // Compaction explicit maxTokens=4096 is preserved when headroom permits and shrunk near ceiling
    const compactNormal = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      requestedMaxTokens: 4_096,
      contextWindow: 32_768,
      estimatedInputTokens: 12_000,
    });
    assert.equal(compactNormal.maxTokens, 4_096);
    const compactNearFull = resolveOutputAndThinkingBudget({
      api: 'openai-completions',
      modelId: 'qwen3:8b',
      requestedMaxTokens: 4_096,
      contextWindow: 32_768,
      estimatedInputTokens: 30_000,
    });
    assert.ok(compactNearFull.maxTokens < 4_096 && 30_000 + compactNearFull.maxTokens <= 32_768);

    // Large windows keep existing 32768 default intact
    const largeWindow = resolveOutputAndThinkingBudget({
      api: 'openai-responses',
      modelId: 'gpt-5',
      contextWindow: 400_000,
      estimatedInputTokens: 10_000,
    });
    assert.equal(largeWindow.maxTokens, 32_768);

    // 2. Wire-level PiAiModelProvider checks against a strict 32K local OpenAI-compatible model
    const { runtime, calls } = createFakePiAiRuntime();
    const localProvider = createModelProvider({
      kind: 'custom',
      apiKey: 'local-key',
      baseUrl: 'http://127.0.0.1:11434/v1',
      retry: false,
      piAiRuntime: runtime,
    });

    const firstTurnReq = {
      model: 'qwen3:8b',
      system: 'You are a helpful assistant. '.repeat(200),
      messages: [{ role: 'user' as const, content: '你好' }],
      tools: [],
    };
    const firstTurnInputEst = estimateRequestTokens(firstTurnReq);
    await localProvider.generate(firstTurnReq);
    const firstCall = calls.at(-1)!;
    assert.equal(firstCall.model.contextWindow, 32_768);
    assert.equal(firstCall.model.maxTokens, 8_192);
    assert.equal(firstCall.options.maxTokens, 8_192);
    assert.ok(
      firstTurnInputEst + Number(firstCall.options.maxTokens) <= 32_768,
      'first turn on 32K local model must satisfy input + max_tokens <= context_window',
    );

    // Heavy input turn (~26K estimated tokens) on the same 32K local provider shrinks maxTokens dynamically
    const heavyTurnReq = {
      model: 'qwen3:8b',
      system: 'System prompt.',
      messages: [{ role: 'user' as const, content: 'a'.repeat(26_000 * 4) }],
      tools: [],
    };
    const heavyTurnInputEst = estimateRequestTokens(heavyTurnReq);
    await localProvider.generate(heavyTurnReq);
    const heavyCall = calls.at(-1)!;
    assert.ok(Number(heavyCall.options.maxTokens) < 8_192);
    assert.ok(
      heavyTurnInputEst + Number(heavyCall.options.maxTokens) <= 32_768,
      'heavy turn on 32K local model must dynamically shrink max_tokens to stay within contextWindow',
    );

    // Explicit small LEAF_CONTEXT_WINDOW=16384 also scales default maxTokens
    const explicit16kProvider = createModelProvider({
      kind: 'custom',
      apiKey: 'local-key',
      baseUrl: 'https://strict-endpoint.example/v1',
      env: { LEAF_CONTEXT_WINDOW: '16384' },
      retry: false,
      piAiRuntime: runtime,
    });
    await explicit16kProvider.generate({
      model: 'my-strict-model',
      system: 'sys',
      messages: [{ role: 'user', content: '你好' }],
      tools: [],
    });
    const explicit16kCall = calls.at(-1)!;
    assert.equal(explicit16kCall.model.contextWindow, 16_384);
    assert.equal(explicit16kCall.options.maxTokens, 4_096);
  });
});

describe('API-mode worker unposted reply parent fallback & writeback guard', () => {
  const apiWorker = { id: 'w-api-1', name: 'ApiResearcher', kind: 'worker' as const, parentId: 'agent1' };
  const dreamWorker = { id: 'dream-1', name: 'Dreamer', kind: 'worker' as const, parentId: 'agent1' };
  const delegateMsg = makeInbox({
    seq: 1,
    targetActorId: 'w-api-1',
    senderId: 'agent1',
    kind: 'delegate',
    refId: 'I4661',
    payload: { text: 'Investigate and report back', issueId: 'I4661', returnRead: 'soon' },
  });

  it('unit: evaluates API worker parent fallback across plain-text, empty, already-posted, compact, dream, and non-worker cases', () => {
    // 1. Plain-text unposted reply -> auto-relays reply to parent without overriding readUrgency
    const plainFallback = evaluateApiWorkerParentFallback({
      actor: apiWorker,
      turnId: 'turn-api-1',
      peekedInbox: [delegateMsg],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: 'Found root cause in packages/runner/src/api-turn.ts',
      issueId: 'I4661',
    });
    assert.ok(plainFallback, 'plain-text unposted API worker reply must emit parent fallback');
    assert.equal(plainFallback.targetActorId, 'agent1');
    assert.equal(plainFallback.senderId, 'w-api-1');
    assert.equal(plainFallback.kind, 'message');
    assert.equal(plainFallback.readUrgency, undefined, 'omit readUrgency so Kernel inherits delegate returnRead');
    assert.equal(plainFallback.refId, 'I4661');
    assert.equal(plainFallback.dedupKey, 'api_worker_parent_fallback:w-api-1:turn-api-1');
    assert.equal(plainFallback.payload.text, 'Found root cause in packages/runner/src/api-turn.ts');
    assert.equal(plainFallback.payload.fallback, 'api_worker_unposted_reply');

    // 2. Empty reply on real delegation -> emits explicit notice so parent is not left silent
    const emptyOnTask = evaluateApiWorkerParentFallback({
      actor: apiWorker,
      turnId: 'turn-api-empty',
      peekedInbox: [delegateMsg],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: '   ',
      issueId: 'I4661',
    });
    assert.ok(emptyOnTask);
    assert.match(String(emptyOnTask.payload.text), /without calling post\(to=parent\)/);

    // 3. Empty reply on passive CC / synthetic wake -> suppressed (no parent spam)
    const passiveCcMsg = makeInbox({
      seq: 2,
      targetActorId: 'w-api-1',
      senderId: 'agent1',
      kind: 'message',
      payload: { text: 'FYI only', cc: true },
    });
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 'turn-api-cc',
        peekedInbox: [passiveCcMsg],
        sentDuringTurn: [],
        pendingOutboundInbox: [],
        replyText: '',
      }),
      null,
    );

    // 4. Already posted to parent earlier in turn (or via ctx issue say --to parent) -> no duplicate
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 'turn-api-sent',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [{ targetActorId: 'agent1', kind: 'message', payload: { text: 'Earlier report' } }],
        pendingOutboundInbox: [],
        replyText: 'Closing thought',
      }),
      null,
    );
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 'turn-api-issue-say',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [{ targetActorId: 'agent1', kind: 'issue_say', payload: { text: 'Issue update' } }],
        pendingOutboundInbox: [],
        replyText: 'Done',
      }),
      null,
    );

    // 5. parentId === 'root' alias matched against resolved canonical root ID -> no duplicate
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: { ...apiWorker, parentId: 'root' },
        turnId: 'turn-api-root-alias',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [{ targetActorId: 'agent1', kind: 'message', payload: { text: 'Report' } }],
        pendingOutboundInbox: [],
        replyText: 'Done',
        resolvedParentIds: ['agent1'],
      }),
      null,
    );

    // 6. Ended by post / ctx post --end / compact / handshake / zeroDeliveryTriggered -> no fallback
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 't-end',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [],
        pendingOutboundInbox: [],
        replyText: 'Done',
        endedByPost: true,
      }),
      null,
    );
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 't-ctx-end',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [{ targetActorId: 'w-api-1', kind: 'alarm', payload: { end: true } }],
        pendingOutboundInbox: [],
        replyText: 'Done',
      }),
      null,
    );
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 't-compact',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [],
        pendingOutboundInbox: [],
        replyText: 'Compacting',
        compactedByTool: true,
      }),
      null,
    );
    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: apiWorker,
        turnId: 't-zdg',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [],
        pendingOutboundInbox: [],
        replyText: 'Failed',
        zeroDeliveryTriggered: true,
      }),
      null,
    );

    // 7. Dream worker uses readUrgency: 'next'; non-worker returns null
    const dreamFallback = evaluateApiWorkerParentFallback({
      actor: dreamWorker,
      turnId: 't-dream',
      peekedInbox: [delegateMsg],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: 'Dream reflection',
    });
    assert.ok(dreamFallback);
    assert.equal(dreamFallback.readUrgency, 'next');

    assert.equal(
      evaluateApiWorkerParentFallback({
        actor: { id: 'proj-1', name: 'Proj', kind: 'project', parentId: 'agent1' },
        turnId: 't-proj',
        peekedInbox: [delegateMsg],
        sentDuringTurn: [],
        pendingOutboundInbox: [],
        replyText: 'Project summary',
      }),
      null,
    );

    // 8. evaluateZeroDeliveryGuard catches failed post on API worker even after completed issue mutation
    const failedPostAfterIssueEdit = evaluateZeroDeliveryGuard({
      actor: apiWorker,
      turnId: 't-failed-post',
      peekedInbox: [delegateMsg],
      pendingDrainSeqs: [1],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: 'Updated issue but post failed',
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue set I4661 --status doing' },
        { kind: 'tool', status: 'error', toolName: 'post', detail: '{"to":"parent","text":"done"}', output: 'permission denied' },
      ],
      issueId: 'I4661',
    });
    assert.equal(failedPostAfterIssueEdit.triggered, true);
    assert.equal(failedPostAfterIssueEdit.reason, 'writeback_delivery_failed');
    assert.equal(failedPostAfterIssueEdit.alerts?.[0]?.targetActorId, 'agent1');
  });

  it('E2E: API-mode worker plain-text exit without post(to=parent) auto-relays report to parent with inherited returnRead, while explicit post emits no duplicate', async () => {
    const tmp = makeTmpDir('leaf-i4661-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(sockPath);

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: 'openai/gpt-5.4',
          workDir: tmp,
          budgetCents: -1,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-api-silent',
          kind: 'worker',
          name: 'SilentApiWorker',
          parentId: 'agent1',
          projectId: null,
          status: 'idle',
          model: 'openai/gpt-5.4',
          workDir: tmp,
          budgetCents: -1,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-api-posted',
          kind: 'worker',
          name: 'PostedApiWorker',
          parentId: 'agent1',
          projectId: null,
          status: 'idle',
          model: 'openai/gpt-5.4',
          workDir: tmp,
          budgetCents: -1,
        },
      });

      const createdIssue = await kClient.request<{ id: string }>({
        op: 'issue.create',
        actorId: 'agent1',
        issue: { title: 'Test I4661 API worker fallback', status: 'doing', body: 'test' },
      });
      const boundIssueId = createdIssue.id;

      // 1. Delegate to w-api-silent with returnRead: 'soon' and bound issue
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-api-silent',
          senderId: 'agent1',
          kind: 'delegate',
          refId: boundIssueId,
          payload: {
            text: 'Investigate I4661 and report back',
            issueId: boundIssueId,
            returnRead: 'soon',
          },
        },
      });

      const silentProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'Root cause confirmed in api-turn.ts: missing parent fallback on plain-text exit.',
            stopReason: 'stop',
            toolCalls: [],
            usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145, costCents: 1 },
          };
        },
      };

      const silentSummary = await runTurnLoop({
        actorId: 'w-api-silent',
        sessionId: 'sess-i4661-silent',
        dbPath,
        socketPath: sockPath,
        tracesDir,
        provider: silentProvider,
        env: { ...process.env, HOME: tmp, LEAF_ROOT_RUNTIME: 'api' },
      });
      assert.equal(silentSummary.status, 'completed', `unexpected silentSummary: ${JSON.stringify(silentSummary)}`);

      const ro = new ReadOnlyLocalStore({ dbPath });
      try {
        assert.equal(ro.inbox.peek('w-api-silent').length, 0, 'worker delegation inbox must be drained');
        const parentInboxAfterSilent = ro.inbox.peek('agent1').filter((m) => m.senderId === 'w-api-silent');
        assert.equal(parentInboxAfterSilent.length, 1, 'parent must receive 1 auto-relayed fallback report');
        assert.equal(parentInboxAfterSilent[0]!.kind, 'message');
        assert.equal(parentInboxAfterSilent[0]!.refId, boundIssueId);
        assert.equal(parentInboxAfterSilent[0]!.readUrgency, 'soon', 'fallback must inherit delegate returnRead=soon');
        assert.equal(
          parentInboxAfterSilent[0]!.payload.text,
          'Root cause confirmed in api-turn.ts: missing parent fallback on plain-text exit.',
        );
        assert.equal(parentInboxAfterSilent[0]!.payload.fallback, 'api_worker_unposted_reply');

        const workerAsst = ro.messages.listByActor('w-api-silent').filter((m) => m.role === 'assistant').at(-1);
        assert.equal(workerAsst?.meta?.workerParentFallback, true);
      } finally {
        ro.close();
      }

      // 2. Negative control: w-api-posted explicitly calls post(to=parent, end=true) -> exactly 1 message, no fallback duplicate
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-api-posted',
          senderId: 'agent1',
          kind: 'delegate',
          refId: boundIssueId,
          payload: { text: 'Report explicitly via post', issueId: boundIssueId, returnRead: 'now' },
        },
      });

      const postedProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'Sending explicit report now.',
            stopReason: 'tool_calls',
            toolCalls: [{ callId: 'call-post-1', tool: 'post', args: { to: 'parent', text: 'Explicit report', end: true } }],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costCents: 1 },
          };
        },
      };

      const postedSummary = await runTurnLoop({
        actorId: 'w-api-posted',
        sessionId: 'sess-i4661-posted',
        dbPath,
        socketPath: sockPath,
        tracesDir,
        provider: postedProvider,
        toolExecutor: {
          async executeCall(batch, tc) {
            return {
              record: {
                id: `tr-${tc.callId}`,
                assistantId: batch.assistantId,
                callId: tc.callId,
                tool: tc.tool,
                text: 'posted',
                isError: false,
                meta: { assistantId: batch.assistantId, callId: tc.callId, tool: tc.tool, outcome: 'ok', exitCode: 0 },
              },
              outboundInbox: [
                {
                  targetActorId: 'agent1',
                  senderId: 'w-api-posted',
                  kind: 'message',
                  refId: boundIssueId,
                  payload: { text: 'Explicit report', end: true },
                },
              ],
              endTurn: true,
            };
          },
        },
        env: { ...process.env, HOME: tmp, LEAF_ROOT_RUNTIME: 'api' },
      });
      assert.equal(postedSummary.status, 'completed', `unexpected postedSummary: ${JSON.stringify(postedSummary)}`);

      const ro2 = new ReadOnlyLocalStore({ dbPath });
      try {
        const parentInboxAfterPosted = ro2.inbox.peek('agent1').filter((m) => m.senderId === 'w-api-posted');
        assert.equal(parentInboxAfterPosted.length, 1, 'explicit post(to=parent) must NOT emit a duplicate fallback');
        assert.equal(parentInboxAfterPosted[0]!.payload.text, 'Explicit report');
        assert.equal(parentInboxAfterPosted[0]!.payload.fallback, undefined);
      } finally {
        ro2.close();
      }
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('local / OpenAI-compatible API root plain-text fallback & sanitization', () => {
  const rootActor = { id: 'agent1', name: 'Master', kind: 'root' as const, parentId: null };
  const ownerMain = makeInbox({
    seq: 1,
    targetActorId: 'agent1',
    senderId: 'user',
    kind: 'user_message',
    payload: { text: '你好' },
  });

  it('sanitizeApiPlainTextReply strips inline/stray/unclosed thought tags and rejects protocol/tool markup', () => {
    assert.equal(sanitizeApiPlainTextReply(''), null);
    assert.equal(sanitizeApiPlainTextReply('   \n\t '), null);
    assert.equal(sanitizeApiPlainTextReply('<think>internal only</think>'), null);
    assert.equal(sanitizeApiPlainTextReply('<thought>internal only</thought>'), null);
    assert.equal(sanitizeApiPlainTextReply('<think>unclosed internal thought'), null);
    assert.equal(sanitizeApiPlainTextReply('prefix thought only</think>'), null);
    assert.equal(sanitizeApiPlainTextReply('<tool_call>{"name":"post","arguments":{"to":"user","body":"hi"}}</tool_call>'), null);
    assert.equal(sanitizeApiPlainTextReply('<ch:owner>echoed</ch:owner>'), null);
    assert.equal(sanitizeApiPlainTextReply('<think>step 1</think>\n\n你好！我是本地模型。'), '你好！我是本地模型。');
    assert.equal(sanitizeApiPlainTextReply('reasoning from template</think>\n\n答复正文'), '答复正文');
  });

  it('evaluateApiRootPlainTextFallback fires only for clean zero-tool local/compat root replies on a single Owner thread', () => {
    const base = {
      actor: rootActor,
      turnId: 'turn-i5003',
      providerKind: 'custom',
      providerLocalFree: true,
      stopReason: 'stop' as const,
      peekedInbox: [ownerMain],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      replyText: '<think>整理回复</think>\n\n你好！有什么可以帮你？',
      totalToolCallsCount: 0,
      toolErrorCount: 0,
      toolSteps: [],
      isHandshake: false,
      compactedByTool: false,
      endedByPost: false,
    };

    const ok = evaluateApiRootPlainTextFallback(base);
    assert.ok(ok);
    assert.equal(ok.targetActorId, 'user');
    assert.equal(ok.kind, 'message');
    assert.equal(ok.refId, undefined);
    assert.equal(ok.payload.text, '你好！有什么可以帮你？');

    // Loopback openai provider (localFree=true) also qualifies
    assert.ok(evaluateApiRootPlainTextFallback({ ...base, providerKind: 'openai', providerLocalFree: true }));
    // Hosted official openai/anthropic/gemini/mock without localFree stays strictly under explicit delivery guard
    for (const kind of ['openai', 'anthropic', 'gemini', 'mock']) {
      assert.equal(evaluateApiRootPlainTextFallback({ ...base, providerKind: kind, providerLocalFree: false }), null, kind);
    }
    // Never fires after any tool call, tool error, endedByPost, or non-stop reason
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, totalToolCallsCount: 1 }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, toolErrorCount: 1 }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, toolSteps: [{ kind: 'tool', status: 'done', toolName: 'read' }] }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, endedByPost: true }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, stopReason: 'length' }), null);
    // Never fires on empty or thinking-only output
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, replyText: '' }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, replyText: '<thought>only thinking</thought>' }), null);
    // Never fires on mixed non-owner or multi-thread batches
    const workerMsg = makeInbox({ seq: 2, targetActorId: 'agent1', senderId: 'w1', kind: 'message', payload: { text: 'report' } });
    const issueMsg = makeInbox({ seq: 3, targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I42', payload: { text: 'issue q' } });
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, peekedInbox: [ownerMain, workerMsg] }), null);
    assert.equal(evaluateApiRootPlainTextFallback({ ...base, peekedInbox: [ownerMain, issueMsg] }), null);
    // Passive delivery_hint or CC alongside single Owner thread does not block fallback
    const hintMsg = makeInbox({ seq: 4, targetActorId: 'agent1', senderId: 'system', kind: DELIVERY_HINT_INBOX_KIND, readUrgency: 'next', payload: { text: 'hint' } });
    assert.ok(evaluateApiRootPlainTextFallback({ ...base, peekedInbox: [hintMsg, ownerMain] }));
  });
});
