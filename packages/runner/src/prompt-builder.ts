// Deterministic FrozenSessionHead-safe system prompt assembly for leaf-runner actors.
// Reuses ReadOnlyLocalStore (no second DatabaseSync handle) and renders v6
// markdown prompt templates (`packages/runner/prompts/{root,worker}-system-prompt.md`)
// with runtime identity/scope, <memory>, and <skills>
// without wall-clock or per-turn volatile hints.

import fs from 'node:fs';
import path from 'node:path';
import {
  buildActorScopes,
  DEFAULT_MAX_USER_PROFILE_TOKENS,
  DEFAULT_PINNED_NOTE_LIMIT,
  formatPinnedMemoryLine,
  formatUserProfileBlock,
  isUserProfileTopic,
  partitionUserProfilePins,
  renderMemoryBodyForPrompt,
  USER_PROFILE_TOPIC,
  type TraceMemories,
} from '../../store/src/index.ts';
export {
  DEFAULT_MAX_USER_PROFILE_TOKENS,
  formatUserProfileBlock,
  isUserProfileTopic,
  renderMemoryBodyForPrompt,
  USER_PROFILE_TOPIC,
};
import {
  PolicyStore,
  desktopRootCliModel,
  resolveActorRoleModelPolicy,
  resolveLeafRuntimeRoot,
  resolveModelFromPolicyAndEnv,
  resolvePolicyFilePath,
  type LeafRuntimePolicy,
  type PolicyRoleName,
} from '../../platform/src/index.ts';
import { selectedRootWorkspace, findOwningCoordinatorWorkDir, resolveActorIssueDeliverablesDirs } from './issue-deliverables.ts';
import { sha256Hex } from './pi-core/freeze.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';
import type { PromptTruncationInfo } from './turn-telemetry.ts';

const RUNNER_RUNTIME_ROOT = resolveLeafRuntimeRoot(import.meta.url, '../../..');

export const DEFAULT_BUNDLED_SKILLS_DIR = path.join(RUNNER_RUNTIME_ROOT, 'skills');

export const DEFAULT_PROMPTS_DIR = path.join(RUNNER_RUNTIME_ROOT, 'packages', 'runner', 'prompts');

const promptTemplateCache = new Map<string, string>();
function readPromptTemplate(fileName: string): string {
  const cached = promptTemplateCache.get(fileName);
  if (cached !== undefined) return cached;
  const content = fs.readFileSync(path.join(DEFAULT_PROMPTS_DIR, fileName), 'utf8').trimEnd();
  promptTemplateCache.set(fileName, content);
  return content;
}

export interface DiscoveredSkill { name: string; description: string; location: string }
export interface MemoryPromptEntry {
  id: string;
  scope: string;
  topic: string;
  content: string;
  sourceIds: string[];
  pinnedBy?: string | null;
  source?: 'note';
}
export interface ActorTopology {
  parent?: { id: string; name: string; kind: string };
}
export interface BuildSystemPromptOptions {
  actor: ActorRecord; model: string; store?: ReadOnlyLocalStore; env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | 'windows';
  runtimeMode?: string;
  workerScope?: string;
  sandboxMode?: string | null;
  deliverablesDir?: string | null;
  deliverablesDirs?: readonly string[] | null;
  skillsDirs?: readonly string[]; coreConfigPath?: string;
  maxMemories?: number; maxMemoryChars?: number; maxUserProfileTokens?: number;
  onTruncation?: (info: PromptTruncationInfo) => void;
  onMemories?: (memories: TraceMemories) => void;
}

export type WorkerWriteAccess = 'read-only' | 'scoped' | 'full';

function isFullRepoScopePattern(pattern: string): boolean {
  return pattern === '.' || pattern === './' || pattern === '*' || pattern === '**' || pattern === '**/*';
}

const MAX_DISPLAYED_WRITE_SCOPE_ENTRIES = 8;

export function classifyWorkerWriteAccess(opts: {
  writeScope?: readonly string[] | null;
  sandboxMode?: string | null;
}): WorkerWriteAccess {
  if (opts.sandboxMode?.trim().toLowerCase() === 'read_only') return 'read-only';
  if (!Array.isArray(opts.writeScope)) return 'full';
  const cleaned = opts.writeScope.map((entry) => entry.trim()).filter(Boolean);
  if (cleaned.length === 0) return 'read-only';
  if (cleaned.some(isFullRepoScopePattern)) return 'full';
  return 'scoped';
}

export function formatWorkerScope(opts: {
  worktreeBranch?: string | null;
  workDir?: string | null;
  writeScope?: readonly string[] | null;
  sandboxMode?: string | null;
}): string {
  const branch = opts.worktreeBranch?.trim();
  const dir = opts.workDir?.trim();
  const access = classifyWorkerWriteAccess({
    writeScope: opts.writeScope,
    sandboxMode: opts.sandboxMode,
  });

  if (access === 'read-only') {
    if (branch) return `read-only (worktree ${branch}; no file edits or commits)`;
    if (dir) return `read-only (${dir}; no file edits)`;
    return 'read-only';
  }

  if (access === 'scoped' && Array.isArray(opts.writeScope)) {
    const deduped = Array.from(new Set(opts.writeScope.map((entry) => entry.trim()).filter(Boolean)));
    const shown = deduped.slice(0, MAX_DISPLAYED_WRITE_SCOPE_ENTRIES);
    const omitted = deduped.length - shown.length;
    const scopeSummary = omitted > 0 ? `${shown.join(', ')}, +${omitted} more` : shown.join(', ');
    if (branch) return `worktree (${branch}) [scoped: ${scopeSummary}]`;
    if (dir) return `work-dir (${dir}) [scoped: ${scopeSummary}]`;
    return `workspace [scoped: ${scopeSummary}]`;
  }

  if (branch) return `worktree (${branch}) [full repo]`;
  if (dir) return Array.isArray(opts.writeScope) ? `work-dir (${dir}) [full workspace]` : `work-dir (${dir})`;
  return 'workspace';
}

export const WORKER_ALLOWED_SKILLS = new Set(['compact', 'issue']);
export const ROOT_ONLY_SKILLS = new Set([
  'discovery',
  'settings',
  'skill-creator',
  'trace-xray',
  'host-ops',
  'git-worktree-merge',
]);
export const BUILTIN_FALLBACK_SKILLS: readonly DiscoveredSkill[] = [
  {
    name: 'compact',
    description:
      'Hand off context cleanly to a fresh session via ctx compact.',
    location: path.join(DEFAULT_BUNDLED_SKILLS_DIR, 'compact', 'SKILL.md'),
  },
  {
    name: 'discovery',
    description:
      'Orchestrate open-ended problem discovery as `root` to uncover blind spots, high-leverage friction, systemic bottlenecks, or 10x–10,000x opportunities.',
    location: path.join(DEFAULT_BUNDLED_SKILLS_DIR, 'discovery', 'SKILL.md'),
  },
  {
    name: 'issue',
    description:
      'Write, update, or close Leaf issues (`ctx issue`) in plain language — most readouts and `--needs-reply` decisions close in prose with zero `deliverables/` file. Use for issue updates, Owner decisions, refreshing a drifted `body`, deferring/filing problems, or building a genuine standalone deliverable (`deliverables/<issueId>/`). Skip for chat replies, memory pins, repo edits, `settings`, or `compact`.',
    location: path.join(DEFAULT_BUNDLED_SKILLS_DIR, 'issue', 'SKILL.md'),
  },
  {
    name: 'settings',
    description: "Manage Leaf settings, UI, models, budgets, concurrency, autopilot and reminders.",
    location: path.join(DEFAULT_BUNDLED_SKILLS_DIR, 'settings', 'SKILL.md'),
  },
  {
    name: 'skill-creator',
    description:
      "Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill performance with variance analysis, or optimize a skill's description for better triggering accuracy.",
    location: path.join(DEFAULT_BUNDLED_SKILLS_DIR, 'skill-creator', 'SKILL.md'),
  },
];

const skillDirCache = new Map<string, { mtimeKey: string; skills: ScannedSkill[] }>();
export const clearSkillDiscoveryCache = (): void => { skillDirCache.clear(); };
const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

interface ScannedSkill extends DiscoveredSkill {
  roles?: readonly string[];
}

function normalizeSkillRoles(rawItems: readonly string[]): string[] | undefined {
  const roles = Array.from(
    new Set(
      rawItems
        .map((item) => item.trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  return roles.length > 0 ? roles : undefined;
}

function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): { name: string; description: string; roles?: readonly string[] } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  let name = fallbackName;
  let description = '';
  let roles: string[] | undefined;
  if (fm) {
    const lines = fm[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const nm = /^name\s*:\s*(.+)$/.exec(lines[i]);
      if (nm) { name = nm[1].trim().replace(/^['"]|['"]$/g, '') || name; continue; }
      const rm = /^roles\s*:\s*(.*)$/.exec(lines[i]);
      if (rm) {
        const inline = rm[1].trim();
        if (inline) {
          const unwrapped = inline.startsWith('[') && inline.endsWith(']')
            ? inline.slice(1, -1)
            : inline;
          roles = normalizeSkillRoles(unwrapped.split(','));
        } else {
          const items: string[] = [];
          while (i + 1 < lines.length && /^\s+-\s*(.+)$/.test(lines[i + 1])) {
            const match = /^\s+-\s*(.+)$/.exec(lines[++i]);
            if (match) items.push(match[1]);
          }
          roles = normalizeSkillRoles(items);
        }
        continue;
      }
      const dm = /^description\s*:\s*(.*)$/.exec(lines[i]);
      if (dm) {
        const inline = dm[1].trim();
        if (inline && inline !== '|' && inline !== '>') description = inline.replace(/^['"]|['"]$/g, '');
        else {
          const block: string[] = [];
          while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) block.push(lines[++i].trim());
          description = block.join(' ').trim();
        }
      }
    }
  }
  if (!description) {
    const first = (fm ? content.slice(fm[0].length) : content)
      .split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith('#'));
    description = first ? first.slice(0, 200) : `Instructions for ${name}.`;
  }
  return roles ? { name, description, roles } : { name, description };
}

function isSkillAllowedForActorKind(
  skill: { roles?: readonly string[] },
  kind: string | null | undefined,
): boolean {
  if (!skill.roles || skill.roles.length === 0) return true;
  const actorRole = kind === 'root' ? 'root' : 'worker';
  return skill.roles.includes('*') || skill.roles.includes(actorRole);
}

function scanSingleSkillsDir(dirPath: string): ScannedSkill[] {
  try {
    const resolved = path.resolve(dirPath);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return [];
    const entries = fs.readdirSync(resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const mtimeParts = [`root:${stat.mtimeMs}`];
    const candidates: Array<{ fallbackName: string; filePath: string }> = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(resolved, e.name);
      // Probing SKILL.md follows directory links. Broken, cyclic and non-directory links fail locally.
      const directoryCandidate = e.isDirectory() || e.isSymbolicLink();
      const target = directoryCandidate ? path.join(full, 'SKILL.md') : e.isFile() && e.name === 'SKILL.md' ? full : null;
      if (!target) continue;
      try {
        const st = fs.statSync(target);
        if (!st.isFile()) continue;
        mtimeParts.push(`${e.name}:${st.mtimeMs}:${st.size}`);
        candidates.push({ fallbackName: directoryCandidate ? e.name : path.basename(resolved), filePath: target });
      } catch { /* ignore */ }
    }
    const mtimeKey = mtimeParts.join('|');
    const cached = skillDirCache.get(resolved);
    if (cached?.mtimeKey === mtimeKey) return cached.skills;
    const skills: ScannedSkill[] = [];
    for (const c of candidates) {
      try {
        const p = parseSkillFrontmatter(fs.readFileSync(c.filePath, 'utf8'), c.fallbackName);
        skills.push({
          name: p.name,
          description: p.description,
          location: c.filePath,
          ...(p.roles ? { roles: p.roles } : {}),
        });
      } catch { /* skip unreadable */ }
    }
    skillDirCache.set(resolved, { mtimeKey, skills });
    return skills;
  } catch { return []; }
}

type SkillSource = 'explicit' | 'env' | 'workspace' | 'bundled';
interface DiscoveredSkillWithSource extends ScannedSkill {
  source: SkillSource;
}

const BUNDLED_SKILL_NAMES = new Set(BUILTIN_FALLBACK_SKILLS.map((s) => s.name));

interface SkillDiscoveryOptions {
  coordinatorWorkDir?: string | null;
  workDir?: string | null;
  env?: NodeJS.ProcessEnv;
  skillsDirs?: readonly string[];
  bundledSkillsDir?: string;
}

function discoverSkillsWithSource(opts: SkillDiscoveryOptions, worker = false): DiscoveredSkillWithSource[] {
  const env = opts.env ?? process.env;
  const explicitDirs = (opts.skillsDirs ?? []).filter((d) => Boolean(d?.trim()));
  const leafSkillsDir = env.LEAF_SKILLS_DIR?.trim() || '';
  const bundledDir = opts.bundledSkillsDir ?? DEFAULT_BUNDLED_SKILLS_DIR;
  const bundledExists = fs.existsSync(bundledDir);
  const splitDirs = (raw: string): string[] =>
    raw.split(path.delimiter).map((p) => p.trim()).filter(Boolean);
  const workspaceDirs = new Set([opts.workDir, opts.coordinatorWorkDir].flatMap((root) =>
    root ? ['skills', '.skills', '.leaf/skills'].map((dir) => path.resolve(root, dir)) : [],
  ));
  const dirEntries: Array<{ dir: string; source: SkillSource }> = [
    ...explicitDirs.flatMap((d) => splitDirs(d).map((dir) => ({ dir, source: 'explicit' as const }))),
    ...(leafSkillsDir ? splitDirs(leafSkillsDir).map((dir) => ({ dir, source: 'env' as const })) : []),
    ...Array.from(workspaceDirs, (dir) => ({ dir, source: 'workspace' as const })),
    ...(bundledExists
      ? [{ dir: bundledDir, source: 'bundled' as const }]
      : []),
  ];
  const seen = new Set<string>();
  const byName = new Map<string, DiscoveredSkillWithSource>();
  for (const { dir, source } of dirEntries) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    // A workspace catalog may also be configured explicitly. Filter unrelated
    // overrides before deduplication so they cannot hide inherited custom skills.
    const origin = workspaceDirs.has(resolved) ? 'workspace' : source;
    for (const s of scanSingleSkillsDir(resolved)) {
      if (worker && !isSkillAllowedForActorKind(s, 'worker')) continue;
      if (worker && origin === 'workspace' && ROOT_ONLY_SKILLS.has(s.name)) continue;
      if (worker && origin !== 'workspace' && origin !== 'bundled' && !BUNDLED_SKILL_NAMES.has(s.name)) continue;
      if (!byName.has(s.name)) byName.set(s.name, { ...s, source: origin });
    }
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverSkills(opts: SkillDiscoveryOptions): DiscoveredSkill[] {
  return discoverSkillsWithSource(opts).map(({ name, description, location }) => ({
    name,
    description,
    location,
  }));
}

export function visibleSkills(kind: string | null | undefined, opts: SkillDiscoveryOptions): readonly DiscoveredSkill[] {
  const discovered = discoverSkillsWithSource(opts, kind !== 'root');
  const skills: readonly DiscoveredSkillWithSource[] = discovered.length
    ? discovered
    : BUILTIN_FALLBACK_SKILLS.map((s) => ({ ...s, source: 'bundled' as const }));
  const filtered =
    kind === 'root'
      ? skills.filter((skill) => isSkillAllowedForActorKind(skill, 'root'))
      : skills.filter(
          (skill) =>
            isSkillAllowedForActorKind(skill, 'worker') &&
            (WORKER_ALLOWED_SKILLS.has(skill.name) ||
              (skill.source === 'workspace' && !ROOT_ONLY_SKILLS.has(skill.name))),
        );
  return filtered.map(({ name, description, location }) => ({ name, description, location }));
}

/**
 * Resolves skills whose directories must be readable on disk (API `fileReadRoots` +
 * Seatbelt/bwrap `roBinds`) for an actor. Decoupled from `visibleSkills()` so workers
 * (e.g. Discovery workers reading `skills/discovery/{worker-guide,examples}.md`) can read bundled skills on disk
 * without bloating their resident `<available_skills>` prompt or exposing root-only
 * opt-in skills such as `host-ops`.
 */
export function readableSkillsForActor(
  kind: string | null | undefined,
  opts: SkillDiscoveryOptions,
): readonly DiscoveredSkill[] {
  const discovered = discoverSkillsWithSource(opts, kind !== 'root');
  const skills: readonly DiscoveredSkillWithSource[] = discovered.length
    ? discovered
    : BUILTIN_FALLBACK_SKILLS.map((s) => ({ ...s, source: 'bundled' as const }));
  const allowed =
    kind === 'root'
      ? skills.filter((skill) => isSkillAllowedForActorKind(skill, 'root'))
      : skills.filter(
          (skill) =>
            isSkillAllowedForActorKind(skill, 'worker') &&
            (skill.source === 'bundled' ||
              BUNDLED_SKILL_NAMES.has(skill.name) ||
              WORKER_ALLOWED_SKILLS.has(skill.name) ||
              (skill.source === 'workspace' && !ROOT_ONLY_SKILLS.has(skill.name))),
        );
  const bundledDir = opts.bundledSkillsDir ?? DEFAULT_BUNDLED_SKILLS_DIR;
  const bundledOnDisk = fs.existsSync(bundledDir) ? scanSingleSkillsDir(bundledDir) : [];
  const seenLoc = new Set<string>();
  const result: DiscoveredSkill[] = [];
  for (const s of [...allowed, ...bundledOnDisk]) {
    if (kind !== 'root' && s.name === 'settings') continue;
    const loc = path.resolve(s.location);
    if (seenLoc.has(loc)) continue;
    seenLoc.add(loc);
    result.push({ name: s.name, description: s.description, location: s.location });
  }
  return result;
}

function loadStoreContext(
  store: ReadOnlyLocalStore | undefined,
  actor: ActorRecord,
): { memories: MemoryPromptEntry[]; topology: ActorTopology; excluded: TraceMemories['excluded'] } {
  const excluded: TraceMemories['excluded'] = [];
  const topology: ActorTopology = {};
  if (!store) return { memories: [], topology, excluded };
  try {
    const parent = actor.parentId ? store.actors.get(actor.parentId) : undefined;
    if (parent) topology.parent = { id: parent.id, name: parent.name, kind: parent.kind };

    const ancestorIds: string[] = [];
    const seenAnc = new Set<string>([actor.id]);
    let curParent = actor.parentId;
    for (let depth = 0; depth < 16 && curParent; depth += 1) {
      if (seenAnc.has(curParent)) break;
      seenAnc.add(curParent);
      ancestorIds.push(curParent);
      const ancActor = store.actors.get(curParent);
      if (ancActor?.projectId && !seenAnc.has(ancActor.projectId)) {
        seenAnc.add(ancActor.projectId);
        ancestorIds.push(ancActor.projectId);
      }
      curParent = ancActor?.parentId ?? null;
    }

    const scopes = buildActorScopes(actor);
    // Count only scope matches, including those beyond either prompt budget.
    const memories: MemoryPromptEntry[] = store.memories.listByScopes(scopes, Infinity, {
      actorId: actor.id,
      projectId: actor.projectId,
      ancestorIds,
      onScopeMismatch: note => excluded.push({ ...note, reason: 'scope_mismatch' }),
    });
    return { memories, topology, excluded };
  } catch { return { memories: [], topology, excluded }; }
}

function formatMemoryBlock(
  memories: readonly MemoryPromptEntry[],
  maxNotes: number,
  maxChars: number,
  trace: TraceMemories,
  onTruncation?: (info: PromptTruncationInfo) => void,
): string {
  if (memories.length === 0) return '<memory>\n(No pinned notes for current scope.)\n</memory>';
  const lines: string[] = [];
  let used = 0;
  // Count rendered bytes for telemetry without retaining the omitted bodies.
  let rawBytes = 0;
  let reason = '';
  for (const m of memories) {
    if (!reason && lines.length >= maxNotes) reason = `${maxNotes}-note limit`;
    const exclude = () => trace.excluded.push({
      id: m.id, scope: m.scope, topic: m.topic,
      reason: lines.length >= maxNotes ? 'count_limit' : 'char_budget',
    });
    if (reason && !onTruncation) { exclude(); continue; }
    const { line: entry, rendered } = formatPinnedMemoryLine(m);
    if (onTruncation) rawBytes += Buffer.byteLength(entry) + (rawBytes ? 1 : 0);
    if (reason) { exclude(); continue; }
    if (used + entry.length > maxChars && lines.length > 0) {
      reason = `${maxChars}-char prompt budget`;
      exclude();
      continue;
    }
    trace.included.push({
      id: m.id, scope: m.scope, topic: m.topic, sourceIds: m.sourceIds,
      chars: rendered.length, content: rendered, ...(rendered === m.content ? {} : { original: m.content }),
    });
    lines.push(entry);
    used += entry.length + 1;
  }
  const omitted = memories.length - lines.length;
  if (omitted > 0) {
    onTruncation?.({
      truncated: true,
      rawBytes,
      keptBytes: Buffer.byteLength(lines.join('\n')),
      droppedEntries: omitted,
      sources: ['pinned_memories'],
    });
    lines.push(
      `- ... (${omitted} more pinned note${omitted === 1 ? '' : 's'} omitted due to ${reason}; run \`ctx note list --pinned --limit 500\` to inspect)`,
    );
  }
  return `<memory>\n${lines.join('\n')}\n</memory>`;
}

function formatSkillsBlock(skills: readonly DiscoveredSkill[]): string {
  const items = (skills.length > 0 ? skills : BUILTIN_FALLBACK_SKILLS).map(
    (s) => `  <skill>\n    <name>${escapeXml(s.name)}</name>\n    <description>${escapeXml(s.description)}</description>\n    <location>${escapeXml(s.location)}</location>\n  </skill>`,
  );
  return `<skills>\nRead a matching skill when needed.\n\n<available_skills>\n${items.join('\n')}\n</available_skills>\n</skills>`;
}

function resolveWorkerPromptDeliverablesDirs(opts: BuildSystemPromptOptions): string[] {
  const { actor, store, env = process.env } = opts;
  if (actor.kind !== 'worker') return [];
  if (Array.isArray(opts.deliverablesDirs)) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of opts.deliverablesDirs) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    if (out.length > 0) return out;
  }
  const explicitSingle = opts.deliverablesDir?.trim();
  if (explicitSingle) return [explicitSingle];
  return resolveActorIssueDeliverablesDirs({ actor, store, env });
}

interface PreparedPromptMemories {
  userProfileBlock: string | null;
  memoryBlock: string | null;
  trace: TraceMemories;
}

// Take one scoped snapshot for both the API reuse check and a possible
// rebuild across system-pinned notes.
export function prepareApiSystemPrompt(opts: BuildSystemPromptOptions) {
  const context = loadStoreContext(opts.store, opts.actor);
  const { userProfile, memoryNotes } = partitionUserProfilePins(context.memories);
  // Pins beyond the count budget affect the omission notice, not the rule text.
  const newest = memoryNotes.slice(0, opts.maxMemories ?? DEFAULT_PINNED_NOTE_LIMIT);
  const deliverablesDirs = resolveWorkerPromptDeliverablesDirs(opts);
  let snapshot: PreparedPromptMemories | undefined;
  const prepared = (notify?: BuildSystemPromptOptions['onTruncation']) =>
    snapshot ??= prepareMemories(opts, context, notify);
  return {
    pinnedNotesHash: sha256Hex(
      JSON.stringify([
        userProfile ? [userProfile.id, userProfile.scope, userProfile.topic, userProfile.content] : null,
        memoryNotes.length,
        newest.map((m) => [m.id, m.scope, m.topic, m.content]),
      ]),
    ),
    deliverablesDirs,
    memories: () => prepared().trace,
    build: () => renderSystemPrompt(opts, context, prepared(opts.onTruncation)),
  };
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const context = loadStoreContext(opts.store, opts.actor);
  return renderSystemPrompt(opts, context, prepareMemories(opts, context, opts.onTruncation));
}

function prepareMemories(
  opts: BuildSystemPromptOptions,
  { memories, excluded }: ReturnType<typeof loadStoreContext>,
  notify?: BuildSystemPromptOptions['onTruncation'],
): PreparedPromptMemories {
  const trace: TraceMemories = { block: null, included: [], excluded: [...excluded] };
  const { userProfile, supersededProfiles, memoryNotes } = partitionUserProfilePins(memories);
  for (const older of supersededProfiles) {
    trace.excluded.push({ id: older.id, scope: older.scope, topic: older.topic, reason: 'superseded' });
  }
  let userProfileBlock: string | null = null;
  if (userProfile) {
    const formatted = formatUserProfileBlock(userProfile, {
      maxTokens: opts.maxUserProfileTokens ?? DEFAULT_MAX_USER_PROFILE_TOKENS,
    });
    if (formatted.block) {
      userProfileBlock = formatted.block;
      trace.included.push({
        id: userProfile.id,
        scope: userProfile.scope,
        topic: userProfile.topic,
        sourceIds: userProfile.sourceIds,
        chars: formatted.body.length,
        content: formatted.body,
        ...(formatted.body === userProfile.content ? {} : { original: userProfile.content }),
      });
      if (formatted.truncated) {
        notify?.({
          truncated: true,
          rawBytes: formatted.rawBytes,
          keptBytes: formatted.keptBytes,
          droppedEntries: 0,
          sources: ['user_profile'],
        });
      }
    }
  }
  let memoryBlock: string | null = null;
  if (opts.actor.kind === 'root' || memoryNotes.length > 0) {
    memoryBlock = formatMemoryBlock(
      memoryNotes,
      opts.maxMemories ?? DEFAULT_PINNED_NOTE_LIMIT,
      opts.maxMemoryChars ?? 16_000,
      trace,
      notify,
    );
  }
  const combined = [userProfileBlock, memoryBlock].filter((b): b is string => Boolean(b));
  trace.block = combined.length > 0 ? combined.join('\n\n') : null;
  return { userProfileBlock, memoryBlock, trace };
}

function renderSystemPrompt(
  opts: BuildSystemPromptOptions,
  { topology }: ReturnType<typeof loadStoreContext>,
  prepared: PreparedPromptMemories,
): string {
  const { actor, model, store, env = process.env } = opts;
  const isCoordinator = actor.kind === 'root';
  const isWorker = !isCoordinator;
  const skills = visibleSkills(actor.kind, {
    workDir: actor.workDir,
    coordinatorWorkDir: findOwningCoordinatorWorkDir(actor, store, env),
    env,
    skillsDirs: opts.skillsDirs,
  });
  const fallbackWs = actor.workspace;
  const fallbackWriteScope =
    fallbackWs && fallbackWs.kind !== 'none' ? fallbackWs.writeScope : undefined;
  const resolvedWorkerScope = isWorker
    ? (opts.workerScope?.trim() ||
        formatWorkerScope({
          worktreeBranch: fallbackWs?.kind === 'worktree' ? fallbackWs.branch : undefined,
          workDir: fallbackWs && fallbackWs.kind !== 'none' ? fallbackWs.root : actor.workDir,
          writeScope: fallbackWriteScope,
          sandboxMode: opts.sandboxMode,
        }))
    : null;
  const resolvedDeliverablesDirs = resolveWorkerPromptDeliverablesDirs(opts);
  const workerDeliverablesLines =
    resolvedDeliverablesDirs.length === 1
      ? [`- Deliverables dir: ${resolvedDeliverablesDirs[0]}`]
      : resolvedDeliverablesDirs.map((dir, idx) =>
          idx === 0
            ? `- Deliverables dir: ${dir}`
            : `- Deliverables dir (${path.basename(dir)}): ${dir}`,
        );
  const persistent = opts.sandboxMode === 'read_only' ? undefined : selectedRootWorkspace(actor, store, env);
  const idLines = [
    `You are ${actor.name} (${actor.id}), a ${actor.kind} actor in a Leaf Agent workspace.`,
    `- Role: ${actor.kind}`,
    `- Model: ${model}`,
    ...(actor.workDir ? [`- Working directory: ${actor.workDir}`] : []),
    ...(persistent === null ? ['- Managed report directory unavailable. Never write reports into the project repo.'] : []),
    ...(persistent ? [`- Deliverables dir: ${path.join(persistent, 'deliverables', '<Ixxxx>')} (use only for standalone files, never ./deliverables in the project repo)`] : []),
    ...(resolvedWorkerScope ? [`- Write scope: ${resolvedWorkerScope}`] : []),
    ...workerDeliverablesLines,
    ...(topology.parent
      ? [`- Parent: ${topology.parent.name} (${topology.parent.id}, ${topology.parent.kind})`]
      : actor.parentId
        ? [`- Parent: ${actor.parentId}`]
        : []),
  ];

  opts.onMemories?.(prepared.trace);
  const tailBlocks = [
    idLines.join('\n'),
    ...(prepared.userProfileBlock ? [prepared.userProfileBlock] : []),
    ...(prepared.memoryBlock ? [prepared.memoryBlock] : []),
    ...(skills.length > 0 ? [formatSkillsBlock(skills)] : []),
  ].join('\n\n');

  const template = readPromptTemplate(
    isCoordinator ? 'root-system-prompt.md' : 'worker-system-prompt.md',
  );

  return template.replace(
    /\{\{runtimeIdentityAndScope\}\}\r?\n\{\{memoryBlock\}\}\r?\n\{\{skillsBlock\}\}/,
    () => tailBlocks,
  );
}

const modelPolicyStoreCache = new Map<string, PolicyStore>();

function readModelSettings(
  env: NodeJS.ProcessEnv,
  opts?: { settingsPath?: string; dbPath?: string },
): Record<string, unknown> | null {
  const filePath = opts?.settingsPath?.trim()
    ? path.resolve(opts.settingsPath.trim())
    : env.LEAF_SETTINGS_PATH?.trim()
      ? path.resolve(env.LEAF_SETTINGS_PATH.trim())
      : opts?.dbPath?.trim()
        ? path.join(path.dirname(path.resolve(opts.dbPath.trim())), 'settings.json')
        : env.LEAF_DATA_DIR?.trim()
          ? path.join(path.resolve(env.LEAF_DATA_DIR.trim()), 'settings.json')
          : null;
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    // Missing or unreadable settings.json is normal on fresh/test setups.
  }
  return null;
}

export function readRuntimePolicy(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { dbPath?: string; policyFilePath?: string; policyPath?: string },
): LeafRuntimePolicy | null {
  if (
    opts?.policyFilePath ||
    opts?.policyPath ||
    env.LEAF_POLICY_FILE?.trim() ||
    opts?.dbPath ||
    env.LEAF_DATA_DIR?.trim() ||
    env.LEAF_STATE_DB?.trim()
  ) {
    const policyPath = resolvePolicyFilePath({
      policyFilePath: opts?.policyFilePath ?? opts?.policyPath,
      dbPath: opts?.dbPath,
      env,
    });
    let store = modelPolicyStoreCache.get(policyPath);
    if (!store) {
      store = new PolicyStore({ policyPath });
      if (modelPolicyStoreCache.size > 32) modelPolicyStoreCache.clear();
      modelPolicyStoreCache.set(policyPath, store);
    }
    return store.getSnapshot().policy;
  }
  return null;
}

export function resolveActorModel(
  rawModel: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    dbPath?: string;
    policyFilePath?: string;
    policyPath?: string;
    settingsPath?: string;
    actor?: Pick<ActorRecord, 'id' | 'kind'> | null;
    role?: PolicyRoleName | (string & {}) | null;
    policy?: LeafRuntimePolicy | null;
  },
): string {
  const policy = opts?.policy !== undefined ? opts.policy : readRuntimePolicy(env, opts);
  const hasExplicitActorModel = typeof rawModel === 'string' && rawModel.trim().length > 0;
  const settings = !hasExplicitActorModel ? readModelSettings(env, opts) : null;
  const desktopModel = desktopRootCliModel(opts?.actor, settings);
  if (desktopModel) return resolveModelFromPolicyAndEnv(desktopModel, policy, env, desktopModel);
  if (!hasExplicitActorModel && policy && (opts?.actor || opts?.role)) {
    const rolePolicy = resolveActorRoleModelPolicy(policy, opts?.actor ?? null, opts?.role);
    if (rolePolicy?.model?.trim()) {
      return resolveModelFromPolicyAndEnv(rolePolicy.model, policy, env, rolePolicy.model.trim());
    }
  }
  const fallbackModel = [settings?.['model.root'], settings?.defaultModel]
    .find((v): v is string => typeof v === 'string' && !!v.trim())?.trim() ?? 'mock/leaf-agent';
  return resolveModelFromPolicyAndEnv(rawModel, policy, env, fallbackModel);
}
