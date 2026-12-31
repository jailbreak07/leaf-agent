import fs from 'node:fs';
import path from 'node:path';
import {
  extractCrossPlatformBasename,
  normalizePathKey,
  resolveHomeDir,
} from '../platform-paths.ts';
import { mapScanBatch } from '../scan-batch.ts';
import { scanConversationHistory, scanOpenCodeHistory } from './conversation-parsers.ts';
import { inspectProjectGit } from './git-inspect.ts';
import {
  createMacosTccGuard,
  expandCliRoots,
  inferWorktreeParent,
  isInternalScratchWorkspacePath,
  projectSearchBoundaries,
  readProjectRules,
  resolveProjectRootDir,
} from './project-discovery.ts';
import {
  clampInt,
  dedupeAndFormatMessages,
  normalizeTextSnippet,
  pushWarning,
} from './redaction.ts';
import { scanCodexHistory, scanSessionHistory } from './session-parsers.ts';
import {
  CLI_DEFAULT_SOURCES,
  DEFAULT_GIT_STATUS_MAX_BYTES,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_TAKEOVER_DAYS,
  DEFAULT_TAKEOVER_MAX_BYTES,
  DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS,
  DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT,
  DEFAULT_TAKEOVER_MAX_PROJECTS,
  DEFAULT_TAKEOVER_MAX_RULE_CHARS,
  MAX_GIT_STATUS_MAX_BYTES,
  MAX_TAKEOVER_MAX_BYTES,
  MAX_TAKEOVER_MAX_MESSAGE_CHARS,
  MAX_UNASSIGNED_MESSAGES,
  MIN_GIT_STATUS_MAX_BYTES,
  MIN_TAKEOVER_MAX_BYTES,
  type HistoryTakeoverScanOptions,
  type HistoryTakeoverScanResult,
  type MutableProject,
  type ProjectCwdFilter,
  type RawUserMessage,
  type TakeoverProjectSummary,
  type TakeoverSourceStats,
} from './types.ts';

function measureResultBytes(res: HistoryTakeoverScanResult): number {
  return Buffer.byteLength(JSON.stringify(res), 'utf8');
}

function enforceByteBudget(
  initial: HistoryTakeoverScanResult,
  maxBytes: number,
): HistoryTakeoverScanResult {
  const projects = initial.projects.map((p) => ({
    ...p,
    git: {
      ...p.git,
      changedFiles: [...p.git.changedFiles],
      recentCommits: [...p.git.recentCommits],
    },
    rules: p.rules.map((r) => ({ ...r })),
    recentUserMessages: p.recentUserMessages.map((m) => ({
      ...m,
      ...(m.touchedFiles ? { touchedFiles: [...m.touchedFiles] } : {}),
    })),
  }));
  const unassigned = initial.unassignedMessages.map((m) => ({
    ...m,
    ...(m.touchedFiles ? { touchedFiles: [...m.touchedFiles] } : {}),
  }));
  const warnings = [...initial.meta.warnings];
  const sources = [...initial.meta.sources];
  let truncated = initial.meta.truncated;

  const build = (actualBytes = 0): HistoryTakeoverScanResult => ({
    ...initial,
    projects,
    unassignedMessages: unassigned,
    meta: {
      ...initial.meta,
      actualBytes,
      truncated,
      sources,
      warnings,
    },
  });

  const fits = (): boolean => {
    const draft = build(maxBytes);
    return measureResultBytes(draft) <= maxBytes;
  };

  if (!fits()) {
    truncated = true;

    // Stage 1: Drop unassigned messages oldest-first
    while (!fits() && unassigned.length > 0) {
      unassigned.pop();
    }

    // Stage 2: Fairly trim oldest user messages from projects (keeping >=1 on freshest projects)
    while (!fits()) {
      let bestIdx = -1;
      let maxLen = 1;
      for (let i = projects.length - 1; i >= 0; i -= 1) {
        const len = projects[i]!.recentUserMessages.length;
        if (len > maxLen) {
          maxLen = len;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      projects[bestIdx]!.recentUserMessages.pop();
    }

    // Stage 3: Shorten rule excerpts, then drop rules from least-fresh projects first
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const rule of projects[i]!.rules) {
        if (rule.excerpt.length > 140) {
          rule.excerpt = normalizeTextSnippet(rule.excerpt, 140);
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      while (projects[i]!.rules.length > 0 && !fits()) {
        projects[i]!.rules.pop();
      }
    }

    // Stage 4: Trim changedFiles & recentCommits tails from least-fresh projects
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      const git = projects[i]!.git;
      while (git.changedFiles.length > 2 && !fits()) git.changedFiles.pop();
      while (git.recentCommits.length > 1 && !fits()) git.recentCommits.pop();
    }

    // Stage 5: Trim optional assistant summaries/files, then shorten remaining message texts to 140 chars
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.assistantSummary && msg.assistantSummary.length > 140) {
          msg.assistantSummary = normalizeTextSnippet(msg.assistantSummary, 140);
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.assistantSummary !== undefined) {
          delete (msg as { assistantSummary?: string }).assistantSummary;
          if (fits()) break;
        }
        if (msg.touchedFiles !== undefined) {
          delete (msg as { touchedFiles?: readonly string[] }).touchedFiles;
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.text.length > 140) {
          msg.text = normalizeTextSnippet(msg.text, 140);
          if (fits()) break;
        }
      }
    }

    // Stage 6: Drop non-fatal warnings before evicting active projects
    while (!fits() && warnings.length > 0) {
      warnings.pop();
    }

    // Many selected sources may alone exceed a caller's tiny output budget.
    while (!fits() && sources.length > 0) sources.pop();

    // Stage 7: Drop least-fresh projects until within budget
    while (!fits() && projects.length > 0) {
      projects.pop();
    }
  }

  // Stabilize exact `actualBytes` field (at most 2 iterations for digit length)
  let finalResult = build(0);
  for (let i = 0; i < 3; i += 1) {
    const bytes = measureResultBytes(finalResult);
    if (bytes === finalResult.meta.actualBytes) break;
    finalResult = build(bytes);
  }
  return finalResult;
}

function createIncludeProjectsCwdFilter(
  includeProjects: readonly string[] | undefined,
  isTccProtected: (candidate: string) => boolean,
  platform: NodeJS.Platform,
): ProjectCwdFilter | undefined {
  if (!includeProjects || includeProjects.length === 0) return undefined;
  const targetKeys = new Set<string>();
  for (const raw of includeProjects) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    targetKeys.add(normalizePathKey(trimmed, platform));
    if (!isTccProtected(trimmed)) {
      try {
        targetKeys.add(normalizePathKey(fs.realpathSync.native(trimmed), platform));
      } catch {
        /* retain lexical path */
      }
    }
  }
  if (targetKeys.size === 0) return undefined;

  const sep = platform === 'win32' ? '\\' : '/';
  const targets = [...targetKeys].map((key) => ({
    key,
    prefix: key.endsWith(sep) ? key : `${key}${sep}`,
  }));
  const matchesKey = (candidateKey: string): boolean => {
    if (targetKeys.has(candidateKey)) return true;
    for (let i = 0; i < targets.length; i += 1) {
      if (candidateKey.startsWith(targets[i]!.prefix)) return true;
    }
    return false;
  };

  const cache = new Map<string, boolean>();
  return (cwd: string): boolean => {
    const cached = cache.get(cwd);
    if (cached !== undefined) return cached;
    const matched = ((): boolean => {
      if (!cwd) return false;
      if (matchesKey(normalizePathKey(cwd, platform))) return true;
      const worktreeParent = inferWorktreeParent(cwd, platform);
      if (worktreeParent) {
        if (matchesKey(normalizePathKey(worktreeParent, platform))) return true;
        if (!isTccProtected(worktreeParent)) {
          try {
            if (matchesKey(normalizePathKey(fs.realpathSync.native(worktreeParent), platform))) return true;
          } catch {
            /* ignore missing parent */
          }
        }
      }
      if (!isTccProtected(cwd)) {
        try {
          const realCwd = fs.realpathSync.native(cwd);
          if (realCwd !== cwd && matchesKey(normalizePathKey(realCwd, platform))) return true;
        } catch {
          /* ignore missing cwd */
        }
      }
      return false;
    })();
    cache.set(cwd, matched);
    return matched;
  };
}

/**
 * Performs a deterministic, read-only local scan of recent user-authored CLI messages
 * (Claude Code, Codex, Cursor, Antigravity, OpenCode, Kimi Code, Pi CLI, Gemini)
 * and active Git project context.
 */
export async function scanLocalHistoryTakeover(
  options: HistoryTakeoverScanOptions = {},
): Promise<HistoryTakeoverScanResult> {
  const startedAt = performance.now();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nowFn = options.now ?? (() => Date.now());
  const nowMs = nowFn();

  const windowDays = clampInt(options.days, DEFAULT_TAKEOVER_DAYS, 1, 90);
  const maxBytes = clampInt(
    options.maxBytes,
    DEFAULT_TAKEOVER_MAX_BYTES,
    MIN_TAKEOVER_MAX_BYTES,
    MAX_TAKEOVER_MAX_BYTES,
  );
  const maxProjects = clampInt(options.maxProjects, DEFAULT_TAKEOVER_MAX_PROJECTS, 1, 32);
  const maxMessagesPerProject = clampInt(
    options.maxMessagesPerProject,
    DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT,
    1,
    50,
  );
  const maxMessageChars = clampInt(
    options.maxMessageChars,
    DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS,
    60,
    MAX_TAKEOVER_MAX_MESSAGE_CHARS,
  );
  const includeAssistantSummary = options.includeAssistantSummary === true;
  const maxRuleChars = clampInt(options.maxRuleChars, DEFAULT_TAKEOVER_MAX_RULE_CHARS, 80, 2000);
  const gitTimeoutMs = clampInt(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS, 200, 10_000);
  const gitStatusMaxBytes = clampInt(
    options.gitStatusMaxBytes,
    DEFAULT_GIT_STATUS_MAX_BYTES,
    MIN_GIT_STATUS_MAX_BYTES,
    MAX_GIT_STATUS_MAX_BYTES,
  );

  const homeDir = resolveHomeDir({ homeDir: options.homeDir, env, platform });
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const approved = options.approvedProjects;
  const selected = new Set(options.sources ?? (approved ? [] : CLI_DEFAULT_SOURCES));
  const warnings: string[] = [];
  const sourceStats: TakeoverSourceStats[] = [];
  const allMessages: RawUserMessage[] = [];
  const signal = options.signal;
  const effectiveHistoryEnv =
    options.homeDir?.trim() && options.env === undefined ? {} : env;
  const tccGuard = createMacosTccGuard(homeDir, platform);
  const cwdFilter = createIncludeProjectsCwdFilter(options.includeProjects, tccGuard, platform);
  const scans = await mapScanBatch([...selected], 4, async (source) => {
    signal?.throwIfAborted();
    const args = [homeDir, effectiveHistoryEnv, platform, cutoffMs, warnings, signal] as const;
    switch (source) {
      case 'codex':
        return scanCodexHistory(...args, includeAssistantSummary, cwdFilter);
      case 'opencode':
        return scanOpenCodeHistory(homeDir, effectiveHistoryEnv, platform, cutoffMs, warnings, signal);
      case 'agy':
      case 'agy-ide':
      case 'gemini':
        return scanConversationHistory(
          source,
          (source === 'agy' || source === 'agy-ide') && !approved,
          true,
          ...args,
        );
      case 'agy-brain':
      case 'agy-ide-brain':
        return scanConversationHistory(source === 'agy-brain' ? 'agy' : 'agy-ide', true, false, ...args);
      default:
        return scanSessionHistory(source, ...args, includeAssistantSummary, cwdFilter);
    }
  });
  for (const res of scans) {
    sourceStats.push(res.stats);
    for (const msg of res.messages) {
      if (approved && msg.timestampMs > nowMs + 1000) continue;
      if (approved) delete msg.sessionId;
      allMessages.push(msg);
    }
  }

  const projectsByKey = new Map<string, MutableProject>();
  const unassignedRaw: RawUserMessage[] = [];
  const cliPaths = new Map<string, string | null>();
  let explicit = approved;
  if (!explicit) {
    const boundaries = projectSearchBoundaries(homeDir, env);
    const roots = await expandCliRoots(options.roots ?? [], tccGuard);
    const paths = new Set(roots);
    for (const { cwd } of allMessages) if (cwd) paths.add(cwd);
    await mapScanBatch([...paths], 12, async (dir) => {
      cliPaths.set(dir, await resolveProjectRootDir(dir, boundaries, tccGuard, platform));
    });
    explicit = roots.flatMap((root) => cliPaths.get(root) ?? []);
  }
  const roots = [...new Set(explicit)];
  await mapScanBatch(roots, 12, async (root) => {
    signal?.throwIfAborted();
    // Canonicalize approved roots before indexing them. The desktop may hand us
    // a symlink path while history records contain the resolved workspace path.
    // Keep the realpath as the project identity so matching cannot cross a link.
    const realRoot = await fs.promises.realpath(root).catch(() => root);
    const stat = await fs.promises.stat(realRoot).catch(() => null);
    if (!stat?.isDirectory()) {
      pushWarning(warnings, `Cannot open approved project ${root}`);
      return;
    }
    projectsByKey.set(normalizePathKey(realRoot, platform), {
      path: realRoot,
      name: extractCrossPlatformBasename(realRoot),
      sources: new Set(['root']),
      lastActiveMs: stat.mtimeMs,
      messageCount: 0,
      messages: [],
    });
  });
  // Desktop maps cwd lexically. Never stat an untrusted historical path,
  // follow a link, or walk outside the selected roots looking for a parent.
  const matchApprovedProject = (cwd: string) => {
    const platformPath = platform === 'win32' ? path.win32 : path.posix;
    if (!platformPath.isAbsolute(cwd)) return null;
    // A historical cwd can be a symlink or use a different spelling of the
    // same path. Resolve it when possible, then walk only the discovered roots.
    // The walk intentionally stops at the nearest discovered root. If that root
    // was not approved, no ancestor is considered an import target.
    let realCwd = cwd;
    let cwdExists = true;
    try {
      realCwd = fs.realpathSync.native(cwd);
    } catch {
      cwdExists = false;
      /* retain lexical path for missing cwd */
    }
    const worktreeParent = !cwdExists ? inferWorktreeParent(realCwd, platform) : null;
    if (worktreeParent) {
      let parentKey = worktreeParent;
      try {
        parentKey = fs.realpathSync.native(worktreeParent);
      } catch {
        /* retain lexical path */
      }
      const worktreeProject = projectsByKey.get(normalizePathKey(parentKey, platform));
      // A deleted worktree can only map to its exact selected repository. Do
      // not continue walking ancestors because that would leak an unselected
      // nested repository into its selected parent.
      return worktreeProject?.path ?? null;
    }
    let candidate = normalizePathKey(realCwd, platform);
    while (true) {
      const project = projectsByKey.get(candidate);
      if (project) return project.path;
      const parent = platformPath.dirname(candidate);
      if (parent === candidate) return null;
      candidate = parent;
    }
  };
  for (const msg of allMessages) {
    const resolvedDir = msg.cwd && (approved ? matchApprovedProject(msg.cwd) : cliPaths.get(msg.cwd));
    if (!resolvedDir) {
      if (msg.cwd && isInternalScratchWorkspacePath(msg.cwd)) {
        continue;
      }
      unassignedRaw.push(msg);
      continue;
    }
    const key = normalizePathKey(resolvedDir, platform);
    let proj = projectsByKey.get(key);
    if (!proj) {
      proj = {
        path: resolvedDir,
        name: extractCrossPlatformBasename(resolvedDir) || resolvedDir,
        sources: new Set(),
        lastActiveMs: msg.timestampMs,
        messageCount: 0,
        messages: [],
      };
      projectsByKey.set(key, proj);
    }
    proj.sources.add(msg.source);
    proj.messageCount += 1;
    if (proj.messageCount === 1 || msg.timestampMs > proj.lastActiveMs) proj.lastActiveMs = msg.timestampMs;
    proj.messages.push(msg);
  }

  const sortedProjects = [...projectsByKey.values()].sort(
    (a, b) =>
      Number(b.messageCount > 0) - Number(a.messageCount > 0) ||
      b.lastActiveMs - a.lastActiveMs ||
      b.messageCount - a.messageCount ||
      a.path.localeCompare(b.path),
  );

  const includeKeys = options.includeProjects?.length
    ? new Set(
        options.includeProjects
          .map((raw) => {
            const trimmed = raw.trim();
            if (!trimmed) return '';
            let resolved = trimmed;
            try {
              resolved = fs.realpathSync.native(trimmed);
            } catch {
              /* retain lexical path */
            }
            return normalizePathKey(resolved, platform);
          })
          .filter(Boolean),
      )
    : null;
  const matchedProjects = includeKeys
    ? sortedProjects.filter((proj) => {
        if (includeKeys.has(normalizePathKey(proj.path, platform))) return true;
        try {
          return includeKeys.has(normalizePathKey(fs.realpathSync.native(proj.path), platform));
        } catch {
          return false;
        }
      })
    : sortedProjects;

  const totalProjectsDiscovered = sortedProjects.length;
  let truncated = (!includeKeys && totalProjectsDiscovered > maxProjects) || sourceStats.some((s) => s.skippedFiles > 0);
  const topProjects = includeKeys ? matchedProjects : sortedProjects.slice(0, maxProjects);

  const summaries = await mapScanBatch(topProjects, 4, async (proj): Promise<TakeoverProjectSummary> => {
    signal?.throwIfAborted();
    const gitPromise = inspectProjectGit(
      proj.path,
      proj.name,
      homeDir,
      gitTimeoutMs,
      gitStatusMaxBytes,
      env,
      platform,
      warnings,
    );
    const rules = readProjectRules(proj.path, homeDir, platform, maxRuleChars, warnings);
    const git = await gitPromise;
    if (git.statusTruncated) truncated = true;
    const formattedMsgs = dedupeAndFormatMessages(
      proj.messages,
      maxMessagesPerProject,
      maxMessageChars,
    );
    if (formattedMsgs.truncated) truncated = true;

    return {
      path: proj.path,
      name: proj.name,
      sources: [...proj.sources].sort(),
      lastActiveAt: proj.lastActiveMs > 0 ? new Date(proj.lastActiveMs).toISOString() : null,
      messageCount: proj.messageCount,
      git,
      rules,
      recentUserMessages: formattedMsgs.items,
    };
  });

  const unassignedFormatted = dedupeAndFormatMessages(
    unassignedRaw,
    MAX_UNASSIGNED_MESSAGES,
    maxMessageChars,
  );
  if (unassignedFormatted.truncated) truncated = true;

  const initial: HistoryTakeoverScanResult = {
    schemaVersion: 1,
    scannedAt: new Date(nowMs).toISOString(),
    windowDays,
    projects: summaries,
    unassignedMessages: unassignedFormatted.items,
    meta: {
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      maxBytes,
      actualBytes: 0,
      truncated,
      totalProjectsDiscovered,
      sources: sourceStats,
      warnings,
    },
  };

  return enforceByteBudget(initial, maxBytes);
}
