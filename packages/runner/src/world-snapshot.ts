// Deterministic, zero-wall-clock <world> live runtime snapshot builder.
// Enforces prompt snapshot visibility:
// - NEVER exposes raw inbox seq, drained_at, owner_exposed_at, last_read_seq, manual_unread,
//   starred, console_seen_at, or notify_at.
// - Preserves trusted sender identity (`from`) and stable request refs (`Q1`, `Q2`, ...).
// - XML-escapes all untrusted text and attributes.
// - Injected strictly AFTER the stable <leaf-system-context> + <compact-handoff> prefix
//   so high-frequency <world> mutations NEVER invalidate KV prefix cache.

import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_WORLD_READY_TODO_LIMIT,
  queryRootCapacitySnapshot,
  readEffectiveCapacityFromDb,
  type RootCapacitySnapshot,
} from '../../kernel/src/scheduler/capacity-snapshot.ts';
import { estimateTokens } from '../../platform/src/index.ts';
import {
  activeDiscoveryProject, currentDiscoverySelection, readDiscoveryProjects, AUTOPILOT_CONTINUOUS, activeAutopilotRound, autopilotDirection, readAutopilotDiscovery, readAutopilotUntil,
  VISIBLE_TIMER_SQL, hasTableColumn, nonCancelledInboxSqlPredicate, queryRunningRetries, safeParseJson,
} from '../../store/src/index.ts';
import { buildCapabilitySections, type WorldRuntimeContext } from './world-capabilities.ts';
import { escapeXmlAttr } from './pi-core/embed.ts';
import { asObj } from './runner-primitives.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';

export interface WorldBackgroundCommandItem {
  taskId: string;
  status: string;
  command: string;
  startedAt?: number;
  finishedAt?: number | null;
  actorId?: string | null;
}

export type WorldBackgroundCommandsState =
  | { status: 'ok'; tasks: readonly WorldBackgroundCommandItem[] }
  | { status: 'unavailable'; reason?: string };

export const DEFAULT_WORLD_WARM_IDLE_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_WORLD_PRODUCTIVE_WARM_WINDOW_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_WORLD_MAX_WARM_IDLE_WORKERS = 6;
export const DEFAULT_WORLD_RECENT_FINISHED_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_WORLD_MAX_RECENT_FINISHED_WORKERS = 4;
export const MAX_WORLD_SNAPSHOT_TOKENS = 2_000;
export const MAX_RUNTIMES_SECTION_TOKENS = 2_000;
export const MAX_ACTIVE_PEERS_TOKENS = 300;

export interface BuildWorldSnapshotOptions {
  /** Host environment used when revalidating discovery mounts. */
  env?: NodeJS.ProcessEnv;
  runtime?: WorldRuntimeContext;
  maxOpenRequests?: number;
  maxWorkers?: number;
  maxWarmIdleWorkers?: number;
  warmIdleWindowMs?: number;
  productiveWarmWindowMs?: number;
  maxRecentFinished?: number;
  recentFinishedWindowMs?: number;
  maxWorldTokens?: number;
  maxRuntimesTokens?: number;
  maxWaits?: number;
  maxScheduledMessages?: number;
  maxPeriodicCommands?: number;
  maxBackgroundCommands?: number;
  maxBackgroundCommandsChars?: number;
  maxCommandChars?: number;
  maxSummaryChars?: number;
  nowMs?: number;
  backgroundCommands?: WorldBackgroundCommandsState;
}

export interface WorldSnapshotResult {
  block: string | null;
  /** Change-detection digest covering BOTH rendered XML and any truncated overflow items. */
  digest: string | null;
  /** Escaped live IDs excluded by the worker window, never injected into the prompt. */
  hiddenWorkerIds?: ReadonlySet<string>;
  isIssueLead?: boolean;
  /** Total active registered waits for this actor (including any truncated beyond maxWaits). */
  activeWaitsCount: number;
  /** Total pending future scheduled messages involving this actor (including any truncated). */
  scheduledMessagesCount: number;
  /** Total live execd background commands for this actor (including any truncated). */
  liveBackgroundCommandsCount: number;
  /** True when execd background command lookup was attempted and failed/unavailable. */
  backgroundCommandsUnavailable: boolean;
}

const WORLD_SECTION_BUDGET = 32768 - 128;

function cleanXml(raw: string): string {
  return raw.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
}

function worldAttr(value: unknown): string {
  return escapeXmlAttr(cleanXml(truncateClean(String(value ?? ''), 100)));
}

function escapeXmlText(raw: string): string {
  return cleanXml(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function truncateClean(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatOwnerRequestSummary(raw: string, maxChars: number): string {
  const withoutEmbeds = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/!\[\[[^\]]*\]\]/g, '').replace(/!\[\[[^\]]*$/, '').trim())
    .filter((line) => line.length > 0)
    .join(' ');
  const cleaned = truncateClean(withoutEmbeds, maxChars);
  return cleaned || truncateClean(raw, maxChars);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad3(n: number): string {
  if (n < 10) return `00${n}`;
  if (n < 100) return `0${n}`;
  return String(n);
}

function pad4(n: number): string {
  if (n < 0) return `-${String(-n).padStart(4, '0')}`;
  return String(n).padStart(4, '0');
}

/**
 * Pure integer Gregorian UTC ISO-8601 formatter (`YYYY-MM-DDTHH:MM:SSZ` or `.sssZ`).
 * Uses zero wall-clock or JS time APIs so `world-snapshot.ts` remains 100% deterministic.
 */
export function formatEpochMsUtc(epochMs: number): string {
  const totalMs = Math.trunc(epochMs);
  const msInDay = 86_400_000;
  const days = Math.floor(totalMs / msInDay);
  const remDayMs = totalMs - days * msInDay;
  const hour = Math.floor(remDayMs / 3_600_000);
  const remHourMs = remDayMs - hour * 3_600_000;
  const minute = Math.floor(remHourMs / 60_000);
  const remMinMs = remHourMs - minute * 60_000;
  const second = Math.floor(remMinMs / 1_000);
  const millis = remMinMs - second * 1_000;

  // Howard Hinnant civil_from_days (days since 1970-01-01 -> proleptic Gregorian Y-M-D)
  const z = days + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  let year = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  if (month <= 2) year += 1;

  const base = `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
  return millis > 0 ? `${base}.${pad3(millis)}Z` : `${base}Z`;
}

function formatScheduledInterval(everyMs: number): string {
  const ms = Math.max(1, Math.trunc(everyMs));
  if (ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `every ${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `every ${ms / 1_000}s`;
  return `every ${ms}ms`;
}

const WORLD_ISSUE_ID_RE = /^I\d+$/i;

function parseScheduledInboxRow(rawPayload: string | null | undefined, refId: string | null | undefined, dedupKey: string | null | undefined): {
  summary: string;
  issueId: string | null;
  key: string | null;
  every: string | null;
} {
  const obj = typeof rawPayload === 'string' && rawPayload.trim().startsWith('{')
    ? asObj(safeParseJson(rawPayload))
    : null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const summary =
    str(obj?.text) ??
    str(obj?.body) ??
    str(obj?.goal) ??
    str(obj?.message) ??
    '';
  const issueCandidates = [str(obj?.issueId), str(obj?.issue), str(refId)];
  const issueId = issueCandidates.find((c) => Boolean(c && WORLD_ISSUE_ID_RE.test(c))) ?? null;
  const key = str(obj?.key) ?? str(obj?.scheduleKey) ?? str(dedupKey);
  let every: string | null = null;
  const sched =
    obj?._schedule && typeof obj._schedule === 'object' && !Array.isArray(obj._schedule)
      ? (obj._schedule as Record<string, unknown>)
      : null;
  if (sched) {
    const rawSpec = str(sched.raw);
    if (rawSpec) {
      every = rawSpec;
    } else if (typeof sched.everyMs === 'number' && Number.isFinite(sched.everyMs) && sched.everyMs > 0) {
      every = formatScheduledInterval(sched.everyMs);
    }
  }
  return { summary, issueId, key, every };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    return Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name),
    );
  } catch {
    return false;
  }
}

function parseWorkspaceInfo(rawJson: string | null | undefined): {
  branch: string | null;
  hasActiveWorktree: boolean;
  dir: string | null;
  repo: string | null;
} {
  const parsed = asObj(safeParseJson(rawJson));
  if (!parsed) return { branch: null, hasActiveWorktree: false, dir: null, repo: null };
  const branch =
    typeof parsed.branch === 'string' && parsed.branch.trim() ? parsed.branch.trim() : null;
  const isWorktreeKind = parsed.kind === 'worktree' && !parsed.detachedHead;
  const isLegacyBranch = parsed.kind === undefined && branch !== null;
  const hasActiveWorktree = isWorktreeKind || isLegacyBranch;
  const repo =
    typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : null;
  const root =
    typeof parsed.root === 'string' && parsed.root.trim() ? parsed.root.trim() : null;
  const dir = parsed.kind === 'none' ? null : (repo ?? root);
  return { branch: hasActiveWorktree ? branch : null, hasActiveWorktree, dir, repo };
}

function normalizeRepoKey(rawDir: string | null | undefined): string | null {
  if (typeof rawDir !== 'string') return null;
  const trimmed = rawDir.trim();
  if (!trimmed) return null;
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, '') || normalized;
}

function formatWorkerRuntimeAttr(rawModel: string | null | undefined): string | null {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith('delegate:')) {
    const stripped = trimmed.slice('delegate:'.length).trim();
    return stripped || null;
  }
  return trimmed;
}

function updateTruncatedOpenTag(openLine: string, extraDropped: number, hintAttr?: string): string {
  if (extraDropped <= 0) return openLine;
  let updated = openLine;
  const existing = /\btruncated="(\d+)"/.exec(updated);
  if (existing) {
    const nextCount = Number(existing[1]) + extraDropped;
    updated = updated.replace(/\btruncated="\d+"/, `truncated="${nextCount}"`);
  } else {
    updated = updated.replace(/>$/, ` truncated="${extraDropped}">`);
  }
  if (hintAttr && !/\bhint=/.test(updated)) {
    updated = updated.replace(/>$/, ` ${hintAttr}>`);
  }
  return updated;
}

function trimXmlListSectionToTokenBudget(
  section: string,
  maxTokens: number,
  opts?: { hintAttr?: string; footerLine?: string },
): { section: string | null; droppedLines: string[] } {
  if (estimateTokens(section) <= maxTokens) {
    return { section, droppedLines: [] };
  }
  const lines = section.split('\n');
  if (lines.length < 3) {
    return { section: null, droppedLines: [section] };
  }
  const openLine = lines[0]!;
  const closeLine = lines[lines.length - 1]!;
  const rawItems = lines.slice(1, -1);
  if (rawItems.length === 0) {
    return { section: null, droppedLines: [section] };
  }
  const existingFooter =
    rawItems.length > 0 && rawItems[rawItems.length - 1]!.trimStart().startsWith('<more ')
      ? rawItems[rawItems.length - 1]!
      : undefined;
  const items = existingFooter ? rawItems.slice(0, -1) : rawItems;
  if (items.length === 0) {
    return { section: null, droppedLines: [section] };
  }
  const footerLine = existingFooter ?? opts?.footerLine;
  const renderKept = (keptCount: number): string => {
    const dropped = items.length - keptCount;
    const nextOpen = updateTruncatedOpenTag(openLine, dropped, opts?.hintAttr);
    return [nextOpen, ...items.slice(0, keptCount), ...(footerLine ? [footerLine] : []), closeLine].join('\n');
  };
  let lo = 1;
  let hi = items.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (estimateTokens(renderKept(mid)) <= maxTokens) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best === 0) {
    return { section: null, droppedLines: [section] };
  }
  return {
    section: renderKept(best),
    droppedLines: items.slice(best),
  };
}

/**
 * Builds a deterministic `<world>` XML block reflecting authoritative live kernel state
 * for `actor`: bound `<issue>`, `<open_owner_requests>`, child/project `<workers>`, and
 * active `<waits>`. Returns `null` when no live world entries apply.
 */
export function buildWorldSnapshotWithDigest(
  store: Pick<ReadOnlyLocalStore, 'db'> | null | undefined,
  actor: Pick<ActorRecord, 'id' | 'kind' | 'projectId' | 'issueId'> & {
    issueIds?: readonly string[] | null;
    workDir?: string | null;
    model?: string | null;
  },
  opts: BuildWorldSnapshotOptions = {},
): WorldSnapshotResult {
  const db = store?.db;
  const hasDb = Boolean(db && typeof db.prepare === 'function');
  if (!hasDb && !opts.backgroundCommands) {
    return {
      block: null,
      digest: null,
      activeWaitsCount: 0,
      scheduledMessagesCount: 0,
      liveBackgroundCommandsCount: 0,
      backgroundCommandsUnavailable: false,
    };
  }

  const maxOpenRequests = Math.max(1, opts.maxOpenRequests ?? 20);
  const maxWarmIdleWorkers = Math.max(
    0,
    opts.maxWarmIdleWorkers ?? DEFAULT_WORLD_MAX_WARM_IDLE_WORKERS,
  );
  const warmIdleWindowMs = Math.max(0, opts.warmIdleWindowMs ?? DEFAULT_WORLD_WARM_IDLE_WINDOW_MS);
  const productiveWarmWindowMs = Math.max(
    warmIdleWindowMs,
    opts.productiveWarmWindowMs ?? DEFAULT_WORLD_PRODUCTIVE_WARM_WINDOW_MS,
  );
  const maxRecentFinished = Math.max(
    0,
    opts.maxRecentFinished ?? DEFAULT_WORLD_MAX_RECENT_FINISHED_WORKERS,
  );
  const recentFinishedWindowMs = Math.max(
    0,
    opts.recentFinishedWindowMs ?? DEFAULT_WORLD_RECENT_FINISHED_WINDOW_MS,
  );
  const maxWorldTokens = Math.max(64, Math.floor(opts.maxWorldTokens ?? MAX_WORLD_SNAPSHOT_TOKENS));
  const maxRuntimesTokens = Math.max(64, Math.floor(opts.maxRuntimesTokens ?? MAX_RUNTIMES_SECTION_TOKENS));
  const maxWaits = Math.max(1, opts.maxWaits ?? 20);
  const maxScheduledMessages = Math.max(1, opts.maxScheduledMessages ?? 12);
  const maxPeriodicCommands = Math.max(1, opts.maxPeriodicCommands ?? 12);
  const maxBackgroundCommands = Math.max(1, opts.maxBackgroundCommands ?? 8);
  const maxBackgroundCommandsChars = Math.max(128, opts.maxBackgroundCommandsChars ?? 1_200);
  const maxSummaryChars = Math.max(32, opts.maxSummaryChars ?? 160);
  const maxCommandChars = Math.max(24, opts.maxCommandChars ?? Math.min(maxSummaryChars, 120));
  const explicitNowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.trunc(opts.nowMs) : null;

  const sections: string[] = [];
  // The kernel removes expired leases on timer delivery. Never sample the
  // wall clock or expose a changing countdown in a model snapshot.
  if (db && hasDb && actor.kind === 'root' && tableExists(db, 'kernel_meta')) {
    const until = readAutopilotUntil(db, explicitNowMs ?? 0);
    const allowDiscovery = readAutopilotDiscovery(db, until);
    const once = !until && activeAutopilotRound(db);
    const projects = readDiscoveryProjects(db, actor.id);
    // Discovery roots are user-controlled filesystem mounts. Revalidate the
    // selected path on every snapshot so a symlink replacement cannot leave a
    // stale writable project in the next turn's world delta. The runtime env
    // is the isolated host env when callers provide one, while direct unit
    // callers retain process.env behavior.
    const discovery = activeDiscoveryProject(db, opts.env ?? opts.runtime?.env ?? process.env);
    const selected = discovery?.selected && projects && currentDiscoverySelection(projects) === discovery.selected
      ? discovery.selected
      : undefined;
    const coldstart = Boolean(!until && !once && projects?.seq && (() => {
      try {
        return db.prepare(`SELECT 1 FROM inbox i
          WHERE i.seq = ? AND i.target_actor_id = ? AND (i.drained_at IS NULL OR EXISTS (
            SELECT 1 FROM turn_attempt_inbox b JOIN turn_attempts t USING(actor_id, attempt_id)
            WHERE b.actor_id = i.target_actor_id AND b.inbox_seq = i.seq AND t.status = 'running'
          )) LIMIT 1`).get(projects.seq, actor.id);
      } catch {
        return false;
      }
    })());
    if (projects?.turn?.reads && projects.workspace === actor.workDir) {
      sections.push(`  <discovery_projects access="read-only">${escapeXmlText(JSON.stringify(projects.turn.reads))}</discovery_projects>`,
        '  Use absolute paths for read and project cwd for git status --short. Create separate issues with the project directory name in each title. Delegate clean repos separately with explicit --work-dir and --worktree. Preserve dirty trees.');
    } else if (selected && selected === actor.workDir) {
      sections.push(`  <selected_project>${escapeXmlText(selected)}</selected_project>`,
        '  Use this directory for the requested project. Check git status --short before delegating. Preserve local changes and work serially in place on dirty trees. Only use --worktree on clean repositories with explicit --work-dir.');
    } else if ((once || allowDiscovery || coldstart) && projects?.roots.length && !projects.turn && !projects.selected && projects.workspace === actor.workDir) {
      sections.push(`  <discovery_projects access="read-only">${escapeXmlText(JSON.stringify(projects.roots))}</discovery_projects>`,
        '  Authorized for read-only inspection (direct tools or read-only discovery workers with explicit --work-dir). Do not modify project files before the Owner selects a project or approves changes, and keep most candidate issues in todo so the board does not imply unapproved work is already running.');
    }
    if (until) {
      const mode = until === AUTOPILOT_CONTINUOUS ? 'continuous' : 'timed';
      sections.push(`  <autopilot mode="${mode}" discovery="${allowDiscovery ? 'on' : 'off'}">${autopilotDirection(mode, allowDiscovery)}</autopilot>`);
    } else if (once) {
      // Only the kickoff authorizes dispatch. Reports and concurrent Owner
      // messages must not start another wave while the round is in flight.
      sections.push('  <autopilot mode="once">Owner authorized one round of proactive work and Discovery. Start only on the autopilot_once event. Collect results, report in main chat and stop.</autopilot>');
    }
  }
  const overflowDigestParts: string[] = [];
  let openOwnerRequestsTotal = 0;
  let activeWaitsCount = 0;
  let scheduledMessagesCount = 0;
  let liveBackgroundCommandsCount = 0;
  let backgroundCommandsUnavailable = false;

  // 1. Actor's bound issue(s) (if any — primary issueId plus any secondary actor_issues bindings)
  let isIssueLead = false;
  const boundIssueIds: string[] = [];
  if (hasDb) {
    const seenBoundIssues = new Set<string>();
    const pushBoundIssue = (raw: string | null | undefined): void => {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed && !seenBoundIssues.has(trimmed)) {
        seenBoundIssues.add(trimmed);
        boundIssueIds.push(trimmed);
      }
    };
    pushBoundIssue(actor.issueId);
    if (Array.isArray(actor.issueIds)) {
      for (const raw of actor.issueIds) pushBoundIssue(raw);
    }
    if (tableExists(db!, 'actor_issues')) {
      try {
        const extraRows = db!
          .prepare(
            `SELECT issue_id FROM actor_issues
             WHERE actor_id = ?
             ORDER BY created_at ASC, issue_id ASC`,
          )
          .all(actor.id) as Array<{ issue_id: string | null }>;
        for (const r of extraRows) pushBoundIssue(r.issue_id);
      } catch {
        // ignore if actor_issues unavailable
      }
    }
    if (boundIssueIds.length > 0) {
      try {
        const hasLeadCol = hasTableColumn(db!, 'issues', 'lead_actor_id');
        const stmtSelectBoundIssue = db!.prepare(
          `SELECT id, title, status, assignee_id,
           ${hasLeadCol ? 'lead_actor_id,' : ''}
           CASE WHEN defer_until=-1 OR defer_until > COALESCE(?,unixepoch('subsec')*1000) THEN defer_until END AS defer_until
           FROM issues
           WHERE id = ?
           LIMIT 1`,
        );
        const renderedBoundIssues: string[] = [];
        for (const boundId of boundIssueIds) {
          const issueRow = stmtSelectBoundIssue.get(explicitNowMs, boundId) as
            | {
                id: string;
                title: string;
                status: string;
                assignee_id: string | null;
                lead_actor_id?: string | null;
                defer_until: number | null;
              }
            | undefined;
          if (issueRow) {
            const leadId =
              typeof issueRow.lead_actor_id === 'string' && issueRow.lead_actor_id.trim()
                ? issueRow.lead_actor_id.trim()
                : null;
            if (actor.kind === 'worker' && leadId === actor.id) isIssueLead = true;
            const responder =
              actor.kind === 'worker'
                ? (leadId === actor.id ? 'self' : (leadId ?? 'root'))
                : (leadId ?? 'root');
            const attrs = [
              `id="${worldAttr(issueRow.id)}"`,
              `status="${worldAttr(issueRow.status)}"`,
              `responder="${worldAttr(responder)}"`,
              ...(issueRow.assignee_id ? [`assignee="${worldAttr(issueRow.assignee_id)}"`] : []),
              ...(issueRow.defer_until !== null && issueRow.defer_until !== undefined
                ? [`deferred="true"`]
                : []),
            ].join(' ');
            const titleText = escapeXmlText(truncateClean(issueRow.title, Math.min(maxSummaryChars, 512)));
            renderedBoundIssues.push(`  <issue ${attrs}>${titleText}</issue>`);
          }
        }
        if (renderedBoundIssues.length === 1) {
          sections.push(renderedBoundIssues[0]!);
        } else if (renderedBoundIssues.length > 1) {
          sections.push([
            '  <bound_issues>',
            ...renderedBoundIssues.map((line) => `  ${line}`),
            '  </bound_issues>',
          ].join('\n'));
        }
      } catch {
        // ignore if issues table unavailable
      }
    }
  }

  // 1.5. Worker same-repo active peers (<= MAX_ACTIVE_PEERS_TOKENS) so concurrent writers see collisions at t=0.
  if (hasDb && actor.kind === 'worker' && tableExists(db!, 'actors')) {
    try {
      const hasWorkDirCol = hasTableColumn(db!, 'actors', 'work_dir');
      const hasWorkspaceCol = hasTableColumn(db!, 'actors', 'workspace_json');
      const hasIssuesTableForPeers = tableExists(db!, 'issues');
      const hasLeadColForPeers = hasIssuesTableForPeers && hasTableColumn(db!, 'issues', 'lead_actor_id');
      const selfRow = db!
        .prepare(
          `SELECT parent_id${hasWorkDirCol ? ', work_dir' : ''}${hasWorkspaceCol ? ', workspace_json' : ''}
           FROM actors WHERE id = ? LIMIT 1`,
        )
        .get(actor.id) as
        | { parent_id?: string | null; work_dir?: string | null; workspace_json?: string | null }
        | undefined;
      const selfWs = parseWorkspaceInfo(selfRow?.workspace_json);
      const selfRepoKey = normalizeRepoKey(selfWs.repo ?? selfWs.dir ?? selfRow?.work_dir ?? actor.workDir);
      if (selfRepoKey) {
        const selfParentId =
          typeof selfRow?.parent_id === 'string' && selfRow.parent_id.trim()
            ? selfRow.parent_id.trim()
            : null;
        const peerParams: Array<string> = [actor.id];
        const parentFilter = selfParentId ? 'AND parent_id = ?' : '';
        if (selfParentId) peerParams.push(selfParentId);
        const activeResponderSql = hasLeadColForPeers
          ? `OR (
               status = 'idle'
               AND EXISTS (
                 SELECT 1 FROM issues i
                 WHERE i.lead_actor_id = actors.id
                   AND i.status = 'doing'
               )
             )`
          : '';
        const peerRows = db!
          .prepare(
            `SELECT id, name, status, issue_id, updated_at${hasWorkDirCol ? ', work_dir' : ''}${hasWorkspaceCol ? ', workspace_json' : ''}
             FROM actors
             WHERE kind = 'worker' AND id != ?
               ${parentFilter}
               AND (status IN ('running', 'waiting') ${activeResponderSql})
             ORDER BY updated_at DESC, id ASC`,
          )
          .all(...peerParams) as Array<{
          id: string;
          name: string;
          status: string;
          issue_id: string | null;
          updated_at: number;
          work_dir?: string | null;
          workspace_json?: string | null;
        }>;

        const sameRepoPeers = peerRows
          .map((row) => {
            const ws = parseWorkspaceInfo(row.workspace_json);
            const repoKey = normalizeRepoKey(ws.repo ?? ws.dir ?? row.work_dir);
            return { row, ws, repoKey };
          })
          .filter((entry) => entry.repoKey === selfRepoKey);

        if (sameRepoPeers.length > 0) {
          const peerIssueIds = new Map<string, string[]>();
          const allPeerIssueIdSet = new Set<string>();
          const addPeerIssue = (peerId: string, rawIssueId: string | null | undefined) => {
            const trimmed = typeof rawIssueId === 'string' ? rawIssueId.trim() : '';
            if (!trimmed) return;
            let list = peerIssueIds.get(peerId);
            if (!list) {
              list = [];
              peerIssueIds.set(peerId, list);
            }
            if (!list.includes(trimmed)) {
              list.push(trimmed);
              allPeerIssueIdSet.add(trimmed);
            }
          };
          for (const p of sameRepoPeers) addPeerIssue(p.row.id, p.row.issue_id);
          const peerIdJson = JSON.stringify(sameRepoPeers.map((p) => p.row.id));
          if (tableExists(db!, 'actor_issues')) {
            try {
              const aiRows = db!
                .prepare(
                  `SELECT actor_id, issue_id FROM actor_issues
                   WHERE actor_id IN (SELECT value FROM json_each(?))
                   ORDER BY created_at ASC, issue_id ASC`,
                )
                .all(peerIdJson) as Array<{ actor_id: string; issue_id: string | null }>;
              for (const r of aiRows) addPeerIssue(r.actor_id, r.issue_id);
            } catch {
              // ignore if actor_issues unavailable
            }
          }
          if (hasLeadColForPeers) {
            try {
              const leadRows = db!
                .prepare(
                  `SELECT lead_actor_id, id FROM issues
                   WHERE status = 'doing'
                     AND lead_actor_id IN (SELECT value FROM json_each(?))
                   ORDER BY updated_at DESC, id ASC`,
                )
                .all(peerIdJson) as Array<{ lead_actor_id: string; id: string }>;
              for (const r of leadRows) addPeerIssue(r.lead_actor_id, r.id);
            } catch {
              // ignore if issues unavailable
            }
          }
          const issueMeta = new Map<string, { title: string; status: string }>();
          if (allPeerIssueIdSet.size > 0 && hasIssuesTableForPeers) {
            try {
              const issueRows = db!
                .prepare(
                  `SELECT id, title, status FROM issues
                   WHERE id IN (SELECT value FROM json_each(?))`,
                )
                .all(JSON.stringify([...allPeerIssueIdSet])) as Array<{
                id: string;
                title: string;
                status: string;
              }>;
              for (const ir of issueRows) {
                issueMeta.set(ir.id, { title: String(ir.title ?? ''), status: String(ir.status ?? '') });
              }
            } catch {
              // ignore if issues unavailable
            }
          }

          const peerRank = (status: string): number =>
            status === 'running' ? 0 : status === 'waiting' ? 1 : 2;
          const filteredPeers = sameRepoPeers
            .map((p) => {
              const rawIds = peerIssueIds.get(p.row.id) ?? [];
              const openIds = rawIds.filter((iid) => {
                const st = issueMeta.get(iid)?.status;
                return !st || (st !== 'done' && st !== 'cancelled');
              });
              const primaryTitle = openIds.length > 0 ? (issueMeta.get(openIds[0]!)?.title ?? '') : '';
              return { ...p, openIds, primaryTitle };
            })
            .filter((p) => p.row.status !== 'idle' || p.openIds.length > 0)
            .sort((a, b) => {
              const r = peerRank(a.row.status) - peerRank(b.row.status);
              if (r !== 0) return r;
              const tsDiff = Number(b.row.updated_at ?? 0) - Number(a.row.updated_at ?? 0);
              if (tsDiff !== 0) return tsDiff;
              return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
            });

          if (filteredPeers.length > 0) {
            const peerLines: string[] = [];
            for (const p of filteredPeers) {
              const attrs = [
                `worker="${worldAttr(p.row.id)}"`,
                `name="${worldAttr(p.row.name)}"`,
                `status="${worldAttr(p.row.status)}"`,
                ...(p.openIds.length > 0 ? [`issue="${worldAttr(p.openIds.slice(0, 3).join(','))}"`] : []),
                ...(p.ws.branch ? [`branch="${worldAttr(p.ws.branch)}"`] : []),
              ].join(' ');
              const summary = p.primaryTitle ? escapeXmlText(truncateClean(p.primaryTitle, 40)) : '';
              const line = summary ? `    <peer ${attrs}>${summary}</peer>` : `    <peer ${attrs} />`;
              const candidate = [
                `  <active_peers repo="${worldAttr(selfRepoKey)}">`,
                ...peerLines,
                line,
                '  </active_peers>',
              ].join('\n');
              if (peerLines.length > 0 && estimateTokens(candidate) > MAX_ACTIVE_PEERS_TOKENS) {
                break;
              }
              peerLines.push(line);
            }
            const truncatedPeers = Math.max(0, filteredPeers.length - peerLines.length);
            if (truncatedPeers > 0) {
              overflowDigestParts.push(
                `peers_overflow:${filteredPeers
                  .slice(peerLines.length)
                  .map((p) => `${p.row.id}:${p.row.status}:${p.openIds.join(',')}:${p.ws.branch ?? ''}`)
                  .join('|')}`,
              );
            }
            const openTag =
              truncatedPeers > 0
                ? `  <active_peers repo="${worldAttr(selfRepoKey)}" truncated="${truncatedPeers}">`
                : `  <active_peers repo="${worldAttr(selfRepoKey)}">`;
            sections.push([openTag, ...peerLines, '  </active_peers>'].join('\n'));
          }
        }
      }
    } catch {
      // ignore if actors schema lacks columns on minimal fixtures
    }
  }

  // Only the root coordinator owns the global backlog. Count and bind in one SQLite snapshot.
  let rootCapacitySnap: RootCapacitySnapshot | null = null;
  if (hasDb && actor.kind === 'root' && tableExists(db!, 'issues')) {
    try {
      rootCapacitySnap = queryRootCapacitySnapshot(db!, {
        rootId: actor.id,
        nowMs: explicitNowMs,
        readyTodoLimit: DEFAULT_WORLD_READY_TODO_LIMIT,
        doingLimit: 30,
      });
      const {
        doingCount,
        readyTodoCount,
        blockedTodoCount,
        deferredCount,
        readyTodos,
        doingIssues,
      } = rootCapacitySnap;
      if (doingCount || readyTodoCount || blockedTodoCount || deferredCount) {
        const items: string[] = [];
        let remaining = 12000;
        let renderedReadyCount = 0;
        for (const row of readyTodos) {
          const title = escapeXmlText(truncateClean(String(row.title), Math.min(maxSummaryChars, 160)));
          const item = `    <ready_todo id="${worldAttr(row.id)}" priority="${row.priority}">${title}</ready_todo>`;
          remaining -= item.length + 1;
          if (remaining < 0) break;
          items.push(item);
          renderedReadyCount += 1;
        }
        let renderedDoingCount = 0;
        for (const row of doingIssues) {
          const title = escapeXmlText(truncateClean(String(row.title), Math.min(maxSummaryChars, 160)));
          const responder = row.leadActorId?.trim() || 'root';
          const assigneeTrimmed = row.assigneeId?.trim() || '';
          const workersTrimmed = row.workers?.trim() || '';
          const doingAttrs = [
            `id="${worldAttr(row.id)}"`,
            `priority="${row.priority}"`,
            `responder="${worldAttr(responder)}"`,
            ...(assigneeTrimmed && assigneeTrimmed !== actor.id ? [`assignee="${worldAttr(assigneeTrimmed)}"`] : []),
            ...(workersTrimmed ? [`workers="${worldAttr(workersTrimmed)}"`] : []),
          ].join(' ');
          const item = `    <doing ${doingAttrs}>${title}</doing>`;
          remaining -= item.length + 1;
          if (remaining < 0 && !row.leadActorId) continue;
          items.push(item);
          renderedDoingCount += 1;
        }
        const omitted = (readyTodoCount - renderedReadyCount) + (doingCount - renderedDoingCount);
        const backlogTotal = doingCount + readyTodoCount;
        const hint =
          omitted > 0
            ? ` truncated="${omitted}" hint="ctx issue list --backlog --limit 500 --page 1" pages="${Math.max(1, Math.ceil(backlogTotal / 500))}"`
            : '';
        sections.push(
          [
            `  <active_issues doing="${doingCount}" ready_todo="${readyTodoCount}" blocked_todo="${blockedTodoCount}" deferred="${deferredCount}"${hint}>`,
            ...items,
            '  </active_issues>',
          ].join('\n'),
        );
      }
    } catch {
      sections.push('  <active_issues unavailable="true" />');
    }
  }

  // 2. Open Owner requests (stable [Q1] refs, NO raw inbox seq; delivered/non-cancelled gate; overflow observability)
  if (hasDb && tableExists(db!, 'owner_requests')) {
    try {
      const hasInbox = tableExists(db!, 'inbox');
      const inboxJoinSql = hasInbox ? 'LEFT JOIN inbox ib ON ib.seq = r.inbox_seq' : '';
      const deliveredWhereSql = hasInbox
        ? `AND (ib.seq IS NULL OR (ib.deliver_at <= COALESCE(?, CAST(unixepoch('subsec') * 1000 AS INTEGER)) AND ${nonCancelledInboxSqlPredicate('ib')}))`
        : '';
      const timeParams: Array<string | number | null> = hasInbox ? [explicitNowMs] : [];

      let whereScopeSql = '';
      let scopeParams: Array<string | number> = [];
      let skipQuery = false;
      if (actor.kind === 'worker') {
        if (boundIssueIds.length === 1) {
          whereScopeSql = 'AND r.issue_id = ?';
          scopeParams = [boundIssueIds[0]!];
        } else if (boundIssueIds.length > 1) {
          whereScopeSql = 'AND r.issue_id IN (SELECT value FROM json_each(?))';
          scopeParams = [JSON.stringify(boundIssueIds)];
        } else {
          skipQuery = true;
        }
      }

      if (!skipQuery) {
        const baseFromWhere = `
          FROM owner_requests r
          JOIN issues i ON i.id = r.issue_id
          ${inboxJoinSql}
          WHERE r.resolved_at IS NULL
            AND i.status NOT IN ('done', 'cancelled')
            ${deliveredWhereSql}
            ${whereScopeSql}
        `;
        const allReqRows = db!
          .prepare(
            `SELECT r.issue_id, r.request_num, r.sender_id, r.summary
             ${baseFromWhere}
             ORDER BY r.issue_id ASC, r.request_num ASC`,
          )
          .all(...timeParams, ...scopeParams) as Array<{
          issue_id: string;
          request_num: number;
          sender_id: string;
          summary: string;
        }>;
        const totalOpenReqs = allReqRows.length;
        openOwnerRequestsTotal = totalOpenReqs;
        if (totalOpenReqs > 0) {
          // Reserve the header, closing tag and recovery query before fitting whole
          // escaped requests. Later sections may be dropped, never the pending count.
          let remaining = WORLD_SECTION_BUDGET - 384 - sections.reduce((n, section) => n + section.length + 1, 0);
          const lines: string[] = [];
          for (const r of allReqRows.slice(0, maxOpenRequests)) {
            const summary = escapeXmlText(formatOwnerRequestSummary(r.summary ?? '', Math.min(maxSummaryChars, 512)));
            const line = `    <request issue="${worldAttr(r.issue_id)}" ref="Q${Number(r.request_num)}" from="${worldAttr(r.sender_id)}">${summary}</request>`;
            remaining -= line.length + 1;
            if (remaining < 0) break;
            lines.push(line);
          }
          const truncatedReqs = totalOpenReqs - lines.length;
          if (truncatedReqs > 0) {
            overflowDigestParts.push(
              `req_overflow:${allReqRows
                .slice(lines.length)
                .map((r) => `${r.issue_id}:Q${Number(r.request_num)}:${r.sender_id}:${formatOwnerRequestSummary(r.summary ?? '', maxSummaryChars)}`)
                .join('|')}`,
            );
            lines.push(`    <more total="${totalOpenReqs}" hint="ctx sql 'SELECT issue_id, request_num FROM owner_requests WHERE resolved_at IS NULL ORDER BY issue_id, request_num'" />`);
          }
          const openTag = truncatedReqs > 0
            ? `  <open_owner_requests truncated="${truncatedReqs}">`
            : '  <open_owner_requests>';
          sections.push([openTag, ...lines, '  </open_owner_requests>'].join('\n'));
        }
      }
    } catch {
      sections.push('  <open_owner_requests unavailable="true" />');
    }
  }

  if (db && hasDb && actor.kind === 'root') {
    try {
      const capSections = buildCapabilitySections(db, opts.runtime, actor, rootCapacitySnap?.runnerSlots ?? null,
        worldAttr, explicitNowMs ?? undefined);
      for (const sec of capSections) {
        if (sec.startsWith('  <runtimes')) {
          const trimmed = trimXmlListSectionToTokenBudget(sec, maxRuntimesTokens);
          if (trimmed.droppedLines.length > 0) {
            overflowDigestParts.push(`runtimes_overflow:${trimmed.droppedLines.join('|')}`);
          }
          if (trimmed.section) sections.push(trimmed.section);
        } else {
          sections.push(sec);
        }
      }
    } catch { /* Unreadable settings must not imply authorization. */ }
  }

  // 3. Child / project workers:
  //    - Active workers (`held`, `running`/busy, `waiting`, or waited-on) ALWAYS rank first and are NEVER evicted by `idle` or finished rows.
  //    - Open-issue responders (`lead_actor_id` on `doing`/`todo`) and `doing` sessions (`lead`/`candidate`) rank next.
  //    - Warm `idle` workers are selected by recency (`updated_at DESC`), capped at `maxWarmIdleWorkers`,
  //      limited to genuinely warm/open-issue workers (NEVER ancient closed-issue worktrees), and bounded so
  //      trailing `<waits>` / `<scheduled_messages>` sections are never starved.
  //    - Recently finished (`exited`/`killed`/`closed`) workers within 15m (up to 4) rank last.
  //    - Drop stale historical `idle`/`closed`/`killed`/`exited` rows in SQL and NEVER hash invisible
  //      overflow/historical workers into `digest` so background GC never triggers fake `<world>` re-injection.
  const shownWorkerIds = new Set<string>();
  const hiddenWorkerIds = new Set<string>();
  if (hasDb && actor.kind === 'root') {
    try {
      const capSnap =
        rootCapacitySnap ??
        (() => {
          try {
            return queryRootCapacitySnapshot(db!, {
              rootId: actor.id,
              nowMs: explicitNowMs,
              readyTodoLimit: 0,
              doingLimit: 0,
            });
          } catch {
            return null;
          }
        })();
      const effectiveCapacity =
        capSnap !== null ? capSnap.effectiveCapacity : readEffectiveCapacityFromDb(db!).effectiveCapacity;
      const busyDirectWorkerIds = capSnap?.busyDirectWorkerIds ?? new Set<string>();

      const nowRow = db!
        .prepare(`SELECT COALESCE(?, CAST(unixepoch('subsec') * 1000 AS INTEGER)) AS now_ms`)
        .get(explicitNowMs) as { now_ms: number } | undefined;
      const effectiveNowMs = Number(nowRow?.now_ms ?? 0);
      const warmIdleCutoffMs = effectiveNowMs - warmIdleWindowMs;
      const productiveWarmCutoffMs = effectiveNowMs - productiveWarmWindowMs;
      const recentFinishedCutoffMs = effectiveNowMs - recentFinishedWindowMs;

      const hasActorWaits = tableExists(db!, 'actor_waits');
      const waitedWorkerIds = new Set<string>();
      if (hasActorWaits) {
        const waitedRows = db!
          .prepare(
            `SELECT target_id FROM actor_waits
             WHERE actor_id = ? AND status = 'waiting' AND wait_kind = 'agent' AND target_id IS NOT NULL`,
          )
          .all(actor.id) as Array<{ target_id: string }>;
        for (const r of waitedRows) {
          if (r.target_id) waitedWorkerIds.add(r.target_id);
        }
      }

      const sessions = new Map<string, string>();
      if (tableExists(db!, 'issue_session_events') && tableExists(db!, 'actor_issue_sessions')) {
        for (const row of db!.prepare(`SELECT b.actor_id, b.role FROM actor_issue_sessions b JOIN issues i ON i.id=b.issue_id
          WHERE i.status='doing' AND b.role IN ('lead','candidate')`).all()) {
          sessions.set(String(row.actor_id), String(row.role));
        }
      }
      const hasActorIssuesTable = tableExists(db!, 'actor_issues');
      const hasIssuesTable = tableExists(db!, 'issues');
      const hasModelCol = hasTableColumn(db!, 'actors', 'model');
      const hasWorkDirCol = hasTableColumn(db!, 'actors', 'work_dir');

      const responderWorkerIds = new Set<string>();
      if (hasIssuesTable && hasTableColumn(db!, 'issues', 'lead_actor_id')) {
        for (const row of db!
          .prepare(
            `SELECT DISTINCT lead_actor_id FROM issues
             WHERE status IN ('doing', 'todo')
               AND lead_actor_id IS NOT NULL
               AND trim(lead_actor_id) != ''`,
          )
          .all() as Array<{ lead_actor_id: string }>) {
          responderWorkerIds.add(String(row.lead_actor_id).trim());
        }
      }
      const pinnedWarmWorkerIds = new Set<string>([...sessions.keys(), ...responderWorkerIds]);

      const primaryOpenExpr = hasIssuesTable
        ? `(actors.issue_id IS NOT NULL AND trim(actors.issue_id) != '' AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.id = actors.issue_id AND i.status IN ('done', 'cancelled')))`
        : `(actors.issue_id IS NOT NULL AND trim(actors.issue_id) != '')`;
      const secondaryOpenExpr = hasActorIssuesTable
        ? hasIssuesTable
          ? `EXISTS (SELECT 1 FROM actor_issues ai LEFT JOIN issues i ON i.id = ai.issue_id WHERE ai.actor_id = actors.id AND (i.id IS NULL OR i.status NOT IN ('done', 'cancelled')))`
          : `EXISTS (SELECT 1 FROM actor_issues ai WHERE ai.actor_id = actors.id)`
        : '0';
      const hasOpenBoundIssueExpr = `(${primaryOpenExpr} OR ${secondaryOpenExpr})`;
      const hasAnyBoundIssueExpr = hasActorIssuesTable
        ? `((actors.issue_id IS NOT NULL AND trim(actors.issue_id) != '') OR EXISTS (SELECT 1 FROM actor_issues ai WHERE ai.actor_id = actors.id))`
        : `(actors.issue_id IS NOT NULL AND trim(actors.issue_id) != '')`;
      const notClosedIssuesOnlyExpr = `(NOT (${hasAnyBoundIssueExpr}) OR (${hasOpenBoundIssueExpr}))`;

      const hasPinnedWarm = pinnedWarmWorkerIds.size > 0;
      const pinnedWarmExistsSql = hasPinnedWarm ? `OR id IN (SELECT value FROM json_each(?))` : '';
      const hasWaitedWorkers = waitedWorkerIds.size > 0;
      const waitedExistsSql = hasWaitedWorkers ? `OR id IN (SELECT value FROM json_each(?))` : '';
      const hasBusyDirect = busyDirectWorkerIds.size > 0;
      const busyExistsSql = hasBusyDirect ? `OR id IN (SELECT value FROM json_each(?))` : '';
      const workerQueryParams: Array<string | number> = [
        actor.id,
        warmIdleCutoffMs,
        productiveWarmCutoffMs,
        recentFinishedCutoffMs,
      ];
      if (hasPinnedWarm) workerQueryParams.push(JSON.stringify([...pinnedWarmWorkerIds]));
      if (hasWaitedWorkers) workerQueryParams.push(JSON.stringify([...waitedWorkerIds]));
      if (hasBusyDirect) workerQueryParams.push(JSON.stringify([...busyDirectWorkerIds]));

      const candidateWorkerRows = db!
        .prepare(
          `SELECT id, name, status${hasModelCol ? ', model' : ''}${hasWorkDirCol ? ', work_dir' : ''}, issue_id, workspace_json, updated_at,
                  CASE WHEN (${hasOpenBoundIssueExpr}) THEN 1 ELSE 0 END AS has_open_issue,
                  CASE WHEN (${notClosedIssuesOnlyExpr}) THEN 1 ELSE 0 END AS not_closed_only
           FROM actors
           WHERE kind = 'worker' AND parent_id = ?
             AND (
               status IN ('running', 'waiting', 'held')
               OR (status = 'idle' AND updated_at >= ? AND (${notClosedIssuesOnlyExpr}))
               OR (status = 'idle' AND updated_at >= ? AND (${hasOpenBoundIssueExpr}))
               OR (status IN ('exited', 'killed', 'closed') AND updated_at >= ?)
               ${pinnedWarmExistsSql}
               ${waitedExistsSql}
               ${busyExistsSql}
             )
           ORDER BY updated_at DESC, id ASC`,
        )
        .all(...workerQueryParams) as Array<{
        id: string;
        name: string;
        status: string;
        model?: string | null;
        work_dir?: string | null;
        issue_id: string | null;
        workspace_json: string | null;
        updated_at: number;
        has_open_issue: number;
        not_closed_only: number;
      }>;

      type WorkerTier = 'active' | 'responder' | 'warmIdle' | 'finished';
      type RenderWorkerEntry = {
        row: (typeof candidateWorkerRows)[number];
        branch: string | null;
        dir: string | null;
        waiting: boolean;
        busy: boolean;
        tier: WorkerTier;
      };
      const activeLive: RenderWorkerEntry[] = [];
      const responderIdle: RenderWorkerEntry[] = [];
      const warmIdle: RenderWorkerEntry[] = [];
      const recentFinished: RenderWorkerEntry[] = [];

      for (const w of candidateWorkerRows) {
        const ws = parseWorkspaceInfo(w.workspace_json);
        const effectiveDir = ws.dir || (typeof w.work_dir === 'string' && w.work_dir.trim() ? w.work_dir.trim() : null);
        const isWaited = waitedWorkerIds.has(w.id);
        const isBusy = w.status === 'running' || busyDirectWorkerIds.has(w.id);
        if (w.status === 'held' || isBusy || w.status === 'waiting' || isWaited) {
          activeLive.push({ row: w, branch: ws.branch, dir: effectiveDir, waiting: isWaited, busy: isBusy, tier: 'active' });
        } else if (w.status === 'idle' && pinnedWarmWorkerIds.has(w.id)) {
          responderIdle.push({ row: w, branch: ws.branch, dir: effectiveDir, waiting: false, busy: false, tier: 'responder' });
        } else if (w.status === 'idle') {
          if (
            w.not_closed_only === 1 &&
            (w.updated_at >= warmIdleCutoffMs || (w.has_open_issue === 1 && w.updated_at >= productiveWarmCutoffMs))
          ) {
            warmIdle.push({ row: w, branch: ws.branch, dir: effectiveDir, waiting: false, busy: false, tier: 'warmIdle' });
          }
        } else if (w.updated_at >= recentFinishedCutoffMs) {
          recentFinished.push({ row: w, branch: ws.branch, dir: effectiveDir, waiting: false, busy: false, tier: 'finished' });
        }
      }

      const activePriorityRank = (e: RenderWorkerEntry): number => {
        if (e.row.status === 'held') return 0;
        if (e.busy) return 1;
        if (e.row.status === 'waiting') return 2;
        return 3;
      };
      const workerStatusRank = (status: string): number => {
        switch (status) {
          case 'held':
            return 0;
          case 'running':
            return 1;
          case 'waiting':
            return 2;
          case 'idle':
            return 3;
          case 'exited':
            return 4;
          case 'killed':
            return 5;
          case 'closed':
            return 6;
          default:
            return 7;
        }
      };
      const compareActiveWorkers = (a: RenderWorkerEntry, b: RenderWorkerEntry): number => {
        const rankDiff = activePriorityRank(a) - activePriorityRank(b);
        if (rankDiff !== 0) return rankDiff;
        const statusDiff = workerStatusRank(a.row.status) - workerStatusRank(b.row.status);
        if (statusDiff !== 0) return statusDiff;
        return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
      };
      const compareRenderWorkers = (a: RenderWorkerEntry, b: RenderWorkerEntry): number => {
        const rankDiff = workerStatusRank(a.row.status) - workerStatusRank(b.row.status);
        if (rankDiff !== 0) return rankDiff;
        return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
      };

      const runningLive = activeLive.filter((e) => e.busy && e.row.status !== 'held');
      const runningCount = Math.max(runningLive.length, busyDirectWorkerIds.size);
      // Select top warm-idle and recent-finished slices by recency (SQL ORDER BY updated_at DESC, id ASC).
      const selectedWarmIdle = warmIdle.slice(0, maxWarmIdleWorkers);
      const selectedFinished = recentFinished.slice(0, maxRecentFinished);
      activeLive.sort(compareActiveWorkers);
      // Keep responderIdle, selectedWarmIdle, and selectedFinished in updated_at DESC order while
      // fitting the token budget so the most recently active workers win on truncation.
      const candidateWorkers = [...activeLive, ...responderIdle, ...selectedWarmIdle, ...selectedFinished];
      const truncatedCount =
        Math.max(0, warmIdle.length - selectedWarmIdle.length) +
        Math.max(0, recentFinished.length - selectedFinished.length);

      const formatWorkersOpenTag = (extraTruncated = 0, withHint = false, selfClosing = false): string => {
        const totalTruncated = truncatedCount + extraTruncated;
        const attrs = [
          `running="${runningCount}"`,
          ...(effectiveCapacity !== null ? [`capacity="${effectiveCapacity}"`] : []),
          ...(totalTruncated > 0 ? [`truncated="${totalTruncated}"`] : []),
          ...(withHint ? ['hint="ctx ps"'] : []),
        ].join(' ');
        return selfClosing ? `  <workers ${attrs} />` : `  <workers ${attrs}>`;
      };

      if (candidateWorkers.length > 0) {
        const workerBoundIssues = new Map<string, string[]>();
        const allWorkerIssueIds = new Set<string>();
        for (const e of candidateWorkers) {
          const primary = e.row.issue_id?.trim();
          if (primary) allWorkerIssueIds.add(primary);
        }
        if (hasActorIssuesTable) {
          try {
            const shownIdsJson = JSON.stringify(candidateWorkers.map((e) => e.row.id));
            const boundRows = db!
              .prepare(
                `SELECT actor_id, issue_id FROM actor_issues
                 WHERE actor_id IN (SELECT value FROM json_each(?))
                 ORDER BY created_at ASC, issue_id ASC`,
              )
              .all(shownIdsJson) as Array<{ actor_id: string; issue_id: string | null }>;
            for (const row of boundRows) {
              const issue = row.issue_id?.trim();
              if (!issue) continue;
              allWorkerIssueIds.add(issue);
              let list = workerBoundIssues.get(row.actor_id);
              if (!list) {
                list = [];
                workerBoundIssues.set(row.actor_id, list);
              }
              if (!list.includes(issue)) list.push(issue);
            }
          } catch {
            // ignore if actor_issues unavailable
          }
        }
        const workerIssueStatus = new Map<string, { status: string; updatedAt: number }>();
        if (hasIssuesTable && allWorkerIssueIds.size > 0) {
          try {
            const statusRows = db!
              .prepare(
                `SELECT id, status, updated_at FROM issues
                 WHERE id IN (SELECT value FROM json_each(?))`,
              )
              .all(JSON.stringify([...allWorkerIssueIds])) as Array<{
              id: string;
              status: string;
              updated_at: number;
            }>;
            for (const sr of statusRows) {
              workerIssueStatus.set(sr.id, { status: String(sr.status ?? ''), updatedAt: Number(sr.updated_at ?? 0) });
            }
          } catch {
            // ignore if issues unavailable
          }
        }
        const retries = queryRunningRetries(db!, runningLive.map((e) => e.row.id));
        const openTagLine = formatWorkersOpenTag();
        let remaining = 12000;
        const workerTokenCap = Math.max(256, Math.min(1_200, maxWorldTokens - 128));
        const priorWorldTokens = sections.length > 0
          ? estimateTokens(['<world>', ...sections, '</world>'].join('\n'))
          : estimateTokens('<world>\n</world>');
        const trailingSectionReserve = maxWorldTokens >= 600 ? 256 : 0;
        const optionalWorldTokenLimit = Math.max(256, maxWorldTokens - trailingSectionReserve);
        let workerTokens = estimateTokens(openTagLine) + 4;
        const keptByTier: Record<WorkerTier, Array<{ entry: RenderWorkerEntry; line: string }>> = {
          active: [],
          responder: [],
          warmIdle: [],
          finished: [],
        };
        let extraTruncated = 0;
        let hardCapReached = false;
        let optionalCapReached = false;

        for (const entry of candidateWorkers) {
          const w = entry.row;
          const retry = retries.get(w.id);
          const allIssues: string[] = [];
          const primaryIssue = w.issue_id?.trim();
          if (primaryIssue) allIssues.push(primaryIssue);
          for (const extra of workerBoundIssues.get(w.id) ?? []) {
            if (!allIssues.includes(extra)) allIssues.push(extra);
          }
          const openIssues: string[] = [];
          const doneIssues: Array<{ id: string; updatedAt: number }> = [];
          for (const iid of allIssues) {
            const info = workerIssueStatus.get(iid);
            if (info?.status === 'done') {
              doneIssues.push({ id: iid, updatedAt: info.updatedAt });
            } else if (info?.status !== 'cancelled') {
              openIssues.push(iid);
            }
          }
          doneIssues.sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          const issueAttrValue = openIssues.length > 0 ? openIssues.join(',') : null;
          const recentDoneAttrValue =
            doneIssues.length > 0 ? doneIssues.slice(0, 3).map((d) => d.id).join(',') : null;
          const runtimeAttr = formatWorkerRuntimeAttr(w.model);
          const attrs = [
            `id="${worldAttr(w.id)}"`,
            `name="${worldAttr(w.name)}"`,
            `status="${worldAttr(w.status)}"`,
            ...(runtimeAttr ? [`runtime="${worldAttr(runtimeAttr)}"`] : []),
            ...(issueAttrValue ? [`issue="${worldAttr(issueAttrValue)}"`] : []),
            ...(recentDoneAttrValue ? [`recent_done="${worldAttr(recentDoneAttrValue)}"`] : []),
            ...(entry.dir ? [`dir="${worldAttr(entry.dir)}"`] : []),
            ...(entry.branch ? [`branch="${worldAttr(entry.branch)}"`] : []),
            ...(retry ? [`retry="${retry.attempt}/${retry.maxAttempts}"`, `last_err="${worldAttr(retry.lastError)}"`] : []),
            ...(entry.waiting ? ['waiting="true"'] : []),
          ].join(' ');
          const line = `    <worker ${attrs} />`;
          const lineTokens = estimateTokens(line) + 1;
          const isOptionalTier = entry.tier === 'warmIdle' || entry.tier === 'finished';
          const nextRemaining = remaining - (line.length + 1);
          const nextWorkerTokens = workerTokens + lineTokens;
          const exceedsHardCap = hardCapReached || nextRemaining < 0 || nextWorkerTokens > workerTokenCap;
          const exceedsOptionalReserve =
            isOptionalTier &&
            (optionalCapReached ||
              (trailingSectionReserve > 0 && priorWorldTokens + nextWorkerTokens > optionalWorldTokenLimit));
          if (exceedsHardCap && !sessions.has(w.id)) {
            hardCapReached = true;
            extraTruncated += 1;
            continue;
          }
          if (exceedsOptionalReserve) {
            optionalCapReached = true;
            extraTruncated += 1;
            continue;
          }
          remaining = nextRemaining;
          workerTokens = nextWorkerTokens;
          shownWorkerIds.add(w.id);
          keptByTier[entry.tier].push({ entry, line });
        }

        // Render kept workers deterministically within each tier so non-rendered `updated_at`
        // metadata ticks never churn `<world>` XML or `worldDigest`.
        keptByTier.responder.sort((a, b) => compareRenderWorkers(a.entry, b.entry));
        keptByTier.warmIdle.sort((a, b) => compareRenderWorkers(a.entry, b.entry));
        keptByTier.finished.sort((a, b) => compareRenderWorkers(a.entry, b.entry));
        const renderedLines = [
          ...keptByTier.active,
          ...keptByTier.responder,
          ...keptByTier.warmIdle,
          ...keptByTier.finished,
        ].map((item) => item.line);
        // A missing row might still be running just below the cutoff. Finished
        // rows are only retained for display and must not mask a real exit.
        for (const { row } of [...activeLive, ...responderIdle, ...warmIdle]) {
          if (!shownWorkerIds.has(row.id) && !['closed', 'killed', 'exited'].includes(row.status)) {
            hiddenWorkerIds.add(worldAttr(row.id));
          }
        }
        if (renderedLines.length > 0) {
          const lines = [
            formatWorkersOpenTag(extraTruncated, extraTruncated > 0, false),
            ...renderedLines,
            '  </workers>',
          ];
          sections.push(lines.join('\n'));
        } else {
          sections.push(formatWorkersOpenTag(extraTruncated, extraTruncated > 0, true));
        }
      } else if (effectiveCapacity !== null) {
        sections.push(formatWorkersOpenTag(0, false, true));
      }
    } catch {
      // ignore if actors schema lacks workspace_json on older fixture
    }
  }

  // 4. Active registered waits for this actor (overflow observability; render stable until expiry;
  //    fold redundant hint-free agent waits already represented by `<worker waiting="true" />`)
  if (hasDb && tableExists(db!, 'actor_waits')) {
    try {
      const allWaitRows = db!
        .prepare(
          `SELECT id, wait_kind, target_id, until_at, next_hint
           FROM actor_waits
           WHERE actor_id = ? AND status = 'waiting'
           ORDER BY id ASC`,
        )
        .all(actor.id) as Array<{
        id: string;
        wait_kind: string;
        target_id: string | null;
        until_at: number | null;
        next_hint: string;
      }>;
      const totalWaits = allWaitRows.length;
      activeWaitsCount = totalWaits;
      const visibleWaitRows = allWaitRows.filter((w) => {
        const hasHint = typeof w.next_hint === 'string' && w.next_hint.trim().length > 0;
        const hasUntil = typeof w.until_at === 'number' && Number.isFinite(w.until_at);
        if (w.wait_kind === 'agent' && w.target_id && shownWorkerIds.has(w.target_id) && !hasHint && !hasUntil) {
          return false;
        }
        return true;
      });
      const waitRows = visibleWaitRows.slice(0, maxWaits);
      if (waitRows.length > 0) {
        const truncatedWaits = Math.max(0, visibleWaitRows.length - waitRows.length);
        if (truncatedWaits > 0) {
          overflowDigestParts.push(
            `wait_overflow:${visibleWaitRows
              .slice(maxWaits)
              .map((w) => `${w.id}:${w.wait_kind}:${w.target_id ?? ''}:${w.until_at ?? ''}:${truncateClean(w.next_hint ?? '', maxSummaryChars)}`)
              .join('|')}`,
          );
        }
        const openTag =
          truncatedWaits > 0 ? `  <waits truncated="${truncatedWaits}">` : '  <waits>';
        const lines = [openTag];
        for (const w of waitRows) {
          const untilIso =
            typeof w.until_at === 'number' && Number.isFinite(w.until_at)
              ? formatEpochMsUtc(w.until_at)
              : null;
          const attrs = [
            `kind="${worldAttr(w.wait_kind)}"`,
            ...(w.target_id ? [`target="${worldAttr(w.target_id)}"`] : []),
            ...(untilIso ? [`until="${worldAttr(untilIso)}"`] : []),
          ].join(' ');
          const hint = w.next_hint ? escapeXmlText(truncateClean(w.next_hint, maxSummaryChars)) : '';
          lines.push(hint ? `    <wait ${attrs}>${hint}</wait>` : `    <wait ${attrs} />`);
        }
        lines.push('  </waits>');
        sections.push(lines.join('\n'));
      }
    } catch {
      sections.push('  <waits unavailable="true" />');
    }
  }

  // 4.5. Pending future scheduled messages involving this actor (prevents re-scheduling after compact;
  //      enforces snapshot visibility: NEVER exposes raw inbox seq or drained_at)
  if (hasDb && tableExists(db!, 'inbox')) {
    try {
      const allScheduledRows = db!
        .prepare(
          `SELECT ib.target_actor_id, ib.sender_id, ib.kind, ib.ref_id, ib.payload, ib.deliver_at, ib.dedup_key
           FROM inbox ib
           WHERE ib.drained_at IS NULL
             AND ib.deliver_at > COALESCE(?, CAST(unixepoch('subsec') * 1000 AS INTEGER))
             AND ${nonCancelledInboxSqlPredicate('ib')}
             AND ${VISIBLE_TIMER_SQL}
             AND (ib.target_actor_id = ? OR ib.sender_id = ?)
           ORDER BY ib.deliver_at ASC, ib.target_actor_id ASC, ib.sender_id ASC, ib.kind ASC, ib.seq ASC`,
        )
        .all(explicitNowMs, actor.id, actor.id) as Array<{
        target_actor_id: string;
        sender_id: string;
        kind: string;
        ref_id: string | null;
        payload: string;
        deliver_at: number;
        dedup_key: string | null;
      }>;
      const totalScheduled = allScheduledRows.length;
      scheduledMessagesCount = totalScheduled;
      const shownScheduled = allScheduledRows.slice(0, maxScheduledMessages);
      if (shownScheduled.length > 0) {
        const truncatedScheduled = Math.max(0, totalScheduled - shownScheduled.length);
        if (truncatedScheduled > 0) {
          overflowDigestParts.push(
            `scheduled_overflow:${allScheduledRows
              .slice(maxScheduledMessages)
              .map((r) => {
                const parsed = parseScheduledInboxRow(r.payload, r.ref_id, r.dedup_key);
                return `${r.deliver_at}:${r.target_actor_id}:${r.sender_id}:${r.kind}:${parsed.issueId ?? ''}:${parsed.key ?? ''}:${parsed.every ?? ''}:${truncateClean(parsed.summary, maxSummaryChars)}`;
              })
              .join('|')}`,
          );
        }
        const openTag =
          truncatedScheduled > 0
            ? `  <scheduled_messages truncated="${truncatedScheduled}">`
            : '  <scheduled_messages>';
        const lines = [openTag];
        for (const r of shownScheduled) {
          const parsed = parseScheduledInboxRow(r.payload, r.ref_id, r.dedup_key);
          const atIso = formatEpochMsUtc(r.deliver_at);
          const attrs = [
            `at="${worldAttr(atIso)}"`,
            `to="${worldAttr(r.target_actor_id)}"`,
            `from="${worldAttr(r.sender_id)}"`,
            ...(r.kind ? [`kind="${worldAttr(r.kind)}"`] : []),
            ...(parsed.issueId ? [`issue="${worldAttr(parsed.issueId)}"`] : []),
            ...(parsed.key ? [`key="${worldAttr(parsed.key)}"`] : []),
            ...(parsed.every ? [`every="${worldAttr(parsed.every)}"`] : []),
          ].join(' ');
          const summaryText = parsed.summary
            ? escapeXmlText(truncateClean(parsed.summary, maxSummaryChars))
            : '';
          lines.push(
            summaryText ? `    <scheduled ${attrs}>${summaryText}</scheduled>` : `    <scheduled ${attrs} />`,
          );
        }
        lines.push('  </scheduled_messages>');
        sections.push(lines.join('\n'));
      }
    } catch {
      sections.push('  <scheduled_messages unavailable="true" />');
    }
  }

  // 5. Live execd background commands for this actor (bounded count + char/token cap + explicit unavailable)
  if (opts.backgroundCommands) {
    if (opts.backgroundCommands.status === 'unavailable') {
      backgroundCommandsUnavailable = true;
      sections.push('  <background_commands unavailable="true" />');
    } else {
      const liveTasks = opts.backgroundCommands.tasks
        .filter((t) => {
          if (!t || typeof t.taskId !== 'string' || !t.taskId.trim()) return false;
          if (t.finishedAt !== undefined && t.finishedAt !== null) return false;
          const statusNorm = (t.status || 'running').trim().toLowerCase();
          if (statusNorm === 'exited' || statusNorm === 'killed') return false;
          if (typeof t.actorId === 'string' && t.actorId.trim() && t.actorId.trim() !== actor.id) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aOverdue = (a.status || '').trim().toLowerCase() === 'overdue' ? 0 : 1;
          const bOverdue = (b.status || '').trim().toLowerCase() === 'overdue' ? 0 : 1;
          if (aOverdue !== bOverdue) return aOverdue - bOverdue;
          const aStart = typeof a.startedAt === 'number' && Number.isFinite(a.startedAt) ? a.startedAt : 0;
          const bStart = typeof b.startedAt === 'number' && Number.isFinite(b.startedAt) ? b.startedAt : 0;
          if (bStart !== aStart) return bStart - aStart;
          return a.taskId.localeCompare(b.taskId);
        });

      liveBackgroundCommandsCount = liveTasks.length;
      if (liveTasks.length > 0) {
        const wrapperReserve = 96;
        const innerBudget = Math.max(64, maxBackgroundCommandsChars - wrapperReserve);
        const shownTasks: WorldBackgroundCommandItem[] = [];
        const renderedLines: string[] = [];
        let usedChars = 0;

        for (const task of liveTasks) {
          if (shownTasks.length >= maxBackgroundCommands) break;
          const taskId = task.taskId.trim();
          const status = (task.status || 'running').trim().toLowerCase() || 'running';
          const attrs = `id="${worldAttr(taskId)}" status="${worldAttr(status)}"`;
          const prefix = `    <command ${attrs}>`;
          const suffix = '</command>';
          const rawCmd = truncateClean(task.command ?? '', maxCommandChars);
          let line = rawCmd ? `${prefix}${escapeXmlText(rawCmd)}${suffix}` : `    <command ${attrs} />`;
          const nextCost = (renderedLines.length > 0 ? 1 : 0) + line.length;
          if (renderedLines.length > 0 && usedChars + nextCost > innerBudget) {
            break;
          }
          if (renderedLines.length === 0 && line.length > innerBudget && rawCmd) {
            const maxCmdFit = Math.max(16, innerBudget - prefix.length - suffix.length);
            const fittedCmd = truncateClean(rawCmd, maxCmdFit);
            line = `${prefix}${escapeXmlText(fittedCmd)}${suffix}`;
          }
          shownTasks.push(task);
          renderedLines.push(line);
          usedChars += nextCost;
        }

        const truncatedBg = Math.max(0, liveTasks.length - shownTasks.length);
        if (truncatedBg > 0) {
          overflowDigestParts.push(
            `bg_overflow:${liveTasks
              .slice(shownTasks.length)
              .map((t) => `${t.taskId.trim()}:${(t.status || 'running').trim().toLowerCase()}:${truncateClean(t.command ?? '', maxCommandChars)}`)
              .join('|')}`,
          );
        }
        const openTag =
          truncatedBg > 0
            ? `  <background_commands truncated="${truncatedBg}" hint="run ctx ps --bg for full list">`
            : '  <background_commands>';
        sections.push([openTag, ...renderedLines, '  </background_commands>'].join('\n'));
      }
    }
  }

  if (sections.length === 0) {
    return {
      block: null,
      digest: null,
      activeWaitsCount,
      scheduledMessagesCount,
      liveBackgroundCommandsCount,
      backgroundCommandsUnavailable,
    };
  }
  // Budget escaped XML to <= maxWorldTokens (2,000 tokens by default), trimming overflowing
  // list sections or dropping trailing sections into overflowDigestParts.
  const visible: string[] = [];
  let omittedSections = 0;
  let remainingChars = WORLD_SECTION_BUDGET;
  const wrapperBaseTokens = estimateTokens('<world>\n</world>');
  const truncatedMarkerReserve = estimateTokens('  <truncated sections="99" hint="ctx status" />\n');
  const hasOpenRequestsSection = sections.some((s) => s.startsWith('  <open_owner_requests'));
  const openRequestsReserve = hasOpenRequestsSection ? Math.min(700, Math.floor(maxWorldTokens * 0.45)) : 0;
  const openRequestsFooterLine =
    openOwnerRequestsTotal > 0
      ? `    <more total="${openOwnerRequestsTotal}" hint="ctx sql 'SELECT issue_id, request_num FROM owner_requests WHERE resolved_at IS NULL ORDER BY issue_id, request_num'" />`
      : undefined;
  for (let idx = 0; idx < sections.length; idx += 1) {
    const section = sections[idx]!;
    const hasMoreAfter = idx < sections.length - 1;
    const reserve = omittedSections > 0 || hasMoreAfter ? truncatedMarkerReserve : 0;
    const downstreamReserve =
      section.startsWith('  <active_issues') && hasOpenRequestsSection ? openRequestsReserve : 0;
    const candidateBlock = ['<world>', ...visible, section, '</world>'].join('\n');
    const candidateTokens = estimateTokens(candidateBlock);
    if (
      section.length + 1 <= remainingChars &&
      candidateTokens + reserve + downstreamReserve <= maxWorldTokens
    ) {
      remainingChars -= section.length + 1;
      visible.push(section);
      continue;
    }
    const usedTokens = visible.length > 0
      ? estimateTokens(['<world>', ...visible, '</world>'].join('\n'))
      : wrapperBaseTokens;
    const sectionTokenBudget = maxWorldTokens - usedTokens - reserve - downstreamReserve - 2;
    if (sectionTokenBudget > 16) {
      const hintAttr = section.startsWith('  <workers') ? 'hint="ctx ps"' : undefined;
      const footerLine = section.startsWith('  <open_owner_requests') ? openRequestsFooterLine : undefined;
      const trimmed = trimXmlListSectionToTokenBudget(section, sectionTokenBudget, { hintAttr, footerLine });
      if (trimmed.section && trimmed.section.length + 1 <= remainingChars) {
        const trimmedBlock = ['<world>', ...visible, trimmed.section, '</world>'].join('\n');
        if (estimateTokens(trimmedBlock) + reserve <= maxWorldTokens) {
          if (trimmed.droppedLines.length > 0) {
            overflowDigestParts.push(...trimmed.droppedLines);
            if (section.startsWith('  <workers')) {
              for (const dropped of trimmed.droppedLines) {
                const m = /<worker id="([^"]+)"[^>]*status="([^"]+)"/.exec(dropped);
                if (m && !['closed', 'killed', 'exited'].includes(m[2]!)) {
                  hiddenWorkerIds.add(m[1]!);
                }
              }
            }
          }
          remainingChars -= trimmed.section.length + 1;
          visible.push(trimmed.section);
          continue;
        }
      }
    }
    overflowDigestParts.push(section);
    omittedSections += 1;
  }
  while (omittedSections > 0 && visible.length > 0) {
    const marker = `  <truncated sections="${omittedSections}" hint="ctx status" />`;
    if (estimateTokens(['<world>', ...visible, marker, '</world>'].join('\n')) <= maxWorldTokens) {
      break;
    }
    const popped = visible.pop()!;
    overflowDigestParts.push(popped);
    omittedSections += 1;
  }
  if (omittedSections > 0) {
    visible.push(`  <truncated sections="${omittedSections}" hint="ctx status" />`);
  }
  const block = ['<world>', ...visible, '</world>'].join('\n');
  const digestInput =
    overflowDigestParts.length > 0 ? `${block}\n__overflow__\n${overflowDigestParts.join('\n')}` : block;
  const digest = crypto.createHash('sha256').update(digestInput, 'utf8').digest('hex').slice(0, 16);
  return {
    block,
    digest,
    ...(hiddenWorkerIds.size ? { hiddenWorkerIds } : {}),
    ...(isIssueLead ? { isIssueLead } : {}),
    activeWaitsCount,
    scheduledMessagesCount,
    liveBackgroundCommandsCount,
    backgroundCommandsUnavailable,
  };
}

/**
 * Formats a concise single-line English control-plane managed-state declaration for the
 * compact recovery first screen. Returns `null` when no registered waits,
 * scheduled future messages, active periodic commands, or live background commands exist so routine
 * compacts have zero extra output.
 */
export function formatCompactBackgroundControlNotice(
  snapshot:
    | (Pick<WorldSnapshotResult, 'activeWaitsCount' | 'liveBackgroundCommandsCount'> & {
        scheduledMessagesCount?: number;
      })
    | null
    | undefined,
): string | null {
  if (!snapshot) return null;
  const waits = Math.max(0, Math.trunc(snapshot.activeWaitsCount || 0));
  const scheduled = Math.max(0, Math.trunc(snapshot.scheduledMessagesCount || 0));
  const bg = Math.max(0, Math.trunc(snapshot.liveBackgroundCommandsCount || 0));
  if (waits === 0 && scheduled === 0 && bg === 0) return null;
  if (scheduled === 0) {
    if (waits > 0 && bg > 0) {
      return `<sys kind="compact_background_state">Control plane tracks live state in \`<world>\`: ${waits} registered wait${waits === 1 ? '' : 's'} (auto-wake when satisfied) and ${bg} live background command${bg === 1 ? '' : 's'} (auto-notifies on exit/overdue); no polling needed.</sys>`;
    }
    if (waits > 0) {
      return `<sys kind="compact_background_state">Control plane tracks ${waits} registered wait${waits === 1 ? '' : 's'} in \`<world>\` (auto-wake when satisfied); no polling needed.</sys>`;
    }
    return `<sys kind="compact_background_state">Control plane tracks ${bg} live background command${bg === 1 ? '' : 's'} in \`<world>\` (auto-notifies on exit/overdue, separate from registered waits); no polling needed.</sys>`;
  }
  const parts: string[] = [];
  if (waits > 0) {
    parts.push(`${waits} registered wait${waits === 1 ? '' : 's'} (auto-wake when satisfied)`);
  }
  if (scheduled > 0) {
    parts.push(`${scheduled} scheduled message${scheduled === 1 ? '' : 's'} (auto-delivers at scheduled time)`);
  }
  if (bg > 0) {
    parts.push(`${bg} live background command${bg === 1 ? '' : 's'} (auto-notifies on exit/overdue)`);
  }
  return `<sys kind="compact_background_state">Control plane tracks live state in \`<world>\`: ${parts.join(', ')}; no polling or re-scheduling needed.</sys>`;
}

/**
 * Builds a deterministic `<world>` XML block reflecting authoritative live kernel state
 * for `actor`: bound `<issue>`, `<open_owner_requests>`, child/project `<workers>`, and
 * active `<waits>`. Returns `null` when no live world entries apply.
 */
export function buildWorldSnapshot(
  store: Pick<ReadOnlyLocalStore, 'db'> | null | undefined,
  actor: Pick<ActorRecord, 'id' | 'kind' | 'projectId' | 'issueId'> & {
    issueIds?: readonly string[] | null;
    workDir?: string | null;
    model?: string | null;
  },
  opts: BuildWorldSnapshotOptions = {},
): string | null {
  return buildWorldSnapshotWithDigest(store, actor, opts).block;
}
