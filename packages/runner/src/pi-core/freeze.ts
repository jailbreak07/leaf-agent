// Byte-exact session head freezing.
// Tool declarations and system prompt are frozen at session creation with exact wire-order JSON + SHA-256.

import crypto from 'node:crypto';
import { safeParseJson } from '../../../store/src/json.ts';

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ToolChoiceMode = 'auto' | 'required' | 'none';

export interface FreezeInput {
  sessionId: string;
  model: string;
  system: string;
  tools: readonly ToolDeclaration[];
  toolChoice?: ToolChoiceMode;
  thinking?: string | null;
}

export interface FrozenSpec {
  sessionId: string;
  model: string;
  systemHash: string;
  toolNames: readonly string[];
  toolsHash: string;
  toolChoice: ToolChoiceMode;
  thinking: string | null;
  prefixHash: string;
}

export interface FrozenHead {
  spec: FrozenSpec;
  system: string;
  tools: readonly ToolDeclaration[];
  /** Exact wire-order JSON bytes of tool declarations frozen at session start. */
  toolsJson: string;
  headTokens: number;
}

export class FrozenSpecMismatchError extends Error {
  readonly agentId: string;
  readonly changedFields: readonly string[];

  constructor(agentId: string, changedFields: readonly string[]) {
    super(
      `${agentId}'s session was created with other settings (${changedFields.join(', ')}); they are fixed for the session.`,
    );
    this.name = 'FrozenSpecMismatchError';
    this.agentId = agentId;
    this.changedFields = changedFields;
  }
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/**
 * Deterministic canonical JSON (sorted object keys) for spec field comparisons.
 * Note: tool declarations themselves are frozen in exact wire order via JSON.stringify.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Freeze system prompt and tool declarations byte-for-byte at session creation.
 */
export function freezeSessionHead(input: FreezeInput): FrozenHead {
  const toolChoice: ToolChoiceMode = input.toolChoice ?? 'auto';
  const thinking = input.thinking ?? null;
  const toolsJson = JSON.stringify(input.tools);
  const systemHash = sha256Hex(input.system);
  const toolsHash = sha256Hex(toolsJson);
  const toolNames = input.tools.map((t) => t.name);
  const prefixHash = sha256Hex(
    `${input.model}\0${toolChoice}\0${thinking ?? ''}\0${systemHash}\0${toolsHash}`,
  );

  const spec: FrozenSpec = {
    sessionId: input.sessionId,
    model: input.model,
    systemHash,
    toolNames,
    toolsHash,
    toolChoice,
    thinking,
    prefixHash,
  };

  return {
    spec,
    system: input.system,
    tools: [...input.tools],
    toolsJson,
    headTokens: estimateTokens(input.system) + estimateTokens(toolsJson),
  };
}

/**
 * Return the list of frozen fields that differ between stored and wanted specs.
 */
export function changedFrozenFields(stored: FrozenSpec, wanted: FrozenSpec): string[] {
  const keys: Array<keyof FrozenSpec> = [
    'model',
    'systemHash',
    'toolNames',
    'toolsHash',
    'toolChoice',
    'thinking',
  ];
  return keys.filter((k) => canonicalJson(stored[k]) !== canonicalJson(wanted[k]));
}

/**
 * Verify a session's stored frozen spec against wanted settings; throws on any byte drift.
 */
export function verifyFrozenHead(agentId: string, stored: FrozenSpec, wanted: FrozenSpec): void {
  const diff = changedFrozenFields(stored, wanted);
  if (diff.length > 0) {
    throw new FrozenSpecMismatchError(agentId, diff);
  }
}

/**
 * Restore a frozen head from stored spec + exact snapshot blobs (no legacy key-sorting fallback).
 * Returns undefined if system or tool snapshot is missing or its SHA-256 does not match byte-for-byte.
 */
export function restoreFrozenHead(
  stored: FrozenSpec,
  systemText: string | undefined,
  toolsJson: string | undefined,
): FrozenHead | undefined {
  if (systemText === undefined || toolsJson === undefined) return undefined;
  if (sha256Hex(systemText) !== stored.systemHash) return undefined;
  if (sha256Hex(toolsJson) !== stored.toolsHash) return undefined;

  const parsed = safeParseJson(toolsJson);
  if (!Array.isArray(parsed)) return undefined;
  const tools = parsed as ToolDeclaration[];

  if (JSON.stringify(tools.map((t) => t.name)) !== JSON.stringify(stored.toolNames)) {
    return undefined;
  }

  return {
    spec: stored,
    system: systemText,
    tools,
    toolsJson,
    headTokens: estimateTokens(systemText) + estimateTokens(toolsJson),
  };
}

export interface PinFingerprint {
  id: string;
  hash: string;
  profile?: true;
}

export function isPinBaseline(value: unknown): value is PinFingerprint[] {
  return Array.isArray(value) && value.every(pin => typeof pin?.id === 'string' &&
    typeof pin.hash === 'string' && /^[0-9a-f]{64}$/.test(pin.hash) &&
    (pin.profile === undefined || pin.profile === true));
}

export interface PersistedFrozenHead {
  workDir?: string | null;
  /** Rendered scoped pins at freeze time. No extra copy of the note bodies. */
  pinnedNotes?: PinFingerprint[];
  pinnedNotesHash?: string;
  spec: FrozenSpec;
  system: string;
  toolsJson: string;
  compactAnchorId?: string | null;
}

export interface ViewMetaSnapshot {
  entryId: string;
  entryKind: string;
  kind?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface ResolveSessionHeadInput {
  actorId: string;
  fallbackSessionId: string;
  model: string;
  system: string;
  tools: readonly ToolDeclaration[];
  toolChoice?: ToolChoiceMode;
  thinking?: string | null;
  stored?: PersistedFrozenHead | null;
}

export interface ResolveSessionHeadResult {
  head: FrozenHead;
  /** True when restored & verified byte-exact from persisted session state. */
  restored: boolean;
  /** Populated when an existing persisted spec intentionally rotated (e.g. model/tools change). */
  rotatedFields?: readonly string[];
}

export function isValidFrozenSpec(value: unknown): value is FrozenSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sessionId === 'string' &&
    v.sessionId.length > 0 &&
    typeof v.model === 'string' &&
    typeof v.systemHash === 'string' &&
    Array.isArray(v.toolNames) &&
    v.toolNames.every((t) => typeof t === 'string') &&
    typeof v.toolsHash === 'string' &&
    (v.toolChoice === 'auto' || v.toolChoice === 'required' || v.toolChoice === 'none') &&
    (v.thinking === null || typeof v.thinking === 'string') &&
    typeof v.prefixHash === 'string'
  );
}

/**
 * Scan active view entries for the latest compact anchor and the latest persisted
 * frozen head bound to that anchor. Any compact event invalidates pre-compact heads.
 */
export function extractActiveFrozenHead(entries: readonly ViewMetaSnapshot[]): {
  compactAnchorId: string | null;
  stored: PersistedFrozenHead | null;
} {
  let latestCompactId: string | null = null;
  for (const entry of entries) {
    if (
      entry.entryKind === 'compact' ||
      entry.kind === 'compact' ||
      entry.meta?.compact === true
    ) {
      latestCompactId = entry.entryId;
    }
  }

  let stored: PersistedFrozenHead | null = null;
  for (const entry of entries) {
    const raw = entry.meta?.frozenHead;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const candidate = raw as Record<string, unknown>;
    if (
      !isValidFrozenSpec(candidate.spec) ||
      typeof candidate.system !== 'string' ||
      typeof candidate.toolsJson !== 'string'
    ) {
      continue;
    }
    const anchor =
      typeof candidate.compactAnchorId === 'string' ? candidate.compactAnchorId : null;
    if (anchor !== latestCompactId) continue;
    stored = {
      ...(typeof candidate.workDir === 'string' || candidate.workDir === null ? { workDir: candidate.workDir } : {}),
      ...(isPinBaseline(candidate.pinnedNotes) ? { pinnedNotes: candidate.pinnedNotes } : {}),
      ...(typeof candidate.pinnedNotesHash === 'string' ? { pinnedNotesHash: candidate.pinnedNotesHash } : {}),
      spec: candidate.spec,
      system: candidate.system,
      toolsJson: candidate.toolsJson,
      compactAnchorId: anchor,
    };
  }

  return { compactAnchorId: latestCompactId, stored };
}

export function toPersistedFrozenHead(
  head: FrozenHead,
  compactAnchorId: string | null,
  workDir?: string | null,
  pinnedNotesHash?: string,
  pinnedNotes?: PinFingerprint[],
): PersistedFrozenHead {
  return {
    ...(workDir !== undefined ? { workDir } : {}),
    ...(pinnedNotes ? { pinnedNotes } : {}),
    ...(pinnedNotesHash !== undefined ? { pinnedNotesHash } : {}),
    spec: head.spec,
    system: head.system,
    toolsJson: head.toolsJson,
    compactAnchorId,
  };
}

/**
 * Restore and verify a persisted session head if one exists for the current session;
 * otherwise freeze a new head (first turn, post-compact, or intentional spec rotation).
 */
export function resolveOrFreezeSessionHead(
  input: ResolveSessionHeadInput,
): ResolveSessionHeadResult {
  if (input.stored && isValidFrozenSpec(input.stored.spec)) {
    const restoredHead = restoreFrozenHead(
      input.stored.spec,
      input.stored.system,
      input.stored.toolsJson,
    );
    if (restoredHead) {
      const wanted = freezeSessionHead({
        sessionId: restoredHead.spec.sessionId,
        model: input.model,
        system: input.system,
        tools: input.tools,
        toolChoice: input.toolChoice,
        thinking: input.thinking,
      });
      try {
        verifyFrozenHead(input.actorId, restoredHead.spec, wanted.spec);
        return { head: restoredHead, restored: true };
      } catch (err) {
        if (err instanceof FrozenSpecMismatchError) {
          const rotated = freezeSessionHead({
            sessionId: input.fallbackSessionId,
            model: input.model,
            system: input.system,
            tools: input.tools,
            toolChoice: input.toolChoice,
            thinking: input.thinking,
          });
          return { head: rotated, restored: false, rotatedFields: err.changedFields };
        }
        throw err;
      }
    }
  }

  const fresh = freezeSessionHead({
    sessionId: input.fallbackSessionId,
    model: input.model,
    system: input.system,
    tools: input.tools,
    toolChoice: input.toolChoice,
    thinking: input.thinking,
  });
  return { head: fresh, restored: false };
}
