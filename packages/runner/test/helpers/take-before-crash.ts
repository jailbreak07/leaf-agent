// Run in a separate process so the test can cut the connection without any
// Runner cleanup, exactly between ctx returning and the tool result being sent.
import assert from 'node:assert/strict';
import { runCtxMain } from '../../../cli/src/ctx/index.ts';
import { BoundaryClient } from '../../src/boundary-client.ts';
import type { ToolExecutionLeaseIdentity } from '../../src/host-turn-env.ts';
import { runTurnLoop } from '../../src/runner-loop.ts';

const { dbPath, tracesDir, socketPath, actorId } = JSON.parse(process.argv[2]!);
const admin = new BoundaryClient(socketPath);
await admin.connect();
let lease: ToolExecutionLeaseIdentity | null = null;
const result = await runTurnLoop({
  dbPath, tracesDir, socketPath, actorId, sessionId: 'before-crash',
  provider: {
    kind: 'mock',
    async generate(req) {
      const prompt = req.messages.map(m => m.content).join('\n');
      assert.match(prompt, /BUILD-V1/);
      assert.doesNotMatch(prompt, /ONLY-V2/);
      return {
        text: '', stopReason: 'tool_calls',
        toolCalls: [{ callId: 'take', tool: 'bash', args: { command: 'ctx inbox --take' } }],
        usage: { inputTokens: 30, outputTokens: 5, costCents: 1 },
      };
    },
  },
  toolExecutor: {
    setExecutionLease(value) { lease = value; },
    async executeCall() {
      assert.ok(lease?.leaseEpoch);
      const { inboxSeq } = await admin.postInbox({
        senderId: 'root', targetActorId: actorId, kind: 'message', payload: { body: 'use ONLY-V2' },
      });
      const { exitCode, stdout, stderr } = await runCtxMain(['inbox', '--take', '--json'], {
        env: {
          LEAF_STATE_DB: dbPath, LEAF_KERNEL_SOCK: socketPath, LEAF_TRACES_DIR: tracesDir,
          LEAF_ACTOR_ID: actorId, LEAF_TURN_ID: lease.turnId, LEAF_LEASE_EPOCH: String(lease.leaseEpoch),
        },
      });
      assert.equal(exitCode, 0, stderr);
      const take: { drained: number; items: { seq: number }[]; taken: string } = JSON.parse(stdout);
      assert.equal(take.drained, 1);
      assert.deepEqual(take.items.map(item => item.seq), [inboxSeq]);
      assert.match(take.taken, /ONLY-V2/);
      process.channel!.ref();
      process.send!(inboxSeq);
      return new Promise<never>(() => {});
    },
  },
});
throw new Error(`Runner unexpectedly returned: ${JSON.stringify(result)}`);
