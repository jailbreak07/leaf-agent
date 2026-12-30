import { runStandaloneRunnerCli } from '../../src/runner-loop.ts';
import { runFixtureTurn, type FixtureTurnConfig } from './mock-turn.ts';

const numberEnv = (key: string) => process.env[key] ? Number(process.env[key]) : undefined;
await runStandaloneRunnerCli(config => runFixtureTurn({
  ...config,
  mockSteps: numberEnv('LEAF_MOCK_STEPS'),
  actualCents: numberEnv('LEAF_ACTUAL_CENTS'),
  stepDelayMs: numberEnv('LEAF_STEP_DELAY_MS'),
  crashAt: process.env.LEAF_CRASH_AT as FixtureTurnConfig['crashAt'],
  simulateLlmErrorAtStep: numberEnv('LEAF_SIMULATE_LLM_ERROR_AT_STEP'),
}));
