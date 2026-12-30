// Unified read-only pinned-note loader and scope evaluator.
// Reads system-pinned notes from `messages_meta` (kind='note', meta.systemPin=true),
// supporting roles, include, exclude, and subtree inheritance.

import type { DatabaseSync } from 'node:sqlite';
import { parseJsonObject, safeParseJson } from './db.ts';

export const DEFAULT_PINNED_NOTE_LIMIT = 50;
export const USER_PROFILE_TOPIC = 'user-profile';
export const DEFAULT_MAX_USER_PROFILE_TOKENS = 2_000;

export function isUserProfileTopic(topic: string | null | undefined): boolean {
  return typeof topic === 'string' && topic.trim().toLowerCase() === USER_PROFILE_TOPIC;
}

export function partitionUserProfilePins<T extends { topic: string }>(
  pins: readonly T[],
): { userProfile: T | null; supersededProfiles: T[]; memoryNotes: T[] } {
  let userProfile: T | null = null;
  const supersededProfiles: T[] = [];
  const memoryNotes: T[] = [];
  for (const pin of pins) {
    if (isUserProfileTopic(pin.topic)) {
      if (!userProfile) userProfile = pin;
      else supersededProfiles.push(pin);
    } else {
      memoryNotes.push(pin);
    }
  }
  return { userProfile, supersededProfiles, memoryNotes };
}

const PROVENANCE_ID_DETECT_RE = /(?:\[\[(?:input|message|note|tool)\d+\]\]|(?<![\w/\-.~])(?:input|message|note|tool)\d+(?![\w/\-.]))/i;
const PROVENANCE_TOKEN_RE = /(?:(?:更新|见|据|详见|via|per|see|from)\s+)?(?:\[\[(?:input|message|note|tool)\d+\]\]|(?<![\w/\-.~])(?:input|message|note|tool)\d+(?![\w/\-.]))(?=\s*(?:$|[，,、;；:：/／&+·]|(?:and|or)\b|[与和及以及](?:\s|$)|\[\[(?:input|message|note|tool)\d+\]\]|(?:input|message|note|tool)\d+\b))/gi;
const ONLY_CONNECTORS_RE = /^(?:[\s，,、;；:：/／&+·]|and\b|or\b|[与和及以及])*$/i;
const SOURCE_LABEL_RE = /^\s*(?:来源|Sources?)\s*[：:]/i;
const SOURCE_REFERENCE_RE = new RegExp(
  String.raw`(?:(?:上一版|旧链|更新|详见|见|据|via|per|see|from)\s*)?${PROVENANCE_ID_DETECT_RE.source}`,
  'gi',
);

function isProvenanceLine(line: string): boolean {
  const label = SOURCE_LABEL_RE.exec(line);
  if (!label) return false;
  // A sourcing rule can cite history too. Only discard lists made entirely of
  // references, legacy attribution labels and separators.
  const body = line.slice(label[0].length).trimEnd().replace(/[。.]$/, '').replace(/[()（）]/g, ' ');
  const remainder = body.replace(SOURCE_REFERENCE_RE, '');
  return remainder !== body && ONLY_CONNECTORS_RE.test(remainder);
}

function stripParentheticalProvenance(leadingSpace: string, open: string, inner: string, close: string): string {
  if (!PROVENANCE_ID_DETECT_RE.test(inner)) return `${leadingSpace}${open}${inner}${close}`;
  const stripped = inner.replace(PROVENANCE_TOKEN_RE, '');
  if (stripped === inner) return `${leadingSpace}${open}${inner}${close}`;
  if (ONLY_CONNECTORS_RE.test(stripped)) return '';
  const tidied = stripped
    .replace(/([，,、;；])(?:\s*[，,、;；])+/g, '$1')
    .replace(/^[\s，,、;；]+/, '')
    .replace(/[\s，,、;；]+$/, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!tidied || ONLY_CONNECTORS_RE.test(tidied)) return '';
  return `${leadingSpace}${open}${tidied}${close}`;
}

/**
 * Pure view-layer 4-step reversible progressive disclosure renderer for memory bodies.
 * Leaves underlying DB content untouched; strips non-substantive provenance clutter while
 * preserving code literals, issue IDs ([[I...]]), file paths, URLs, dates, and mixed prose.
 */
export function renderMemoryBodyForPrompt(rawContent: string, topic?: string): string {
  if (!rawContent) return '';

  // Step 1: Protect fenced code blocks and inline code spans so code literals are never altered.
  const protectedSpans: string[] = [];
  const protect = (match: string): string => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\uE000CODE_${idx}\uE001`;
  };
  let text = rawContent
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, protect)
    .replace(/``[\s\S]*?``|`[^`\n]+`/g, protect);

  // Step 2: Strip standalone provenance lines (来源：/Sources:) and duplicate leading topic title line.
  const normalizedTopic = topic?.trim().replace(/^#+\s*/, '') ?? '';
  const lines = text.split(/\r?\n/);
  let removedTopicLine = false;
  const keptLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!removedTopicLine && normalizedTopic && trimmed.length > 0) {
      removedTopicLine = true;
      const heading = trimmed.replace(/^#+\s*/, '');
      if (heading === normalizedTopic || (isUserProfileTopic(normalizedTopic) && isUserProfileTopic(heading))) continue;
    }
    if (isProvenanceLine(line)) continue;
    keptLines.push(line);
  }
  text = keptLines.join('\n');

  // Step 3: Strip parenthetical non-substantive provenance modifiers (Chinese & ASCII parens).
  text = text.replace(/([ \t]*)（([^（）]*)）|([ \t]*)\(([^()]*)\)/g, (_m, sp1, cnInner, sp2, enInner) => {
    if (cnInner !== undefined) return stripParentheticalProvenance(sp1 ?? '', '（', cnInner, '）');
    return stripParentheticalProvenance(sp2 ?? '', '(', enInner ?? '', ')');
  });

  // Step 4: Normalize excess blank lines and restore protected code blocks/spans.
  text = text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.replace(/\uE000CODE_(\d+)\uE001/g, (_m, idx) => protectedSpans[Number(idx)] ?? '');
}

function truncateUtf8ToBudget(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let usedBytes = 0;
  let endOffset = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > maxBytes) break;
    usedBytes += chBytes;
    endOffset += ch.length;
  }
  let sliced = text.slice(0, endOffset);
  const minKeep = Math.floor(sliced.length * 0.85);
  if (minKeep > 0) {
    const tail = sliced.slice(minKeep);
    const boundaryMatches = [...tail.matchAll(/(?:\n|[。！？.!?](?=\s|$))/g)];
    const last = boundaryMatches.at(-1);
    if (last && last.index !== undefined) {
      const cut = minKeep + last.index + last[0].length;
      const candidate = sliced.slice(0, cut).trimEnd();
      if (candidate.length > 0) sliced = candidate;
    }
  }
  return sliced.trimEnd();
}

export interface FormattedUserProfile {
  block: string | null;
  body: string;
  truncated: boolean;
  rawBytes: number;
  keptBytes: number;
}

export function formatUserProfileBlock(
  entry: { id?: string; topic: string; content: string },
  opts?: { maxTokens?: number },
): FormattedUserProfile {
  const rendered = renderMemoryBodyForPrompt(entry.content, entry.topic);
  if (!rendered) {
    return { block: null, body: '', truncated: false, rawBytes: 0, keptBytes: 0 };
  }
  const maxTokens =
    typeof opts?.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
      ? Math.floor(opts.maxTokens)
      : DEFAULT_MAX_USER_PROFILE_TOKENS;
  const maxBytes = maxTokens * 4;
  const openTag = '<user-profile>\n';
  const closeTag = '\n</user-profile>';
  const fullBlock = `${openTag}${rendered}${closeTag}`;
  const rawBytes = Buffer.byteLength(fullBlock, 'utf8');
  if (rawBytes <= maxBytes) {
    return { block: fullBlock, body: rendered, truncated: false, rawBytes, keptBytes: rawBytes };
  }
  const wrapperBytes = Buffer.byteLength(openTag, 'utf8') + Buffer.byteLength(closeTag, 'utf8');
  const detailedMarker = entry.id
    ? `\n... (user-profile truncated to <= ${maxTokens} tokens; inspect via \`ctx show ${entry.id}\`)`
    : `\n... (user-profile truncated to <= ${maxTokens} tokens)`;
  const fallbackMarker = '\n... (truncated)';
  const marker =
    wrapperBytes + Buffer.byteLength(detailedMarker, 'utf8') <= maxBytes
      ? detailedMarker
      : wrapperBytes + Buffer.byteLength(fallbackMarker, 'utf8') <= maxBytes
        ? fallbackMarker
        : '';
  const allowedBodyBytes = Math.max(0, maxBytes - wrapperBytes - Buffer.byteLength(marker, 'utf8'));
  const clipped = truncateUtf8ToBudget(rendered, allowedBodyBytes);
  const body = clipped ? `${clipped}${marker}` : marker.trimStart();
  const block = `${openTag}${body}${closeTag}`;
  const keptBytes = Buffer.byteLength(block, 'utf8');
  return { block, body, truncated: true, rawBytes, keptBytes };
}

export interface PinnedNoteRecord {
  id: string;
  scope: string;
  topic: string;
  content: string;
  sourceIds: string[];
  pinnedBy: string | null;
  pinnedAt: number | null;
  source: 'note';
  tokens: number;
}

export type PinnedNoteVisibility = 'worker-visible' | 'targeted-worker' | 'root-only' | 'scoped';

export interface AllPinnedNoteRecord extends PinnedNoteRecord {
  /** Whether a generic worker spawned under an active root or within an active project scope would receive this note in `<memory>`. */
  workerVisible: boolean;
  /** Semantic audience classification: worker-visible, targeted-worker (specific live worker), root-only (coordinator-only), or scoped (other/orphaned). */
  visibility: PinnedNoteVisibility;
  /** True when the scope targets only specific actor/project/subtree IDs that no longer exist or are killed/closed. */
  orphanedTarget: boolean;
}

export interface PinnedScopeFilterOptions {
  actorId?: string | null;
  projectId?: string | null;
  ancestorIds?: readonly string[];
  /** Observe rejects from the same snapshot without exposing their bodies. */
  onScopeMismatch?: (note: Pick<PinnedNoteRecord, 'id' | 'scope' | 'topic'>) => void;
}

export interface ScopeActorDescriptor {
  id: string;
  kind: string;
  parentId?: string | null;
  projectId?: string | null;
}

export interface PinScopeRuleObject {
  roles?: string[];
  include?: string[];
  subtree?: string[];
  exclude?: string[];
}

export type PinScopeRuleItem = string | PinScopeRuleObject;

export interface ParsedPinScope {
  /** Canonical normalized scope string safe to persist in `messages_meta.meta.scope`. */
  normalized: string;
  /** Whether the scope is a simple string token or a JSON rule array. */
  kind: 'string' | 'rules';
  /** Present when `kind === 'string'`. */
  token?: string;
  /** Present when `kind === 'rules'` (always non-empty; single rule objects are auto-wrapped in `[rule]`). */
  rules?: PinScopeRuleItem[];
  /** True when the scope targets any wildcard, global, or role scope (not strictly confined to a single actor/project subtree). */
  hasWildcard: boolean;
}

export class PinScopeValidationError extends Error {
  readonly code = 'INVALID_ARGUMENT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PinScopeValidationError';
  }
}

const GLOBAL_WILDCARD_PIN_SCOPES = new Set(['*', 'all', 'global', 'owner', 'workspace']);
// Keep legacy `'project'` accepted in persisted `systemPin` scope rules so existing
// workspace notes storing `{"roles":["project","root","worker"]}` continue to parse cleanly.
const ROLE_PIN_SCOPES = new Set(['root', 'master', 'project', 'worker', 'dream']);
const ALLOWED_RULE_ROLE_VALUES = new Set(['*', 'all', 'root', 'master', 'project', 'worker', 'dream']);
const ALLOWED_PIN_RULE_KEYS = new Set(['roles', 'include', 'subtree', 'exclude']);
const RESERVED_GARBAGE_LITERALS = new Set([
  'null',
  'true',
  'false',
  'undefined',
  'nan',
  'infinity',
  'prototype',
  '__proto__',
  'constructor',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
]);
const PIN_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Bare non-keyword actor/project IDs must contain a digit or `-`/`_` separator (e.g. `agent1`, `proj-alpha`). */
const STRUCTURED_BARE_ID_RE = /[0-9_-]/;

function isForbiddenBareIdentifier(token: string): boolean {
  const lower = token.toLowerCase();
  return RESERVED_GARBAGE_LITERALS.has(lower) || token in Object.prototype;
}

function validatePinScopeToken(
  rawToken: string,
  opts: { allowSubtreePrefix: boolean; allowWildcard: boolean; requireStructuredBareId?: boolean },
): { token: string; hasWildcard: boolean } {
  const token = rawToken.trim();
  if (!token) {
    throw new PinScopeValidationError('Pin scope token must be a non-empty string');
  }
  const lower = token.toLowerCase();
  if (GLOBAL_WILDCARD_PIN_SCOPES.has(lower)) {
    if (!opts.allowWildcard) {
      throw new PinScopeValidationError(`Wildcard scope "${token}" is not allowed in this position`);
    }
    return { token: lower, hasWildcard: true };
  }
  if (ROLE_PIN_SCOPES.has(lower)) {
    return { token: lower, hasWildcard: true };
  }
  if (token.includes(':')) {
    const colonIdx = token.indexOf(':');
    const prefix = token.slice(0, colonIdx);
    const rest = token.slice(colonIdx + 1);
    const allowedPrefix =
      prefix === 'actor' ||
      prefix === 'project' ||
      (opts.allowSubtreePrefix && prefix === 'subtree');
    if (!allowedPrefix) {
      const expected = opts.allowSubtreePrefix ? 'actor:, project:, or subtree:' : 'actor: or project:';
      throw new PinScopeValidationError(
        `Invalid pin scope prefix "${prefix}:" in "${token}" (expected ${expected})`,
      );
    }
    if (!rest || !PIN_SCOPE_ID_RE.test(rest) || isForbiddenBareIdentifier(rest)) {
      throw new PinScopeValidationError(`Invalid target identifier "${rest}" in pin scope "${token}"`);
    }
    const targetLower = rest.toLowerCase();
    const hasWildcard =
      GLOBAL_WILDCARD_PIN_SCOPES.has(targetLower) || ROLE_PIN_SCOPES.has(targetLower);
    return { token: `${prefix}:${rest}`, hasWildcard };
  }
  if (!PIN_SCOPE_ID_RE.test(token) || isForbiddenBareIdentifier(token)) {
    throw new PinScopeValidationError(
      `Invalid pin scope "${token}" (expected global/workspace/role, actor:<id>, project:<id>, subtree:<id>, valid actor/project id, or JSON rule array/object)`,
    );
  }
  if (opts.requireStructuredBareId !== false && !STRUCTURED_BARE_ID_RE.test(token)) {
    throw new PinScopeValidationError(
      `Invalid bare pin scope "${token}" (unprefixed non-keyword IDs must contain at least one digit, "-", or "_"; use actor:<id> or project:<id> for plain names)`,
    );
  }
  return { token, hasWildcard: false };
}

function validatePinScopeRuleObject(
  rawObj: Record<string, unknown>,
): { rule: PinScopeRuleObject; hasWildcard: boolean } {
  for (const key of Object.keys(rawObj)) {
    if (!ALLOWED_PIN_RULE_KEYS.has(key)) {
      throw new PinScopeValidationError(
        `Unknown key "${key}" in pin scope rule (allowed keys: roles, include, subtree, exclude)`,
      );
    }
  }

  const rule: PinScopeRuleObject = {};
  let hasWildcard = false;

  if (rawObj.roles !== undefined) {
    if (!Array.isArray(rawObj.roles) || rawObj.roles.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "roles" must be a non-empty string array');
    }
    const roles: string[] = [];
    for (const item of rawObj.roles) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "roles" entries must be strings');
      }
      const norm = item.trim().toLowerCase();
      if (!norm || !ALLOWED_RULE_ROLE_VALUES.has(norm)) {
        throw new PinScopeValidationError(
          `Invalid role "${item}" in pin scope rule "roles" (allowed: *, all, root, master, project, worker, dream)`,
        );
      }
      roles.push(norm);
    }
    rule.roles = roles;
    hasWildcard = true;
  }

  if (rawObj.include !== undefined) {
    if (!Array.isArray(rawObj.include) || rawObj.include.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "include" must be a non-empty string array');
    }
    const include: string[] = [];
    for (const item of rawObj.include) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "include" entries must be strings');
      }
      const validated = validatePinScopeToken(item, { allowSubtreePrefix: false, allowWildcard: true });
      if (validated.hasWildcard) hasWildcard = true;
      include.push(validated.token);
    }
    rule.include = include;
  }

  if (rawObj.subtree !== undefined) {
    if (!Array.isArray(rawObj.subtree) || rawObj.subtree.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "subtree" must be a non-empty string array');
    }
    const subtree: string[] = [];
    for (const item of rawObj.subtree) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "subtree" entries must be strings');
      }
      const validated = validatePinScopeToken(item, { allowSubtreePrefix: false, allowWildcard: true });
      if (validated.hasWildcard) hasWildcard = true;
      subtree.push(validated.token);
    }
    rule.subtree = subtree;
  }

  if (rawObj.exclude !== undefined) {
    if (!Array.isArray(rawObj.exclude) || rawObj.exclude.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "exclude" must be a non-empty string array');
    }
    const exclude: string[] = [];
    for (const item of rawObj.exclude) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "exclude" entries must be strings');
      }
      const validated = validatePinScopeToken(item, {
        allowSubtreePrefix: false,
        allowWildcard: false,
        requireStructuredBareId: false,
      });
      exclude.push(validated.token);
    }
    rule.exclude = exclude;
  }

  if (!rule.roles && !rule.include && !rule.subtree) {
    throw new PinScopeValidationError(
      'Pin scope rule object must specify at least one non-empty matcher (roles, include, or subtree)',
    );
  }

  return { rule, hasWildcard };
}

/**
 * Single source of truth for parsing, validating, and normalizing `systemPin` scopes across
 * store (read), kernel (write), and execd/runner (capability proxy).
 *
 * - Accepts valid legacy/string scopes (`global`, `workspace`, `all`, `owner`, `*`, role names,
 *   `actor:<id>`, `project:<id>`, `subtree:<id>`, or bare actor/project IDs).
 * - Accepts JSON rule arrays (`[{"roles":...}, ...]`, `["project","root"]`).
 * - Auto-normalizes a single valid JSON rule object (`{"roles":["project","root"]}`) into `[rule]`.
 * - Rejects malformed JSON, empty rules, unknown keys, or unmatchable garbage strings with
 *   `PinScopeValidationError` (`code = 'INVALID_ARGUMENT'`).
 */
export function parseAndNormalizePinScope(rawScope: string): ParsedPinScope {
  if (typeof rawScope !== 'string') {
    throw new PinScopeValidationError('Pin scope must be a non-empty string');
  }
  const trimmed = rawScope.trim();
  if (!trimmed) {
    throw new PinScopeValidationError('Pin scope must be a non-empty string');
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PinScopeValidationError(
        `Malformed JSON pin scope: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        throw new PinScopeValidationError('Pin scope rule array must not be empty');
      }
      const rules: PinScopeRuleItem[] = [];
      let hasWildcard = false;
      for (const item of parsed) {
        if (typeof item === 'string') {
          const validated = validatePinScopeToken(item, { allowSubtreePrefix: true, allowWildcard: true });
          if (validated.hasWildcard) hasWildcard = true;
          rules.push(validated.token);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const validated = validatePinScopeRuleObject(item as Record<string, unknown>);
          if (validated.hasWildcard) hasWildcard = true;
          rules.push(validated.rule);
        } else {
          throw new PinScopeValidationError(
            'Pin scope rule array entries must be valid scope strings or rule objects',
          );
        }
      }
      return {
        normalized: JSON.stringify(rules),
        kind: 'rules',
        rules,
        hasWildcard,
      };
    }

    if (parsed && typeof parsed === 'object') {
      const validated = validatePinScopeRuleObject(parsed as Record<string, unknown>);
      const rules: PinScopeRuleItem[] = [validated.rule];
      return {
        normalized: JSON.stringify(rules),
        kind: 'rules',
        rules,
        hasWildcard: validated.hasWildcard,
      };
    }

    throw new PinScopeValidationError('JSON pin scope must be a rule object or non-empty rule array');
  }

  const validated = validatePinScopeToken(trimmed, { allowSubtreePrefix: true, allowWildcard: true });
  return {
    normalized: validated.token,
    kind: 'string',
    token: validated.token,
    hasWildcard: validated.hasWildcard,
  };
}

export function deriveNoteTopic(content: string, fallback = 'note'): string {
  const first = content
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^#+\s*/, ''))
    .find((l) => l.length > 0);
  if (!first) return fallback;
  return first.length <= 64 ? first : `${first.slice(0, 61)}...`;
}

export function estimateNoteTokens(content: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(content, 'utf8') / 4));
}

export function collectActorAncestors(db: DatabaseSync, actorId: string): string[] {
  const ancestors: string[] = [];
  const visited = new Set<string>([actorId]);
  let stmt: ReturnType<DatabaseSync['prepare']> | null = null;
  try {
    stmt = db.prepare(`SELECT parent_id, project_id FROM actors WHERE id = ? LIMIT 1`);
  } catch {
    return ancestors;
  }
  let currentId: string | null = actorId;
  for (let depth = 0; depth < 16 && currentId; depth += 1) {
    const row = stmt.get(currentId) as { parent_id: string | null; project_id: string | null } | undefined;
    if (!row) break;
    if (row.project_id && !visited.has(row.project_id)) {
      visited.add(row.project_id);
      ancestors.push(row.project_id);
    }
    if (row.parent_id && !visited.has(row.parent_id)) {
      visited.add(row.parent_id);
      ancestors.push(row.parent_id);
      currentId = row.parent_id;
    } else {
      break;
    }
  }
  return ancestors;
}

export function buildActorScopes(actor: ScopeActorDescriptor): string[] {
  const role = actor.kind === 'root' ? 'master' : actor.kind;
  const isDream = actor.id.startsWith('dream-');
  const projectTokens: string[] = [];
  if (actor.projectId) {
    const projectLower = actor.projectId.toLowerCase();
    if (!ROLE_PIN_SCOPES.has(projectLower) && !GLOBAL_WILDCARD_PIN_SCOPES.has(projectLower)) {
      projectTokens.push(actor.projectId);
    }
    projectTokens.push(`project:${actor.projectId}`);
  }
  return Array.from(
    new Set([
      'all',
      'global',
      'owner',
      'workspace',
      actor.kind,
      role,
      ...(isDream ? ['dream'] : []),
      actor.id,
      `actor:${actor.id}`,
      ...projectTokens,
    ]),
  );
}

export function matchesPinnedScopes(
  rawScope: string,
  scopes: readonly string[],
  opts?: PinnedScopeFilterOptions,
): boolean {
  const checkSet = new Set(scopes);
  const roleSet = new Set<string>();
  for (const s of scopes) {
    const lower = s.toLowerCase();
    if (ROLE_PIN_SCOPES.has(lower)) roleSet.add(lower);
  }
  if (opts?.actorId) {
    checkSet.add(opts.actorId);
    checkSet.add(`actor:${opts.actorId}`);
  }
  if (opts?.projectId) {
    const projectLower = opts.projectId.toLowerCase();
    if (!ROLE_PIN_SCOPES.has(projectLower) && !GLOBAL_WILDCARD_PIN_SCOPES.has(projectLower)) {
      checkSet.add(opts.projectId);
    }
    checkSet.add(`project:${opts.projectId}`);
  }
  const subtreeSet = new Set<string>(checkSet);
  if (opts?.ancestorIds) {
    for (const anc of opts.ancestorIds) {
      if (anc) {
        subtreeSet.add(anc);
        subtreeSet.add(`project:${anc}`);
        subtreeSet.add(`actor:${anc}`);
      }
    }
  }
  if (checkSet.size === 0 && subtreeSet.size === 0) return false;
  if (checkSet.has(rawScope)) return true;

  let parsed: ParsedPinScope;
  try {
    parsed = parseAndNormalizePinScope(rawScope);
  } catch {
    return false;
  }

  if (parsed.kind === 'string') {
    const token = parsed.token!;
    if (token === '*') return true;
    if (token.startsWith('subtree:')) {
      const target = token.slice('subtree:'.length).trim();
      return target.length > 0 && subtreeSet.has(target);
    }
    return checkSet.has(token);
  }

  return parsed.rules!.some((item) => {
    if (typeof item === 'string') {
      if (item === '*') return true;
      if (item.startsWith('subtree:')) {
        const target = item.slice('subtree:'.length).trim();
        return target.length > 0 && subtreeSet.has(target);
      }
      return checkSet.has(item);
    }
    const hasSubtree = Array.isArray(item.subtree) && item.subtree.length > 0;
    const excludeCheckSet = hasSubtree ? subtreeSet : checkSet;
    if (
      Array.isArray(item.exclude) &&
      item.exclude.some((x) => (ROLE_PIN_SCOPES.has(x) ? roleSet.has(x) : excludeCheckSet.has(x)))
    ) {
      return false;
    }
    const hit = (arr: readonly string[] | undefined, set: ReadonlySet<string>) =>
      Array.isArray(arr) && arr.some((v) => v === '*' || v === 'all' || set.has(v));
    return hit(item.roles, roleSet) || hit(item.include, checkSet) || hit(item.subtree, subtreeSet);
  });
}

function parseStringArray(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? safeParseJson(raw) : null;
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Loads all system-pinned notes (`messages_meta` with `meta.systemPin === true`)
 * matching the given scopes/ancestors.
 */
export function listPinnedNotesByScopes(
  db: DatabaseSync,
  scopes: readonly string[],
  limit = DEFAULT_PINNED_NOTE_LIMIT,
  opts?: PinnedScopeFilterOptions,
): PinnedNoteRecord[] {
  if ((scopes.length === 0 && !opts?.actorId && !opts?.projectId) || limit <= 0) return [];
  return readPinnedNotes(db, limit, (scope) => matchesPinnedScopes(scope, scopes, opts), (note) => note, opts?.onScopeMismatch);
}

function readPinnedNotes<T>(
  db: DatabaseSync,
  limit: number,
  accepts: (scope: string) => boolean,
  project: (note: PinnedNoteRecord) => T,
  onScopeMismatch?: PinnedScopeFilterOptions['onScopeMismatch'],
): T[] {
  const matched: T[] = [];

  // Match Settings (GatewayRoStore.listPinnedNotes), including same-ms writes.
  // Scope filtering precedes the limit.
  try {
    const noteRows = db
      .prepare(
        `SELECT id, actor_id, summary, created_at, meta
         FROM messages_meta
         WHERE kind = 'note' AND json_valid(meta) = 1 AND json_extract(meta, '$.systemPin') = 1
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as Array<{
      id: string;
      actor_id: string;
      summary: string;
      created_at: number;
      meta: string;
    }>;
    for (const r of noteRows) {
      const meta = parseJsonObject(r.meta);
      if (meta.systemPin !== true) continue;
      const scope = typeof meta.scope === 'string' && meta.scope.trim() ? meta.scope.trim() : 'global';
      const accepted = accepts(scope);
      if (!accepted && !onScopeMismatch) continue;
      const content =
        typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : r.summary;
      const topic =
        typeof meta.topic === 'string' && meta.topic.trim()
          ? meta.topic.trim()
          : deriveNoteTopic(content, r.id);
      if (!accepted) {
        onScopeMismatch?.({ id: r.id, scope, topic });
        continue;
      }
      const pinnedBy =
        typeof meta.pinnedBy === 'string' && meta.pinnedBy.trim() ? meta.pinnedBy.trim() : r.actor_id;
      const pinnedAt =
        typeof meta.pinnedAt === 'number' && Number.isFinite(meta.pinnedAt)
          ? meta.pinnedAt
          : Number(r.created_at);
      matched.push(
        project({
          id: r.id,
          scope,
          topic,
          content,
          sourceIds: parseStringArray(meta.sources),
          pinnedBy,
          pinnedAt,
          source: 'note',
          tokens: estimateNoteTokens(content),
        }),
      );
      if (matched.length >= limit) return matched;
    }
  } catch {
    // messages_meta may not exist in minimal unit-test DBs
  }

  return matched;
}

export function listPinnedNotesForActor(
  db: DatabaseSync,
  actor: ScopeActorDescriptor,
  limit = DEFAULT_PINNED_NOTE_LIMIT,
): PinnedNoteRecord[] {
  const scopes = buildActorScopes(actor);
  const ancestorIds = collectActorAncestors(db, actor.id);
  return listPinnedNotesByScopes(db, scopes, limit, {
    actorId: actor.id,
    projectId: actor.projectId,
    ancestorIds,
  });
}

/**
 * Evaluates whether a generic worker spawned under any of `parentActorIds`
 * or belonging to any of `activeProjectIds` would receive a pinned note with
 * `rawScope` in its `<memory>` prompt block (aligned with `buildActorScopes` / `prompt-builder.ts`).
 */
export function isPinnedScopeVisibleToWorkers(
  rawScope: string,
  parentActorIds: readonly string[] = [],
  activeProjectIds: readonly string[] = [],
): boolean {
  const probeOpts = {
    actorId: '__worker_visibility_probe__',
    ancestorIds: parentActorIds,
  };
  const baseWorkerScopes = buildActorScopes({ id: '__worker_visibility_probe__', kind: 'worker' });
  if (matchesPinnedScopes(rawScope, baseWorkerScopes, probeOpts)) {
    return true;
  }
  for (const projectId of activeProjectIds) {
    if (!projectId) continue;
    const projWorkerScopes = buildActorScopes({
      id: '__worker_visibility_probe__',
      kind: 'worker',
      projectId,
    });
    if (matchesPinnedScopes(rawScope, projWorkerScopes, { ...probeOpts, projectId })) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether `actorId` is authorized to run the workspace-wide pinned-note audit
 * (`ctx note list --pinned --all` / `note.list_pinned_all`).
 * Strictly fail-closed: permits only `root`, literal `'root'`/`'user'`,
 * or a verified Dream worker (a `worker` whose parent is `root` and which has received
 * a `kind='dream'` inbox trigger from that root parent).
 */
export function hasVerifiedDreamTrigger(
  db: DatabaseSync,
  actorId: string,
  parentId: string,
): boolean {
  const dreamTrigger = db
    .prepare(
      `SELECT 1 AS ok FROM inbox
       WHERE target_actor_id = ? AND sender_id = ? AND kind = 'dream'
       LIMIT 1`,
    )
    .get(actorId, parentId) as { ok: number } | undefined;
  return Boolean(dreamTrigger);
}

export function isActorAuthorizedForAllPinnedAudit(
  db: DatabaseSync,
  actorId: string | null | undefined,
): boolean {
  const trimmed = typeof actorId === 'string' ? actorId.trim() : '';
  if (!trimmed) return false;
  if (trimmed === 'root' || trimmed === 'user') return true;
  try {
    const row = db
      .prepare(`SELECT id, kind, parent_id FROM actors WHERE id = ? LIMIT 1`)
      .get(trimmed) as { id: string; kind: string; parent_id: string | null } | undefined;
    if (!row) return false;
    if (row.kind === 'root') return true;
    if (row.kind === 'worker' && row.parent_id) {
      const parent = db
        .prepare(`SELECT id, kind FROM actors WHERE id = ? LIMIT 1`)
        .get(row.parent_id) as { id: string; kind: string } | undefined;
      if (parent?.kind === 'root' && hasVerifiedDreamTrigger(db, trimmed, parent.id)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function extractExplicitTargetActorIds(parsed: ParsedPinScope): string[] {
  const targets: string[] = [];
  const collectToken = (token: string) => {
    const lower = token.toLowerCase();
    if (GLOBAL_WILDCARD_PIN_SCOPES.has(lower) || ROLE_PIN_SCOPES.has(lower)) return;
    if (token.startsWith('actor:')) targets.push(token.slice('actor:'.length));
    else if (token.startsWith('project:')) targets.push(token.slice('project:'.length));
    else if (token.startsWith('subtree:')) targets.push(token.slice('subtree:'.length));
    else targets.push(token);
  };
  if (parsed.kind === 'string' && parsed.token) {
    collectToken(parsed.token);
  } else if (parsed.rules) {
    for (const item of parsed.rules) {
      if (typeof item === 'string') {
        collectToken(item);
      } else {
        for (const t of item.include ?? []) collectToken(t);
        for (const t of item.subtree ?? []) collectToken(t);
      }
    }
  }
  return targets;
}

function isPinnedScopeOrphaned(
  rawScope: string,
  liveActorIds: ReadonlySet<string>,
  activeProjectIds: ReadonlySet<string>,
): boolean {
  let parsed: ParsedPinScope;
  try {
    parsed = parseAndNormalizePinScope(rawScope);
  } catch {
    return true;
  }
  if (parsed.hasWildcard) return false;
  const targets = extractExplicitTargetActorIds(parsed);
  if (targets.length === 0) return false;
  return targets.every((id) => !liveActorIds.has(id) && !activeProjectIds.has(id));
}

/**
 * Lists ALL active system-pinned notes across every scope in the workspace DB (Root/Dream audit),
 * annotating each note with `workerVisible` and `orphanedTarget` so dead-actor zombie pins and
 * unintended worker-visibility gaps are immediately visible.
 */
export function listAllPinnedNotes(
  db: DatabaseSync,
  limit = 100,
): AllPinnedNoteRecord[] {
  if (limit <= 0) return [];
  const liveActorIds = new Set<string>();
  const activeCoordinatorIds: string[] = [];
  const activeProjectIds = new Set<string>();
  const liveCoordinators: ScopeActorDescriptor[] = [];
  const liveWorkers: ScopeActorDescriptor[] = [];
  try {
    const actorRows = db
      .prepare(`SELECT id, kind, status, parent_id, project_id FROM actors`)
      .all() as Array<{
      id: string;
      kind: string;
      status: string;
      parent_id: string | null;
      project_id: string | null;
    }>;
    for (const a of actorRows) {
      const status = String(a.status ?? '').toLowerCase();
      const isTerminal = status === 'killed' || status === 'closed' || status === 'exited';
      if (!isTerminal) {
        liveActorIds.add(a.id);
        const desc: ScopeActorDescriptor = {
          id: a.id,
          kind: a.kind,
          parentId: a.parent_id,
          projectId: a.project_id,
        };
        if (a.kind === 'root') {
          activeCoordinatorIds.push(a.id);
          liveCoordinators.push(desc);
        } else if (a.kind === 'worker') {
          liveWorkers.push(desc);
        }
        if (a.project_id && a.project_id.trim()) {
          activeProjectIds.add(a.project_id.trim());
        }
      }
    }
  } catch {
    // actors table may not exist in minimal unit-test DBs
  }

  const activeProjectIdList = [...activeProjectIds];
  const classifyVisibility = (scope: string, workerVisible: boolean): PinnedNoteVisibility => {
    if (workerVisible) return 'worker-visible';
    for (const w of liveWorkers) {
      if (
        matchesPinnedScopes(scope, buildActorScopes(w), {
          actorId: w.id,
          projectId: w.projectId,
          ancestorIds: activeCoordinatorIds,
        })
      ) {
        return 'targeted-worker';
      }
    }
    for (const c of liveCoordinators) {
      if (
        matchesPinnedScopes(scope, buildActorScopes(c), {
          actorId: c.id,
          projectId: c.projectId,
          ancestorIds: activeCoordinatorIds,
        })
      ) {
        return 'root-only';
      }
    }
    return 'scoped';
  };

  const annotate = (rec: PinnedNoteRecord): AllPinnedNoteRecord => {
    const workerVisible = isPinnedScopeVisibleToWorkers(
      rec.scope,
      activeCoordinatorIds,
      activeProjectIdList,
    );
    return {
      ...rec,
      workerVisible,
      visibility: classifyVisibility(rec.scope, workerVisible),
      orphanedTarget:
        liveActorIds.size > 0 ? isPinnedScopeOrphaned(rec.scope, liveActorIds, activeProjectIds) : false,
    };
  };

  return readPinnedNotes(db, limit, () => true, annotate);
}
