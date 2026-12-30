// Exercise the real ctx post path in a separate process, then terminate before
// the runner can release its turn attempt.
import { runCtxMain } from '../../../cli/src/ctx/index.ts';

const input = JSON.parse(process.argv[2]!) as {
  dbPath: string;
  socketPath: string;
  actorId: string;
  turnId: string;
  leaseEpoch: number;
};

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LEAF_STATE_DB: input.dbPath,
  LEAF_KERNEL_SOCK: input.socketPath,
  LEAF_ACTOR_ID: input.actorId,
  LEAF_TURN_ID: input.turnId,
  LEAF_LEASE_EPOCH: String(input.leaseEpoch),
};

const result = await runCtxMain(['post', '--to', 'root', '--end', '--body', 'durably finished'], { env });
if (result.exitCode !== 0) {
  process.stderr.write(result.stderr || result.stdout || 'ctx post failed\n');
  process.exit(result.exitCode || 1);
}

// Deliberately bypass all JavaScript cleanup after the durable post.
process.kill(process.pid, 'SIGKILL');
