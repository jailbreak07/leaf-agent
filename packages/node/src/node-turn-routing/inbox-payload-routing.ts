// Pure inbox payload routing metadata parsing, trusted row filtering,
// remote payload batch selection, and embed/attachment prompt assembly.

import {
  createEmbedExpansionState,
  expandEmbeds,
  parseJsonObject,
  type DispatchRoutingInput,
  type TurnDispatchReadRepository,
} from '../../../store/src/index.ts';
import {
  ROUTING_MESSAGE_KINDS,
  TRUSTED_ROUTING_SENDER_IDS,
  inboxRequiredCapabilities,
  isTrustedOwnerSenderId,
  isTrustedRoutingInboxRow,
  type PolicyRoleName,
} from '../../../platform/src/index.ts';
import { isValidSha256Hex } from '../git-sync.ts';
import type { TurnEffort, TurnSandboxMode } from '../protocol.ts';
import {
  MAX_BLOB_REFS,
  extractTimeoutOptionsFromObject,
  extractValidPreferredNodeId,
  tightenSandboxMode,
  type RemoteMessageContext,
} from './contracts.ts';

export interface ParsedInboxRoutingRow {
  readonly source?: { refId?: string | null; senderId: string; kind: string; payload: Record<string, unknown> };
  readonly seq: number;
  readonly refId?: string;
  readonly isRemoteTurnKind: boolean;
  readonly isMessage: boolean;
  readonly interrupt?: boolean;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities: readonly string[];
  readonly blobRefs: readonly string[];
  readonly inputManifestSha256?: string;
  readonly sandboxMode?: TurnSandboxMode;
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly role?: PolicyRoleName;
  readonly timeoutMs?: number;
  readonly prompt?: string;
  readonly context?: RemoteMessageContext;
  readonly hasCasInput: boolean;
  readonly hasRemotePayload: boolean;
}

export function appendValidBlobRefs(raw: unknown, out: string[], seen: Set<string>, allowJsonText = false): void {
  let items: unknown[] | null = null;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (allowJsonText && typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch { /* ignore malformed JSON */ }
    } else if (isValidSha256Hex(trimmed)) {
      items = [trimmed];
    }
  }
  if (!items) return;
  for (const item of items) {
    if (out.length >= MAX_BLOB_REFS) break;
    if (!isValidSha256Hex(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
}

export function isAuthoritativeDelegateTimeoutRow(
  targetActorId: string,
  senderId: string | null | undefined,
  kind: string | null | undefined,
  senderActorKind: string | null | undefined,
): boolean {
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (normKind !== 'delegate' && normKind !== 'goal') return false;
  const normSender = typeof senderId === 'string' ? senderId.trim() : '';
  if (!normSender || normSender === targetActorId) return false;
  const lowerSender = normSender.toLowerCase();
  if (lowerSender.startsWith('del-') || lowerSender.startsWith('dream-')) return false;
  const normSenderActorKind = typeof senderActorKind === 'string' ? senderActorKind.trim().toLowerCase() : '';
  if (normSenderActorKind) {
    return normSenderActorKind === 'root';
  }
  return TRUSTED_ROUTING_SENDER_IDS.has(lowerSender) || isTrustedOwnerSenderId(senderId);
}

export function parseRoutingMetaFromInboxPayload(
  seq: number,
  kind: string | null | undefined,
  rawPayload: string,
  refId?: string | null,
): ParsedInboxRoutingRow {
  const normalizedKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  let preferredNodeId: string | undefined;
  let caps: string[] = [];
  let prompt: string | undefined;
  let context: RemoteMessageContext | undefined;
  const blobs: string[] = [];
  const blobsSeen = new Set<string>();
  let inputManifestSha256: string | undefined;
  let sandboxMode: TurnSandboxMode | undefined;
  let effort: TurnEffort | undefined;
  let subagents: boolean | undefined;
  let role: PolicyRoleName | undefined;
  let timeoutMs: number | undefined;

  if (rawPayload && rawPayload !== '{}') {
    try {
      const parsed = JSON.parse(rawPayload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        preferredNodeId = extractValidPreferredNodeId(obj);
        caps = inboxRequiredCapabilities(obj);
        context = {
          ...(typeof obj.systemPrompt === 'string' ? { systemPrompt: obj.systemPrompt } : {}),
          ...(Array.isArray(obj.images) ? { images: obj.images } : {}),
          ...(Array.isArray(obj.files) ? { files: obj.files } : {}),
          ...(Array.isArray(obj.attachments) && obj.attachments.length ? { attachments: obj.attachments } : {}),
        };
        for (const key of ['goal', 'text', 'body', 'message', 'prompt', 'task', 'instructions']) {
          const value = obj[key];
          if (typeof value === 'string' && value.trim()) { prompt = value; break; }
        }
        appendValidBlobRefs(obj.blobRefs, blobs, blobsSeen);
        appendValidBlobRefs(obj.blob_refs, blobs, blobsSeen);
        const rawManifest = obj.inputManifestSha256 ?? obj.input_manifest_sha256;
        if (isValidSha256Hex(rawManifest)) {
          inputManifestSha256 = rawManifest;
        }
        const rawSandbox = obj.sandboxMode ?? obj.sandbox_mode;
        if (rawSandbox === 'read_only' || rawSandbox === 'workspace_write' || rawSandbox === 'full_access') {
          sandboxMode = rawSandbox;
        }
        const timeoutOpts = extractTimeoutOptionsFromObject(obj);
        if (timeoutOpts.effort !== undefined) effort = timeoutOpts.effort;
        if (timeoutOpts.subagents !== undefined) subagents = timeoutOpts.subagents;
        if (timeoutOpts.role !== undefined) role = timeoutOpts.role;
        if (timeoutOpts.timeoutMs !== undefined) timeoutMs = timeoutOpts.timeoutMs;
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  const hasCasInput = inputManifestSha256 !== undefined || blobs.length > 0;
  const hasRemotePayload = hasCasInput || caps.length > 0 || preferredNodeId !== undefined;
  const cleanRefId = typeof refId === 'string' && refId.trim() ? refId.trim() : undefined;
  return {
    seq,
    ...(cleanRefId ? { refId: cleanRefId } : {}),
    isRemoteTurnKind: normalizedKind === 'remote_turn',
    isMessage: ROUTING_MESSAGE_KINDS.has(normalizedKind),
    ...(prompt ? { prompt } : {}),
    ...(context && Object.keys(context).length ? { context } : {}),
    ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
    requiredCapabilities: caps,
    blobRefs: blobs,
    ...(inputManifestSha256 !== undefined ? { inputManifestSha256 } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    hasCasInput,
    hasRemotePayload,
  };
}

export function parseTrustedRoutingInboxRows(payloadRows: readonly DispatchRoutingInput[]): ParsedInboxRoutingRow[] {
  const trustedRows: ParsedInboxRoutingRow[] = [];
  for (const pr of payloadRows) {
    if (!isTrustedRoutingInboxRow(pr.senderId, pr.kind, pr.senderActorKind)) continue;
    const seqNum = Number(pr.seq);
    if (!Number.isFinite(seqNum) || seqNum <= 0) continue;
    trustedRows.push({
      ...parseRoutingMetaFromInboxPayload(Math.trunc(seqNum), pr.kind, pr.payload, pr.refId),
      ...(pr.payload.includes('![[') ? {
        source: { refId: pr.refId, senderId: pr.senderId ?? '', kind: pr.kind ?? '', payload: parseJsonObject(pr.payload) },
      } : {}),
      interrupt: pr.urgency === 'interrupt',
    });
  }
  // SQL reserves room for interrupts in a bounded batch. Deliver in inbox order.
  return trustedRows.sort((a, b) => a.seq - b.seq);
}

// Plain messages can extend a routed prompt, but must never make a local actor
// remote. A claimed task stays at the head even if a later message adds routing.
export function selectRemotePayloadRows(
  trustedRows: readonly ParsedInboxRoutingRow[],
  opts: { retry?: boolean; allowPlainHead?: boolean; issueId?: string; nodeId?: string },
): ParsedInboxRoutingRow[] {
  const start = trustedRows.findIndex(row => row.hasRemotePayload || (opts.allowPlainHead && row.prompt));
  if (start < 0) return [];
  const primary = trustedRows[start]!;
  const selected = [primary];
  const issueId = primary.refId ?? opts.issueId;
  const nodeId = primary.preferredNodeId ?? opts.nodeId;
  let blobs = new Set(primary.blobRefs);
  let crossedIssue = false;
  let crossedTask = false;
  for (const row of trustedRows.slice(start + 1)) {
    // Leave independent tasks and their follow-ups queued. A later interrupt
    // can still address the active task, explicitly or without a refId.
    if (primary.isRemoteTurnKind) break;
    if (row.refId && row.refId !== issueId) {
      crossedIssue = true;
      continue;
    }
    if (!row.interrupt && (crossedTask || (crossedIssue && !row.refId))) continue;
    if (!row.isMessage || row.inputManifestSha256 ||
        (row.preferredNodeId && row.preferredNodeId !== nodeId) ||
        (row.requiredCapabilities.length && !row.blobRefs.length && !row.interrupt)) {
      crossedTask = true;
      continue;
    }
    if (!row.prompt && !row.blobRefs.length) continue;
    // An explicit manifest is immutable. Only reference-only supplements
    // can accompany it. A text-bearing supplement needs its own manifest.
    if (primary.inputManifestSha256 && (row.prompt || row.context)) break;
    if (row.blobRefs.length) {
      const combined = new Set([...blobs, ...row.blobRefs]);
      if (combined.size > MAX_BLOB_REFS) {
        crossedTask = true;
        continue;
      }
      blobs = combined;
    }
    selected.push(row);
  }
  // An immutable input or full attachment list can exclude a correction.
  // Dispatch that correction alone on the original node. The boundary holds
  // the interrupted task without acknowledging or rewriting its inputs.
  const correction = opts.retry && trustedRows.find(row =>
    row.seq > primary.seq && row.interrupt && row.isMessage && row.prompt && !selected.includes(row) &&
    (!row.refId || row.refId === issueId) && (!row.preferredNodeId || row.preferredNodeId === nodeId));
  if (correction) return [{
    ...correction,
    refId: correction.refId ?? issueId,
    preferredNodeId: correction.preferredNodeId ?? nodeId,
    requiredCapabilities: [...new Set([...primary.requiredCapabilities, ...correction.requiredCapabilities])],
    sandboxMode: tightenSandboxMode(primary.sandboxMode, correction.sandboxMode),
  }];
  return selected;
}

export function remoteBatchContent(
  rows: readonly ParsedInboxRoutingRow[], reads: TurnDispatchReadRepository, viewerActorId: string, tracesDir?: string,
) {
  const state = createEmbedExpansionState();
  const prompt = rows.flatMap(row => {
    let text = row.prompt;
    if (!text) return [];
    if (text.includes('![[')) {
      const resolver = reads.createEmbedResolver({ viewerActorId, source: row.source, tracesDir });
      text = expandEmbeds(text, resolver, { state }).text;
    }
    // Legacy IM file labels embed a host path. The remote executor appends
    // its own materialized paths, so retain only the original file label.
    for (const entry of row.context?.attachments ?? []) {
      const item = entry as { kind?: unknown; name?: unknown; localPath?: unknown } | null;
      if (item?.kind !== 'file' || typeof item.name !== 'string' || typeof item.localPath !== 'string') continue;
      const label = '[file: ' + item.name + ']';
      text = text.replaceAll(label + ' (' + item.localPath + ')', () => label);
    }
    return [text];
  }).join('\n\n');
  const systemPrompt = rows.flatMap(row => row.context?.systemPrompt ? [row.context.systemPrompt] : []).join('\n\n');
  const images = rows.flatMap(row => row.context?.images ?? []);
  const files = rows.flatMap(row => row.context?.files ?? []);
  const attachments = rows.flatMap(row => row.context?.attachments ?? []);
  return {
    prompt,
    context: {
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(attachments.length ? { attachments } : {}),
    },
  };
}
