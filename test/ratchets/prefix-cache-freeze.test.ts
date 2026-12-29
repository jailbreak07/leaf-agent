// Mechanical Ratchet:
// Prefix-Cache Zero-Wall-Clock & Cross-Turn Byte-Identity Guard.
//
// Auto-discovered by `scripts/run-ratchets.mjs` (`npm run check:arch`).
// Runs in <300ms with zero external processes or network calls:
//   (a) Static lexical/source guard on `packages/runner/src/prompt-builder.ts`
//       (and `packages/runner/src/pi-core/freeze.ts`) forbidding live wall-clock
//       or locale-volatile calls in executable code (including `${...}` template
//       interpolations) so no future edit can silently shatter the KV prefix cache.
//   (b) Behavioral cross-turn byte-identity probe across distinct simulated
//       wall-clock timestamps (`t0`, `t0 + 1h`, `t0 + 24h`) and mid-session store
//       mutations, verifying byte-identical system prompt + FrozenSessionHead
//       until an explicit `compact` or model switch occurs, and confirming
//       per-turn volatile hints/timestamps live strictly at the tail boundary.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openKernelDb } from '../../packages/kernel/src/index.ts';
import {
  buildSystemPrompt,
  clearSkillDiscoveryCache,
} from '../../packages/runner/src/prompt-builder.ts';
import { buildWorldSnapshotWithDigest } from '../../packages/runner/src/world-snapshot.ts';
import { buildHarnessTurnPrompts } from '../../packages/runner/src/harness-turn-settlement.ts';
import {
  extractActiveFrozenHead,
  resolveOrFreezeSessionHead,
  sha256Hex,
  toPersistedFrozenHead,
  type ToolDeclaration,
  type ViewMetaSnapshot,
} from '../../packages/runner/src/pi-core/freeze.ts';
import { ReadOnlyLocalStore, type ActorRecord } from '../../packages/runner/src/store-ro.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROMPT_BUILDER_PATH = path.join(REPO_ROOT, 'packages/runner/src/prompt-builder.ts');
const FREEZE_MODULE_PATH = path.join(REPO_ROOT, 'packages/runner/src/pi-core/freeze.ts');

interface WallClockViolation {
  rule: string;
  line: number;
  snippet: string;
}

const FORBIDDEN_WALL_CLOCK_RULES: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'Date.now', re: /\bDate\s*\.\s*now\b|\bDate\s*\[\s*['"]now['"]\s*\]/g },
  { name: 'new Date', re: /\bnew\s+Date\b|\bDate\s*\(/g },
  { name: 'performance.now', re: /\bperformance\s*\.\s*now\b|\bperformance\s*\.\s*timeOrigin\b/g },
  { name: 'process.hrtime', re: /\bprocess\s*\.\s*hrtime(?:\s*\.\s*bigint)?\b/g },
  { name: 'toISOString', re: /\.\s*toISOString\s*\(/g },
  { name: 'toLocaleTimeString', re: /\.\s*toLocaleTimeString\s*\(/g },
  { name: 'toLocaleDateString', re: /\.\s*toLocaleDateString\s*\(/g },
  { name: 'toLocaleString', re: /\.\s*toLocaleString\s*\(/g },
  { name: 'Intl.DateTimeFormat', re: /\bIntl\s*\.\s*DateTimeFormat\b/g },
];

/**
 * Strips JS/TS comments (`//`, `/* ... *\/`) and static string literal contents
 * while preserving newlines (for accurate line numbers) and preserving executable
 * `${ ... }` expressions inside template literals (including nested braces/templates).
 */
function stripCommentsAndStaticStringsPreservingTemplateExprs(source: string): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;

  // Stack of open template interpolation brace depths.
  const templateBraceDepths: number[] = [];

  const scanTemplateStatic = () => {
    out.push('`');
    while (i < n) {
      const ch = source[i]!;
      if (ch === '\\') {
        out.push(' ');
        i += 1;
        if (i < n) {
          out.push(source[i] === '\n' ? '\n' : ' ');
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        out.push('`');
        i += 1;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out.push('${');
        i += 2;
        templateBraceDepths.push(0);
        return;
      }
      out.push(ch === '\n' ? '\n' : ' ');
      i += 1;
    }
  };

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out.push('  ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    // Single- or double-quoted string literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < n) {
        const c = source[i]!;
        if (c === '\\') {
          out.push(' ');
          i += 1;
          if (i < n) {
            out.push(source[i] === '\n' ? '\n' : ' ');
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    // Template literal start
    if (ch === '`') {
      i += 1;
      scanTemplateStatic();
      continue;
    }

    // Track braces when inside a `${ ... }` template expression
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        out.push(ch);
        i += 1;
        continue;
      }
      if (ch === '}') {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          out.push('}');
          i += 1;
          scanTemplateStatic();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
        out.push(ch);
        i += 1;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function scanWallClockViolations(source: string): WallClockViolation[] {
  const scrubbed = stripCommentsAndStaticStringsPreservingTemplateExprs(source);
  const rawLines = source.split(/\r?\n/);
  const scrubbedLines = scrubbed.split(/\r?\n/);
  const violations: WallClockViolation[] = [];

  for (let idx = 0; idx < scrubbedLines.length; idx += 1) {
    const lineText = scrubbedLines[idx]!;
    for (const rule of FORBIDDEN_WALL_CLOCK_RULES) {
      rule.re.lastIndex = 0;
      if (rule.re.test(lineText)) {
        violations.push({
          rule: rule.name,
          line: idx + 1,
          snippet: (rawLines[idx] ?? '').trim().slice(0, 160),
        });
      }
    }
  }

  return violations;
}

function withMockedWallClock<T>(epochMs: number, fn: () => T): T {
  const RealDate = globalThis.Date;
  class MockDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(epochMs);
      } else {
        super(...(args as [string | number | Date]));
      }
    }
    static override now(): number {
      return epochMs;
    }
  }
  globalThis.Date = MockDate as DateConstructor;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

describe('Ratchet: Prefix-Cache Zero-Wall-Clock & Cross-Turn Byte-Identity', () => {
  it('(a) statically forbids wall-clock and locale-volatile calls in prompt-builder.ts and pi-core/freeze.ts', () => {
    for (const targetPath of [PROMPT_BUILDER_PATH, FREEZE_MODULE_PATH]) {
      const relPath = path.relative(REPO_ROOT, targetPath);
      const source = fs.readFileSync(targetPath, 'utf8');
      const violations = scanWallClockViolations(source);
      assert.deepEqual(
        violations,
        [],
        `${relPath} must contain ZERO wall-clock or locale-volatile calls so KV prefix cache stays byte-identical:\n` +
          violations.map((v) => `  - ${relPath}:${v.line} [${v.rule}]: ${v.snippet}`).join('\n'),
      );
    }

    // Self-test: verify synthetic wall-clock injections (including inside `${...}` template literals) are caught,
    // while comments and static documentation strings are ignored without false positives.
    const benignSample = [
      '// Never call Date.now() or new Date().toISOString() here',
      '/* performance.now() and process.hrtime() are forbidden */',
      'const doc = "format dates as YYYY-MM-DD, not new Date().toLocaleTimeString()";',
      'const tmpl = `static text Date.now() ${actorName} end`;',
    ].join('\n');
    assert.deepEqual(scanWallClockViolations(benignSample), [], 'benign comments/strings must pass');

    const badSamples: Array<{ label: string; code: string; expectedRule: string }> = [
      { label: 'Date.now()', code: 'const t = Date.now();', expectedRule: 'Date.now' },
      { label: 'new Date() in template', code: 'const s = `Time: ${new Date().toISOString()}`;', expectedRule: 'new Date' },
      { label: 'performance.now()', code: 'const p = performance.now();', expectedRule: 'performance.now' },
      { label: 'process.hrtime', code: 'const h = process.hrtime.bigint();', expectedRule: 'process.hrtime' },
      { label: 'toLocaleTimeString()', code: 'const x = d.toLocaleTimeString();', expectedRule: 'toLocaleTimeString' },
      { label: 'toLocaleString()', code: 'const y = count.toLocaleString("en-US");', expectedRule: 'toLocaleString' },
    ];
    for (const sample of badSamples) {
      const hits = scanWallClockViolations(sample.code);
      assert.ok(
        hits.some((h) => h.rule === sample.expectedRule),
        `self-test failed to catch ${sample.label}: got ${JSON.stringify(hits)}`,
      );
    }
  });

  it('(b) proves cross-turn byte-identical system prompt & FrozenSessionHead across +1h/+24h clock shifts and mid-session store mutations until compact or model switch', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-prefix-cache-ratchet-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const t0 = Date.UTC(2026, 5, 1, 8, 0, 0);
    const tPlus1h = t0 + 3_600_000;
    const tPlus24h = t0 + 86_400_000;

    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, 10000, 0, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'gemini-4-neon', tmpDir, t0);
      insActor.run('proj-cache', 'worker', 'CacheProj', 'root', 'proj-cache', 'gemini-4-neon', tmpDir, t0);
      insActor.run('worker-cache', 'worker', 'CacheWorker', 'proj-cache', 'proj-cache', 'gemini-4-neon', tmpDir, t0);

      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        )
        .run(
          'note1',
          'Prefix Cache Rule',
          t0,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: 'Prefix Cache Rule',
            content: 'Keep system prompt strictly immutable.',
            pinnedBy: 'root',
            pinnedAt: t0,
          }),
        );

      clearSkillDiscoveryCache();
      const tools: ToolDeclaration[] = [
        {
          name: 'bash',
          description: 'Execute a shell command',
          parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        },
      ];

      // 1. Direct buildSystemPrompt invariance across t0, t0 + 1h, t0 + 24h for root, project, worker
      const actors: ActorRecord[] = [
        store.actors.get('root')!,
        store.actors.get('proj-cache')!,
        store.actors.get('worker-cache')!,
      ];
      // Internal lease timers must not leak the wrap-up instruction to a live
      // session through <world> before delivery. Ordinary timers stay visible.
      const schedule = db.raw.prepare(`INSERT INTO inbox
        (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, created_at)
        VALUES ('root', 'harness', 'message', '{}', ?, ?, ?)`);
      schedule.run(tPlus24h, 'explicit', t0);
      const world = () => buildWorldSnapshotWithDigest(store, actors[0]!, { nowMs: tPlus1h });
      const before = world();
      assert.equal(before.scheduledMessagesCount, 1);
      schedule.run(tPlus24h, 'autopilot:wrapup', tPlus1h);
      assert.deepEqual(world(), before);
      for (const actor of actors) {
        const s0 = withMockedWallClock(t0, () =>
          buildSystemPrompt({ actor, model: 'gemini-4-neon', store, env: {} }),
        );
        db.raw.prepare("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', ?, ?)").run(String(tPlus24h), tPlus1h);
        const s1h = withMockedWallClock(tPlus1h, () =>
          buildSystemPrompt({ actor, model: 'gemini-4-neon', store, env: {} }),
        );
        db.raw.prepare("DELETE FROM kernel_meta WHERE key = 'autopilotUntil'").run();
        const s24h = withMockedWallClock(tPlus24h, () =>
          buildSystemPrompt({ actor, model: 'gemini-4-neon', store, env: {} }),
        );
        assert.equal(s1h, s0, `${actor.kind} buildSystemPrompt drifted after +1h clock shift`);
        assert.equal(s24h, s0, `${actor.kind} buildSystemPrompt drifted after +24h clock shift`);
        assert.equal(sha256Hex(s24h), sha256Hex(s0));
        assert.doesNotMatch(
          s0,
          /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}|\b\d+\s+(?:seconds?|minutes?|hours?|days?)\s+ago\b/i,
          `${actor.kind} system prompt must never interpolate wall-clock ISO timestamps or relative elapsed times`,
        );
      }

      // 2. Cross-turn FrozenSessionHead invariance across clock shifts + mid-session store mutations
      const coordinatorActor = store.actors.get('root')!;
      const turn1System = withMockedWallClock(t0, () =>
        buildSystemPrompt({ actor: coordinatorActor, model: 'gemini-4-neon', store, env: {} }),
      );
      const turn1 = withMockedWallClock(t0, () =>
        resolveOrFreezeSessionHead({
          actorId: coordinatorActor.id,
          fallbackSessionId: 'sess-turn-1',
          model: 'gemini-4-neon',
          system: turn1System,
          tools,
          toolChoice: 'auto',
          stored: null,
        }),
      );
      assert.equal(turn1.restored, false);

      const viewSnapshots: ViewMetaSnapshot[] = [
        {
          entryId: 'msg:sess-turn-1:a1',
          entryKind: 'assistant',
          kind: 'assistant',
          meta: {
            frozenHead: toPersistedFrozenHead(turn1.head, null),
          },
        },
      ];

      // Mutate store mid-session at t0 + 1h: insert a brand-new pinned note and bump actor updated_at
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        )
        .run(
          'note2',
          'Mid-Session Mutation',
          tPlus1h,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: 'Mid-Session Mutation',
            content: 'Must NOT invalidate Turn 2 FrozenSessionHead.',
            pinnedBy: 'root',
            pinnedAt: tPlus1h,
          }),
        );
      db.raw
        .prepare(`UPDATE actors SET updated_at = ? WHERE id = 'root'`)
        .run(tPlus1h);

      const freshPromptAfterMutation = withMockedWallClock(tPlus1h, () =>
        buildSystemPrompt({ actor: store.actors.get('root')!, model: 'gemini-4-neon', store, env: {} }),
      );
      assert.ok(
        freshPromptAfterMutation.includes('Mid-Session Mutation'),
        'sanity check: fresh buildSystemPrompt sees the new pinned note',
      );
      assert.notEqual(freshPromptAfterMutation, turn1System);

      // Turn 2 (+1h) and Turn 3 (+24h): FrozenSessionHead restores stored prefix byte-for-byte
      for (const [turnIdx, ts, fallbackSid] of [
        [2, tPlus1h, 'sess-turn-2'],
        [3, tPlus24h, 'sess-turn-3'],
      ] as const) {
        const extracted = extractActiveFrozenHead(viewSnapshots);
        assert.ok(extracted.stored, `Turn ${turnIdx} must find stored FrozenSessionHead`);
        const restored = withMockedWallClock(ts, () =>
          resolveOrFreezeSessionHead({
            actorId: coordinatorActor.id,
            fallbackSessionId: fallbackSid,
            model: 'gemini-4-neon',
            system: extracted.stored!.system,
            tools,
            toolChoice: 'auto',
            stored: extracted.stored,
          }),
        );
        assert.equal(restored.restored, true, `Turn ${turnIdx} must restore existing FrozenSessionHead`);
        assert.equal(restored.head.spec.sessionId, 'sess-turn-1');
        assert.equal(restored.head.spec.prefixHash, turn1.head.spec.prefixHash);
        assert.equal(restored.head.system, turn1.head.system);
        assert.equal(restored.head.toolsJson, turn1.head.toolsJson);
      }

      // 3. Per-turn volatile hints & time metadata belong strictly at the tail message boundary
      const builtClean = withMockedWallClock(t0, () =>
        buildHarnessTurnPrompts({
          isDelegate: false,
          actor: coordinatorActor,
          resolvedModelRaw: 'gemini-4-neon',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          store,
          env: {},
          compactBoundary: 'genesis',
          priorNative: null,
          priorDelegateRuntimeId: null,
          priorDelegateContinuationKey: null,
          priorHadSession: false,
          nativeRuntimeChanged: false,
          delegateRuntimeChanged: false,
          resumeSessionId: null,
          localRuntime: null,
          pendingInboxIds: new Set<string>(),
          retryRecoveryBanner: null,
          userMessageBlock: `[user id=m1 ts=${new Date(t0).toISOString()}]\nHello at t0`,
          suggestCompactHint: false,
          nativeOpts: {},
        }),
      );
      const builtWithVolatileTail = withMockedWallClock(tPlus24h, () =>
        buildHarnessTurnPrompts({
          isDelegate: false,
          actor: coordinatorActor,
          resolvedModelRaw: 'gemini-4-neon',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          store,
          env: {},
          compactBoundary: 'genesis',
          priorNative: null,
          priorDelegateRuntimeId: null,
          priorDelegateContinuationKey: null,
          priorHadSession: false,
          nativeRuntimeChanged: false,
          delegateRuntimeChanged: false,
          resumeSessionId: null,
          localRuntime: null,
          pendingInboxIds: new Set<string>(),
          retryRecoveryBanner: '<interrupted-turn-recovery>\nattempt 2/3\n</interrupted-turn-recovery>',
          userMessageBlock: `[user id=m2 ts=${new Date(tPlus24h).toISOString()}]\nFollow-up at +24h`,
          suggestCompactHint: true,
          nativeOpts: {},
        }),
      );

      const sysCloseTag = '</leaf-system-context>';
      const cleanHeadEnd = builtClean.prompt.indexOf(sysCloseTag);
      const volatileHeadEnd = builtWithVolatileTail.prompt.indexOf(sysCloseTag);
      assert.ok(builtClean.prompt.startsWith('<leaf-system-context>\n'));
      assert.ok(
        builtWithVolatileTail.prompt.startsWith('<leaf-system-context>\n'),
        'volatile per-turn hints must NEVER be prepended before <leaf-system-context>',
      );
      assert.equal(
        builtWithVolatileTail.prompt.slice(0, volatileHeadEnd + sysCloseTag.length),
        builtClean.prompt.slice(0, cleanHeadEnd + sysCloseTag.length),
        'system-context prefix must stay 100% byte-identical even with shift-handover hint, retry banner, and +24h tail timestamp',
      );
      const tailSection = builtWithVolatileTail.prompt.slice(volatileHeadEnd + sysCloseTag.length);
      assert.match(tailSection, /<sys kind="shift_rotation"/);
      assert.match(tailSection, /<recovery-notice reason="turn_retry"/);
      assert.match(tailSection, /<interrupted-turn-recovery>/);
      assert.match(tailSection, /2026-06-02T08:00:00\.000Z/);

      // 4. Explicit compact invalidates pre-compact FrozenSessionHead and picks up the new pinned note cleanly
      viewSnapshots.push({
        entryId: 'note-compact-1',
        entryKind: 'compact',
        kind: 'compact',
        meta: { compact: true },
      });
      const postCompactExtracted = extractActiveFrozenHead(viewSnapshots);
      assert.equal(postCompactExtracted.compactAnchorId, 'note-compact-1');
      assert.equal(postCompactExtracted.stored, null, 'explicit compact must invalidate pre-compact FrozenSessionHead');

      const postCompactHead = resolveOrFreezeSessionHead({
        actorId: coordinatorActor.id,
        fallbackSessionId: 'sess-post-compact',
        model: 'gemini-4-neon',
        system: freshPromptAfterMutation,
        tools,
        toolChoice: 'auto',
        stored: postCompactExtracted.stored,
      });
      assert.equal(postCompactHead.restored, false);
      assert.equal(postCompactHead.head.spec.sessionId, 'sess-post-compact');
      assert.notEqual(postCompactHead.head.spec.prefixHash, turn1.head.spec.prefixHash);
      assert.ok(postCompactHead.head.system.includes('Mid-Session Mutation'));

      // 5. Explicit model switch rotates FrozenSessionHead cleanly with updated calibration/prefixHash
      const claudeSystem = buildSystemPrompt({
        actor: store.actors.get('root')!,
        model: 'claude-sonnet-4-5',
        store,
        env: {},
      });
      const rotatedHead = resolveOrFreezeSessionHead({
        actorId: coordinatorActor.id,
        fallbackSessionId: 'sess-model-switch',
        model: 'claude-sonnet-4-5',
        system: claudeSystem,
        tools,
        toolChoice: 'auto',
        stored: toPersistedFrozenHead(postCompactHead.head, 'note-compact-1'),
      });
      assert.equal(rotatedHead.restored, false);
      assert.equal(rotatedHead.head.spec.sessionId, 'sess-model-switch');
      assert.ok(rotatedHead.rotatedFields?.includes('model'));
      assert.notEqual(rotatedHead.head.spec.prefixHash, postCompactHead.head.spec.prefixHash);
      assert.ok(rotatedHead.head.system.includes('- Model: claude-sonnet-4-5'));
    } finally {
      store.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
