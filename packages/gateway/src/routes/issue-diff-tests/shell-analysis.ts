import path from 'node:path';
import {
  classifyParsedTest,
  classifyShellSegmentKind,
  type ClassifiedShellTestCommand,
} from './command-classifier.ts';
import {
  analyzeSegmentFailureMasking,
  buildShellTestDedupeKey,
  parseShellSegment,
  sanitizeLabel,
  splitTopLevelShellSegments,
} from './shell-parser.ts';
import type { ExecutionStatus, TimelineEvent } from './timeline.ts';

const FULL_GIT_SHA_LINE_RE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)$/m;
const GIT_COMMIT_OUT_RE = /^\[[^\]]+?\s+([0-9a-f]{7,64})\]/m;

const EXIT_CODE_OUTPUT_PATTERNS: readonly RegExp[] = [
  /^Command exited with code (\d+)\.?\s*$/m,
  /\bCommand exited with code (\d+)\b/,
  /^(?:Process |Shell )?exited with (?:exit )?code (\d+)\.?\s*$/im,
  /^Exit code:\s*(\d+)\s*$/im,
];

const INCOMPLETE_OUTPUT_RE =
  /^(?:Command timed out|Command is still running|Interrupted while running|Execution outcome unknown|Timed out after)\b/im;
const TRUNCATED_OUTPUT_RE =
  /(?:\boutput(?:\s+was)?\s+truncated\b|\btruncated\s+\d+\s+of\s+\d+\s+bytes\b|\[\s*\.\.\.\s*truncated\b|\.\.\.\s*\(truncated\)|\btruncated\s+due\s+to\s+being\s+too\s+long\b)/i;

const NODE_TEST_FAIL_OUTPUT_RE = /(?:^# (?:fail|cancelled) [1-9]\d*\b|^not ok \d+\b)/m;
const NODE_TEST_PASS_OUTPUT_RE = /^# pass [1-9]\d*\b/m;
const NODE_TEST_ZERO_FAIL_RE = /^# fail 0\b/m;
const GENERIC_TEST_FAIL_OUTPUT_RE =
  /(?:^\s*Tests?\s+[1-9]\d*\s+failed\b|^\s*FAIL\s+\S+|^--- FAIL:\s+\S+|\b[1-9]\d*\s+failed\b.*?\bpassed\b|\bpassed\b.*?\b[1-9]\d*\s+failed\b|^\s*[1-9]\d*\s+failed(?:,|\s+in\b)|={3,}.*\b[1-9]\d*\s+failed\b.*={3,}|^FAILED\s+\S+|\btest result:\s*FAILED\b|:\s*error TS\d+:)/m;
const GENERIC_TEST_PASS_OUTPUT_RE =
  /(?:^\s*Tests?\s+[1-9]\d*\s+passed\b|\b[1-9]\d*\s+passed\b|^ok\s+\S+\s+[\d.]+s|\btest result:\s*ok\b)/m;

const SET_PIPEFAIL_RE = /\bset\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;
const UNSET_PIPEFAIL_RE = /\bset\s+(?:\+[a-zA-Z]*o\s+pipefail|\+o\s+pipefail)\b/;
const SET_ERREXIT_RE = /\bset\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/;
const UNSET_ERREXIT_RE = /\bset\s+(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/;

function parseExitCodeFromOutput(output: string): number | null {
  if (!output) return null;
  for (const re of EXIT_CODE_OUTPUT_PATTERNS) {
    const m = re.exec(output);
    if (m?.[1] !== undefined) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function classifyStepOutcome(opts: {
  status: string;
  outcome: string;
  isError: boolean;
  explicitExitCode: number | null;
  output: string;
  interrupted: boolean;
  aborted: boolean;
  backgrounded: boolean;
  missingEndSignal: boolean;
}): { execStatus: ExecutionStatus; exitCode: number | null; hasReliableExitCode: boolean } {
  const {
    status,
    outcome,
    isError,
    explicitExitCode,
    output,
    interrupted,
    aborted,
    backgrounded,
    missingEndSignal,
  } = opts;

  const parsedOutputExit = parseExitCodeFromOutput(output);
  const rawExitCode = explicitExitCode ?? parsedOutputExit;

  const isExplicitIncomplete =
    outcome === 'unknown' ||
    outcome === 'not_run' ||
    interrupted ||
    aborted ||
    backgrounded ||
    status === 'running' ||
    status === 'pending' ||
    status === 'interrupted' ||
    status === 'timeout' ||
    status === 'timed_out' ||
    status === 'aborted' ||
    status === 'cancelled' ||
    INCOMPLETE_OUTPUT_RE.test(output) ||
    missingEndSignal;

  if (rawExitCode !== null) {
    if (rawExitCode !== 0) {
      return { execStatus: 'failed', exitCode: rawExitCode, hasReliableExitCode: true };
    }
    if (isExplicitIncomplete) {
      return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: true };
    }
    if (status === 'error' || status === 'failed' || isError || outcome === 'error') {
      return { execStatus: 'failed', exitCode: 1, hasReliableExitCode: true };
    }
    return { execStatus: 'passed', exitCode: 0, hasReliableExitCode: true };
  }

  if (isExplicitIncomplete) {
    return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: false };
  }
  if (status === 'error' || status === 'failed' || isError || outcome === 'error') {
    return { execStatus: 'failed', exitCode: 1, hasReliableExitCode: false };
  }
  if (status === 'done' || status === 'completed' || status === 'ok' || outcome === 'ok') {
    return { execStatus: 'passed', exitCode: 0, hasReliableExitCode: false };
  }
  return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: false };
}

export function analyzeShellCommand(
  command: string,
  initialCwd: string,
  output: string,
  execStatus: ExecutionStatus,
  exitCode: number | null,
  startedAt: number,
  finishedAt: number,
  knownRoots: readonly string[],
  out: TimelineEvent[],
  hasReliableExitCode = true,
): void {
  const segments = splitTopLevelShellSegments(command);
  if (segments.length === 0) return;

  let cwd = initialCwd;
  let previousCwd = initialCwd;
  let cdFallbackIdx = -1;
  let hasPipefail = false;
  let hasErrexit = false;
  const collectedTests: Array<{
    classified: ClassifiedShellTestCommand;
    dedupeKey: string;
    suppressesFailure: boolean;
    chainedWithoutErrexit: boolean;
    pipedWithoutPipefail: boolean;
    segmentIdx: number;
  }> = [];

  const nonTestOps: Array<{ segmentIdx: number; event: TimelineEvent }> = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]!;
    let matchedShellSetOpt = false;
    if (SET_PIPEFAIL_RE.test(seg.text)) {
      hasPipefail = true;
      matchedShellSetOpt = true;
    }
    if (UNSET_PIPEFAIL_RE.test(seg.text)) {
      hasPipefail = false;
      matchedShellSetOpt = true;
    }
    if (SET_ERREXIT_RE.test(seg.text)) {
      hasErrexit = true;
      matchedShellSetOpt = true;
    }
    if (UNSET_ERREXIT_RE.test(seg.text)) {
      hasErrexit = false;
      matchedShellSetOpt = true;
    }
    if (matchedShellSetOpt && /^\s*set\s+/.test(seg.text)) {
      continue;
    }
    // In `cd dir || test`, the test can only run in the old directory, and a zero
    // exit code may just mean that cd succeeded and the test never ran.
    const isCdFallback = idx === cdFallbackIdx;
    const parsed = parseShellSegment(seg.text, isCdFallback ? previousCwd : cwd);
    // A pipeline runs cd in a subshell. env -C only affects the command it wraps.
    if (parsed.isCd && !parsed.hasPipe) {
      const dir = parsed.args.find((arg) => arg !== '--' && arg !== '-L' && arg !== '-P');
      const nextCwd = dir === '-' ? previousCwd : path.resolve(parsed.cwd, dir ?? '~');
      previousCwd = parsed.cwd;
      cwd = nextCwd;
      if (seg.opAfter === '||') cdFallbackIdx = idx + 1;
    }
    const testMatch = classifyParsedTest(parsed, knownRoots);
    if (testMatch) {
      const { suppressesFailure, chainedWithoutErrexit } = analyzeSegmentFailureMasking(
        segments,
        idx,
        hasErrexit,
      );
      const dedupeKey = buildShellTestDedupeKey(parsed, knownRoots);
      collectedTests.push({
        classified: testMatch,
        dedupeKey,
        suppressesFailure: suppressesFailure || isCdFallback,
        chainedWithoutErrexit,
        pipedWithoutPipefail: parsed.hasPipe && !hasPipefail,
        segmentIdx: idx,
      });
      continue;
    }
    const segKind = classifyShellSegmentKind(parsed);
    if (segKind.kind === 'mutation') {
      nonTestOps.push({ segmentIdx: idx, event: { kind: 'mutation', ts: finishedAt } });
    } else if (segKind.kind === 'git_commit') {
      const shaMatch = GIT_COMMIT_OUT_RE.exec(output);
      nonTestOps.push({
        segmentIdx: idx,
        event: {
          kind: 'commit',
          ts: finishedAt,
          startedAt,
          shaPrefix: shaMatch?.[1]?.toLowerCase() ?? null,
          ok: execStatus === 'passed',
        },
      });
    } else if (segKind.kind === 'git_rev_parse_head' && execStatus === 'passed') {
      const shaMatch = FULL_GIT_SHA_LINE_RE.exec(output.trim());
      if (shaMatch?.[1]) {
        nonTestOps.push({
          segmentIdx: idx,
          event: { kind: 'head_observed', ts: finishedAt, shaPrefix: shaMatch[1].toLowerCase() },
        });
      }
    }
  }

  if (collectedTests.length === 0) {
    for (const op of nonTestOps) out.push(op.event);
    return;
  }

  const resolveTestVerdict = (
    item: (typeof collectedTests)[number],
  ): { status: ExecutionStatus; exitCode: number | null } => {
    if (execStatus === 'failed') return { status: 'failed', exitCode: exitCode ?? 1 };
    if (execStatus === 'incomplete') return { status: 'incomplete', exitCode: null };

    // execStatus === 'passed' (overall shell exited 0 or inferred from status='done' without exit code):
    // Inspect output/fallback whenever the shell could have masked the test runner's exit code
    // (`||` fallback, `;`/`\n` chaining without `set -e`, a pipeline without `set -o pipefail`),
    // or when no explicit/parsed exit code was present (e.g., truncated tool output).
    const outputShowsFailure =
      NODE_TEST_FAIL_OUTPUT_RE.test(output) || GENERIC_TEST_FAIL_OUTPUT_RE.test(output);
    const outputShowsPass =
      (NODE_TEST_PASS_OUTPUT_RE.test(output) && NODE_TEST_ZERO_FAIL_RE.test(output)) ||
      GENERIC_TEST_PASS_OUTPUT_RE.test(output);

    if (item.suppressesFailure || item.chainedWithoutErrexit || item.pipedWithoutPipefail) {
      if (outputShowsFailure) {
        return { status: 'failed', exitCode: 1 };
      }
      if (item.suppressesFailure) {
        return { status: 'incomplete', exitCode: null };
      }
      if (item.chainedWithoutErrexit && collectedTests.length > 1) {
        return { status: 'incomplete', exitCode: null };
      }
      if (!outputShowsPass) {
        return { status: 'incomplete', exitCode: null };
      }
    } else if (!hasReliableExitCode) {
      if (outputShowsFailure) {
        return { status: 'failed', exitCode: 1 };
      }
      if (TRUNCATED_OUTPUT_RE.test(output) && !outputShowsPass) {
        return { status: 'incomplete', exitCode: null };
      }
    }
    return { status: 'passed', exitCode: 0 };
  };

  if (execStatus === 'passed' || collectedTests.length === 1) {
    // Emit non-test ops and test events in exact segment order
    const combined: Array<{ segmentIdx: number; event: TimelineEvent }> = [...nonTestOps];
    for (const t of collectedTests) {
      const verdict = resolveTestVerdict(t);
      combined.push({
        segmentIdx: t.segmentIdx,
        event: {
          kind: 'test',
          ts: finishedAt,
          label: t.classified.label,
          dedupeKey: t.dedupeKey,
          status: verdict.status,
          exitCode: verdict.exitCode,
        },
      });
    }
    combined.sort((a, b) => a.segmentIdx - b.segmentIdx);
    for (const entry of combined) out.push(entry.event);
    return;
  }

  // Compound command with multiple tests that failed or was incomplete:
  // emit mutations before first test, then a single combined check so we never guess which sub-check passed.
  const firstTestIdx = collectedTests[0]!.segmentIdx;
  for (const op of nonTestOps) {
    if (op.segmentIdx < firstTestIdx) out.push(op.event);
  }
  const combinedLabel = sanitizeLabel(
    collectedTests.map((t) => t.classified.label).join(' && '),
    knownRoots,
  );
  const combinedDedupeKey = collectedTests.map((t) => t.dedupeKey).join('\n&&\n');
  out.push({
    kind: 'test',
    ts: finishedAt,
    label: combinedLabel,
    dedupeKey: combinedDedupeKey,
    status: execStatus,
    exitCode: execStatus === 'failed' ? (exitCode ?? 1) : null,
  });
  for (const op of nonTestOps) {
    if (op.segmentIdx > firstTestIdx && op.event.kind === 'mutation') out.push(op.event);
  }
}
