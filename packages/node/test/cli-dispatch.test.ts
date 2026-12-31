import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearCliDispatchCacheForTests,
  cliDispatchBlockCode,
  cliDispatchBlockReason,
  DEFAULT_CLI_DISPATCH_STAT_THROTTLE_MS,
  parseCliDispatchBlockCode,
  readCliDispatchBlockReason,
} from '../src/cli-dispatch.ts';

describe('cli-dispatch authorization contract', () => {
  it('preserves legacy compatibility when settings.json or desktop.imports.codingCliIds is absent', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-dispatch-'));
    try {
      assert.equal(readCliDispatchBlockReason(path.join(tmp, 'missing.json'), 'codex'), undefined);

      const legacyPath = path.join(tmp, 'legacy.json');
      fs.writeFileSync(legacyPath, JSON.stringify({ onboardingCompleted: true, rootRuntime: 'api' }));
      assert.equal(readCliDispatchBlockReason(legacyPath, 'codex'), undefined);
      assert.equal(readCliDispatchBlockReason(legacyPath, 'claude'), undefined);

      const partialImportsPath = path.join(tmp, 'partial.json');
      fs.writeFileSync(partialImportsPath, JSON.stringify({ 'desktop.imports': { mcpServerIds: ['mcp-1'] } }));
      assert.equal(readCliDispatchBlockReason(partialImportsPath, 'agy'), undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks every local CLI when desktop.imports.codingCliIds is empty (custom_api / local model onboarding) while allowing mock', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-dispatch-empty-'));
    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({
        onboardingCompleted: true,
        rootRuntime: 'api',
        'desktop.imports': { codingCliIds: [], mcpServerIds: ['mcp-github'] },
      }));

      for (const cli of ['codex', 'codex-cli', 'claude', 'claude-cli', 'agy', 'opencode', 'devin', 'kimi', 'pi']) {
        const reason = readCliDispatchBlockReason(settingsPath, cli);
        assert.match(reason ?? '', /^cli_not_authorized:/, `expected ${cli} to be blocked`);
      }
      assert.equal(readCliDispatchBlockReason(settingsPath, 'mock'), undefined);
      assert.equal(readCliDispatchBlockReason(settingsPath, 'pi', { bundledPi: true }), undefined);
      assert.match(readCliDispatchBlockReason(settingsPath, 'pi') ?? '', /^cli_not_authorized:/);
      fs.writeFileSync(settingsPath, JSON.stringify({ 'desktop.panicEngaged': true }));
      assert.match(readCliDispatchBlockReason(settingsPath, 'pi', { bundledPi: true }) ?? '', /^cli_not_authorized:/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('allows only explicitly authorized CLIs, normalizes aliases, and fails closed on unreadable settings.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-dispatch-allow-'));
    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({
        'desktop.imports': { codingCliIds: ['cli-codex'] },
      }));

      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex-cli'), undefined);
      assert.match(readCliDispatchBlockReason(settingsPath, 'claude') ?? '', /^cli_not_authorized:.*cli-claude-code/);
      assert.equal(cliDispatchBlockCode('codex-cli'), 'cli_not_authorized:codex');
      assert.equal(cliDispatchBlockReason({ 'desktop.imports': { codingCliIds: [] } }, 'agy')?.startsWith('cli_not_authorized:'), true);

      const corruptPath = path.join(tmp, 'corrupt.json');
      fs.writeFileSync(corruptPath, '{invalid json');
      assert.match(readCliDispatchBlockReason(corruptPath, 'codex') ?? '', /^cli_not_authorized:/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks local coding CLIs under desktop.panicEngaged, desktop.paused, or desktop.tier2Enabled=false without regressing pure CLI leaf up', () => {
    clearCliDispatchCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-dispatch-guard-'));
    try {
      // 1. Pure CLI `leaf setup` / `leaf up` (no desktop.panicEngaged / desktop.paused / desktop.tier2Enabled keys) -> allowed
      const pureCliPath = path.join(tmp, 'pure-cli.json');
      fs.writeFileSync(
        pureCliPath,
        JSON.stringify({
          workspaceDir: tmp,
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          providerKind: 'local_cli',
          'desktop.imports': { codingCliIds: ['cli-claude-code'], primaryCodingCliId: 'cli-claude-code' },
        }),
      );
      assert.equal(readCliDispatchBlockReason(pureCliPath, 'claude-cli'), undefined);
      assert.equal(readCliDispatchBlockReason(pureCliPath, 'claude'), undefined);

      // 2. desktop.panicEngaged === true blocks even explicitly imported CLIs while allowing mock
      const desktopPath = path.join(tmp, 'desktop.json');
      fs.writeFileSync(
        desktopPath,
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          'desktop.tier2Enabled': true,
          'desktop.panicEngaged': true,
          'desktop.imports': { codingCliIds: ['cli-claude-code'] },
        }),
      );
      const panicReason = readCliDispatchBlockReason(desktopPath, 'claude-cli');
      assert.match(panicReason ?? '', /^cli_not_authorized:.*急停/);
      assert.equal(parseCliDispatchBlockCode(panicReason), 'cli_not_authorized:claude');
      assert.equal(
        parseCliDispatchBlockCode(`cli_not_authorized:claude ${panicReason!.slice('cli_not_authorized:'.length).trim()}`),
        'cli_not_authorized:claude',
      );
      assert.equal(readCliDispatchBlockReason(desktopPath, 'mock'), undefined);
      assert.match(
        cliDispatchBlockReason({ 'desktop.panicEngaged': true }, 'codex') ?? '',
        /^cli_not_authorized:.*急停/,
      );

      // 3. desktop.paused === true blocks local CLIs even after panicEngaged is false
      fs.writeFileSync(
        desktopPath,
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          'desktop.tier2Enabled': true,
          'desktop.panicEngaged': false,
          'desktop.paused': true,
          'desktop.imports': { codingCliIds: ['cli-claude-code'] },
        }),
      );
      const pausedReason = readCliDispatchBlockReason(desktopPath, 'claude-cli');
      assert.match(pausedReason ?? '', /^cli_not_authorized:.*暂停/);
      assert.equal(parseCliDispatchBlockCode(pausedReason), 'cli_not_authorized:claude');
      assert.equal(readCliDispatchBlockReason(desktopPath, 'mock'), undefined);

      // 4. desktop.tier2Enabled === false blocks local CLIs in desktop-managed mode even when unpaused & unpanicked
      fs.writeFileSync(
        desktopPath,
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          'desktop.tier2Enabled': false,
          'desktop.panicEngaged': false,
          'desktop.paused': false,
          'desktop.imports': { codingCliIds: ['cli-claude-code'] },
        }),
      );
      const tier2Reason = readCliDispatchBlockReason(desktopPath, 'claude-cli');
      assert.match(tier2Reason ?? '', /^cli_not_authorized:.*Tier 2/);
      assert.equal(parseCliDispatchBlockCode(tier2Reason), 'cli_not_authorized:claude');
      assert.equal(readCliDispatchBlockReason(desktopPath, 'mock'), undefined);

      // 5. Restoring desktop.tier2Enabled=true, desktop.panicEngaged=false, desktop.paused=false re-authorizes imported CLI
      fs.writeFileSync(
        desktopPath,
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          'desktop.tier2Enabled': true,
          'desktop.panicEngaged': false,
          'desktop.paused': false,
          'desktop.imports': { codingCliIds: ['cli-claude-code'] },
        }),
      );
      assert.equal(readCliDispatchBlockReason(desktopPath, 'claude-cli'), undefined);
      assert.match(readCliDispatchBlockReason(desktopPath, 'codex') ?? '', /^cli_not_authorized:/);
    } finally {
      clearCliDispatchCacheForTests();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('readCliDispatchBlockReason caches parsed allowlist by stat signature and supports 500ms stat throttling', (t) => {
    clearCliDispatchCacheForTests();
    t.after(() => clearCliDispatchCacheForTests());
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-dispatch-cache-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const settingsPath = path.join(tmpRoot, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ 'desktop.imports': { codingCliIds: ['cli-codex'] } }),
      'utf8',
    );

    let readCount = 0;
    let statCount = 0;
    const origRead = fs.readFileSync;
    const origStat = fs.statSync;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (path.resolve(String(args[0])) === path.resolve(settingsPath)) readCount += 1;
      return origRead(...args);
    }) as typeof fs.readFileSync;
    fs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
      if (path.resolve(String(args[0])) === path.resolve(settingsPath)) statCount += 1;
      return origStat(...args);
    }) as typeof fs.statSync;

    try {
      // 1. Initial call reads & parses once; subsequent calls on unchanged file do 0 readFileSync
      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
      assert.equal(readCount, 1);
      assert.equal(statCount, 1);

      for (let i = 0; i < 16; i += 1) {
        assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
        assert.match(readCliDispatchBlockReason(settingsPath, 'claude') ?? '', /^cli_not_authorized:/);
      }
      assert.equal(readCount, 1, 'unchanged settings.json must never be re-read or re-parsed');

      // 2. With 500ms statThrottleMs, statSync is skipped within the throttle window and re-checked at +500ms
      const statsBeforeThrottle = statCount;
      const baseNow = 1_700_000_000_000;
      assert.equal(
        readCliDispatchBlockReason(settingsPath, 'codex', {
          statThrottleMs: DEFAULT_CLI_DISPATCH_STAT_THROTTLE_MS,
          nowMs: baseNow,
        }),
        undefined,
      );
      const statsAfterSeed = statCount;
      assert.equal(statsAfterSeed, statsBeforeThrottle + 1);

      for (let dt = 10; dt < 500; dt += 50) {
        assert.equal(
          readCliDispatchBlockReason(settingsPath, 'codex', {
            statThrottleMs: DEFAULT_CLI_DISPATCH_STAT_THROTTLE_MS,
            nowMs: baseNow + dt,
          }),
          undefined,
        );
      }
      assert.equal(statCount, statsAfterSeed, 'statSync must be throttled for 500ms');

      assert.equal(
        readCliDispatchBlockReason(settingsPath, 'codex', {
          statThrottleMs: DEFAULT_CLI_DISPATCH_STAT_THROTTLE_MS,
          nowMs: baseNow + 500,
        }),
        undefined,
      );
      assert.equal(statCount, statsAfterSeed + 1, 'statSync resumes once 500ms throttle window elapses');
      assert.equal(readCount, 1, 'unchanged file after re-stat still performs 0 readFileSync');

      // 3. Immediate on-disk CLI revocation is observed immediately when default statThrottleMs=0 is used
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ 'desktop.imports': { codingCliIds: [] } }),
        'utf8',
      );
      assert.match(readCliDispatchBlockReason(settingsPath, 'codex') ?? '', /^cli_not_authorized:/);
      assert.equal(readCount, 2);
    } finally {
      fs.readFileSync = origRead;
      fs.statSync = origStat;
    }
  });
});
