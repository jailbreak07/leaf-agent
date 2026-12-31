// 32k embed budget truncation + toolN cold read / expired silent placeholder.

import { findFencedCodeLines, findInlineCodeSpans } from '../../platform/src/markdown-spans.ts';
import { escapeXmlAttr, neutralizeHandoffBody } from '../../platform/src/inbox-payload.ts';
import { estimateTokenHundredths, estimateTokens, slicePrefixToTokenBudget } from '../../platform/src/token-estimate.ts';
import { EXPIRED_TOOL_PLACEHOLDER } from './cas-ro.ts';

export { escapeXmlAttr };

/**
 * Total embed budget per expansion state: 32k estimated tokens.
 */
export const EMBED_MAX_TOKENS = 32_000;
/** Legacy byte-approximation export retained for barrel compatibility; embed budgeting uses EMBED_MAX_TOKENS. */
export const EMBED_MAX_BYTES = EMBED_MAX_TOKENS * 4;

const NEWLINE_TOKEN_HUNDREDTHS = estimateTokenHundredths('\n');

export interface EmbedTargetContent {
  id: string;
  kind: 'input' | 'user' | 'tool' | 'note' | 'message' | 'issue' | string;
  text: string;
  expired?: boolean;
  trusted?: boolean;
  /** Inbox text before attachment lines and condition warnings are added. */
  lineSource?: string | null;
  senderId?: string;
  createdAt?: number;
}

export interface EmbedResolver {
  resolve(id: string): EmbedTargetContent | undefined;
}

export interface EmbedReferenceStat {
  id: string;
  depth: number;
  status: 'expanded' | 'truncated' | 'budget' | 'duplicate' | 'expired' | 'unresolved' | 'invalid_range';
  originalChars: number;
  expandedChars: number;
  truncated: boolean;
}

export interface EmbedExpansionStats {
  references: EmbedReferenceStat[];
  expandedCount: number;
  truncatedCount: number;
  skippedBudgetCount: number;
  deduplicatedCount: number;
  expiredToolCount: number;
  totalExpandedBytes: number;
  totalExpandedTokens?: number;
}

export interface ExpandEmbedsResult {
  text: string;
  stats: EmbedExpansionStats;
}

export interface EmbedExpansionState {
  seen: Set<string>;
  /** A report can fold to a receipt after expansion. Do not promise that its body was delivered. */
  foldable?: Set<string>;
  /** Retained entries may be previews. Compare to the resolved source before deduplicating. */
  visible?: ReadonlyMap<string, string>;
  remainingTokens: number;
}

export function createEmbedExpansionState(
  opts: { maxTokens?: number; initialSeen?: Iterable<string>; visible?: ReadonlyMap<string, string> } = {},
): EmbedExpansionState {
  const rawMax = opts.maxTokens ?? EMBED_MAX_TOKENS;
  const remainingTokens = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : EMBED_MAX_TOKENS;
  return {
    seen: new Set(opts.initialSeen),
    visible: opts.visible,
    remainingTokens,
  };
}

function formatEmbedTimestamp(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return String(ms);
  return date.toISOString().slice(5, 16).replace('T', ' ') + 'Z';
}

const TOOL_ID_RE = /^tool\d+$/;
// Matches ![[id]] or ![[id#L1-L10]]
const WIKI_EMBED_RE = /!\[\[([A-Za-z0-9_.:-]+?)(?:#[Ll]?(\d+)(?:-[Ll]?(\d+))?)?\]\]/g;

// Preserve the original line endings and match inline spans only within prose.
function mapOutsideCode(text: string, transform: (part: string) => string): string {
  if (!text.includes('![[')) return text;
  if (!text.includes('`') && !text.includes('~~~')) return transform(text);
  const lines = text.split('\n');
  const fenced = findFencedCodeLines(lines);
  const output: string[] = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    const code = fenced[start];
    do { i++; } while (i < lines.length && fenced[i] === code);
    const block = lines.slice(start, i).join('\n');
    if (code) { output.push(block); continue; }
    let cursor = 0;
    let result = '';
    for (const [open, close] of findInlineCodeSpans(block)) {
      result += transform(block.slice(cursor, open)) + block.slice(open, close);
      cursor = close;
    }
    output.push(result + transform(block.slice(cursor)));
  }
  return output.join('\n');
}

/** Prefer whole lines, falling back to a UTF-8 prefix if the first line cannot fit. */
export function truncateHeadLines(
  text: string,
  maxBytes: number,
): { content: string; truncated: boolean; outputLines: number; totalLines: number; outputBytes: number } {
  const lines = text.split('\n');
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      outputLines: lines.length,
      totalLines: lines.length,
      outputBytes: totalBytes,
    };
  }

  const out: string[] = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    out.push(lines[i]);
    bytes += lineBytes;
  }

  if (!out.length && maxBytes > 0) {
    const first = Buffer.from(lines[0]!, 'utf8');
    let end = Math.floor(maxBytes);
    while (end > 0 && (first[end]! & 0xc0) === 0x80) end--;
    if (end) {
      out.push(first.toString('utf8', 0, end));
      bytes = end;
    }
  }
  return {
    content: out.join('\n'),
    truncated: true,
    outputLines: out.length,
    totalLines: lines.length,
    outputBytes: bytes,
  };
}

/** Prefer whole lines within a token budget, falling back to a codepoint-safe prefix if the first line cannot fit. */
export function truncateHeadTokens(
  text: string,
  maxTokens: number,
): {
  content: string;
  truncated: boolean;
  outputLines: number;
  totalLines: number;
  outputBytes: number;
  outputTokens: number;
} {
  const safeMaxTokens = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0;
  const lines = text.split('\n');
  const totalTokens = estimateTokens(text);
  if (totalTokens <= safeMaxTokens) {
    return {
      content: text,
      truncated: false,
      outputLines: lines.length,
      totalLines: lines.length,
      outputBytes: Buffer.byteLength(text, 'utf8'),
      outputTokens: totalTokens,
    };
  }

  const maxHundredths = safeMaxTokens * 100;
  const out: string[] = [];
  let hundredths = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineHundredths = estimateTokenHundredths(lines[i]!) + (i > 0 ? NEWLINE_TOKEN_HUNDREDTHS : 0);
    if (hundredths + lineHundredths > maxHundredths) break;
    out.push(lines[i]!);
    hundredths += lineHundredths;
  }

  if (!out.length && safeMaxTokens > 0) {
    const clipped = slicePrefixToTokenBudget(lines[0]!, safeMaxTokens);
    if (clipped) {
      out.push(clipped);
      hundredths = estimateTokenHundredths(clipped);
    }
  }
  const content = out.join('\n');
  return {
    content,
    truncated: true,
    outputLines: out.length,
    totalLines: lines.length,
    outputBytes: Buffer.byteLength(content, 'utf8'),
    outputTokens: content ? Math.max(1, Math.ceil(hundredths / 100)) : 0,
  };
}

/**
 * Expand `![[id]]` and `![[id#Lstart-Lend]]` embeds under a strict 32k-token budget:
 * - Enforces total budget across all embeds sharing a state (default 32,000 estimated tokens).
 * - Deduplicates already-expanded targets and breaks cycles with `(already in your context)`.
 * - Expired / GC'd / missing `toolN` silently renders EXPIRED_TOOL_PLACEHOLDER with zero error and zero warning.
 */
export function expandEmbeds(
  text: string,
  resolver: EmbedResolver,
  opts: { maxTokens?: number; maxDepth?: number; state?: EmbedExpansionState } = {},
): ExpandEmbedsResult {
  const rawMax = opts.maxTokens ?? EMBED_MAX_TOKENS;
  const maxTokens = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : EMBED_MAX_TOKENS;
  const maxDepth = opts.maxDepth ?? 4;

  const stats: EmbedExpansionStats = {
    references: [],
    expandedCount: 0,
    truncatedCount: 0,
    skippedBudgetCount: 0,
    deduplicatedCount: 0,
    expiredToolCount: 0,
    totalExpandedBytes: 0,
    totalExpandedTokens: 0,
  };

  let remainingTokens = opts.state ? opts.state.remainingTokens : maxTokens;
  const expandedKeys = opts.state ? opts.state.seen : new Set<string>();
  const activeStack = new Set<string>();

  const report = (id: string, depth: number, status: EmbedReferenceStat['status'], originalChars = 0, expandedChars = 0) => {
    const ref = { id, depth, status, originalChars, expandedChars, truncated: status === 'truncated' || status === 'budget' };
    stats.references.push(ref);
    return ref;
  };

  const expandOne = (
    target: EmbedTargetContent,
    key: string,
    lineRange: [number, number] | undefined,
    depth: number,
  ): string => {
    const visible = opts.state?.visible?.get(target.id);
    if (expandedKeys.has(target.id) || expandedKeys.has(key) || activeStack.has(key) ||
        (target.text && visible?.includes(target.text))) {
      report(key, depth, 'duplicate', target.text.length);
      stats.deduplicatedCount += 1;
      const foldable = opts.state?.foldable;
      if (foldable?.has(target.id) || foldable?.has(key)) return `[ctx show ${key}]`;
      return `[${key}: already in your context]`;
    }

    if (target.expired === true) {
      report(key, depth, 'expired');
      stats.expiredToolCount += 1;
      return EXPIRED_TOOL_PLACEHOLDER;
    }

    if (remainingTokens <= 0) {
      report(key, depth, 'budget', target.text.length);
      stats.skippedBudgetCount += 1;
      return `[${key}: omitted, 32k embed budget reached; read with ctx show ${key}]`;
    }

    const source = lineRange
      ? (target.lineSource ?? target.text).split('\n').slice(lineRange[0] - 1, lineRange[1]).join('\n')
      : target.text;
    const rawContent = neutralizeHandoffBody(source, target.trusted);
    const isModelWritten = target.kind === 'note' || target.kind === 'message';
    const perEmbedCap = isModelWritten ? remainingTokens : Math.min(remainingTokens, EMBED_MAX_TOKENS);

    const cut = truncateHeadTokens(rawContent, perEmbedCap);
    if (cut.truncated && cut.outputTokens === 0) {
      report(key, depth, 'budget', target.text.length);
      stats.skippedBudgetCount += 1;
      return `[${key}: omitted, 32k embed budget reached; read with ctx show ${key}]`;
    }

    // A long next line may leave room for a later, explicitly requested slice.
    remainingTokens = Math.max(0, remainingTokens - cut.outputTokens);
    stats.expandedCount += 1;
    stats.totalExpandedBytes += cut.outputBytes;
    stats.totalExpandedTokens = (stats.totalExpandedTokens ?? 0) + cut.outputTokens;
    if (cut.truncated) stats.truncatedCount += 1;
    if (!cut.truncated) expandedKeys.add(key);

    const ref = report(key, depth, cut.truncated ? 'truncated' : 'expanded', source.length);
    let rendered = cut.content;
    if (!cut.truncated && isModelWritten && depth < maxDepth && remainingTokens > 0) {
      activeStack.add(key);
      rendered = expandText(rendered, depth + 1);
      activeStack.delete(key);
    }

    ref.expandedChars = rendered.length;
    const kind = target.kind || 'unknown';
    const attrs = [
      `id="${escapeXmlAttr(key)}"`,
      `kind="${escapeXmlAttr(kind)}"`,
      ...(target.senderId ? [`from="${escapeXmlAttr(target.senderId)}"`] : []),
      ...(typeof target.createdAt === 'number' && Number.isFinite(target.createdAt)
        ? [`ts="${escapeXmlAttr(formatEmbedTimestamp(target.createdAt))}"`]
        : []),
    ];
    const openTag = `<embed ${attrs.join(' ')}>`;
    if (cut.truncated) {
      const startLine = lineRange ? lineRange[0] : 1;
      const nextLine = startLine + cut.outputLines;
      const endLine = startLine + cut.totalLines - 1;
      const readMore = cut.outputLines === 1 && cut.outputBytes < Buffer.byteLength(rawContent.split('\n', 1)[0]!)
        ? target.id : `${target.id}#L${nextLine}-L${endLine}`;
      return `${openTag}\n${rendered}\n[embed truncated at ${perEmbedCap} tokens; read more: ctx show ${readMore}]\n</embed>`;
    }
    return `${openTag}\n${rendered}\n</embed>`;
  };

  const expandText = (input: string, depth: number): string => {
    return mapOutsideCode(input, part => part.replace(
      WIKI_EMBED_RE,
      (full, id: string, lStart?: string, lEnd?: string) => {
        const lineRange: [number, number] | undefined =
          lStart !== undefined ? [Number(lStart), Number(lEnd ?? lStart)] : undefined;
        if (lineRange && (!lineRange.every(Number.isSafeInteger) || lineRange[0] < 1 || lineRange[1] < lineRange[0])) {
          report(full.slice(3, -2), depth, 'invalid_range');
          return full;
        }

        const target = resolver.resolve(id);
        if (!target) {
          // Silent expired placeholder for missing toolN — zero error, zero warning
          report(full.slice(3, -2), depth, TOOL_ID_RE.test(id) ? 'expired' : 'unresolved');
          if (TOOL_ID_RE.test(id)) {
            stats.expiredToolCount += 1;
            return EXPIRED_TOOL_PLACEHOLDER;
          }
          return full;
        }

        if (lineRange && target.lineSource === null) {
          report(full.slice(3, -2), depth, 'unresolved');
          return full;
        }
        if (lineRange && !target.expired && lineRange[0] > (target.lineSource ?? target.text).split('\n').length) {
          report(full.slice(3, -2), depth, 'invalid_range');
          return full;
        }
        const key = lineRange ? `${target.id}#L${lineRange[0]}-L${lineRange[1]}` : target.id;
        return expandOne(target, key, lineRange, depth);
      },
    ));
  };

  const expanded = expandText(text, 0);
  if (opts.state) opts.state.remainingTokens = remainingTokens;
  return { text: expanded, stats };
}
