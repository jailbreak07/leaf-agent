import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ActionScopeError,
  MAX_ACTION_SCOPE_TOKENS,
  estimateActionScopeTokens,
  validateActionScopeText,
} from '../src/index.ts';

describe('@leaf/node minimal Action Scope validation (< 100 tokens)', () => {
  function formatScope(fields: {
    os?: string;
    arch?: string;
    cwd?: string;
    worktree?: string;
    branch?: string;
    baseline?: string;
    writeScope?: string[];
    port?: number;
    goal: string;
  }): string {
    const header = [
      `env: ${fields.os ?? 'linux'}/${fields.arch ?? 'x64'}`,
      `cwd=${fields.cwd ?? '/work/app'}`,
      ...(fields.worktree ? [`wt=${fields.worktree}`] : []),
      `branch=${fields.branch ?? 'main'}`,
      `base=${fields.baseline ?? 'abc1234'}`,
    ].join(' | ');
    const write = (fields.writeScope ?? ['src/**']).join(', ');
    return `${header}\nwrite: ${write} | PORT=${fields.port ?? 4100}\ngoal: ${fields.goal}`;
  }

  it('validates minimal harmless scopes strictly under 100 tokens', () => {
    const text = formatScope({
      cwd: '/work/leaf',
      worktree: '/work/leaf-wt-1',
      branch: 'feat/node-a1',
      baseline: '887f241',
      writeScope: ['packages/node/**'],
      port: 4123,
      goal: 'implement protocol validator and tests',
    });

    const validated = validateActionScopeText(text);
    assert.equal(validated.ok, true);
    assert.ok(validated.tokenCount > 0 && validated.tokenCount < MAX_ACTION_SCOPE_TOKENS);

    assert.throws(
      () => validateActionScopeText('   '),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'INVALID_INPUT',
    );
  });

  it('fits real macOS worktree paths + 40-char Git SHA baselines + concise goals comfortably under 100 tokens', () => {
    const fullSha = 'eccc570de3ecbe4843ebd95f0c470183d935c5c6';
    const standardMac = validateActionScopeText(formatScope({
      os: 'darwin',
      arch: 'arm64',
      cwd: '/Users/alice/workspace/leaf-agent',
      worktree: '/Users/alice/.leaf/worktrees/leaf-agent/worker-7bbbc17b',
      branch: 'leaf/worker-7bbbc17b/head',
      baseline: fullSha,
      writeScope: ['packages/node/**'],
      port: 4123,
      goal: 'fix remote CAS exclusions and add regression tests',
    }));
    assert.ok(
      standardMac.tokenCount > 0 && standardMac.tokenCount < MAX_ACTION_SCOPE_TOKENS,
      `expected standard macOS worktree scope < 100 tokens, got ${standardMac.tokenCount}`,
    );

    const longMacPath = validateActionScopeText(formatScope({
      os: 'darwin',
      arch: 'arm64',
      cwd: '/Users/developer/Documents/code/leaf-agent',
      worktree: '/Users/developer/Library/Application Support/Leaf/worktrees/leaf-agent/worker-a1b2c3d4',
      branch: 'leaf/worker-a1b2c3d4/head',
      baseline: 'f9e2a2ab4aa2acb38e7c8f7fc6af44153e86da86',
      writeScope: ['packages/node/src/**', 'packages/node/test/**'],
      port: 37819,
      goal: 'fix action-scope token budget and wss 403 handling',
    }));
    assert.ok(
      longMacPath.tokenCount > 0 && longMacPath.tokenCount < MAX_ACTION_SCOPE_TOKENS,
      `expected long macOS Library worktree scope < 100 tokens, got ${longMacPath.tokenCount}`,
    );

    // Abusive SHA stuffing and long ASCII junk must still be rejected
    assert.throws(
      () => validateActionScopeText(`goal: ${Array(13).fill(fullSha).join(' ')}`),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );
    assert.throws(
      () => validateActionScopeText(`goal: ${'a'.repeat(400)}`),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );
  });

  it('enforces hard < 100 token ceiling for English, CJK, 200-digit runs, and rare 3-byte UTF-8', () => {
    // Concise CJK goal passes under < 100 tokens
    const okCjk = validateActionScopeText(formatScope({ goal: '修复节点心跳超时单测' }));
    assert.ok(okCjk.tokenCount > 0 && okCjk.tokenCount < MAX_ACTION_SCOPE_TOKENS);

    // Long CJK goal rejected
    assert.throws(
      () => validateActionScopeText(formatScope({ goal: '重构节点控制面协议与状态机以及内容寻址存储和全量回归测试套件以覆盖所有边界场景和异常恢复逻辑' })),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );

    // 200-digit run rejected (cannot slip under < 100!)
    assert.ok(estimateActionScopeTokens('9'.repeat(200)) >= MAX_ACTION_SCOPE_TOKENS);
    assert.throws(
      () => validateActionScopeText(`goal: ${'9'.repeat(200)}`),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );

    // Rare 3-byte UTF-8 sequence (e.g., 70 U+2603 snowman chars = 210 bytes, 105 estimated tokens) rejected
    assert.throws(
      () => validateActionScopeText('\u2603'.repeat(70)),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );

    // Bloated ASCII goal rejected
    const bloatedGoal =
      'refactor every single subsystem across the entire monorepo including transport framing protocol serialization storage indexing compression telemetry tracing scheduling retries backoff circuit breaking authentication authorization observability and end to end integration harnesses';
    assert.ok(estimateActionScopeTokens(bloatedGoal) >= 50);
    assert.throws(
      () => validateActionScopeText(formatScope({ goal: bloatedGoal })),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'TOKEN_LIMIT_EXCEEDED',
    );
  });

  it('rejects all forbidden-content bypass patterns', () => {
    const bypassGoals = [
      'quota: 500',
      'quota= 500',
      'check quota',
      'LEAF_QUOTA_LIMIT=100',
      'check quota_remaining before exit',
      'LEAF_HOST_ID=h1',
      'host-id=h1',
      'inspect cluster_nodes topology',
      'LEAF_PROXY_PORT=8080',
      'proxy-port=8080',
      'route via http_proxy=127.0.0.1:8080',
      'LEAF_ACCOUNT_SLOT_ID=s1',
      'slotId=s1',
      'use account_id=acct-1 to run',
      'read prior_turns for context',
    ];
    for (const badGoal of bypassGoals) {
      assert.throws(
        () => validateActionScopeText(formatScope({ goal: badGoal })),
        (err: unknown) => err instanceof ActionScopeError && err.code === 'FORBIDDEN_CONTENT',
        `Expected FORBIDDEN_CONTENT for goal: ${badGoal}`,
      );
    }

    assert.throws(
      () => validateActionScopeText('env: linux/x64\nUser: hello\nAssistant: hi'),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'FORBIDDEN_CONTENT',
    );
  });

  it('counts multi-digit timestamps/paths as compact tokens and allows benign Chinese and rate-limit task goals', () => {
    // 13-digit Unix timestamp should count as 1 token, not 13 tokens
    const tsTokens = estimateActionScopeTokens('1735200000000');
    assert.ok(tsTokens <= 4, `expected compact token count for 13-digit timestamp, got ${tsTokens}`);

    // Benign Chinese goal referencing rate-limit tests and a timestamp passes comfortably under 100 tokens
    const benign = validateActionScopeText(formatScope({
      cwd: '/work/repo/services/gateway',
      goal: '修复 API rate-limit 单元测试与时间戳 1735200000000 校验',
    }));
    assert.ok(benign.tokenCount > 0 && benign.tokenCount < MAX_ACTION_SCOPE_TOKENS);

    // Structured rate_limit injection is still rejected
    assert.throws(
      () => validateActionScopeText(formatScope({ goal: 'set rate_limit=100' })),
      (err: unknown) => err instanceof ActionScopeError && err.code === 'FORBIDDEN_CONTENT',
    );
  });
});
