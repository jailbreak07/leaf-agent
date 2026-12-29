import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RegisteredNodeState } from '../../node/src/index.ts';
import {
  GatewayNodeTurnDispatcher,
  isActorEngineHalted,
  isActorProviderCircuitOpen,
  resolveActorRoutingPlan,
  selectNodePlacement,
  type RunnableActorCandidate,
} from '../../node/src/index.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';

describe("Remote CLI manifest capability routing", () => {
  const DRIVER_IDS = ['codex', 'agy', 'claude', 'gemini'] as const;

  function makeAuthorizedNode(driverId: string): RegisteredNodeState {
    return makeNode(
      `node-${driverId}`,
      [{ agentType: driverId, maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      {
        transportMode: 'remote-cas',
        capabilities: [],
        features: ['remote-turn-policy', `sandbox:${driverId}:full_access`],
        capabilityManifest: { turnCapabilities: { [driverId]: [`cli:${driverId}`] } },
      },
    );
  }

  describe('remote CLI manifest capability routing', () => {
    it('selects and dispatches manifest-authorized CLI turns without bare capabilities', async () => {
      const nodes = DRIVER_IDS.map(makeAuthorizedNode);
      const candidates: RunnableActorCandidate[] = DRIVER_IDS.map((driverId) => ({
        actorId: `worker-${driverId}`,
        kind: 'worker',
        model: `${driverId}-cli/test`,
        requiredCapabilities: [`cli:${driverId}`],
        inputManifestSha256: 'a'.repeat(64),
      }));
      const remaining = new Map(
        nodes.map((node) => [`${node.nodeId}\0${node.runtimes[0]!.agentType}`, 1] as const),
      );

      for (const candidate of candidates) {
        const placement = selectNodePlacement(
          candidate,
          resolveActorRoutingPlan(candidate, { env: {} }),
          nodes,
          remaining,
          new Map(),
          new Map(),
          1_000,
        );
        assert.equal(placement?.node.nodeId, `node-${candidate.actorId.slice('worker-'.length)}`);
        assert.equal(placement?.choice.runtime.agentType, candidate.actorId.slice('worker-'.length));
      }

      let rejection: string | undefined;
      const unauthorized = {
        actorId: 'worker-unauthorized',
        kind: 'worker',
        model: 'codex-cli/test',
        requiredCapabilities: ['cli:agy'],
      } satisfies RunnableActorCandidate;
      assert.equal(
        selectNodePlacement(
          unauthorized,
          resolveActorRoutingPlan(unauthorized, { env: {} }),
          [nodes[0]!],
          new Map([[`${nodes[0]!.nodeId}\0codex`, 1]]),
          new Map(),
          new Map(),
          1_000,
          (reason) => { rejection = reason; },
        ),
        null,
      );
      assert.equal(rejection, 'capability_missing: node-codex lacks cli:agy');

      const { bridge, dispatches } = createMockBridge(nodes);
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        listRunnable: () => candidates,
        env: {},
        now: () => 1_000,
      });
      try {
        assert.equal(await dispatcher.tickOnce(), DRIVER_IDS.length);
        assert.deepEqual(
          dispatches.map((dispatch) => `${dispatch.frame.actorId}:${dispatch.frame.agentType}`).sort(),
          DRIVER_IDS.map((driverId) => `worker-${driverId}:${driverId}`).sort(),
        );
        for (const dispatch of dispatches) {
          assert.deepEqual(dispatch.frame.requiredCapabilities, [`cli:${dispatch.frame.agentType}`]);
          assert.equal(dispatch.frame.inputManifestSha256, 'a'.repeat(64));
        }
      } finally {
        await dispatcher.stop();
      }
    });
  });
});

describe('Gateway transport-channel isolation for engine halts and provider circuits', () => {
  it('isolates delegate:claude and native CLI candidates from api:anthropic / api:claude halts while matching pool:claude', () => {
    const cliCandidate: RunnableActorCandidate = {
      actorId: 'w-claude-cli',
      kind: 'worker',
      model: 'delegate:claude/claude-opus-4-6',
    };
    const plan = resolveActorRoutingPlan(cliCandidate, { env: {} });
    assert.equal(plan.providerKey, 'pool:claude');
    assert.equal(plan.executionPlan.transport, 'delegate-cli');
    assert.ok(
      !plan.engineCandidates.some((c) => c.startsWith('api:')),
      `CLI engineCandidates must not include api:* keys: ${JSON.stringify(plan.engineCandidates)}`,
    );

    // R6 repro #4: api:anthropic halt must NOT halt delegate:claude, while pool:claude / delegate:claude MUST halt it
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['api:anthropic']), false);
    assert.equal(isActorEngineHalted(plan, ['api:anthropic']), false);
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['api:claude']), false);
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['anthropic/claude-opus-4-6']), false);
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['claude-opus-4-6']), false);
    assert.equal(isActorProviderCircuitOpen(plan.providerKey, ['api:anthropic', 'api:claude']), false);

    assert.equal(isActorEngineHalted(plan.engineCandidates, ['pool:claude']), true);
    assert.equal(isActorEngineHalted(plan, ['pool:claude']), true);
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['delegate:claude']), true);
    assert.equal(isActorEngineHalted(plan.engineCandidates, ['claude-cli']), true);
    assert.equal(isActorProviderCircuitOpen(plan.providerKey, ['pool:claude']), true);

    // Bare model configured on claude-cli via settings.json stays strictly on CLI channel
    const bareCliPlan = resolveActorRoutingPlan(
      { actorId: 'agent1', kind: 'root', model: 'claude-opus-4-6' },
      { settings: { runtimeMode: 'claude-cli' }, env: {} },
    );
    assert.equal(bareCliPlan.providerKey, 'pool:claude');
    assert.equal(isActorEngineHalted(bareCliPlan, ['api:anthropic', 'claude-opus-4-6']), false);
    assert.equal(isActorEngineHalted(bareCliPlan, ['pool:claude']), true);

    // Reverse direction: HTTP API actors match api:anthropic / api:claude, never pool:claude / delegate:claude
    for (const apiModel of ['anthropic/claude-opus-4-6', 'api:claude/claude-sonnet-4', 'claude-opus-4-6']) {
      const apiPlan = resolveActorRoutingPlan(
        { actorId: `w-api-${apiModel}`, kind: 'worker', model: apiModel },
        { env: {} },
      );
      assert.equal(apiPlan.providerKey, 'api:anthropic', apiModel);
      assert.equal(isActorEngineHalted(apiPlan, ['pool:claude', 'delegate:claude', 'claude-cli']), false, apiModel);
      assert.equal(isActorEngineHalted(apiPlan, ['api:anthropic']), true, apiModel);
    }

    // Other CLI vs API collisions (agy / kimi / codex / gemini-cli) remain strictly isolated
    const geminiCliPlan = resolveActorRoutingPlan(
      { actorId: 'w-gem-cli', kind: 'worker', model: 'delegate:gemini-cli/gemini-2.5-pro' },
      { env: {} },
    );
    assert.equal(isActorEngineHalted(geminiCliPlan, ['api:gemini', 'api:google']), false);
    assert.equal(isActorEngineHalted(geminiCliPlan, ['pool:gemini', 'delegate:gemini-cli']), true);

    const apiAgyPlan = resolveActorRoutingPlan(
      { actorId: 'w-api-agy', kind: 'worker', model: 'api:agy/gemini-3-pro' },
      { env: {} },
    );
    assert.equal(isActorEngineHalted(apiAgyPlan, ['pool:agy', 'delegate:agy']), false);
    assert.equal(isActorEngineHalted(apiAgyPlan, ['api:agy']), true);
  });

  it('dispatches delegate:claude turns in GatewayNodeTurnDispatcher when api:anthropic is halted, and skips when pool:claude is halted', async () => {
    const claudeNode = makeNode('node-claude', [
      { agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
    ]);
    const candidate: RunnableActorCandidate = {
      actorId: 'w-dispatch-claude',
      kind: 'worker',
      model: 'delegate:claude/claude-opus-4-6',
    };

    let haltedEngines: readonly string[] = ['api:anthropic'];
    const { bridge, dispatches } = createMockBridge([claudeNode]);
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({
        draining: false,
        haltedEngines,
        openProviderCircuits: ['api:anthropic'],
      }),
      listRunnable: () => [candidate],
      env: {},
      now: () => 5_000,
    });

    try {
      // 1. api:anthropic halted -> delegate:claude MUST still dispatch
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0]!.frame.actorId, 'w-dispatch-claude');
      assert.equal(dispatches[0]!.frame.agentType, 'claude');
    } finally {
      await dispatcher.stop();
    }

    // 2. pool:claude halted -> delegate:claude MUST be skipped
    haltedEngines = ['pool:claude'];
    const { bridge: bridge2, dispatches: dispatches2 } = createMockBridge([claudeNode]);
    const dispatcher2 = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge2,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({
        draining: false,
        haltedEngines,
      }),
      listRunnable: () => [candidate],
      env: {},
      now: () => 6_000,
    });

    try {
      assert.equal(await dispatcher2.tickOnce(), 0);
      assert.equal(dispatches2.length, 0);
      assert.ok(dispatcher2.getMetrics().skippedCount >= 1);
    } finally {
      await dispatcher2.stop();
    }
  });
});
