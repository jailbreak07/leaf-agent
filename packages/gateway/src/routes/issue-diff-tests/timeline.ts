export interface IssueDiffTestCheck {
  label: string;
  exitCode: number;
  finishedAt: number;
}

export interface IssueDiffTestsState {
  state: 'unconfigured' | 'passed' | 'failed' | 'incomplete' | 'stale';
  head: string;
  checks: IssueDiffTestCheck[];
}

export type ExecutionStatus = 'passed' | 'failed' | 'incomplete';

export type TimelineEvent =
  | { kind: 'mutation'; ts: number }
  | { kind: 'commit'; ts: number; startedAt: number; shaPrefix: string | null; ok: boolean }
  | { kind: 'head_observed'; ts: number; shaPrefix: string }
  | { kind: 'test'; ts: number; label: string; dedupeKey?: string; status: ExecutionStatus; exitCode: number | null };

const MAX_CHECKS = 16;
const COMMIT_TS_SLACK_MS = 2_000;

function dedupeChecks(tests: ReadonlyArray<Extract<TimelineEvent, { kind: 'test' }>>): {
  allLatest: Array<Extract<TimelineEvent, { kind: 'test' }>>;
  checks: IssueDiffTestCheck[];
} {
  const byKey = new Map<string, Extract<TimelineEvent, { kind: 'test' }>>();
  for (const t of tests) {
    const key = t.dedupeKey ?? t.label;
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, t);
  }
  const allLatest = Array.from(byKey.values());
  const withExitCode = allLatest.filter((item) => item.exitCode !== null);

  let selected: Array<Extract<TimelineEvent, { kind: 'test' }>>;
  if (withExitCode.length <= MAX_CHECKS) {
    selected = withExitCode;
  } else {
    // Always preserve failed checks first so >MAX_CHECKS passing checks never evict a failure.
    const failed = withExitCode.filter((item) => item.status === 'failed' || item.exitCode !== 0);
    const passed = withExitCode.filter((item) => item.status !== 'failed' && item.exitCode === 0);
    const keptFailed = failed.slice(-MAX_CHECKS);
    const remainingSlots = MAX_CHECKS - keptFailed.length;
    const keptPassed = remainingSlots > 0 ? passed.slice(-remainingSlots) : [];
    const keptSet = new Set([...keptFailed, ...keptPassed]);
    selected = withExitCode.filter((item) => keptSet.has(item));
  }

  const checks: IssueDiffTestCheck[] = selected.map((item) => ({
    label: item.label,
    exitCode: item.exitCode!,
    finishedAt: item.ts,
  }));
  return { allLatest, checks };
}

export function evaluateTestTimeline(
  events: readonly TimelineEvent[],
  opts: { head: string; headCommitMs: number | null; dirty: boolean },
): IssueDiffTestsState {
  const { head, headCommitMs, dirty } = opts;
  const allTests = events.filter((e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test');
  if (allTests.length === 0) {
    return { state: 'unconfigured', head, checks: [] };
  }

  let lastMutationIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.kind === 'mutation') {
      lastMutationIdx = i;
      break;
    }
  }

  const currentEpoch = events.slice(lastMutationIdx + 1);
  const currentEpochTests = currentEpoch.filter(
    (e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test',
  );

  // Case A: code mutation happened after the last test run -> stale
  if (currentEpochTests.length === 0) {
    // Collect checks from the most recent non-empty test epoch
    let prevEpochEnd = lastMutationIdx;
    let prevEpochStart = 0;
    for (let i = prevEpochEnd - 1; i >= 0; i -= 1) {
      if (events[i]!.kind === 'test') {
        for (let j = i - 1; j >= 0; j -= 1) {
          if (events[j]!.kind === 'mutation') {
            prevEpochStart = j + 1;
            break;
          }
        }
        prevEpochEnd = i + 1;
        break;
      }
    }
    const prevTests = events
      .slice(prevEpochStart, prevEpochEnd)
      .filter((e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test');
    const { checks } = dedupeChecks(prevTests.length > 0 ? prevTests : allTests);
    return { state: 'stale', head, checks };
  }

  const { allLatest, checks } = dedupeChecks(currentEpochTests);
  const hasFailed = allLatest.some((t) => t.status === 'failed' || (t.exitCode !== null && t.exitCode !== 0));
  const hasIncomplete = allLatest.some((t) => t.status === 'incomplete' || t.exitCode === null);

  // Check if any observed commit / HEAD SHA contradicts current target.head
  let lastObservedSha: string | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === 'commit' && ev.ok && ev.shaPrefix) {
      lastObservedSha = ev.shaPrefix;
      break;
    }
    if (ev.kind === 'head_observed') {
      lastObservedSha = ev.shaPrefix;
      break;
    }
  }
  const headLower = head.toLowerCase();
  if (lastObservedSha && !headLower.startsWith(lastObservedSha.toLowerCase())) {
    return { state: 'stale', head, checks };
  }

  // Determine freshness of currentEpochTests against target.head
  let lastTestIdxInEpoch = -1;
  for (let i = currentEpoch.length - 1; i >= 0; i -= 1) {
    if (currentEpoch[i]!.kind === 'test') {
      lastTestIdxInEpoch = i;
      break;
    }
  }
  const latestTestTs = currentEpochTests.reduce((max, t) => Math.max(max, t.ts), 0);
  const commitsAfterLastTest = currentEpoch
    .slice(lastTestIdxInEpoch + 1)
    .filter((e): e is Extract<TimelineEvent, { kind: 'commit' }> => e.kind === 'commit' && e.ok);

  let isFreshForHead = false;
  if (commitsAfterLastTest.length > 0) {
    const lastCommit = commitsAfterLastTest[commitsAfterLastTest.length - 1]!;
    if (lastCommit.shaPrefix) {
      isFreshForHead = headLower.startsWith(lastCommit.shaPrefix.toLowerCase());
    } else if (headCommitMs !== null) {
      isFreshForHead =
        headCommitMs >= Math.floor(lastCommit.startedAt / 1000) * 1000 - COMMIT_TS_SLACK_MS &&
        headCommitMs <= Math.ceil(lastCommit.ts / 1000) * 1000 + COMMIT_TS_SLACK_MS;
    }
  } else if (headCommitMs !== null) {
    isFreshForHead = latestTestTs >= headCommitMs;
  }

  if (!isFreshForHead) {
    return { state: 'stale', head, checks };
  }
  if (hasFailed) {
    return { state: 'failed', head, checks };
  }
  if (hasIncomplete) {
    return { state: 'incomplete', head, checks };
  }
  // Never emit green 'passed' when the worktree has uncommitted changes outside target.head.
  if (dirty) {
    return { state: 'stale', head, checks };
  }
  return { state: 'passed', head, checks };
}
