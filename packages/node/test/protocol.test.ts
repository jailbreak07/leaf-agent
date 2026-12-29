import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PROTOCOL_VERSION,
  ProtocolValidationError,
  decodeFrame,
  encodeFrame,
  isValidTraceparent,
  validateFrame,
  type NodeProtocolFrame,
} from '../src/index.ts';

describe('@leaf/node protocol', () => {
  it('round-trips ALL 11 protocol frame types cleanly', () => {
    const ts = 1_700_000_000_000;
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const validScope = 'env: linux/x64\nws: cwd=/work branch=main base=abc123\nwrite: src/** | PORT=4100\ngoal: run tests';

    const frames: NodeProtocolFrame[] = [
      {
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-01', os: 'darwin', arch: 'arm64',
        onlyIfVacant: true,
        runtimes: [
          { agentType: 'claude-code', maxConcurrency: 4, availableConcurrency: 3, health: 'healthy' },
          { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'degraded' },
        ],
        activeLeases: [{ turnId: 'turn-100', leaseEpoch: 2, state: 'running' }], ts,
      },
      {
        type: 'control.hello_ack', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-01', sessionId: 'sess-1',
        heartbeatIntervalMs: 15_000, graceDisconnectMs: 90_000,
        reconciledLeases: [
          { turnId: 'turn-100', leaseEpoch: 2, action: 'continue' },
          { turnId: 'turn-99', leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' },
        ], ts,
      },
      {
        type: 'node.heartbeat', nodeId: 'node-01',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }],
        activeLeases: [{ turnId: 'turn-100', leaseEpoch: 2, state: 'completing' }], ts,
      },
      { type: 'control.heartbeat_ack', nodeId: 'node-01', ts },
      {
        type: 'turn.assign', turnId: 'turn-101', leaseEpoch: 1, agentType: 'claude-code',
        workspaceTruncation: { truncated: true, omittedFiles: 1, includedFiles: 256, includedBytes: 512, reason: 'file_limit' },
        actionScope: validScope, blobRefs: ['a'.repeat(64)], traceparent, telemetry: { queueMs: 12 }, ts,
      },
      { type: 'turn.ack', turnId: 'turn-101', leaseEpoch: 1, accepted: true, ts },
      {
        type: 'turn.progress', turnId: 'turn-101', leaseEpoch: 1, status: 'streaming',
        summary: 'running checks', traceparent, telemetry: { ttftMs: 120 }, ts,
      },
      {
        type: 'turn.complete', turnId: 'turn-101', leaseEpoch: 1, outcome: 'ok', outputSha256: 'b'.repeat(64),
        traceparent, telemetry: { queueMs: 12, ttftMs: 240, toolMs: 1_510, exitAttribution: 'completed_clean',
          model: 'gpt-5', durationMs: 1900, usage: { inputTokens: 100, outputTokens: 12, contextTokens: 67, cacheReadTokens: 10, costUsd: 0.05 } }, ts,
      },
      { type: 'turn.complete_ack', turnId: 'turn-101', leaseEpoch: 1, ts },
      { type: 'turn.cancel', turnId: 'turn-102', leaseEpoch: 3, reason: 'operator_cancel', ts },
      { type: 'protocol.error', code: 'INVALID_FRAME', message: 'bad field', ts },
    ];

    for (const frame of frames) {
      assert.deepEqual(decodeFrame(encodeFrame(frame)), frame, `round-trip failed for ${frame.type}`);
    }
  });

  it('checks the entire progress string for secret patterns on both wire paths', () => {
    const prefix = 'x'.repeat(32 * 1024) + ' ';
    const frame = {
      type: 'turn.progress', turnId: 'progress', leaseEpoch: 1, status: 'running', ts: 1,
    } as const;
    for (const pattern of [
      'ASIA' + 'A'.repeat(16), 'glpat-' + 'a'.repeat(16), 'ghp_' + 'b'.repeat(20),
      'https://name:password@example.test/', 'BeArEr ' + 'c'.repeat(20), 'session_secret=example-value',
    ]) {
      const input = { ...frame, summary: prefix + pattern };
      const isViolation = (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION';
      assert.throws(() => encodeFrame(input), isViolation);
      assert.throws(() => decodeFrame(JSON.stringify(input)), isViolation);
    }
  });

  it('strictly rejects hostId, account/slot, proxyPort, clusterNodes, rateLimit, and quota fields anywhere in a frame', () => {
    const baseHello = {
      type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-01', os: 'linux', arch: 'x64',
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      activeLeases: [], ts: Date.now(),
    };

    const forbiddenKeys = [
      'hostId', 'host_id', 'accountId', 'accountSlotId', 'slotId', 'slot_id',
      'proxyPort', 'proxy_port', 'clusterNodes', 'rateLimit', 'rate_limit', 'quota',
    ];
    for (const key of forbiddenKeys) {
      assert.throws(
        () => validateFrame({ ...baseHello, [key]: 'x' }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
        `Expected FORBIDDEN_FIELD for ${key}`,
      );
    }

    // Nested forbidden key inside runtime entry
    assert.throws(
      () => validateFrame({
        ...baseHello,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy', quotaRemaining: 42 }],
      }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
    );
  });

  it('enforces actionScope token ceiling and forbidden-content checks on wire-level turn.assign frames', () => {
    const baseAssign = {
      type: 'turn.assign', turnId: 'turn-wire', leaseEpoch: 1, agentType: 'default', ts: Date.now(),
    };

    assert.throws(
      () => validateFrame({ ...baseAssign, actionScope: `goal: ${'9'.repeat(250)}` }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'INVALID_ACTION_SCOPE',
    );

    assert.throws(
      () => validateFrame({ ...baseAssign, actionScope: 'goal: check quota: 500' }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
    );

    assert.throws(
      () => validateFrame({ ...baseAssign, actionScope: 'goal: read LEAF_HOST_ID=h1' }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
    );
  });

  it('validates runtime concurrency bounds, health, version, JSON, traceparent, and telemetry', () => {
    assert.throws(() => decodeFrame('{not-json'), (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_JSON');
    assert.throws(
      () => validateFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'n1', os: 'linux', arch: 'x64',
        runtimes: [], activeLeases: [], ts: 1, onlyIfVacant: 'true',
      }),
      /onlyIfVacant must be boolean/,
    );

    assert.throws(
      () => validateFrame({
        type: 'node.hello', protocolVersion: 99, nodeId: 'n1', os: 'linux', arch: 'x64', runtimes: [], activeLeases: [], ts: 1,
      }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'UNSUPPORTED_VERSION',
    );

    assert.throws(
      () => validateFrame({
        type: 'node.heartbeat', nodeId: 'node-01',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 3, health: 'healthy' }],
        activeLeases: [], ts: Date.now(),
      }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'INVALID_RUNTIME',
    );

    assert.throws(
      () => validateFrame({
        type: 'node.heartbeat', nodeId: 'node-01',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'quarantined' }],
        activeLeases: [], ts: Date.now(),
      }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'INVALID_RUNTIME',
    );

    for (const usage of [{ inputTokens: -1 }, { outputTokens: 1.5 },
      { contextTokens: -1 }, { contextTokens: '50' }, { contextTokens: 1.2 },
      { contextTokens: Number.MAX_SAFE_INTEGER + 1 }, { costUsd: Infinity }, { costUsd: '1' }]) {
      assert.throws(
        () => validateFrame({ type: 'turn.complete', turnId: 't1', leaseEpoch: 1, outcome: 'ok', telemetry: { usage }, ts: 1 }),
        (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_TELEMETRY',
      );
    }
    assert.equal(isValidTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), true);
    assert.equal(isValidTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), false);
    assert.equal(isValidTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'), false);
    assert.equal(isValidTraceparent('not-a-traceparent'), false);

    assert.throws(
      () => validateFrame({ type: 'turn.complete', turnId: 't1', leaseEpoch: 1, outcome: 'ok', traceparent: 'bad', ts: 1 }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_TRACEPARENT',
    );
    assert.throws(
      () => validateFrame({ type: 'turn.complete', turnId: 't1', leaseEpoch: 1, outcome: 'ok', telemetry: { ttftMs: -5 }, ts: 1 }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_TELEMETRY',
    );
  });

  it('validates and round-trips turn.assign effort, goals, and subagents fields', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'] as const) {
      const frame = validateFrame({
        type: 'turn.assign',
        turnId: `t-${effort}`,
        leaseEpoch: 1,
        agentType: 'codex',
        actionScope: 'actor_turn: kind=worker actor=w1',
        model: 'delegate:codex/gpt-5.4',
        effort,
        goals: effort === 'persistent',
        subagents: false,
        timeoutMs: 900_000,
        ts: 1,
      });
      assert.equal(frame.type, 'turn.assign');
      assert.equal(frame.effort, effort);
      assert.equal(frame.goals, effort === 'persistent');
      assert.equal(frame.subagents, false);
      const roundTripped = decodeFrame(encodeFrame(frame));
      assert.deepEqual(roundTripped, frame);
    }

    assert.throws(
      () => validateFrame({
        type: 'turn.assign',
        turnId: 't-bad-effort',
        leaseEpoch: 1,
        agentType: 'codex',
        actionScope: 'actor_turn: kind=worker actor=w1',
        effort: 'turbo',
        ts: 1,
      }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({
        type: 'turn.assign',
        turnId: 't-bad-subagents',
        leaseEpoch: 1,
        agentType: 'codex',
        actionScope: 'actor_turn: kind=worker actor=w1',
        subagents: 'yes',
        ts: 1,
      }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
  });

  it('validates and round-trips optional turn.progress structured trace events', () => {
    const valid = validateFrame({
      type: 'turn.progress',
      turnId: 'turn-trace-1',
      leaseEpoch: 2,
      status: 'streaming',
      summary: 'running tests',
      events: [
        { kind: 'thinking', text: 'checking repo layout', ts: 100 },
        { kind: 'tool_start', toolName: 'bash', callId: 'c1', detail: 'npm test', cwd: '.', ts: 101 },
        { kind: 'tool_stdout', toolName: 'bash', callId: 'c1', text: '# pass 4\n', ts: 102 },
        { kind: 'tool_end', toolName: 'bash', callId: 'c1', exitCode: 0, isError: false, ts: 103 },
        { kind: 'token', text: 'All tests passed.', ts: 104 },
      ],
      ts: 105,
    });
    assert.equal(valid.type, 'turn.progress');
    assert.equal(valid.events?.length, 5);
    assert.deepEqual(decodeFrame(encodeFrame(valid)), valid);

    // Invalid event kind is rejected
    assert.throws(
      () => validateFrame({
        type: 'turn.progress',
        turnId: 'turn-trace-bad',
        leaseEpoch: 1,
        status: 'streaming',
        events: [{ kind: 'bogus', ts: 1 }],
        ts: 2,
      }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );

    // NUL byte in cwd is rejected
    assert.throws(
      () => validateFrame({
        type: 'turn.progress',
        turnId: 'turn-trace-nul',
        leaseEpoch: 1,
        status: 'streaming',
        events: [{ kind: 'tool_start', toolName: 'bash', cwd: 'foo\0bar', ts: 1 }],
        ts: 2,
      }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
  });

  it('validates and round-trips turn.progress live context telemetry and rejects invalid values', () => {
    const valid = validateFrame({
      type: 'turn.progress',
      turnId: 'turn-telemetry-1',
      leaseEpoch: 1,
      status: 'streaming',
      telemetry: {
        usage: { inputTokens: 0, outputTokens: 0, contextTokens: 74_200 },
        contextWindowTokens: 200_000,
      },
      ts: 100,
    });
    assert.equal(valid.type, 'turn.progress');
    assert.deepEqual(valid.telemetry, {
      usage: { inputTokens: 0, outputTokens: 0, contextTokens: 74_200 },
      contextWindowTokens: 200_000,
    });
    assert.deepEqual(decodeFrame(encodeFrame(valid)), valid);

    assert.throws(
      () => validateFrame({
        type: 'turn.progress',
        turnId: 'turn-telemetry-bad-window',
        leaseEpoch: 1,
        status: 'streaming',
        telemetry: { contextWindowTokens: 0 },
        ts: 101,
      }),
      (e: unknown) => e instanceof ProtocolValidationError,
    );
  });
});
