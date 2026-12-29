import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SOFT_WATERMARK_LOC,
  countLinesOfCode,
  evaluateLongFileRatchet,
  formatArchCohesionHint,
  isMainEntry,
  isNormalizedRepoRelPath,
  isRatchetDSourceScopePath,
} from '../../../scripts/run-ratchets.mjs';
import { useTempDirs } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TAP_GATE_SCRIPT = fileURLToPath(new URL('../../../scripts/verify-tap-no-unexpected-skip.mjs', import.meta.url));

interface ReunifiedModuleSpec {
  readonly modulePath: string;
  readonly removedSibling: string;
  readonly minimumLoc?: number;
  readonly requiredRuntimeExports: readonly string[];
}

const REUNIFIED_DEEP_MODULES: readonly ReunifiedModuleSpec[] = [
  {
    modulePath: 'packages/kernel/src/store/schema.ts',
    removedSibling: 'packages/kernel/src/store/schema-fts.ts',
    requiredRuntimeExports: [
      'ACTOR_HOLD_REASONS',
      'ACTOR_HOLD_REASON_SET',
      'CANONICAL_READ_URGENCIES',
      'CANONICAL_READ_URGENCY_SET',
      'FTS5_LEXICAL_V2_DDL',
      'INBOX_FTS_EXCLUDED_KINDS',
      'INBOX_FTS_MAX_CHARS',
      'ISSUE_CORE_COLUMNS',
      'MESSAGES_META_FTS_CONTENT_MAX_CHARS',
      'MESSAGES_META_FTS_EXCLUDED_KINDS',
      'MESSAGES_META_FTS_MAX_CHARS',
      'MESSAGES_META_FTS_SUMMARY_MAX_CHARS',
      'NON_NOTIFIABLE_ACTOR_STATUS_SET',
      'RELEASE_TURN_OUTCOMES_DDL',
      'RUNNER_FAILURE_STATUS_LINE_RE',
      'SCHEMA_DDL',
      'SCHEMA_VERSION',
      'SEARCH_GRAPH_DDL',
      'TERMINAL_ACTOR_STATUSES',
      'TERMINAL_ACTOR_STATUS_SET',
      'extractInboxPayloadText',
      'isTerminalActorStatus',
      'normalizeActorHoldReason',
      'normalizeReadUrgency',
      'stripStaleFaultStatusLine',
    ],
  },
  {
    modulePath: 'packages/kernel/src/store/migrations.ts',
    removedSibling: 'packages/kernel/src/store/migrations-legacy.ts',
    // Historical one-time upgrade code was collapsed into canonical schema DDL.
    minimumLoc: 200,
    requiredRuntimeExports: [
      'FTS5_LEXICAL_V2_SENTINEL',
      'STATE_MACHINE_HYGIENE_SENTINEL',
      'canTakeSchemaFastPath',
      'ensureReleaseTurnOutcomesSchemaIfNeeded',
      'initializeCanonicalSchemaMetadata',
      'persistSchemaFingerprint',
      'reconcileCanonicalSchema',
      'runSteadyStateStartupReconciliations',
    ],
  },
  {
    modulePath: 'packages/harness/src/drivers/cli-claude.ts',
    removedSibling: 'packages/harness/src/drivers/claude-stream-json-parser.ts',
    requiredRuntimeExports: [
      'buildClaudeCliArgs',
      'createClaudeStreamLineAdapter',
      'normalizeClaudeModelName',
      'parseClaudeStreamLine',
    ],
  },
  {
    modulePath: 'packages/adapter-feishu/src/adapter.ts',
    removedSibling: 'packages/adapter-feishu/src/adapter-events.ts',
    requiredRuntimeExports: ['FeishuAdapter'],
  },
  {
    modulePath: 'packages/kernel/src/protocol/handlers/issues.ts',
    removedSibling: 'packages/kernel/src/protocol/handlers/issues-helpers.ts',
    requiredRuntimeExports: [
      'execIssueCreate',
      'execIssueDepAdd',
      'execIssueDepRemove',
      'execIssueGet',
      'execIssueMutation',
      'execIssueUpdate',
      'handleIssueClosedCascadesInTx',
      'maybeEmitUnblocked',
      'maybePromoteDelegatedIssueToDoing',
    ],
  },
  {
    modulePath: 'packages/execd/src/worktree/rpc.ts',
    removedSibling: 'packages/execd/src/worktree/rpc-handlers.ts',
    requiredRuntimeExports: [
      'MANAGED_WORKTREE_BRANCH_PREFIX',
      'deleteManagedBranchAfterWorktreeRemoval',
      'handleWorktreeArchiveRemoveRpc',
      'handleWorktreeGcRpc',
      'isManagedWorktreeBranch',
      'parseWorktreeGcRpcParams',
      'resolveWorktreeCheckedOutBranch',
    ],
  },
  {
    modulePath: 'packages/execd/src/capability/ctx-proxy.ts',
    removedSibling: 'packages/execd/src/capability/ctx-proxy-helpers.ts',
    requiredRuntimeExports: [
      'DREAM_PIN_CAPABILITY',
      'PLATFORM_ALLOWED_KERNEL_OPS',
      'ROOT_ALLOWED_KERNEL_OPS',
      'TARGET_ACTOR_ID_OPS',
      'WORKER_ALLOWED_KERNEL_OPS',
      'WORKER_PROXY_BG_OPS',
      'WorkerCapabilityProxy',
      'createWorkerCapabilityProxy',
      'hasVerifiedDreamCapability',
      'sanitizeWorkerKernelRequest',
    ],
  },
  {
    modulePath: 'packages/execd/src/capability/ctx-proxy-policy.ts',
    removedSibling: 'packages/execd/src/capability/ctx-proxy-policy-rules.ts',
    requiredRuntimeExports: [
      'CLOSED_ISSUE_STATUSES',
      'DREAM_PIN_CAPABILITY',
      'PLATFORM_ALLOWED_KERNEL_OPS',
      'ROOT_ALLOWED_KERNEL_OPS',
      'TARGET_ACTOR_ID_OPS',
      'WORKER_ALLOWED_KERNEL_OPS',
      'hasVerifiedDreamCapability',
      'isPlainObject',
      'isUserAssigneeValue',
      'sanitizeWorkerKernelRequest',
    ],
  },
];

function makeSyntheticSource(lines: number, headerComment = ''): string {
  const arr: string[] = [];
  if (headerComment) arr.push(headerComment);
  while (arr.length < lines) {
    arr.push(`export const line_${arr.length} = ${arr.length};`);
  }
  return `${arr.join('\n')}\n`;
}

describe('repo-ratchets-and-tap-gate: Ratchet (d) 800-LOC soft watermark, reunified deep module parity, and TAP skip gate', () => {
  const { makeTempDir } = useTempDirs('leaf-ratchet-tap-');

  function checkTap(...results: string[]) {
    const dir = makeTempDir('leaf-tap-gate-');
    const file = path.join(dir, 'matrix.tap');
    fs.writeFileSync(file, ['ok 1 - pass', ...results, '# pass 1', '# fail 0', '# cancelled 0'].join('\r\n'));
    return spawnSync(process.execPath, [TAP_GATE_SCRIPT, file], { encoding: 'utf8' });
  }

  it('passes silently when loc <= 800 and emits non-blocking [ARCH-COHESION-HINT] when loc > 800 (never honoring inline comments)', () => {
    const warnings: string[] = [];
    const okRes = evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/a.ts', loc: 1 },
        { relPath: 'packages/kernel/src/b.ts', loc: 679 },
        { relPath: 'packages/kernel/src/c.ts', loc: 800 },
      ],
      { warn: (msg: string) => warnings.push(msg) },
    );
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.violations, []);
    assert.deepEqual(okRes.hints, []);
    assert.equal(warnings.length, 0);

    const softWithInlineComment = makeSyntheticSource(950, '// @allow-long-file maxLoc=2000');
    const largeCohesive = makeSyntheticSource(1450, '/* @allow-long-file */');
    assert.equal(countLinesOfCode(softWithInlineComment), 950);
    assert.equal(countLinesOfCode(largeCohesive), 1450);

    const hintRes = evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/self-exempt-soft.ts', content: softWithInlineComment },
        { relPath: 'packages/kernel/src/deep-cohesive.ts', content: largeCohesive },
      ],
      { warn: (msg: string) => warnings.push(msg) },
    );
    assert.equal(hintRes.ok, true);
    assert.deepEqual(hintRes.violations, []);
    assert.equal(hintRes.hints.length, 2);
    assert.deepEqual(warnings, [
      formatArchCohesionHint('packages/kernel/src/self-exempt-soft.ts', 950, 800),
      formatArchCohesionHint('packages/kernel/src/deep-cohesive.ts', 1450, 800),
    ]);
  });

  it('matches Ratchet (d) source scope paths, validates LOC inputs, rejects control chars, and compares Windows drive casing', () => {
    assert.equal(isRatchetDSourceScopePath('packages/demo/src/deep.ts'), true);
    assert.equal(isRatchetDSourceScopePath('apps/console/src/Panel.tsx'), true);
    assert.equal(isRatchetDSourceScopePath('README.md'), false);
    assert.equal(isRatchetDSourceScopePath('packages/demo/test/a.test.ts'), false);
    assert.equal(isRatchetDSourceScopePath('packages/demo/dist/a.ts'), false);
    assert.equal(isRatchetDSourceScopePath('packages/demo/src/node_modules/a.ts'), false);

    const invalidNoContent = evaluateLongFileRatchet(
      [
        { relPath: 'packages/demo/src/neg.ts', loc: -10 },
        { relPath: 'packages/demo/src/float.ts', loc: 800.5 },
        { relPath: 'packages/demo/src/nan.ts', loc: Number.NaN },
        { relPath: 'packages/demo/src/empty.ts' },
      ],
      { silent: true },
    );
    assert.equal(invalidNoContent.ok, true);
    assert.equal(invalidNoContent.violations.length, 0);
    assert.equal(invalidNoContent.hints.length, 0);

    const fallbackWarnings: string[] = [];
    const invalidWithContent = evaluateLongFileRatchet(
      [
        { relPath: 'packages/demo/src/sneaky.ts', loc: -5, content: makeSyntheticSource(1450) },
        { relPath: 'packages/demo/src/sneaky-float.ts', loc: 100.25, content: makeSyntheticSource(900) },
      ],
      { warn: (msg: string) => fallbackWarnings.push(msg) },
    );
    assert.equal(invalidWithContent.ok, true);
    assert.equal(invalidWithContent.violations.length, 0);
    assert.equal(invalidWithContent.hints.length, 2);
    assert.equal(invalidWithContent.hints[0]!.loc, 1450);
    assert.equal(invalidWithContent.hints[1]!.loc, 900);

    assert.equal(isNormalizedRepoRelPath('packages/demo/src/ok.ts'), true);
    assert.equal(isNormalizedRepoRelPath('packages/demo/src/nul.ts\0'), false);
    assert.equal(isNormalizedRepoRelPath('packages/demo/src/lf\n.ts'), false);
    assert.equal(isNormalizedRepoRelPath('packages/demo/src/tab\t.ts'), false);
    assert.equal(isNormalizedRepoRelPath('packages/demo/src/del\x7f.ts'), false);

    const winMetaUrl = 'file:///C:/Repo/scripts/run-ratchets.mjs';
    assert.equal(isMainEntry(winMetaUrl, 'c:\\repo\\scripts\\run-ratchets.mjs', { platform: 'win32', realpath: (p: string) => p }), true);
    assert.equal(
      isMainEntry(winMetaUrl, 'c:\\repo\\scripts\\run-ratchets.mjs', {
        platform: 'win32',
        realpath: () => {
          throw new Error('ENOENT');
        },
      }),
      true,
    );
    assert.equal(
      isMainEntry('file:///repo/scripts/run-ratchets.mjs', '/Repo/scripts/run-ratchets.mjs', {
        platform: 'linux',
        realpath: (p: string) => p,
      }),
      false,
    );
  });

  it('keeps reunified deep modules intact without artificial sibling splits and preserves required runtime exports', async () => {
    const ticketNamedTests = fs
      .readdirSync(path.join(REPO_ROOT, 'packages/platform/test'))
      .filter((name) => /^i\d+-.*\.test\.ts$/.test(name));
    assert.deepEqual(ticketNamedTests, [], 'Expected zero ticket-prefixed iXXXX-*.test.ts files in packages/platform/test');

    for (const spec of REUNIFIED_DEEP_MODULES) {
      const moduleAbs = path.join(REPO_ROOT, spec.modulePath);
      const siblingAbs = path.join(REPO_ROOT, spec.removedSibling);
      assert.equal(fs.existsSync(moduleAbs), true, `Expected re-unified module to exist: ${spec.modulePath}`);
      assert.equal(fs.existsSync(siblingAbs), false, `Expected artificial leaf sibling to be deleted: ${spec.removedSibling}`);

      const loc = countLinesOfCode(fs.readFileSync(moduleAbs, 'utf8'));
      const minimumLoc = spec.minimumLoc ?? 600;
      assert.ok(
        loc >= minimumLoc,
        `Expected re-unified deep module ${spec.modulePath} to remain unified (>=${minimumLoc} LOC; Ratchet (d) ${SOFT_WATERMARK_LOC}-LOC watermark is non-blocking), got ${loc} LOC`,
      );

      const mod = (await import(pathToFileURL(moduleAbs).href)) as Record<string, unknown>;
      const actualExports = new Set(Object.keys(mod));
      const requiredExports = [...spec.requiredRuntimeExports].sort();
      const missingExports = requiredExports.filter((key) => !actualExports.has(key));
      assert.deepEqual(missingExports, [], `Missing required runtime exports for ${spec.modulePath}: ${missingExports.join(', ')}`);
      for (const key of requiredExports) {
        assert.notEqual(mod[key], undefined, `Expected runtime export "${key}" in ${spec.modulePath} to be defined`);
      }
    }
  });

  it('TAP skip gate reports unmarked skips at top level and nested suites while allowing explicit platform/capability skips', () => {
    const unmarked = ['ok 2 - top # SKIP', '    ok 1 - child # SKIP', '        not ok 1 - nested # SKIP'];
    const failed = checkTap(...unmarked);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /unexpectedSkips=3\b/);
    for (const result of unmarked) assert.ok(failed.stderr.includes(result), failed.stderr);

    const allowed = checkTap(
      'ok 2 - top # SKIP [PLATFORM_ONLY] requires Linux',
      '        ok 1 - nested # SKIP [CAPABILITY_SKIP] missing setfacl',
      '    # diagnostic: ok 2 - example # SKIP',
    );
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /unexpectedSkips=0\b/);
  });
});
