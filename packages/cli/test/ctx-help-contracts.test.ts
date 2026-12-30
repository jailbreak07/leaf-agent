import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

describe('ctx --help and subcommand help contract parity', () => {
  const env = cleanCtxTestEnv();

  it('documents <cli|api|auto> in both ctx --help and ctx delegate --help', async () => {
    const rootHelp = await runCtxMain(['--help'], { env });
    assert.equal(rootHelp.exitCode, 0, rootHelp.stderr);
    assert.match(rootHelp.stdout, /delegate <cli\|api\|auto>/);

    const delegateHelp = await runCtxMain(['delegate', '--help'], { env });
    assert.equal(delegateHelp.exitCode, 0, delegateHelp.stderr);
    assert.match(delegateHelp.stdout, /Usage: ctx delegate <cli\|api\|auto>/);
  });

  it('routes ctx status --diag --help to dedicated diagnostic options while keeping ctx status --help concise', async () => {
    const statusHelp = await runCtxMain(['status', '--help'], { env });
    assert.equal(statusHelp.exitCode, 0, statusHelp.stderr);
    assert.match(statusHelp.stdout, /ctx status \[--actor ID\] \[--json\]/);
    assert.match(statusHelp.stdout, /ctx status --diag/);

    const diagHelp = await runCtxMain(['status', '--diag', '--help'], { env });
    assert.equal(diagHelp.exitCode, 0, diagHelp.stderr);
    assert.match(diagHelp.stdout, /Usage: ctx status --diag \[options\]/);
    for (const flag of ['--gateway', '--token', '--execd', '--timeout', '--summary', '--baseline', '--save-snapshot', '--refresh']) {
      assert.ok(diagHelp.stdout.includes(flag), `expected ctx status --diag --help to document ${flag}`);
    }
  });

  it('routes ctx ps sub-mode --help flags to mode-specific usage strings', async () => {
    const psHelp = await runCtxMain(['ps', '--help'], { env });
    assert.equal(psHelp.exitCode, 0, psHelp.stderr);
    assert.match(psHelp.stdout, /Usage: ctx ps \[--all\]/);

    const bgHelp = await runCtxMain(['ps', '--bg', '--help'], { env });
    assert.equal(bgHelp.exitCode, 0, bgHelp.stderr);
    assert.match(bgHelp.stdout, /Usage: ctx ps --bg \[--actor ID\] \[--all\] \[--json\]/);

    const timersHelp = await runCtxMain(['ps', '--timers', '--help'], { env });
    assert.equal(timersHelp.exitCode, 0, timersHelp.stderr);
    assert.match(timersHelp.stdout, /Usage: ctx ps --timers \[--all\] \[--json\]/);

    const waitsHelp = await runCtxMain(['ps', '--waits', '--help'], { env });
    assert.equal(waitsHelp.exitCode, 0, waitsHelp.stderr);
    assert.match(waitsHelp.stdout, /Usage: ctx wait list \[--all\] \[--actor ID\] \[--status waiting\|fired\|cancelled\|all\]/);

    const pipelineHelp = await runCtxMain(['ps', '--pipeline', '--help'], { env });
    assert.equal(pipelineHelp.exitCode, 0, pipelineHelp.stderr);
    assert.match(pipelineHelp.stdout, /Usage: ctx ps --pipeline \[--parent ID\] \[--limit N\] \[--json\]/);

    // Conflicting mode flags combined with --help fall back cleanly to general ctx ps usage.
    const conflictHelp = await runCtxMain(['ps', '--bg', '--timers', '--help'], { env });
    assert.equal(conflictHelp.exitCode, 0, conflictHelp.stderr);
    assert.match(conflictHelp.stdout, /Usage: ctx ps \[--all\]/);
  });

  it('keeps ctx actor hold usage aligned across --help and missing-arg errors and ctx show free of cmd-*', async () => {
    const holdHelp = await runCtxMain(['actor', 'hold', '--help'], { env });
    assert.equal(holdHelp.exitCode, 0, holdHelp.stderr);
    assert.match(holdHelp.stdout, /Usage: ctx actor hold <actorId> \[--off\] \[--reason TEXT\] \[--json\]/);

    const holdMissing = await runCtxMain(['actor', 'hold'], { env });
    assert.notEqual(holdMissing.exitCode, 0);
    assert.match(holdMissing.stderr, /Usage: ctx actor hold <actorId> \[--off\] \[--reason TEXT\] \[--json\]/);

    const showHelp = await runCtxMain(['show', '--help'], { env });
    assert.equal(showHelp.exitCode, 0, showHelp.stderr);
    assert.match(showHelp.stdout, /wait-\*/);
    assert.match(showHelp.stdout, /bg-\*\/bg_\*\/task-\*/);
    assert.equal(showHelp.stdout.includes('cmd-*'), false);
  });
});
