import type { RunningRetry } from '../../../../../store/src/index.ts';
import { formatPoolCapacityLine } from '../pool-capacity.ts';
import type { PipelineScoreboard, PipelineWorktreeEntry } from './contracts.ts';

function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

export function formatRunningRetry(retry: RunningRetry, nowMs: number): string {
  return `retry=${retry.attempt}/${retry.maxAttempts} last_err=${retry.lastError} elapsed=${formatDurationShort(nowMs - retry.startedAt)}`;
}

function normalizeScopeBucket(rawPattern: string): string | null {
  const trimmed = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed || trimmed === '.' || trimmed === '*' || trimmed === '**') return null;
  const cleaned = trimmed
    .replace(/\/\*\*$/, '')
    .replace(/\/\*$/, '')
    .replace(/\/+$/, '');
  return cleaned || null;
}

function formatWorktreeScopeSummary(worktrees: readonly PipelineWorktreeEntry[]): string | null {
  if (worktrees.length === 0) return null;
  const scopeCounts = new Map<string, number>();
  let unscopedCount = 0;
  for (const wt of worktrees) {
    if (wt.writeScope.length === 0) {
      unscopedCount += 1;
      continue;
    }
    const buckets = new Set<string>();
    let isUnscoped = false;
    for (const raw of wt.writeScope) {
      const bucket = normalizeScopeBucket(raw);
      if (bucket === null) {
        isUnscoped = true;
        break;
      }
      buckets.add(bucket);
    }
    if (isUnscoped || buckets.size === 0) {
      unscopedCount += 1;
    } else {
      for (const bucket of buckets) {
        scopeCounts.set(bucket, (scopeCounts.get(bucket) ?? 0) + 1);
      }
    }
  }
  const parts = [...scopeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([scope, count]) => `${scope}(${count})`);
  if (unscopedCount > 0) {
    parts.push(`unscoped=.(${unscopedCount})`);
  }
  return parts.length > 0 ? `  scopes: ${parts.join(', ')}` : null;
}

export function formatPipelineScoreboardText(board: PipelineScoreboard): string {
  const lines: string[] = [];
  const { poolCapacity, concurrency, readyIssues, worktrees, dirtyFileConflicts, degradedWorktreeProbes } = board;

  const poolLine = formatPoolCapacityLine(poolCapacity);
  if (poolLine) {
    lines.push(poolLine);
  }
  lines.push(
    `concurrency: direct_running=${concurrency.directRunningWorkers}  total_running=${concurrency.totalRunningWorkers}  peak_30m=${concurrency.peakActive30m}  running_>=5m=${concurrency.running5mCount}`,
  );
  for (const w of concurrency.activeWorkers) {
    if (w.retry) lines.push(`  ${w.actorId} ${formatRunningRetry(w.retry, board.generatedAt)}`);
  }
  if (concurrency.longRunning10m.length > 0) {
    const slowSummary = concurrency.longRunning10m
      .map((w) => `${w.actorId}${w.issueId ? `(${w.issueId})` : ''}=${formatDurationShort(w.runningMs)}`)
      .join(', ');
    lines.push(`slow_workers (>=10m): ${slowSummary}`);
  }

  lines.push(`ready_todo (${readyIssues.length}):`);
  if (readyIssues.length === 0) {
    lines.push('  (none)');
  } else {
    for (const issue of readyIssues) {
      const assigneeTag = issue.assigneeId ? `  @${issue.assigneeId}` : '';
      lines.push(`  ${issue.id}\tP${issue.priority}\t${issue.title}${assigneeTag}`);
    }
  }

  const degradedTag = degradedWorktreeProbes > 0 ? `, ${degradedWorktreeProbes} degraded` : '';
  lines.push(
    `worktrees (${worktrees.length} active, ${dirtyFileConflicts.length} dirty conflict${dirtyFileConflicts.length === 1 ? '' : 's'}${degradedTag}):`,
  );
  const scopeSummaryLine = formatWorktreeScopeSummary(worktrees);
  if (scopeSummaryLine) {
    lines.push(scopeSummaryLine);
  }
  for (const conflict of dirtyFileConflicts) {
    const actorTags = conflict.actors
      .map((a) => `${a.actorId}(${a.status}${a.issueId ? `,${a.issueId}` : ''})`)
      .join(', ');
    lines.push(`  [CONFLICT] ${conflict.path} <- ${actorTags}`);
  }
  if (worktrees.length === 0) {
    lines.push('  (none)');
  } else {
    for (const wt of worktrees) {
      const dirtyTag =
        wt.probeStatus === 'ok'
          ? `dirty=${wt.dirtyFiles.length}`
          : wt.probeStatus === 'degraded'
            ? `dirty=unknown(${wt.error ?? 'degraded'})`
            : `dirty=${wt.probeStatus}`;
      const issueTag = wt.issueId ? `\tissue=${wt.issueId}` : '';
      const scopeTag = wt.writeScope.length > 0 ? wt.writeScope.join(',') : '-';
      lines.push(`  ${wt.actorId}\t${wt.status}\tbranch=${wt.branch}\t${dirtyTag}\tscope=${scopeTag}${issueTag}`);
    }
  }

  return lines.join('\n');
}
