// Each simulated runner acquires its own turn, even when tests run inside a Leaf turn.
export function runnerChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.LEAF_TURN_ID;
  delete env.LEAF_LEASE_EPOCH;
  return env;
}
