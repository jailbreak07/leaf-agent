import type { EmbedExpansionStats } from './embed.ts';

interface Pin {
  id: string;
  scope: string;
  topic: string;
}

export interface TraceMemories {
  block: string | null;
  included: Array<Pin & { chars: number; sourceIds: string[]; content: string; original?: string }>;
  excluded: Array<Pin & { reason: 'scope_mismatch' | 'char_budget' | 'count_limit' | 'superseded' }>;
}

export interface TraceEmbed {
  id: string;
  kind: string;
  senderId?: string;
  original: string;
  expanded: string;
  /** Actual envelope after channel formatting and the separate inbox batch budget. */
  received?: string;
  stats: EmbedExpansionStats;
}

export interface TraceStep {
  kind: 'thinking' | 'tool';
  ts?: number;
  endTs?: number;
  text?: string;
  toolName?: string;
  callId?: string;
  input?: unknown;
  output?: unknown;
  status?: string;
  exitCode?: number;
}

/**
 * Native harness records captured at the same request boundary as a CLI
 * prompt.  They are intentionally kept as JSON-shaped data so each driver
 * can retain its own transcript envelope without coupling the store to a
 * particular harness package.
 */
export interface TraceHarnessSnapshot {
  sessionId: string | null;
  cutoff: number;
  complete: boolean;
  records: readonly unknown[];
}

export const contextSections = ['system', 'memory', 'handoff', 'world', 'embed', 'history'] as const;
export type ContextSection = typeof contextSections[number];
export type ContextSizes = Record<ContextSection, { chars: number; estimatedTokens: number }>;

export interface TraceRequest {
  mode: 'api' | 'cli';
  kind: 'main' | 'compact' | 'resume' | 'steer';
  model: string;
  at: number;
  systemPrompt: string | null;
  memories: TraceMemories;
  /** Prefix captured on the session anchor and reused by a CLI resume call.
   * These fields are deliberately separate from systemPrompt/memories so the
   * request sizes continue to describe bytes sent in this request. */
  inheritedSystemPrompt?: string | null;
  inheritedMemories?: TraceMemories;
  inheritedFrom?: { messageId: string; turnId: string; createdAt: number };
  inheritedSizes?: Pick<ContextSizes, 'system' | 'memory'>;
  compactHandoff: string | null;
  worldSnapshot: string | null;
  embeds: TraceEmbed[];
  historyAndTools: {
    messages: Array<{ role: string; content: string; toolName?: string; toolCallId?: string }>;
    tools?: readonly unknown[];
    options?: Record<string, unknown>;
    /** Normalized SDK request body when exposed. Never headers or provider config. */
    payload?: unknown;
  };
  /** Full native session records available at this request cutoff. */
  harness?: TraceHarnessSnapshot;
  steps: TraceStep[];
  response?: string;
  sizes: ContextSizes;
}

export interface TurnContextManifest {
  version: 1;
  requests: TraceRequest[];
}

/** Only emitted by the packer. Source strings starting with this prefix are themselves externalized. */
export const TRACE_TEXT_REF = '\u0000leaf-trace:';
export interface ContextBlob {
  sha256: string;
  bytes: number;
  compressedBytes: number;
}

export interface TraceSummary {
  mode: TraceRequest['mode'];
  model: string;
  requestCount: number;
  hasHandoff: boolean;
  issueIds: string[];
  actorName: string;
  parentId: string | null;
  requestKinds?: string[];
  headline?: string;
  triggerPreview?: string;
}

export const annotationSections = [...contextSections, 'thinking', 'tool', 'turn'] as const;
export const annotationSeverities = ['risk', 'warn', 'info'] as const;
export interface TraceAnnotationInput {
  actor_id: string;
  message_id: string;
  issue_id?: string | null;
  section: typeof annotationSections[number];
  severity: typeof annotationSeverities[number];
  tag: string;
  summary: string;
  evidence_refs: string[];
  created_by?: 'owner' | 'trace-xray';
}
export interface TraceAnnotation extends Required<TraceAnnotationInput> {
  id: string;
  created_at: number;
}
