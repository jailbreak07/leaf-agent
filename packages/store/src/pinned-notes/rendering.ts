// Prompt rendering, user-profile partitioning/formatting, and note topic/token helpers
// for system-pinned notes. Pure view-layer logic with zero database dependencies.

import { estimateTokenHundredths, estimateTokens, slicePrefixToTokenBudget } from '../../../platform/src/token-estimate.ts';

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

function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  let sliced = slicePrefixToTokenBudget(text, maxTokens);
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
  const openTag = '<user-profile>\n';
  const closeTag = '\n</user-profile>';
  const fullBlock = `${openTag}${rendered}${closeTag}`;
  const rawBytes = Buffer.byteLength(fullBlock, 'utf8');
  if (estimateTokens(fullBlock) <= maxTokens) {
    return { block: fullBlock, body: rendered, truncated: false, rawBytes, keptBytes: rawBytes };
  }
  const maxHundredths = maxTokens * 100;
  const wrapperHundredths = estimateTokenHundredths(openTag) + estimateTokenHundredths(closeTag);
  const detailedMarker = entry.id
    ? `\n... (user-profile truncated to <= ${maxTokens} tokens; inspect via \`ctx show ${entry.id}\`)`
    : `\n... (user-profile truncated to <= ${maxTokens} tokens)`;
  const fallbackMarker = '\n... (truncated)';
  const detailedHundredths = estimateTokenHundredths(detailedMarker);
  const fallbackHundredths = estimateTokenHundredths(fallbackMarker);
  const marker =
    wrapperHundredths + detailedHundredths <= maxHundredths
      ? detailedMarker
      : wrapperHundredths + fallbackHundredths <= maxHundredths
        ? fallbackMarker
        : '';
  const markerHundredths =
    marker === detailedMarker ? detailedHundredths : marker === fallbackMarker ? fallbackHundredths : 0;
  const allowedBodyTokens = Math.max(0, Math.floor((maxHundredths - wrapperHundredths - markerHundredths) / 100));
  const clipped = truncateToTokenBudget(rendered, allowedBodyTokens);
  const body = clipped ? `${clipped}${marker}` : marker.trimStart();
  const block = `${openTag}${body}${closeTag}`;
  const keptBytes = Buffer.byteLength(block, 'utf8');
  return { block, body, truncated: true, rawBytes, keptBytes };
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
  return Math.max(1, estimateTokens(content));
}
