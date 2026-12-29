import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { onboardingDefaultLimit } from '../src/onboarding-concurrency.ts';

describe('onboardingDefaultLimit', () => {
  it('defaults unhinted standard CLI and remote API setups to 3 parallel workers', () => {
    for (const input of [
      {},
      { cliId: 'cli-codex' },
      { cliId: 'cli-claude-code' },
      { cliId: 'cli-antigravity' },
      { cliId: 'cli-kimi' },
      { cliId: 'cli-codex', plan: 'ChatGPT Plus' },
      { cliId: 'cli-codex', plan: '$20' },
      { cliId: 'cli-codex', plan: 'prolite' },
      { cliId: 'cli-codex', plan: 'unknown' },
      { cliId: 'cli-claude-code', plan: 'Pro' },
      { cliId: 'cli-antigravity', plan: 'Pro' },
      { cliId: 'cli-antigravity', plan: 'standard' },
      { apiBaseUrl: 'https://api.openai.com/v1' },
      { apiBaseUrl: 'https://openrouter.example.test/api/v1' },
    ]) {
      assert.equal(onboardingDefaultLimit(input), 3, JSON.stringify(input));
    }
  });

  it('keeps local model and loopback API endpoints capped at 1', () => {
    for (const input of [
      { localModel: true },
      { localModel: true, plan: 'Max 20x' },
      { apiBaseUrl: 'http://127.0.0.1:11434/v1' },
      { apiBaseUrl: 'http://localhost:1234/v1' },
      { apiBaseUrl: 'http://[::1]:11434/v1' },
    ]) {
      assert.equal(onboardingDefaultLimit(input), 1, JSON.stringify(input));
    }
  });

  it('preserves higher subscription tier defaults (4 and 6)', () => {
    for (const [input, expected] of [
      [{ cliId: 'cli-claude-code', plan: 'Max' }, 4],
      [{ cliId: 'cli-claude-code', plan: 'Max 5x' }, 4],
      [{ cliId: 'cli-codex', plan: 'Team' }, 4],
      [{ cliId: 'cli-codex', plan: 'Enterprise' }, 4],
      [{ cliId: 'cli-codex', plan: 'pro' }, 6],
      [{ cliId: 'codex', plan: 'promax' }, 6],
      [{ cliId: 'cli-antigravity', plan: 'Google AI Ultra' }, 6],
      [{ cliId: 'cli-claude-code', plan: 'Max 20x' }, 6],
      [{ cliId: 'cli-antigravity', plan: '20x' }, 6],
      [{ cliId: 'cli-codex', plan: '$200' }, 6],
    ] as const) {
      assert.equal(onboardingDefaultLimit(input), expected, JSON.stringify(input));
    }
  });
});
