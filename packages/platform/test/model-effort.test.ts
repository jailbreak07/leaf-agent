import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cliEffortLevels, isAgyNoEffortModel } from '../src/model-effort.ts';
import { parseAbsoluteTime, parseDurationMs, parseWhenTime } from '../src/time-parser.ts';

describe('model-effort agy and claude-5-5 capability matrix', () => {
  it('exempts gemini-pro-orchestrator* and pinned-effort model suffixes from --effort passthrough while allowing gemini-4-neon', () => {
    for (const noEffort of [
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-neon',
      'agy/gemini-pro-orchestrator',
      'agy-cli/gemini-pro-orchestrator-neon',
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'agy/gemini-4-neon-xhigh',
      'gemini-4-carbon-low',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
      'agy/gemini-4-carbon-high',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-medium',
      'gemini-helium-xhigh',
    ]) {
      assert.equal(isAgyNoEffortModel(noEffort), true, `expected isAgyNoEffortModel(${noEffort}) === true`);
      assert.deepEqual(
        cliEffortLevels('cli-antigravity', noEffort, [
          { id: noEffort, effortLevels: ['low', 'medium', 'high', 'xhigh'] },
        ]),
        [],
        `expected cliEffortLevels(cli-antigravity, ${noEffort}) === []`,
      );
    }

    for (const effortCapable of [
      'gemini-4-neon',
      'agy/gemini-4-neon',
      'agy-cli/gemini-4-neon',
      'gemini-4-carbon',
      'agy/gemini-4-carbon',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gemini-helium',
      'gemini-4-hydrogen',
    ]) {
      assert.equal(
        isAgyNoEffortModel(effortCapable),
        false,
        `expected isAgyNoEffortModel(${effortCapable}) === false`,
      );
    }
  });

  it('caps gemini-4-carbon/claude-*-5-5 to 3 tiers and exposes low|medium|high|xhigh for gemini-4-neon', () => {
    assert.deepEqual(cliEffortLevels('cli-antigravity', 'gemini-4-neon'), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(
      cliEffortLevels('cli-antigravity', 'agy/gemini-4-neon', [
        { id: 'gemini-4-neon', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ]),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      cliEffortLevels('cli-antigravity', 'gemini-4-neon', [
        { id: 'gemini-4-neon', effortLevels: [] },
      ]),
      [],
    );
    assert.deepEqual(cliEffortLevels('cli-antigravity', 'gemini-4-carbon'), ['low', 'medium', 'high']);
    assert.deepEqual(
      cliEffortLevels('cli-antigravity', 'gemini-4-carbon', [
        { id: 'gemini-4-carbon', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
      ]),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      cliEffortLevels('cli-antigravity', 'gemini-4-carbon', [
        { id: 'gemini-4-carbon', effortLevels: [] },
      ]),
      [],
    );

    for (const claude55 of ['claude-opus-5-5', 'claude-sonnet-5-5', 'agy/claude-opus-5-5']) {
      assert.deepEqual(cliEffortLevels('cli-antigravity', claude55), ['low', 'medium', 'high']);
      assert.deepEqual(
        cliEffortLevels('cli-antigravity', claude55, [
          { id: claude55, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        ]),
        ['low', 'medium', 'high'],
      );
      assert.deepEqual(cliEffortLevels('cli-claude-code', claude55), ['low', 'medium', 'high']);
    }

    // Other families retain their full supported ranges
    assert.deepEqual(cliEffortLevels('cli-antigravity', 'gemini-helium'), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(cliEffortLevels('cli-claude-code', 'claude-opus-4-6'), [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
});

describe('platform time-parser leaf subpath', () => {
  it('parses relative durations, unix timestamps, clock times, and ISO dates without rolling invalid dates', () => {
    const now = Date.UTC(2026, 11, 25, 12, 0, 0);
    assert.equal(parseDurationMs('250ms'), 250);
    assert.equal(parseDurationMs('30m'), 30 * 60_000);
    assert.equal(parseWhenTime('2h', now), now + 2 * 3_600_000);
    assert.equal(parseWhenTime(1_700_000_000, now), 1_700_000_000_000);
    assert.equal(parseWhenTime('1700000000000', now), 1_700_000_000_000);
    assert.equal(parseWhenTime('2026-12-25 14:30:00Z', now), Date.UTC(2026, 11, 25, 14, 30, 0));
    assert.equal(parseAbsoluteTime('2026-04-31T00:00:00Z'), undefined);
    assert.throws(() => parseWhenTime('not-a-time', now), /Unsupported time expression/);
  });
});
