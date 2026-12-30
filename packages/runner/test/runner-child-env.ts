import { scrubLiveLeafEnv } from '../../platform/src/index.ts';

// Each simulated runner acquires its own turn, even when tests run inside a Leaf turn.
export function runnerChildEnv(): NodeJS.ProcessEnv {
  const env = scrubLiveLeafEnv(
    process.env,
    ['LEAF_TEST_FAST_SQLITE', 'LEAF_PI_AI_PATH'],
    ['FEISHU_', 'AGY_', 'CODEX_', 'CLAUDE_'],
  );
  delete env.LEAF_TURN_ID;
  delete env.LEAF_LEASE_EPOCH;
  return env;
}
