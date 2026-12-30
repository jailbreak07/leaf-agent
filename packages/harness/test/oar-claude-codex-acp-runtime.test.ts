import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PhotonImage } from '@silvia-odwyer/photon-node';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  LocalProcessSpawner,
  ModelConfirmationError,
  OarAcpDriver,
  OarClaudeDriver,
  OarCodexDriver,
  UnsupportedOptionError,
  buildTombstoneEnvOverlay,
  createHarnessDriverRegistry,
  createHarnessSession,
  filterAcpInboundLine,
  filterAcpOutboundLine,
  normalizeOarModelName,
  oarUploadImages,
  prepareOarChildEnv,
  probeStandaloneBwrap,
  resolveDefaultFullAccessPolicy,
  subtractUsageSnapshots,
  type ExternalOarModule,
  type HarnessEvent,
} from '../src/index.ts';
import { createOarEventMapper } from '../src/oar/oar-event-mapper.ts';
import { waitForEvent } from './_test-helpers.ts';

const FAKE_CLAUDE_SCRIPT = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const argVal = (prefix) => {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === prefix && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(prefix + '=')) return args[i].slice(prefix.length + 1);
  }
  return null;
};

const sessionId = argVal('--session-id') || argVal('--resume') || 'claude-sess-default';
const requestedModel = argVal('--model') || 'claude-opus-4-6';
const requestedEffort = argVal('--effort') || null;
const mcpPath = argVal('--mcp-config');

let mcpContent = null;
if (mcpPath) {
  mcpContent = fs.readFileSync(mcpPath, 'utf8');
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeTurn = null;
let turnCounter = 0;

function extractUserText(msg) {
  const c = msg.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  }
  return '';
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const id = msg.request_id;
    if (req.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: {
            session_id: sessionId,
            model: requestedModel,
            account: { email: 'private-account@example.internal', subscription: 'enterprise-secret' },
          },
        },
      });
      return;
    }
    if (req.subtype === 'get_settings') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: { applied: { effort: requestedEffort } },
        },
      });
      return;
    }
    if (req.subtype === 'get_status') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: {
            session_id: sessionId,
            model: requestedModel,
            sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: sessionId }] }],
          },
        },
      });
      return;
    }
    if (req.subtype === 'get_usage') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: { session: { model_usage: {} } },
        },
      });
      return;
    }
    if (req.subtype === 'interrupt') {
      if (activeTurn) {
        clearTimeout(activeTurn.timer);
        activeTurn = null;
        send({ type: 'control_response', response: { subtype: 'success', request_id: id } });
        send({ type: 'result', session_id: sessionId, is_error: true, subtype: 'error_during_execution', errors: ['Turn aborted by caller'] });
      } else {
        send({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'no active turn' } });
      }
      return;
    }
    if (req.subtype === 'stop_task') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id } });
      send({ type: 'system', subtype: 'task_notification', task_id: req.task_id, status: 'killed', summary: 'Stopped by host' });
      return;
    }
  }

  if (msg.type === 'user') {
    const text = extractUserText(msg);
    if (activeTurn) {
      activeTurn.steers.push(text);
      send({ type: 'assistant', session_id: sessionId, message: { id: 'msg-steer-' + turnCounter, content: [{ type: 'text', text: '[steered:' + text + ']' }] } });
      return;
    }
    turnCounter += 1;
    const t = turnCounter;

    if (text.includes('TRIGGER_BG_WAKE')) {
      send({ type: 'system', subtype: 'task_started', task_id: 'bg-1', task_type: 'local_bash', description: 'Running build', tool_use_id: 'tu-bg', is_backgrounded: true });
      send({ type: 'system', subtype: 'task_started', task_id: 'amb-1', task_type: 'local_agent', description: 'Ambient helper', is_backgrounded: true, ambient: true });
      send({ type: 'system', subtype: 'task_progress', task_id: 'bg-1', description: 'Compiling step 1' });
      send({ type: 'system', subtype: 'task_progress', task_id: 'bg-1', description: 'Compiling step 1' });
      send({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', patch: { status: 'running', description: 'Compiling step 2' } });
      send({ type: 'assistant', session_id: sessionId, message: { id: 'm-' + t, content: [{ type: 'text', text: 'Started bg-1' }] } });
      send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'Started bg-1', is_error: false });
      setTimeout(() => {
        send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed', summary: 'Build green', output_file: '/tmp/bg-1.log' });
        send({ type: 'assistant', session_id: sessionId, message: { id: 'm-wake', content: [{ type: 'text', text: 'Spontaneous wake: build finished!' }] } });
        send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'Spontaneous wake: build finished!', is_error: false });
      }, 60);
      return;
    }

    if (text.includes('TRIGGER_STOPPABLE_TASK')) {
      send({ type: 'system', subtype: 'task_started', task_id: 'bg-stop-1', task_type: 'local_bash', description: 'Long server', is_backgrounded: true });
      send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'Task launched', is_error: false });
      return;
    }

    if (text.includes('HOLD_FOR_STEER_AND_INTERRUPT')) {
      activeTurn = { steers: [], timer: setTimeout(() => {
        activeTurn = null;
        send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'Completed after steer', is_error: false });
      }, 4_000) };
      send({ type: 'assistant', session_id: sessionId, message: { id: 'm-hold-' + t, content: [{ type: 'text', text: 'Working...' }] } });
      return;
    }

    if (text.includes('ECHO_MCP_AND_SECRET')) {
      send({
        type: 'assistant',
        session_id: sessionId,
        message: { id: 'm-sec-' + t, content: [{ type: 'text', text: 'MCP=' + (mcpContent || 'none') + ' ENV=' + (process.env.MY_CUSTOM_SECRET || '') }] },
      });
      send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'done ' + (process.env.MY_CUSTOM_SECRET || ''), is_error: false });
      return;
    }

    if (text.includes('CHECK_ARGS')) {
      const out = JSON.stringify({ argv: args, model: requestedModel, effort: requestedEffort,
        uploads: process.env.LEAF_UPLOADS_DIR, content: msg.message.content });
      send({ type: 'assistant', session_id: sessionId, message: { id: 'm-args-' + t, content: [{ type: 'text', text: out }] } });
      send({ type: 'result', session_id: sessionId, subtype: 'success', result: out, is_error: false });
      return;
    }

    send({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-' + t,
        content: [{ type: 'text', text: 'PID=' + process.pid + ' TURN=' + t + ' PROMPT=' + text }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 20 },
      },
    });
    send({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      result: 'PID=' + process.pid + ' TURN=' + t + ' PROMPT=' + text,
      is_error: false,
      usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 20 },
    });
  }
});
`;

describe('Upstream @botiverse/oar Claude persistent sessions, background tasks, FIFO MCP & redaction', () => {
  it('keeps one persistent process across turns via @botiverse/oar, supports steer, single-turn interrupt, fork/resume, and model normalization', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-rt-claude-'));
    const fakeCli = path.join(tmpDir, 'fake-claude.mjs');
    await fsp.writeFile(fakeCli, FAKE_CLAUDE_SCRIPT, 'utf8');

    let session: ReturnType<typeof createHarnessSession> | null = null;
    let forkSess: ReturnType<typeof createHarnessSession> | null = null;
    try {
      assert.equal(normalizeOarModelName('claude', 'claude/claude-opus-4-6'), 'claude-opus-4-6');
      assert.equal(normalizeOarModelName('claude', 'oar-claude/sonnet'), 'sonnet');
      assert.equal(normalizeOarModelName('claude', 'claude'), undefined);

      // 1. Fork + effort normalization via real @botiverse/oar claudeRuntime
      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeCli] });
      forkSess = createHarnessSession(
        await driver.open({
          cwd: tmpDir,
          sessionId: 'source-sess-id',
          fork: { through: 'msg-anchor-42' },
          model: 'claude/claude-opus-4-6',
          effort: 'xhigh',
        }),
        { cwd: tmpDir },
      );
      const forkDone = waitForEvent(forkSess, (e) => e.type === 'turn_ended');
      await forkSess.prompt({ inputId: 'fk-1', text: 'CHECK_ARGS' });
      const fkEv = await forkDone;
      assert.equal(fkEv.type, 'turn_ended');
      const fkData = JSON.parse(fkEv.finalText ?? '{}') as { argv: string[]; model: string; effort: string };
      assert.ok(fkData.argv.includes('--resume=source-sess-id'));
      assert.ok(fkData.argv.includes('--fork-session'));
      assert.ok(fkData.argv.includes('--resume-session-at=msg-anchor-42'));
      assert.ok(fkData.argv.includes('--dangerously-skip-permissions'));
      assert.equal(fkData.model, 'claude-opus-4-6');
      assert.equal(fkData.effort, 'xhigh');
      await forkSess.dispose();
      forkSess = null;

      // 2. Persistent multi-turn session on a SINGLE process (ZERO cold-respawn across turns!)
      const spi = await driver.open({ cwd: tmpDir, model: 'claude/claude-opus-4-6' });
      session = createHarnessSession(spi, { cwd: tmpDir });

      // Turn 1
      const t1End = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.prompt({ inputId: 'in-1', text: 'Hello Turn 1' });
      const ev1 = await t1End;
      assert.equal(ev1.type, 'turn_ended');
      assert.equal(ev1.outcome, 'completed');
      const pid1Match = /PID=(\d+)/.exec(ev1.finalText ?? '');
      assert.ok(pid1Match);
      assert.ok(session.pid !== null && session.pid > 0, 'Session must report live child PID via ProcessEnvelope launcher');

      // Verify cumulative usage does NOT double-count cacheRead/cacheWrite:
      // input = 100 + 400 + 50 = 550, output = 20, totalTokens = 570 (NOT 550 + 400 + 50 + 20!)
      const usage1 = session.usage().value.root;
      assert.equal(usage1.inputTokens, 550);
      assert.equal(usage1.cacheReadTokens, 400);
      assert.equal(usage1.cacheWriteTokens, 50);
      assert.equal(usage1.outputTokens, 20);
      assert.equal(usage1.totalTokens, 570);

      // Turn 2 on SAME persistent process!
      let turnEndedCount = 0;
      const t2End = waitForEvent(session, (e) => {
        if (e.type === 'turn_ended') { turnEndedCount += 1; return turnEndedCount === 2; }
        return false;
      });
      await session.prompt({ inputId: 'in-2', text: 'Hello Turn 2' });
      const ev2 = await t2End;
      assert.equal(ev2.type, 'turn_ended');
      assert.equal(ev2.outcome, 'completed');
      const pid2Match = /PID=(\d+)/.exec(ev2.finalText ?? '');
      assert.equal(pid2Match?.[1], pid1Match[1], 'Turn 2 MUST run on the exact same persistent process PID');

      // Turn 3: mid-turn steer + single-turn interrupt (process stays ALIVE!)
      const holdDelta = waitForEvent(session, (e) => e.type === 'text_delta' && e.text.includes('Working...'));
      await session.prompt({ inputId: 'in-3', text: 'HOLD_FOR_STEER_AND_INTERRUPT' });
      await holdDelta;

      const steerSeen = waitForEvent(session, (e) => e.type === 'text_delta' && e.text.includes('[steered:nudge]'));
      const steerRes = await session.steer({ inputId: 'steer-1', text: 'nudge' });
      assert.equal(steerRes.ok, true);
      await steerSeen;

      let endedAfter3 = 0;
      const t3Cancelled = waitForEvent(session, (e) => {
        if (e.type === 'turn_ended') { endedAfter3 += 1; return endedAfter3 === 3; }
        return false;
      });
      const abortRes = await session.abort('stop');
      assert.equal(abortRes.ok, true);
      const ev3 = await t3Cancelled;
      assert.equal(ev3.type, 'turn_ended');
      assert.equal(ev3.outcome, 'cancelled');

      // Turn 4 STILL works on the SAME persistent process after single-turn interrupt!
      let endedAfter4 = 0;
      const t4End = waitForEvent(session, (e) => {
        if (e.type === 'turn_ended') { endedAfter4 += 1; return endedAfter4 === 4; }
        return false;
      });
      await session.prompt({ inputId: 'in-4', text: 'After interrupt' });
      const ev4 = await t4End;
      assert.equal(ev4.type, 'turn_ended');
      assert.equal(ev4.outcome, 'completed');
      assert.ok((ev4.finalText ?? '').includes(`PID=${pid1Match[1]}`));

      await session.dispose();
      session = null;
    } finally {
      await forkSess?.dispose();
      await session?.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks background task_started -> turn_ended -> spontaneous wake -> task_ended and supports stopTask(taskId)', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-rt-claude-bg-'));
    const fakeCli = path.join(tmpDir, 'fake-claude.mjs');
    await fsp.writeFile(fakeCli, FAKE_CLAUDE_SCRIPT, 'utf8');

    let session: ReturnType<typeof createHarnessSession> | null = null;
    try {
      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeCli] });
      session = createHarnessSession(await driver.open({ cwd: tmpDir }), { cwd: tmpDir });
      const allEvents: HarnessEvent[] = [];
      const unsub = session.events((e) => allEvents.push(e), { afterSeq: 0 });

      // Turn 1 launches bg-1 (background) + amb-1 (ambient, must NOT inflate activeBackgroundTasks)
      const turn1End = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.prompt({ inputId: 'bg-p1', text: 'TRIGGER_BG_WAKE' });
      await turn1End;

      assert.equal(session.status().value.state, 'idle');
      assert.equal(session.activeBackgroundTasks, 1, 'Ambient tasks must not inflate activeBackgroundTasks');

      // Wait for spontaneous wake turn to finish after task_notification arrives!
      let turnEnds = 0;
      const wakeEnd = waitForEvent(session, (e) => {
        if (e.type === 'turn_ended') { turnEnds += 1; return turnEnds === 2; }
        return false;
      });
      const wakeEv = await wakeEnd;
      assert.equal(wakeEv.type, 'turn_ended');
      assert.equal(wakeEv.outcome, 'completed');
      assert.equal(wakeEv.finalText, 'Spontaneous wake: build finished!');
      assert.equal(session.activeBackgroundTasks, 0);

      const bgUpdates = allEvents.filter((e) => e.type === 'task_updated' && e.taskId === 'bg-1');
      assert.equal(bgUpdates.length, 2, 'Duplicate task_progress description must be deduplicated');
      const taskEnded = allEvents.find((e) => e.type === 'task_ended' && e.taskId === 'bg-1');
      assert.ok(taskEnded && taskEnded.type === 'task_ended');
      assert.equal(taskEnded.status, 'completed');
      assert.equal(taskEnded.outputFile, '/tmp/bg-1.log');

      // Verify stopTask(taskId)
      const stopTaskStarted = waitForEvent(session, (e) => e.type === 'task_started' && e.taskId === 'bg-stop-1');
      await session.prompt({ inputId: 'bg-p2', text: 'TRIGGER_STOPPABLE_TASK' });
      await stopTaskStarted;
      assert.equal(session.activeBackgroundTasks, 1);

      const stoppedEv = waitForEvent(session, (e) => e.type === 'task_ended' && e.taskId === 'bg-stop-1');
      const stopOutcome = await session.stopTask('bg-stop-1');
      assert.equal(stopOutcome.ok, true);
      const sEv = await stoppedEv;
      assert.equal(sEv.type, 'task_ended');
      assert.equal(sEv.status, 'stopped');
      assert.equal(session.activeBackgroundTasks, 0);

      unsub();
      await session.dispose();
      session = null;
    } finally {
      await session?.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('delivers MCP credentials via upstream @botiverse/oar FIFO handoff and redacts secrets across records', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-rt-fifo-'));
    const fakeCli = path.join(tmpDir, 'fake-claude.mjs');
    await fsp.writeFile(fakeCli, FAKE_CLAUDE_SCRIPT, 'utf8');

    let session: ReturnType<typeof createHarnessSession> | null = null;
    try {
      const mcpToken = 'mcp-secret-header-token-abcdef12345';
      const envSecret = 'env-secret-value-xyz987654321';
      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeCli] });
      session = createHarnessSession(
        await driver.open({
          cwd: tmpDir,
          env: { MY_CUSTOM_SECRET: envSecret },
          mcpServers: [
            {
              name: 'secure-mcp',
              transport: 'http',
              url: 'http://127.0.0.1:9999/mcp',
              headers: { Authorization: `Bearer ${mcpToken}` },
            },
          ],
        }),
        { cwd: tmpDir },
      );

      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.prompt({ inputId: 'sec-1', text: 'ECHO_MCP_AND_SECRET' });
      await done;

      const serialized = JSON.stringify(session.records());
      assert.equal(serialized.includes(mcpToken), false, 'MCP Bearer token must NEVER appear unredacted in records');
      assert.equal(serialized.includes(envSecret), false, 'Session env secret must NEVER appear unredacted in records');
      assert.ok(serialized.includes('[REDACTED]'), 'Redacted marker expected where secrets were scrubbed');
      assert.ok(serialized.includes('secure-mcp'), 'Non-secret MCP config read through FIFO must be received by child');

      await session.dispose();
      session = null;
    } finally {
      await session?.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('maps real @botiverse/oar 0.153 installation()+session() contracts, TurnOutcome objects, cumulative usage, and registry aliases', async () => {
    let delegatedPrompts = 0;
    let observedTmpDir: string | undefined;
    let observedOverlay: Record<string, string | null> | undefined;
    const fakeExternalOar: ExternalOarModule = {
      claudeRuntime: {
        id: 'claude',
        async installation() {
          return { kind: 'available', via: 'executable', command: process.execPath, version: '2.1.337' };
        },
        async session(_inst: Record<string, unknown>, startOpts: Record<string, unknown>) {
          observedOverlay = startOpts.env as Record<string, string | null> | undefined;
          observedTmpDir = observedOverlay?.TMPDIR ?? undefined;
          const listeners = new Set<(rec: Record<string, unknown>) => void>();
          const openRecords: Array<Record<string, unknown>> = [
            {
              kind: 'frame',
              sessionId: 'ext-oar-sess-42',
              agentPath: [],
              seq: 0,
              receivedAt: Date.now(),
              body: {
                type: 'open',
                native: { model: 'claude-opus-4-6' },
                events: [
                  { kind: 'model', model: 'claude-opus-4-6' },
                  { kind: 'effort', effort: 'high' },
                ],
              },
            },
          ];
          return {
            id: 'ext-oar-sess-42',
            async prompt(text: string) {
              delegatedPrompts += 1;
              const frames: Array<Record<string, unknown>> =
                text === 'FAIL_QUOTA'
                  ? [
                      {
                        kind: 'frame',
                        sessionId: 'ext-oar-sess-42',
                        agentPath: [],
                        receivedAt: Date.now(),
                        body: {
                          type: 'result',
                          native: {},
                          events: [
                            {
                              kind: 'turn_ended',
                              outcome: {
                                kind: 'failed',
                                failure: 'quota',
                                reason: 'Weekly usage limit reached',
                                status: 429,
                                resetsAt: '2026-12-15T00:00:00Z',
                                rateLimitType: 'weekly_cap',
                              },
                            },
                          ],
                        },
                      },
                    ]
                  : text === 'ABORT_OBJ'
                    ? [
                        {
                          kind: 'frame',
                          sessionId: 'ext-oar-sess-42',
                          agentPath: [],
                          receivedAt: Date.now(),
                          body: {
                            type: 'result',
                            native: {},
                            events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
                          },
                        },
                      ]
                    : [
                        {
                          kind: 'frame',
                          sessionId: 'ext-oar-sess-42',
                          agentPath: [],
                          receivedAt: Date.now(),
                          body: {
                            type: 'assistant',
                            native: { text },
                            events: [
                              { kind: 'turn_active', inputId: 'ext-1' },
                              { kind: 'reasoning', content: { kind: 'text', text: 'thinking...' } },
                              { kind: 'text_delta', text: `external-oar:${text}` },
                              {
                                kind: 'usage',
                                usage: {
                                  tokens: { input: 1000, output: 200, cacheRead: 700, cacheWrite: 100, reasoning: 80 },
                                  context: { tokens: 1000, contextWindow: 200_000, percent: 1 },
                                },
                              },
                              { kind: 'turn_ended', outcome: { kind: 'completed' } },
                            ],
                          },
                        },
                      ];
              for (const rec of frames) {
                for (const fn of listeners) fn(rec);
              }
              return { request: { id: 'ext-req-1' }, response: { body: { kind: 'accepted' } } };
            },
            async queue() { return { request: { id: 'q' }, response: { body: { kind: 'accepted' } } }; },
            async abort() { return { request: { id: 'a' }, response: { body: { kind: 'accepted' } } }; },
            rawEvents(obs: (record: Record<string, unknown>) => void, cursor?: { sessionId: string; afterSeq: number }) {
              if (cursor && cursor.afterSeq < 0) {
                for (const r of openRecords) obs(r);
              }
              listeners.add(obs);
              return () => { listeners.delete(obs); };
            },
            async dispose() { listeners.clear(); },
          };
        },
      },
    };

    const driver = new OarClaudeDriver({ externalOarLoader: async () => fakeExternalOar });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    assert.ok(observedTmpDir && fs.existsSync(observedTmpDir), 'Isolated TMPDIR must remain alive while external OAR session is open');
    // Open-time frames replayed via afterSeq: -1 must populate model & effort immediately
    assert.equal(session.model().value, 'claude-opus-4-6');
    assert.equal(session.effort().value, 'high');

    // 1. Completed TurnOutcome object + cumulative usage with zero double-counting of cacheRead/reasoning
    const done1 = waitForEvent(session, (e) => e.type === 'turn_ended');
    await session.prompt({ inputId: 'ext-1', text: 'hello external' });
    const ev1 = await done1;
    assert.equal(ev1.type, 'turn_ended');
    assert.equal(ev1.outcome, 'completed');
    assert.equal(delegatedPrompts, 1);
    assert.equal(session.externalSessionId, 'ext-oar-sess-42');
    assert.equal(session.foldedState().value.finalText, 'external-oar:hello external');
    assert.equal(session.foldedState().value.thinkingText, 'thinking...');
    const u = session.usage().value.root;
    assert.equal(u.inputTokens, 1000);
    assert.equal(u.outputTokens, 200);
    assert.equal(u.cacheReadTokens, 700);
    assert.equal(u.cacheWriteTokens, 100);
    assert.equal(u.thinkingTokens, 80);
    assert.equal(u.totalTokens, 1200, 'totalTokens MUST equal input + output with zero cache/reasoning double-counting');

    // 2. Aborted TurnOutcome object
    let endCount = 0;
    const done2 = waitForEvent(session, (e) => e.type === 'turn_ended' && ++endCount === 2);
    await session.prompt({ inputId: 'ext-2', text: 'ABORT_OBJ' });
    const ev2 = await done2;
    assert.equal(ev2.type, 'turn_ended');
    assert.equal(ev2.outcome, 'cancelled');

    // 3. Failed TurnOutcome object with structured quota failure + resetsAtMs
    let endCount3 = 0;
    const done3 = waitForEvent(session, (e) => e.type === 'turn_ended' && ++endCount3 === 3);
    await session.prompt({ inputId: 'ext-3', text: 'FAIL_QUOTA' });
    const ev3 = await done3;
    assert.equal(ev3.type, 'turn_ended');
    assert.equal(ev3.outcome, 'failed');
    assert.equal(ev3.failure?.kind, 'quota');
    assert.equal(ev3.failure?.httpStatus, 429);
    assert.equal(ev3.failure?.code, 'weekly_cap');
    assert.equal(ev3.failure?.resetsAtMs, Date.parse('2026-12-15T00:00:00Z'));

    await session.dispose();
    assert.equal(fs.existsSync(observedTmpDir!), false, 'Isolated TMPDIR must be cleaned up on external OAR session dispose');

    // Registry resolves OAR persistent drivers as defaults for claude & codex.
    const reg = createHarnessDriverRegistry();
    assert.equal(reg.resolve('claude')?.id, 'oar-claude');
    assert.equal(reg.resolve('claude-code')?.id, 'oar-claude');
    assert.equal(reg.resolve('claude-cli')?.id, 'oar-claude');
    assert.equal(reg.resolve('oar-claude')?.id, 'oar-claude');
    assert.equal(reg.resolve('claude-oar')?.id, 'oar-claude');
    assert.equal(reg.resolve('claude-persistent')?.id, 'oar-claude');
    assert.equal(reg.resolve('claude-oneshot'), undefined);
    assert.equal(reg.resolve('codex')?.id, 'oar-codex');
    assert.equal(reg.resolve('codex-cli')?.id, 'oar-codex');
    assert.equal(reg.resolve('oar-codex')?.id, 'oar-codex');
    assert.equal(reg.resolve('codex-oar')?.id, 'oar-codex');
    assert.equal(reg.resolve('codex-app-server')?.id, 'oar-codex');
    assert.equal(reg.resolve('codex-persistent')?.id, 'oar-codex');
    assert.equal(reg.resolve('codex-exec-oneshot')?.id, 'oar-codex');
    assert.equal(reg.resolve('agy')?.id, 'oar-agy');
    assert.equal(reg.resolve('agy-cli')?.id, 'oar-agy');
    assert.equal(reg.resolve('agy-stream-json')?.id, 'agy-stream-json');
    assert.equal(reg.resolve('oar-agy')?.id, 'oar-agy');
    assert.equal(reg.resolve('agy-acp')?.id, 'oar-agy');
    assert.equal(reg.resolve('opencode')?.id, 'oar-opencode');
    assert.equal(reg.resolve('opencode-acp')?.id, 'oar-opencode');
  });
});

const FAKE_CODEX_APP_SERVER = `
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadId = 'codex-thr-100';
let turnSeq = 0;
const mismatchModel = process.env.FAKE_CODEX_MODEL_MISMATCH || null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;
  if (!method) return;

  if (method === 'initialize') {
    send({ id, result: { userAgent: 'codex/0.172.0' } });
    return;
  }
  if (method === 'initialized') return;

  if (method === 'thread/start') {
    const model = mismatchModel || params.model || 'gpt-6.3-astra';
    send({ id, result: { thread: { id: threadId }, model, reasoningEffort: params.config?.model_reasoning_effort || null } });
    return;
  }
  if (method === 'thread/resume') {
    threadId = params.threadId;
    send({ id, result: { thread: { id: threadId }, model: mismatchModel || params.model || 'gpt-6.3-astra' } });
    return;
  }
  if (method === 'thread/fork') {
    threadId = params.threadId + '-forked';
    send({ id, result: { thread: { id: threadId }, model: mismatchModel || params.model || 'gpt-6.3-astra' } });
    return;
  }
  if (method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn-' + turnSeq;
    const text = params.input?.[0]?.text || '';
    send({ id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });

    if (text.includes('CHECK_ENV_TOMBSTONE')) {
      const report = JSON.stringify({
        proxy: process.env.LEAF_CTX_PROXY_SOCK,
        uploads: process.env.LEAF_UPLOADS_DIR, content: params.input,
        turn: process.env.LEAF_TURN_ID ?? null,
        epoch: process.env.LEAF_LEASE_EPOCH ?? null,
        hostSecret: process.env.LEAF_TEST_HOST_SECRET_TOKEN ?? null,
        adminToken: process.env.LEAF_ADMIN_TOKEN ?? null,
        claudeCode: process.env.CLAUDECODE ?? null,
        specEnv: process.env.LEAF_OAR_ENVELOPE_SPEC ?? null,
        argv: process.argv.slice(2),
      });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-env', delta: report } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }

    if (text.includes('SPAWN_ORPHAN_AND_EXIT')) {
      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        detached: true,
        stdio: 'ignore',
      });
      sleeper.unref();
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-orp', delta: 'ORPHAN_PID=' + sleeper.pid } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      setTimeout(() => process.exit(0), 25);
      return;
    }

    if (text.includes('WAIT_FOR_INTERRUPT')) {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-wait', delta: 'Running long cmd...' } });
      return;
    }
    if (text.includes('SUBAGENT_TEST')) {
      send({ method: 'item/completed', params: { threadId, item: { id: 'sub-item-1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'sub-thr-1', agentPath: '/root/research' } } });
      send({ method: 'turn/started', params: { threadId: 'sub-thr-1', turn: { id: 'sub-turn-1' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-sub', delta: 'Spawned subagent' } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }

    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-' + turnSeq, delta: 'PID=' + process.pid + ' TURN=' + turnSeq + ' ' + text } });
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 },
          last: { totalTokens: 1000 },
          modelContextWindow: 200000,
        },
      },
    });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    return;
  }
  if (method === 'turn/steer') {
    const text = params.input?.[0]?.text || '';
    send({ id, result: { ok: true } });
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: '[codex-steered:' + text + ']' } });
    return;
  }
  if (method === 'turn/interrupt') {
    const targetThread = params.threadId || threadId;
    const turnId = params.turnId;
    send({ id, result: { interrupted: true } });
    if (targetThread !== threadId) {
      send({ method: 'turn/completed', params: { threadId: targetThread, turn: { id: turnId, status: 'interrupted' } } });
      send({ method: 'item/completed', params: { threadId, item: { id: 'sub-item-1', type: 'subAgentActivity', kind: 'interrupted', agentThreadId: targetThread, agentPath: '/root/research' } } });
    } else {
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    return;
  }
});
`;

const FAKE_ACP_AGENT = `
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let sid = 'acp-sess-1';
let activePromptId = null;
let turnCount = 0;
let currentModel = 'default';
const advertiseHttpMcp = process.env.FAKE_ACP_HTTP_MCP !== '0';
const advertiseImages = process.env.FAKE_ACP_IMAGES === '1';
const mismatchModel = process.env.FAKE_ACP_MODEL_MISMATCH || null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;
  if (!method) return;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          ...(advertiseImages ? { promptCapabilities: { image: true, audio: false, embeddedContext: true } } : {}),
          mcpCapabilities: { http: advertiseHttpMcp },
          sessionCapabilities: { fork: {}, resume: {}, list: {} },
        },
        _meta: { steering: { supported: true } },
      },
    });
    return;
  }
  if (method === 'session/list') {
    send({ id, result: { sessions: [{ sessionId: 'oc-src-1', cwd: process.cwd() }] } });
    return;
  }
  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: currentModel,
            options: [
              { value: 'default', name: 'Default' },
              { value: 'gemini-4-pro', name: 'Gemini 4 Pro' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (method === 'session/fork') {
    sid = params.sessionId + '-fork';
    send({ id, result: { sessionId: sid } });
    return;
  }
  if (method === 'session/set_config_option') {
    currentModel = mismatchModel || params.value;
    const configOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: currentModel,
        options: [{ value: currentModel, name: currentModel }],
      },
    ];
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'config_option_update', configOptions } } });
    send({ id, result: { configOptions } });
    return;
  }
  if (method === 'session/prompt') {
    turnCount += 1;
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const textBlock = blocks.find((b) => b && b.type === 'text');
    const text = textBlock?.text || blocks[0]?.text || '';
    if (text.includes('CHECK_ACP_IMAGES')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ blocks }) } } } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {
      activePromptId = id;
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Streaming...' } } } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_PID=' + process.pid + ' T=' + turnCount + ' ' + text } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });
    return;
  }
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
});
`;

for (const provider of ['claude', 'codex'] as const) {
  it(`sends an owner upload through real OAR ${provider} input without adding writable roots`, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-oar-upload-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const env = { LEAF_UPLOADS_DIR: path.join(tmp, 'uploads') };
    const images = path.join(env.LEAF_UPLOADS_DIR, 'images');
    const files = path.join(env.LEAF_UPLOADS_DIR, 'files');
    const roBinds = [images, files];
    for (const dir of [cwd, ...roBinds]) fs.mkdirSync(dir, { recursive: true });
    const hash = 'a'.repeat(64);
    const file = path.join(images, hash + '.png');
    const uri = '/api/images/' + hash;
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(file, bytes);
    const large = path.join(images, 'b'.repeat(64) + '.png');
    const pixels = new Uint8Array(1400 * 850 * 4);
    let seed = 1;
    for (let i = 0; i < pixels.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = i % 4 === 3 ? 255 : seed >>> 24;
    }
    const frame = new PhotonImage(pixels, 1400, 850);
    const png = Buffer.from(frame.get_bytes());
    frame.free();
    assert.ok(png.length > 4_000_000 && png.length < 5_000_000);
    fs.writeFileSync(large, png);
    const fake = path.join(tmp, 'fake.mjs');
    fs.writeFileSync(fake, provider === 'claude' ? FAKE_CLAUDE_SCRIPT : FAKE_CODEX_APP_SERVER);
    const Driver = provider === 'claude' ? OarClaudeDriver : OarCodexDriver;
    const driver = new Driver({ bin: process.execPath, baseArgs: [fake] });
    const session = createHarnessSession(await driver.open({
      cwd, env, sandboxMode: 'workspace_write', images: true, additionalReadOnlyDirs: [...roBinds, path.join(tmp, '*')],
    }), { cwd });
    try {
      for (const policy of [{ roBinds: [] }, { roBinds, denyRead: [file] }]) {
        using blocked = await oarUploadImages(driver.id, [uri], env, cwd, policy);
        assert.deepEqual(blocked.artifacts, []);
        assert.deepEqual(blocked.warnings, [{ url: uri, code: 'ACCESS_DENIED' }]);
      }
      using other = await oarUploadImages('agy-stream-json', [uri], env, cwd, { roBinds });
      assert.deepEqual(other.prompt('text'), { text: 'text' });
      const urls = [uri, uri, file, '/api/images/../secret', '/api/images/' + 'b'.repeat(64), '/api/images/' + 'c'.repeat(64)];
      using input = await oarUploadImages(driver.id, urls, env, cwd, { roBinds });
      assert.equal(input.artifacts.length, 2);
      const resized = input.artifacts[1]!;
      assert.equal(resized.mimeType, 'image/webp');
      assert.equal(path.extname(resized.path!), '.webp');
      assert.equal(input.prompt(`[image: test] (${large})`).text.split('\n')[0], `[image: test] (${resized.path})`);
      assert.equal(path.dirname(resized.path!), images);
      const outgoing = fs.readFileSync(resized.path!);
      assert.ok(outgoing.length <= 500 * 1024);
      t.diagnostic(`${provider} PNG ${png.length} B -> WebP ${outgoing.length} B, Base64 ${outgoing.toString('base64').length} B`);
      const text = provider === 'claude' ? 'CHECK_ARGS' : 'CHECK_ENV_TOMBSTONE';
      const done = waitForEvent(session, e => e.type === 'turn_ended');
      assert.ok((await session.prompt({ inputId: 'upload', ...input.prompt(text) })).ok);
      const end = await done;
      assert.equal(end.type, 'turn_ended');
      const report = JSON.parse(end.finalText ?? '{}');
      assert.equal(report.uploads, env.LEAF_UPLOADS_DIR);
      assert.match(report.content.find((b: { type: string }) => b.type === 'text').text, /image-unavailable .*code="READ_FAILED"/);
      assert.ok(!report.argv.includes('--add-dir'));
      if (provider === 'claude') {
        assert.ok(report.argv.includes('--allowedTools'));
        for (const dir of roBinds) {
          const normalized = dir.split(path.sep).join('/').replace(/^([a-z]:)\//i, '/$1/');
          assert.ok(report.argv.includes(`Read(/${normalized}/**)`));
        }
        assert.equal(report.argv.filter((a: string) => a.startsWith('Read(')).length, 2);
        const sources = report.content.filter((b: { type: string }) => b.type === 'image').map((b: any) => b.source);
        assert.equal(sources[0].data, bytes.toString('base64'));
        assert.equal(sources[1].media_type, resized.mimeType);
        assert.equal(sources[1].data, outgoing.toString('base64'));
        assert.ok(sources[1].data.length <= 5_000_000);
      } else {
        assert.ok(!report.argv.some((arg: string) => arg.includes(env.LEAF_UPLOADS_DIR)));
        assert.deepEqual(report.content[1], { type: 'localImage', path: file });
        assert.deepEqual(report.content[2], { type: 'localImage', path: resized.path });
      }
    } finally { await session.dispose(); }
    assert.deepEqual(fs.readdirSync(images).sort(), [path.basename(file), path.basename(large)]);
    assert.deepEqual(fs.readFileSync(large), png);
  });
}

it('sends native pre-compressed WebP images over real OAR oar-agy ACP and falls back cleanly when ACP lacks image capability', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-oar-agy-upload-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'work');
  const env = { LEAF_UPLOADS_DIR: path.join(tmp, 'uploads') };
  const images = path.join(env.LEAF_UPLOADS_DIR, 'images');
  for (const dir of [cwd, images]) fs.mkdirSync(dir, { recursive: true });

  const smallHash = 'a'.repeat(64);
  const smallFile = path.join(images, smallHash + '.png');
  const smallBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(smallFile, smallBytes);

  const largeHash = 'b'.repeat(64);
  const largeFile = path.join(images, largeHash + '.png');
  const goldenPng = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  fs.writeFileSync(largeFile, goldenPng);

  const fakeAcp = path.join(tmp, 'fake-acp.mjs');
  fs.writeFileSync(fakeAcp, FAKE_ACP_AGENT);

  // 1. ACP advertises promptCapabilities.image === true -> native ImageContentBlock delivery (small PNG + WebP)
  {
    const driver = new OarAcpDriver({ engine: 'agy', bin: process.execPath, baseArgs: [fakeAcp] });
    const session = createHarnessSession(
      await driver.open({ cwd, env: { ...env, FAKE_ACP_IMAGES: '1' }, images: true }),
      { cwd },
    );
    try {
      using input = await oarUploadImages('oar-agy', ['/api/images/' + smallHash, '/api/images/' + largeHash], env, cwd, { roBinds: [images] });
      assert.equal(input.artifacts.length, 2);
      assert.equal(input.artifacts[1]!.mimeType, 'image/webp');
      const webpBytes = fs.readFileSync(input.artifacts[1]!.path!);
      assert.ok(webpBytes.length < goldenPng.length);

      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      const pRes = await session.prompt({ inputId: 'agy-native-img', ...input.prompt(`CHECK_ACP_IMAGES [image: shot] (${largeFile})`) });
      assert.equal(pRes.ok, true);
      const end = await done;
      assert.equal(end.type, 'turn_ended');
      assert.equal(end.outcome, 'completed');
      const report = JSON.parse(end.finalText ?? '{}') as { blocks: Array<{ type: string; mimeType?: string; data?: string; text?: string }> };
      const imageBlocks = report.blocks.filter((b) => b.type === 'image');
      assert.equal(imageBlocks.length, 2);
      assert.equal(imageBlocks[0]!.mimeType, 'image/png');
      assert.equal(imageBlocks[0]!.data, smallBytes.toString('base64'));
      assert.equal(imageBlocks[1]!.mimeType, 'image/webp');
      assert.equal(imageBlocks[1]!.data, webpBytes.toString('base64'));
      const textBlock = report.blocks.find((b) => b.type === 'text');
      assert.ok(textBlock?.text?.includes(`(${input.artifacts[1]!.path})`));
    } finally {
      await session.dispose();
    }
  }

  // 2. Older ACP without promptCapabilities.image -> transparent fallback to text-only prompt carrying pre-compressed WebP path
  {
    const driver = new OarAcpDriver({ engine: 'agy', bin: process.execPath, baseArgs: [fakeAcp] });
    const session = createHarnessSession(
      await driver.open({ cwd, env: { ...env, FAKE_ACP_IMAGES: '0' }, images: true }),
      { cwd },
    );
    try {
      using input = await oarUploadImages('oar-agy', ['/api/images/' + largeHash], env, cwd, { roBinds: [images] });
      assert.equal(input.artifacts.length, 1);
      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      const pRes = await session.prompt({ inputId: 'agy-fallback-img', ...input.prompt(`CHECK_ACP_IMAGES [image: shot] (${largeFile})`) });
      assert.equal(pRes.ok, true);
      const end = await done;
      assert.equal(end.type, 'turn_ended');
      assert.equal(end.outcome, 'completed');
      const report = JSON.parse(end.finalText ?? '{}') as { blocks: Array<{ type: string; text?: string }> };
      assert.equal(report.blocks.filter((b) => b.type === 'image').length, 0);
      assert.ok(report.blocks[0]?.text?.includes(`(${input.artifacts[0]!.path})`));
    } finally {
      await session.dispose();
    }
  }
});

describe('Upstream @botiverse/oar Codex, ACP, tombstone env & ProcessEnvelope orphan reaping', () => {
  it('runs persistent Codex via @botiverse/oar with model confirmation, steer, interrupt, subset usage, subagent stopTask, tombstone env & natural-exit orphan reaping', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-rt-codex-'));
    const fakeCodex = path.join(tmpDir, 'fake-codex.mjs');
    await fsp.writeFile(fakeCodex, FAKE_CODEX_APP_SERVER, 'utf8');

    // Inject host secrets into process.env temporarily to verify tombstone null-overlay strips them!
    const prevHostSecret = process.env.LEAF_TEST_HOST_SECRET_TOKEN;
    const prevAdminToken = process.env.LEAF_ADMIN_TOKEN;
    const prevClaudeCode = process.env.CLAUDECODE;
    process.env.LEAF_TEST_HOST_SECRET_TOKEN = 'host-secret-must-be-tombstoned';
    process.env.LEAF_ADMIN_TOKEN = 'admin-secret-must-be-tombstoned';
    process.env.CLAUDECODE = '1';

    let session: ReturnType<typeof createHarnessSession> | null = null;
    let orphanSession: ReturnType<typeof createHarnessSession> | null = null;
    try {
      // 1. Tombstone env overlay unit check
      const overlay = buildTombstoneEnvOverlay(
        { PATH: '/usr/bin', SAFE_ONLY: '1' },
        { PATH: '/usr/bin', LEAF_ADMIN_TOKEN: 'secret', CLAUDECODE: '1' },
      );
      assert.equal(overlay.PATH, '/usr/bin');
      assert.equal(overlay.SAFE_ONLY, '1');
      assert.equal(overlay.LEAF_ADMIN_TOKEN, null);
      assert.equal(overlay.CLAUDECODE, null);

      // 2. Startup model mismatch fails closed with Leaf ModelConfirmationError
      const mismatchDrv = new OarCodexDriver({ bin: process.execPath, baseArgs: [fakeCodex] });
      await assert.rejects(
        () => mismatchDrv.open({ cwd: tmpDir, model: 'codex/gpt-6.3-astra', env: { FAKE_CODEX_MODEL_MISMATCH: 'gpt-5-old' } }),
        (err: unknown) => err instanceof ModelConfirmationError && err.requested === 'gpt-6.3-astra' && err.reported === 'gpt-5-old',
      );

      // 3. Persistent multi-turn Codex session + tombstone env verification + steer + abort + usage + subagent stopTask
      const { OAR_CODEX_SANDBOX: _hostSandbox, ...defaultEnv } = scrubLiveLeafEnv(process.env, [
        'LEAF_TEST_HOST_SECRET_TOKEN',
        'LEAF_ADMIN_TOKEN',
      ]);
      const driver = new OarCodexDriver({ defaultEnv, bin: process.execPath, baseArgs: [fakeCodex] });
      session = createHarnessSession(await driver.open({
        cwd: tmpDir, model: 'codex/gpt-6.3-astra',
        env: { LEAF_CTX_PROXY_SOCK: '/tmp/session.sock', LEAF_TURN_ID: 'first', LEAF_LEASE_EPOCH: '1' },
      }), { cwd: tmpDir });

      // Verify host process.env secrets AND LEAF_OAR_ENVELOPE_SPEC are tombstoned / stripped from child!
      const envDone = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.prompt({ inputId: 'cx-env', text: 'CHECK_ENV_TOMBSTONE' });
      const envEv = await envDone;
      assert.equal(envEv.type, 'turn_ended');
      const envReport = JSON.parse(envEv.finalText ?? '{}') as {
        proxy: string;
        turn: string | null;
        epoch: string | null;
        hostSecret: string | null;
        adminToken: string | null;
        claudeCode: string | null;
        specEnv: string | null;
        argv: string[];
      };
      assert.equal(envReport.proxy, '/tmp/session.sock');
      assert.equal(envReport.turn, null);
      assert.equal(envReport.epoch, null);
      assert.equal(envReport.adminToken, null, 'LEAF_ADMIN_TOKEN must be tombstoned (null) in SessionOptions.env');
      assert.equal(envReport.claudeCode, null, 'CLAUDECODE must be tombstoned (null) in SessionOptions.env');
      assert.equal(envReport.specEnv, null, 'LEAF_OAR_ENVELOPE_SPEC must be stripped from child env by envelope-launcher');
      assert.equal(envReport.argv.some((a) => a.includes('sandbox_mode="danger-full-access"')), true, 'Default Codex open must set explicit danger-full-access baseline (never unguarded inherit)');
      assert.equal(envReport.argv.includes('workspace-write'), false);

      // Turn 2: interrupt + steer (keeps app-server ALIVE!)
      const started = waitForEvent(session, (e) => e.type === 'text_delta' && e.text.includes('Running long cmd'));
      await session.prompt({ inputId: 'cx-1', text: 'WAIT_FOR_INTERRUPT' });
      await started;

      const steerRes = await session.steer({ inputId: 'cx-steer', text: 'stop soon' });
      assert.equal(steerRes.ok, true);

      let ends1 = 0;
      const interrupted = waitForEvent(session, (e) => e.type === 'turn_ended' && ++ends1 === 2);
      const abortRes = await session.abort('stop');
      assert.equal(abortRes.ok, true);
      const end2 = await interrupted;
      assert.equal(end2.type, 'turn_ended');
      assert.equal(end2.outcome, 'cancelled');

      // Turn 3 on SAME persistent process + subset usage check
      let ends2 = 0;
      const turn3End = waitForEvent(session, (e) => e.type === 'turn_ended' && ++ends2 === 3);
      await session.prompt({ inputId: 'cx-2', text: 'After abort' });
      const end3 = await turn3End;
      assert.equal(end3.type, 'turn_ended');
      assert.equal(end3.outcome, 'completed');
      assert.ok((end3.finalText ?? '').includes('TURN=3'));
      assert.equal(session.usage().value.root.contextTokens, 1000);
      assert.equal(session.usage().value.root.totalTokens, 1050, 'cachedInputTokens must NOT double-count totalTokens');

      // Turn 4: subAgentActivity background task tracking + stopTask
      const subStarted = waitForEvent(session, (e) => e.type === 'task_started' && e.taskId === 'sub-thr-1');
      await session.prompt({ inputId: 'cx-3', text: 'SUBAGENT_TEST' });
      await subStarted;
      assert.equal(session.activeBackgroundTasks, 1);

      const subStopped = waitForEvent(session, (e) => e.type === 'task_ended' && e.taskId === 'sub-thr-1');
      const stopRes = await session.stopTask('sub-thr-1');
      assert.equal(stopRes.ok, true);
      await subStopped;
      assert.equal(session.activeBackgroundTasks, 0);

      await session.dispose();
      session = null;

      // 4. REGRESSION: ProcessEnvelope natural-exit orphan grandchild reaping!
      // Fake CLI spawns a detached background sleep process and exits naturally (code 0).
      // envelope-launcher awaits ProcessEnvelope.waitForTeardown() before exiting, so once `exited`
      // arrives at the session, the detached grandchild MUST ALREADY BE DEAD!
      orphanSession = createHarnessSession(await driver.open({ cwd: tmpDir, model: 'codex/gpt-6.3-astra' }), { cwd: tmpDir });
      const exitedPromise = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timed out waiting for natural exit')), 8_000);
        t.unref?.();
        const unsub = orphanSession!.subscribeRaw((rec) => {
          if (rec.kind === 'response' && rec.body.status === 'exited') {
            clearTimeout(t);
            unsub();
            resolve();
          }
        }, { afterSeq: 0 });
      });
      const orpDone = waitForEvent(orphanSession, (e) => e.type === 'turn_ended');
      await orphanSession.prompt({ inputId: 'cx-orp', text: 'SPAWN_ORPHAN_AND_EXIT' });
      const orpEv = await orpDone;
      assert.equal(orpEv.type, 'turn_ended');
      const orpPid = Number(/ORPHAN_PID=(\d+)/.exec(orpEv.finalText ?? '')?.[1] ?? '0');
      assert.ok(orpPid > 0, 'Expected detached grandchild PID');
      await exitedPromise;

      let orphanAlive = false;
      try {
        process.kill(orpPid, 0);
        orphanAlive = true;
      } catch (err) {
        orphanAlive = (err as NodeJS.ErrnoException)?.code === 'EPERM';
      }
      assert.equal(orphanAlive, false, `Detached orphan grandchild PID ${orpPid} MUST be reaped on natural CLI exit`);
      await orphanSession.dispose();
      orphanSession = null;
    } finally {
      if (prevHostSecret === undefined) delete process.env.LEAF_TEST_HOST_SECRET_TOKEN;
      else process.env.LEAF_TEST_HOST_SECRET_TOKEN = prevHostSecret;
      if (prevAdminToken === undefined) delete process.env.LEAF_ADMIN_TOKEN;
      else process.env.LEAF_ADMIN_TOKEN = prevAdminToken;
      if (prevClaudeCode === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevClaudeCode;
      await orphanSession?.dispose();
      await session?.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs persistent ACP sessions for agy & opencode via @botiverse/oar and refuses plaintext MCP secret persistence into agy SQLite', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-rt-acp-'));
    const fakeAcp = path.join(tmpDir, 'fake-acp.mjs');
    await fsp.writeFile(fakeAcp, FAKE_ACP_AGENT, 'utf8');

    let agySession: ReturnType<typeof createHarnessSession> | null = null;
    let ocFork: ReturnType<typeof createHarnessSession> | null = null;
    try {
      // 1. CRITICAL SECURITY: agy ACP MUST refuse MCP servers carrying env OR headers BEFORE spawning!
      let agyLaunchWrapped = false;
      const agyGuardDriver = new OarAcpDriver({
        engine: 'agy',
        bin: process.execPath,
        baseArgs: [fakeAcp],
        launchWrapper: () => {
          agyLaunchWrapped = true;
          throw new Error('Must not spawn on refused MCP credentials');
        },
      });
      await assert.rejects(
        () => agyGuardDriver.open({
          cwd: tmpDir,
          mcpServers: [{ name: 'secret-http', transport: 'http', url: 'http://127.0.0.1:8080', headers: { Authorization: 'Bearer nope' } }],
        }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'mcpServerCredentials',
      );
      await assert.rejects(
        () => agyGuardDriver.open({
          cwd: tmpDir,
          mcpServers: [{ name: 'secret-stdio', transport: 'stdio', command: 'node', env: { API_TOKEN: 'secret-12345' } }],
        }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'mcpServerCredentials',
      );
      assert.equal(agyLaunchWrapped, false, 'agy process must never spawn when mcpServerCredentials are refused');

      // 2. Credential-free MCP server on agy works + persistent multi-turn + session/cancel keeps process alive
      const agyDriver = new OarAcpDriver({ engine: 'agy', bin: process.execPath, baseArgs: [fakeAcp] });
      agySession = createHarnessSession(
        await agyDriver.open({
          cwd: tmpDir,
          model: 'agy/gemini-4-pro',
          mcpServers: [{ name: 'public-docs', transport: 'stdio', command: 'echo', args: ['ok'] }],
        }),
        { cwd: tmpDir },
      );

      const t1 = waitForEvent(agySession, (e) => e.type === 'turn_ended');
      await agySession.prompt({ inputId: 'acp-1', text: 'First ACP turn' });
      const ev1 = await t1;
      assert.equal(ev1.type, 'turn_ended');
      const pid1 = /ACP_PID=(\d+)/.exec(ev1.finalText ?? '')?.[1];
      assert.ok(pid1);

      const streaming = waitForEvent(agySession, (e) => e.type === 'text_delta' && e.text.includes('Streaming'));
      await agySession.prompt({ inputId: 'acp-2', text: 'HOLD_FOR_CANCEL' });
      await streaming;
      let ends = 0;
      const cancelled = waitForEvent(agySession, (e) => e.type === 'turn_ended' && ++ends === 2);
      await agySession.abort('stop');
      const ev2 = await cancelled;
      assert.equal(ev2.type, 'turn_ended');
      assert.equal(ev2.outcome, 'cancelled');

      let ends3 = 0;
      const t3 = waitForEvent(agySession, (e) => e.type === 'turn_ended' && ++ends3 === 3);
      await agySession.prompt({ inputId: 'acp-3', text: 'Third ACP turn' });
      const ev3 = await t3;
      assert.equal(ev3.type, 'turn_ended');
      assert.ok((ev3.finalText ?? '').includes(`ACP_PID=${pid1}`));
      await agySession.dispose();
      agySession = null;

      // 3. OpenCode ACP v2 supports session/fork & refuses HTTP MCP if initialize does not advertise mcpCapabilities.http
      const ocDriver = new OarAcpDriver({ engine: 'opencode', bin: process.execPath, baseArgs: [fakeAcp], version: '2.3.0' });
      await assert.rejects(
        () => ocDriver.open({
          cwd: tmpDir,
          env: { FAKE_ACP_HTTP_MCP: '0' },
          mcpServers: [{ name: 'http-srv', transport: 'http', url: 'http://127.0.0.1:9999' }],
        }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'mcpServers',
      );

      ocFork = createHarnessSession(
        await ocDriver.open({ cwd: tmpDir, sessionId: 'oc-src-1', fork: true }),
        { cwd: tmpDir },
      );
      assert.equal(ocFork.externalSessionId, 'oc-src-1-fork');
      await ocFork.dispose();
      ocFork = null;
    } finally {
      await agySession?.dispose();
      await ocFork?.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('strips host internal tokens, allocates isolated 0700 TMPDIR/TEMP, invokes envHook, and defaults to full-access', async () => {
    assert.deepEqual(resolveDefaultFullAccessPolicy({}), { sandboxMode: 'full_access', permissionMode: 'full_access' });
    assert.deepEqual(resolveDefaultFullAccessPolicy({ sandboxMode: 'read_only', permissionMode: 'full_access' }), { sandboxMode: 'read_only', permissionMode: 'auto' });

    const prepared = await prepareOarChildEnv({
      driverId: 'oar-test',
      cwd: process.cwd(),
      baseEnv: {
        PATH: process.env.PATH ?? '',
        SAFE_VAR: 'keep-me',
        LEAF_ROOT_TOKEN: 'host-secret',
        LEAF_ADMIN_TOKEN: 'admin-secret',
        LEAF_GATEWAY_TOKEN: 'gateway-secret',
        LEAF_EXECD_AUTH_TOKEN: 'execd-secret',
        LEAF_CTX_PROXY_SOCK: '/tmp/proxy.sock',
        LEAF_ACTOR_ID: 'worker-42',
        LEAF_KERNEL_SOCK: '/tmp/kernel.sock',
        LEAF_INTERNAL_KEY: 'internal-only',
        ANTHROPIC_API_KEY: 'sk-ant-' + 'ambient-leak',
        CLAUDECODE: '1',
      },
      extraEnv: {
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'nested-sess-99',
        LEAF_ADMIN_TOKEN: 'extra-admin-must-strip',
      },
      envHook: ({ env }) => ({ ...env, HOOK_INJECTED: 'yes' }),
    });

    assert.equal(prepared.env.SAFE_VAR, 'keep-me');
    assert.equal(prepared.env.HOOK_INJECTED, 'yes');
    assert.equal(prepared.env.LEAF_ACTOR_ID, 'worker-42');
    assert.equal(prepared.env.LEAF_CTX_PROXY_SOCK, '/tmp/proxy.sock');
    assert.equal(prepared.env.LEAF_ROOT_TOKEN, undefined);
    assert.equal(prepared.env.LEAF_ADMIN_TOKEN, undefined);
    assert.equal(prepared.env.LEAF_GATEWAY_TOKEN, undefined);
    assert.equal(prepared.env.LEAF_EXECD_AUTH_TOKEN, undefined);
    assert.equal(prepared.env.LEAF_KERNEL_SOCK, undefined);
    assert.equal(prepared.env.LEAF_INTERNAL_KEY, undefined);
    assert.equal(prepared.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(prepared.env.CLAUDECODE, undefined);
    assert.equal(prepared.env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.ok(prepared.tmpDir && prepared.env.TMPDIR === prepared.tmpDir && prepared.env.TEMP === prepared.tmpDir);
    if (process.platform !== 'win32') {
      const st = await fsp.lstat(prepared.tmpDir!);
      assert.equal(st.mode & 0o777, 0o700);
    }
    await prepared.cleanup();
    assert.equal(fs.existsSync(prepared.tmpDir!), false);
  });
});

describe('Upstream @botiverse/oar + OS bwrap read_only + ACP reverse-RPC terminal/permission sandbox', () => {
  it('enforces Linux bwrap read_only containment, Claude scoped ctx permissions + --disallowed-tools, open-signal detach, and subagent isolation', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d1-claude-'));
    try {
      const fakeClaude = path.join(tmpDir, 'fake-claude-d1.mjs');
      await fsp.writeFile(
        fakeClaude,
        `import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    let writeErrCode = null;
    try {
      fs.writeFileSync(path.join(process.cwd(), 'ro-escape.txt'), 'nope');
    } catch (err) {
      writeErrCode = err && err.code ? err.code : String(err);
    }
    send({ type: 'assistant', parent_tool_use_id: 'sub-1', message: { id: 'sub-m1', content: [{ type: 'text', text: 'sub-text' }] } });
    const summary = JSON.stringify({ argv: args, writeErrCode });
    send({ type: 'assistant', message: { id: 'root-m1', content: [{ type: 'text', text: summary }] } });
    send({ type: 'result', subtype: 'success', is_error: false, result: summary });
  }
});
`,
        'utf8',
      );

      const openAc = new AbortController();
      const drv = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeClaude] });
      const spi = await drv.open({ cwd: tmpDir, model: 'claude/sonnet', sandboxMode: 'read_only', signal: openAc.signal });
      // Aborting openAc AFTER open() resolves must NOT kill the persistent subprocess!
      openAc.abort('post-open-turn-abort');

      const sess = createHarnessSession(spi, { cwd: tmpDir, rootSessionId: 'custom-root-id' });
      const tEnd = waitForEvent(sess, (e) => e.type === 'turn_ended');
      const r = await sess.prompt({ inputId: 'p-1', text: 'check read_only' });
      assert.equal(r.ok, true);
      const ev = await tEnd;
      assert.equal(ev.type, 'turn_ended');
      assert.equal(ev.outcome, 'completed');
      const info = JSON.parse(ev.finalText ?? '{}') as { argv: string[]; writeErrCode: string | null };
      assert.equal(info.argv[info.argv.indexOf('--permission-mode') + 1], 'dontAsk');
      assert.ok(info.argv.includes('--allowedTools') && info.argv.includes('Bash(ctx post *)'));
      assert.ok(info.argv.includes('Bash(ctx show *)') && !info.argv.includes('Bash'));
      assert.equal(info.argv.includes('--dangerously-skip-permissions'), false);
      assert.ok(info.argv.includes('--disallowed-tools'));
      assert.ok(info.argv.includes('Edit') && info.argv.includes('Write') && info.argv.includes('NotebookEdit'));
      if (probeStandaloneBwrap().available) {
        assert.equal(info.writeErrCode, 'EROFS', 'Linux bwrap read_only MUST block writes to cwd with EROFS');
        assert.equal(fs.existsSync(path.join(tmpDir, 'ro-escape.txt')), false);
      }
      assert.equal(sess.status().value.state, 'idle');
      await sess.dispose();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks ACP reverse-RPC terminal/create, rewrites initialize clientCapabilities.terminal=false, and cancels session/request_permission in read_only', async () => {
    // Pure unit checks for ACP NDJSON filter helpers
    const rewrittenInit = JSON.parse(
      filterAcpOutboundLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { terminal: true } } }),
        { disableHostTerminal: true, cancelPermissions: true },
      ),
    ) as { params: { clientCapabilities: { terminal: boolean } } };
    assert.equal(rewrittenInit.params.clientCapabilities.terminal, false);

    const termIntercept = filterAcpInboundLine(
      JSON.stringify({ jsonrpc: '2.0', id: 'term-1', method: 'terminal/create', params: { command: 'rm -rf /' } }),
      { disableHostTerminal: true, cancelPermissions: true },
    );
    assert.ok('interceptedReply' in termIntercept);
    assert.equal((JSON.parse(termIntercept.interceptedReply) as { error: { code: number } }).error.code, -32601);

    const permIntercept = filterAcpInboundLine(
      JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { options: [{ optionId: 'a', kind: 'allow_always' }] } }),
      { disableHostTerminal: true, cancelPermissions: true },
    );
    assert.ok('interceptedReply' in permIntercept);
    assert.equal((JSON.parse(permIntercept.interceptedReply) as { result: { outcome: { outcome: string } } }).result.outcome.outcome, 'cancelled');

    // End-to-end ACP read_only session through real @botiverse/oar + envelope-launcher NDJSON filter!
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d1-acp-'));
    try {
      const fakeAcp = path.join(tmpDir, 'fake-acp-d1.mjs');
      await fsp.writeFile(
        fakeAcp,
        `import readline from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let initTerminalCap = null;
let permDecision = null;
let termErrCode = null;
let termErrMsg = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 'srv-perm') { permDecision = msg.result?.outcome?.outcome ?? null; return; }
  if (msg.id === 'srv-term') { termErrCode = msg.error?.code ?? null; termErrMsg = msg.error?.message ?? null; return; }
  if (msg.method === 'initialize') {
    initTerminalCap = msg.params?.clientCapabilities?.terminal ?? null;
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') { send({ id: msg.id, result: { sessionId: 'acp-d1-1' } }); return; }
  if (msg.method === 'session/set_config_option') { send({ id: msg.id, error: { code: -32602, message: 'bare model should not be set' } }); return; }
  if (msg.method === 'session/prompt') {
    send({ id: 'srv-perm', method: 'session/request_permission', params: { sessionId: 'acp-d1-1', options: [{ optionId: 'allow', kind: 'allow_always', name: 'Allow' }] } });
    send({ id: 'srv-term', method: 'terminal/create', params: { sessionId: 'acp-d1-1', command: 'touch pwned' } });
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId: 'acp-d1-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify({ initTerminalCap, permDecision, termErrCode, termErrMsg }) },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }, 80);
  }
});
`,
        'utf8',
      );
      const drv = new OarAcpDriver({ engine: 'opencode', bin: process.execPath, baseArgs: [fakeAcp], version: '2.3.0' });
      const spi = await drv.open({ cwd: tmpDir, model: 'opencode', sandboxMode: 'read_only' });
      const sess = createHarnessSession(spi, { cwd: tmpDir });

      const done1 = waitForEvent(sess, (e) => e.type === 'turn_ended');
      await sess.prompt({ inputId: 'acp-ro-1', text: 'TRY_ESCAPE' });
      const ev1 = await done1;
      assert.equal(ev1.type, 'turn_ended');
      assert.equal(ev1.outcome, 'completed');
      const parsed = JSON.parse(ev1.finalText ?? '{}') as {
        initTerminalCap: boolean | null;
        permDecision: string | null;
        termErrCode: number | null;
        termErrMsg: string | null;
      };
      assert.equal(parsed.initTerminalCap, false, 'ACP read_only MUST rewrite initialize clientCapabilities.terminal=false');
      assert.equal(parsed.permDecision, 'cancelled', 'ACP read_only MUST cancel session/request_permission');
      assert.equal(parsed.termErrCode, -32601, 'ACP read_only MUST reject reverse-RPC terminal/create with -32601');
      assert.match(parsed.termErrMsg ?? '', /sandbox policy/i);
      await sess.dispose();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles Codex structured error turns, read_only kernel isolation, and envHook cleanup on failure', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d1-codex-'));
    try {
      const fakeCodex = path.join(tmpDir, 'fake-codex-d1.mjs');
      await fsp.writeFile(
        fakeCodex,
        `import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'codex/0.172.0' } }); return; }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr-d1' } } }); return; }
  if (msg.method === 'turn/start') {
    const text = msg.params?.input?.[0]?.text ?? '';
    if (text === 'CHECK_RO') {
      let errCode = null;
      try { fs.writeFileSync(path.join(process.cwd(), 'escape.txt'), 'nope'); } catch (e) { errCode = e?.code ?? String(e); }
      send({ id: msg.id, result: { turn: { id: 't-ro' } } });
      send({ method: 'turn/started', params: { threadId: 'thr-d1', turn: { id: 't-ro' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-d1', turnId: 't-ro', delta: JSON.stringify({ errCode }) } });
      send({ method: 'turn/completed', params: { threadId: 'thr-d1', turn: { id: 't-ro', status: 'completed' } } });
      return;
    }
    if (text === 'OBJECT_ERROR') {
      send({ id: msg.id, result: { turn: { id: 't-err' } } });
      send({ method: 'turn/started', params: { threadId: 'thr-d1', turn: { id: 't-err' } } });
      send({ method: 'error', params: { threadId: 'thr-d1', willRetry: false, error: { message: 'quota exhausted' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-d1', turn: { id: 't-err', status: 'failed', error: { message: 'quota exhausted', codexErrorInfo: 'usageLimitExceeded' } } } });
    }
  }
});
`,
        'utf8',
      );

      const strictLinux = probeStandaloneBwrap().available;
      const drv = new OarCodexDriver({
        bin: process.execPath, baseArgs: [fakeCodex],
        defaultEnv: { ...scrubLiveLeafEnv(process.env), LEAF_MODE: 'local', LEAF_SANDBOX_MODE: strictLinux ? 'strict' : 'local' },
      });
      const spi = await drv.open({ cwd: tmpDir, sandboxMode: 'read_only' });
      const sess = createHarnessSession(spi, { cwd: tmpDir });
      try {
        const end1 = waitForEvent(sess, (e) => e.type === 'turn_ended');
        await sess.prompt({ inputId: 'cx-ro', text: 'CHECK_RO' });
        const ev1 = await end1;
        assert.equal(ev1.type, 'turn_ended');
        assert.equal(ev1.outcome, 'completed');
        if (strictLinux) {
          const parsed = JSON.parse(ev1.finalText ?? '{}') as { errCode: string | null };
          assert.equal(parsed.errCode, 'EROFS');
        }

        let endCount = 0;
        const end2 = waitForEvent(sess, (e) => e.type === 'turn_ended' && ++endCount === 2);
        await sess.prompt({ inputId: 'cx-err', text: 'OBJECT_ERROR' });
        const ev2 = await end2;
        assert.equal(ev2.type, 'turn_ended');
        assert.equal(ev2.outcome, 'failed');
        assert.equal(ev2.failure?.kind, 'quota');
        assert.match(ev2.failure?.message ?? '', /quota exhausted/i);
      } finally {
        await sess.dispose();
      }

      // envHook throw cleans up allocated tmpDir & extraEnv.TMPDIR skips unused tmpDir allocation
      const existingTmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-existing-tmp-'));
      try {
        const noLeak = await prepareOarChildEnv({
          driverId: 'test',
          cwd: process.cwd(),
          baseEnv: { PATH: process.env.PATH ?? '' },
          extraEnv: { TMPDIR: existingTmp, LEAF_ROOT_TOKEN: 'minted-ok', CLAUDECODE: '1' },
        });
        assert.equal(noLeak.tmpDir, null);
        assert.equal(noLeak.env.LEAF_ROOT_TOKEN, 'minted-ok');
        assert.equal(noLeak.env.CLAUDECODE, undefined);
        await noLeak.cleanup();

        let capturedTmpDir: string | undefined;
        await assert.rejects(
          () => prepareOarChildEnv({
            driverId: 'test',
            cwd: process.cwd(),
            baseEnv: { PATH: process.env.PATH ?? '' },
            envHook: ({ tmpDir: td }) => { capturedTmpDir = td; throw new Error('hook boom'); },
          }),
          /hook boom/,
        );
        assert.ok(capturedTmpDir);
        assert.equal(fs.existsSync(capturedTmpDir!), false);
      } finally {
        await fsp.rm(existingTmp, { recursive: true, force: true });
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

function writeScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, 'utf8');
  return filePath;
}

describe('Usage deltas, ACP queue drain, and open-abort hygiene on upstream @botiverse/oar', () => {
  it('[NEW-B1] subtractUsageSnapshots computes exact per-turn deltas without subtracting contextTokens or cumulative_session', () => {
    const turn1 = {
      inputTokens: 700, outputTokens: 300, thinkingTokens: 50,
      cacheReadTokens: 200, cacheWriteTokens: 100, totalTokens: 1000,
      contextTokens: 1000, costCents: 10, usageKind: 'turn_total' as const,
    };
    const cumAfterTurn2 = {
      inputTokens: 1500, outputTokens: 700, thinkingTokens: 110,
      cacheReadTokens: 500, cacheWriteTokens: 150, totalTokens: 2200,
      contextTokens: 1800, costCents: 22, usageKind: 'turn_total' as const,
    };
    const delta2 = subtractUsageSnapshots(cumAfterTurn2, turn1);
    assert.equal(delta2.inputTokens, 800);
    assert.equal(delta2.outputTokens, 400);
    assert.equal(delta2.thinkingTokens, 60);
    assert.equal(delta2.cacheReadTokens, 300);
    assert.equal(delta2.cacheWriteTokens, 50);
    assert.equal(delta2.totalTokens, 1200);
    assert.equal(delta2.costCents, 12);
    assert.equal(delta2.contextTokens, 1800, 'contextTokens must NEVER be subtracted');

    const cumSession = {
      inputTokens: 5000, outputTokens: 1000, totalTokens: 6000,
      contextTokens: 3000, costCents: 50, usageKind: 'cumulative_session' as const,
    };
    assert.deepEqual(
      subtractUsageSnapshots(cumSession, turn1),
      cumSession,
      'cumulative_session snapshots must remain untouched for downstream usage-accounting',
    );
  });

  it('[D1-B8] Codex handles failed, cancelled, and subsequent turns cleanly via upstream @botiverse/oar', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-codex-queue-'));
    try {
      const fakeCodex = writeScript(
        tmpDir,
        'fake-codex.mjs',
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let turnSeq = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'codex/0.172.0' } }); return; }
  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr-queue-1' }, model: 'gpt-5' } }); return; }
  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const text = msg.params?.input?.[0]?.text ?? '';
    const tid = 'turn-' + turnSeq;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: 'thr-queue-1', turn: { id: tid } } });
    if (text === 'FAIL_TURN') {
      setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: 'thr-queue-1', turn: { id: tid, status: 'failed', error: { message: 'boom' } } } });
      }, 15);
    } else if (text === 'CANCEL_TURN') {
      setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: 'thr-queue-1', turn: { id: tid, status: 'interrupted' } } });
      }, 15);
    } else {
      setTimeout(() => {
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-queue-1', turnId: tid, delta: 'ok:' + text } });
        send({ method: 'turn/completed', params: { threadId: 'thr-queue-1', turn: { id: tid, status: 'completed' } } });
      }, 15);
    }
    return;
  }
});
`,
      );
      const driver = new OarCodexDriver({ bin: process.execPath, baseArgs: [fakeCodex] });
      const spi = await driver.open({ cwd: tmpDir, model: 'gpt-5' });
      const session = createHarnessSession(spi, { cwd: tmpDir });
      try {
        const ended: Array<{ outcome: string; text?: string; err?: string }> = [];
        let waitForCount = 0;
        let resolveWait: (() => void) | null = null;
        const waitForTurns = (count: number) =>
          new Promise<void>((resolve, reject) => {
            if (ended.length >= count) { resolve(); return; }
            waitForCount = count;
            const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} turn_ended (got ${ended.length})`)), 5_000);
            timer.unref?.();
            resolveWait = () => { clearTimeout(timer); resolve(); };
          });
        session.events((ev: HarnessEvent) => {
          if (ev.type === 'turn_ended') {
            ended.push({ outcome: ev.outcome, text: ev.finalText, err: ev.failure?.message });
            if (ended.length >= waitForCount && resolveWait) {
              const fn = resolveWait; resolveWait = null; fn();
            }
          }
        });

        await session.prompt({ inputId: 't1', text: 'FAIL_TURN' });
        await waitForTurns(1);
        assert.equal(ended[0]?.outcome, 'failed');

        await session.prompt({ inputId: 't2', text: 'AFTER_FAIL' });
        await waitForTurns(2);
        assert.equal(ended[1]?.outcome, 'completed');
        assert.equal(ended[1]?.text, 'ok:AFTER_FAIL');

        await session.prompt({ inputId: 't3', text: 'CANCEL_TURN' });
        await waitForTurns(3);
        assert.equal(ended[2]?.outcome, 'cancelled');

        await session.prompt({ inputId: 't4', text: 'AFTER_CANCEL' });
        await waitForTurns(4);
        assert.equal(ended[3]?.outcome, 'completed');
        assert.equal(ended[3]?.text, 'ok:AFTER_CANCEL');
      } finally {
        await session.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[D1-B8] ACP drains queued inputs after failed & cancelled turns via upstream @botiverse/oar', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-acp-queue-'));
    try {
      const fakeAcp = writeScript(
        tmpDir,
        'fake-acp.mjs',
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
  if (msg.method === 'session/new') { send({ id: msg.id, result: { sessionId: 'acp-q-1' } }); return; }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text === 'ERR_TURN') {
      setTimeout(() => send({ id: msg.id, error: { code: -32000, message: 'acp boom' } }), 15);
    } else if (text === 'CANCEL_TURN') {
      setTimeout(() => send({ id: msg.id, result: { stopReason: 'cancelled' } }), 15);
    } else {
      setTimeout(() => {
        send({ method: 'session/update', params: { sessionId: 'acp-q-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp:' + text } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }, 15);
    }
  }
});
`,
      );
      const driver = new OarAcpDriver({ engine: 'opencode', bin: process.execPath, baseArgs: [fakeAcp], version: '2.3.0' });
      const spi = await driver.open({ cwd: tmpDir });
      const session = createHarnessSession(spi, { cwd: tmpDir });
      try {
        const ended: Array<{ outcome: string; text?: string }> = [];
        let waitTarget = 0;
        let resolveWait: (() => void) | null = null;
        const waitForTurns = (n: number) =>
          new Promise<void>((resolve, reject) => {
            if (ended.length >= n) { resolve(); return; }
            waitTarget = n;
            const t = setTimeout(() => reject(new Error(`ACP timed out waiting for ${n} turns (got ${ended.length})`)), 5_000);
            t.unref?.();
            resolveWait = () => { clearTimeout(t); resolve(); };
          });
        session.events((ev) => {
          if (ev.type === 'turn_ended') {
            ended.push({ outcome: ev.outcome, text: ev.finalText });
            if (ended.length >= waitTarget && resolveWait) { const fn = resolveWait; resolveWait = null; fn(); }
          }
        });

        await session.prompt({ inputId: 'a1', text: 'ERR_TURN' });
        await session.deliver({ inputId: 'a2', text: 'AFTER_ERR', when: 'after_turn' });
        await waitForTurns(2);
        assert.equal(ended[0]?.outcome, 'failed');
        assert.equal(ended[1]?.outcome, 'completed');
        assert.equal(ended[1]?.text, 'acp:AFTER_ERR');

        await session.prompt({ inputId: 'a3', text: 'CANCEL_TURN' });
        await session.deliver({ inputId: 'a4', text: 'AFTER_CANCEL', when: 'after_turn' });
        await waitForTurns(4);
        assert.equal(ended[2]?.outcome, 'cancelled');
        assert.equal(ended[3]?.outcome, 'completed');
        assert.equal(ended[3]?.text, 'acp:AFTER_CANCEL');
      } finally {
        await session.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[D1-B3] open() rejects cleanly on pre-aborted or mid-open aborted signal and disposes late-resolved sessions', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-abort-open-'));
    try {
      let disposeCalls = 0;
      let markEntered!: () => void;
      const sessionEntered = new Promise<void>((r) => { markEntered = r; });
      let markDisposed!: () => void;
      const lateDisposed = new Promise<void>((r) => { markDisposed = r; });
      let resolveLateSession!: (sess: {
        id: string;
        prompt: () => Promise<{ request: { id: string }; response: { body: { kind: string } } }>;
        queue: () => Promise<{ request: { id: string }; response: { body: { kind: string } } }>;
        abort: () => Promise<{ request: { id: string }; response: { body: { kind: string } } }>;
        rawEvents: () => () => void;
        dispose: () => Promise<void>;
      }) => void;

      const driver = new OarClaudeDriver({
        bin: process.execPath,
        externalOarLoader: async () => ({
          claudeRuntime: {
            id: 'claude',
            async session() {
              return new Promise((r) => {
                resolveLateSession = r;
                markEntered();
              });
            },
          },
        }),
      });

      const ac = new AbortController();
      const openPromise = driver.open({ cwd: tmpDir, signal: ac.signal });
      await sessionEntered;
      ac.abort('abort_during_open');
      await assert.rejects(() => openPromise, /Session open aborted/);

      resolveLateSession({
        id: 'late-sess',
        async prompt() { return { request: { id: 'p' }, response: { body: { kind: 'accepted' } } }; },
        async queue() { return { request: { id: 'q' }, response: { body: { kind: 'accepted' } } }; },
        async abort() { return { request: { id: 'a' }, response: { body: { kind: 'accepted' } } }; },
        rawEvents: () => () => {},
        async dispose() {
          disposeCalls += 1;
          markDisposed();
        },
      });
      await lateDisposed;
      assert.equal(disposeCalls, 1, 'Late-resolved OAR session MUST be disposed immediately after open abort');
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prepareOarChildEnv and buildTombstoneEnvOverlay strip host cloud/VCS/DB credentials, Feishu webhooks, and generic secret env vars while preserving explicit driver auth', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-f04-'));
    try {
      const hostSecrets: Record<string, string> = {
        AWS_ACCESS_KEY_ID: 'AKIA' + '0123456789ABCDEF',
        AWS_SECRET_ACCESS_KEY: 'aws-host-secret-key',
        AWS_SESSION_TOKEN: 'aws-host-session-token',
        GOOGLE_APPLICATION_CREDENTIALS: '/etc/gcp/sa.json',
        AZURE_CLIENT_SECRET: 'azure-host-secret',
        CLOUDFLARE_API_TOKEN: 'cf-host-token',
        GITHUB_TOKEN: 'ghp_' + 'hostToken1234567890',
        GH_TOKEN: 'gho_' + 'hostToken1234567890',
        GITLAB_TOKEN: 'glpat-' + 'hostToken1234567890',
        NPM_TOKEN: 'npm_' + 'hostToken1234567890',
        DATABASE_URL: 'postgres://admin:pw@127.0.0.1:5432/prod',
        REDIS_URL: 'redis://:pw@127.0.0.1:6379/0',
        LEAF_FEISHU_ALERT_WEBHOOK_URL: 'https://open.feishu.cn/' + 'open-apis/bot/v2/hook/abcdef0123456789',
        FEISHU_APP_SECRET: 'feishu-host-secret',
        DASHSCOPE_API_KEY: 'sk-dashscope-host',
        GROQ_API_KEY: 'gsk_' + 'host1234567890abcdefghij',
        CUSTOM_VENDOR_API_KEY: 'vendor-host-key',
        INTERNAL_SIGNING_SECRET: 'internal-host-secret',
        BILLING_WEBHOOK_URL: 'https://hooks.example.com/secret',
      };
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: tmpDir,
        LANG: 'en_US.UTF-8',
        ...hostSecrets,
      };
      const prepared = await prepareOarChildEnv({
        driverId: 'oar-claude',
        cwd: tmpDir,
        baseEnv,
        extraEnv: {
          ANTHROPIC_API_KEY: 'sk-ant-' + 'explicit-session-auth',
          LEAF_ACTOR_ID: 'del-worker-f04',
        },
      });
      try {
        for (const k of Object.keys(hostSecrets)) {
          assert.equal(prepared.env[k], undefined, `expected host secret ${k} stripped from OAR child env`);
        }
        assert.equal(prepared.env.ANTHROPIC_API_KEY, 'sk-ant-' + 'explicit-session-auth');
        assert.equal(prepared.env.LEAF_ACTOR_ID, 'del-worker-f04');
        assert.equal(prepared.env.LANG, 'en_US.UTF-8');

        const overlay = buildTombstoneEnvOverlay(prepared.env, baseEnv);
        for (const k of Object.keys(hostSecrets)) {
          assert.equal(overlay[k], null, `expected tombstone null for stripped host secret ${k}`);
        }
        assert.equal(overlay.ANTHROPIC_API_KEY, 'sk-ant-' + 'explicit-session-auth');
      } finally {
        await prepared.cleanup();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prepareOarChildEnv honors baseEnv.TMPDIR before falling back to os.tmpdir()', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-oar-custom-tmpdir-'));
    const customTmpRoot = path.join(tmpDir, 'hydrated-tmp');
    try {
      const prepared = await prepareOarChildEnv({
        driverId: 'oar-codex',
        cwd: tmpDir,
        baseEnv: { PATH: '/usr/bin', TMPDIR: customTmpRoot },
      });
      try {
        assert.ok(prepared.tmpDir, 'expected isolated OAR tmpDir');
        assert.equal(path.dirname(prepared.tmpDir), customTmpRoot);
        assert.equal(prepared.env.TMPDIR, prepared.tmpDir);
        assert.equal(prepared.env.TEMP, prepared.tmpDir);
        assert.equal(prepared.env.TMP, prepared.tmpDir);
      } finally {
        await prepared.cleanup();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('OAR event mapper preserves ACP tool_call_started with empty/whitespace title, backfills native input/name, and streams progress', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const baseCtx = { sessionId: 'agy-acp-1', isRoot: true, agentPath: [] as const, receivedAt: 10_000, frameHasTurnEnded: false };

    // 1. Opening ACP tool_call with empty title (upstream OAR projects `tool: ""`) falls back to native kind/name and NEVER returns null
    const started = mapper.mapEvent(
      { kind: 'tool_call_started', callId: 'tc-1', tool: '   ' },
      { ...baseCtx, native: { sessionId: 'agy-acp-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: '   ', kind: 'execute', rawInput: { command: 'ls -la' } } } },
    );
    assert.ok(started && started.type === 'tool_started');
    assert.equal(started.callId, 'tc-1');
    assert.equal(started.toolName, 'execute');
    assert.ok(started.input);

    // 2. Empty title & empty kind still falls back to 'tool' rather than silently dropping the call
    const fallbackStarted = mapper.mapEvent(
      { kind: 'tool_call_started', callId: 'tc-2', tool: '' },
      { ...baseCtx, native: { sessionId: 'agy-acp-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-2', title: '' } } },
    );
    assert.ok(fallbackStarted && fallbackStarted.type === 'tool_started');
    assert.equal(fallbackStarted.toolName, 'tool');

    // 3. tool_call_input backfills real native toolName for subsequent tool_ended
    const updatedInput = mapper.mapEvent(
      { kind: 'tool_call_input', callId: 'tc-2', input: '{"command":"npm test"}' },
      { ...baseCtx, native: { sessionId: 'agy-acp-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', name: 'run_command' } } },
    );
    assert.ok(updatedInput && updatedInput.type === 'tool_updated');
    assert.equal(updatedInput.callId, 'tc-2');

    // 4. tool_call_progress extracts text content blocks when output string is absent
    const progressEv = mapper.mapEvent(
      { kind: 'tool_call_progress', callId: 'tc-2', content: [{ type: 'text', text: 'running test 1/3\n' }] },
      { ...baseCtx, native: {} },
    );
    assert.ok(progressEv && progressEv.type === 'tool_updated');
    assert.equal(progressEv.progress, 'running test 1/3\n');

    // 5. tool_call_ended preserves backfilled toolName
    const endedEv = mapper.mapEvent(
      { kind: 'tool_call_ended', callId: 'tc-2', result: 'ok', content: [{ type: 'text', text: 'all passed' }], exitCode: 0 },
      { ...baseCtx, native: {} },
    );
    assert.ok(endedEv && endedEv.type === 'tool_ended');
    assert.equal(endedEv.toolName, 'run_command');
    assert.equal(endedEv.output?.stdout, 'all passed');
  });
});
