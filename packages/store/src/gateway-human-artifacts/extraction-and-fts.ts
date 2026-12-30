import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { buildLexicalFtsQueryPlan } from '../../../platform/src/index.ts';
import { hasTable } from '../db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  mapFormatToArtifactKind,
  type DeliverablePathNormOptions,
  type WireHumanArtifactItem,
} from '../deliverable-links.ts';
import { MARKDOWN_CODE_FENCES_RE, MARKDOWN_INLINE_CODE_RE } from '../deliverables-projection.ts';
import { extractFeedText } from '../record-helpers.ts';
import {
  isClosedStatus,
  type ArtifactFtsMatchSet,
  type ArtifactSourceCandidate,
  type HumanArtifactsBaseCorpus,
  type PreExtractedArtifactMention,
} from './types.ts';

const HOST_PREFIX_RE = /^([a-zA-Z0-9._-]+):([~/\\])/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const SAFE_PATH_NEEDLE_RE = /^[A-Za-z0-9._+-]{2,}$/;
const SAFE_Q_TOKEN_RE = /^[a-z0-9._-]{2,}$/;
const CANONICAL_PATH_PREFIXES_LOWER: readonly string[] = [
  'local:~/leafagent/',
  'local:~/tmp/',
];

// Keep the FTS result pool wider than the UI page. Results are ordered newest-first so
// large workspaces do not hide reports written after the former 500-row cutoff.
const ARTIFACTS_FTS_QUERY_LIMIT = 2_000;

// The Console renders bare deliverables as cards. Keep plain wiki links, Markdown
// links and examples out of the library. Feed matches through the same path and
// secret checks as explicit embeds, placing explicit aliases first.
export function artifactMarkdown(text: string): string {
  const hasCode = text.includes('`') || text.includes('~');
  const unfenced = hasCode ? text.replace(MARKDOWN_CODE_FENCES_RE, ' ') : text;
  const stripped = hasCode ? unfenced.replace(MARKDOWN_INLINE_CODE_RE, ' ') : unfenced;
  if (!text.includes('deliverables/')) return stripped;
  const proseBase = unfenced.replace(/\[\[[^\[\]\n]*\]\]|\[[^\[\]\n]*\]\([^()\n]*\)|<[^<>\s]+>/g, ' ');
  if (!proseBase.includes('deliverables/')) return stripped;
  const prose = hasCode
    ? proseBase.replace(MARKDOWN_INLINE_CODE_RE, (_, code: string) => (/\s/.test(code.trim()) ? ' ' : code))
    : proseBase;
  const refs: string[] = [];
  for (const token of prose.split(/[\s"'\x60<>()\[\]{}|,;\\，。！？；：、（）【】《》「」『』“”‘’]+/u)) {
    if (token.length > 1024 || !token.includes('deliverables/') || token.includes('..') || token.includes('://')) continue;
    const file = token
      .replace(/^(?:[*_]|~~)*[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]*/u, '')
      .replace(/[.,;:!?*_~]+$/, '');
    if (file.length > 512 || !/^(?:~?\/.*\/|~?\/)?deliverables\//.test(file)) continue;
    if (!/\/[^/]+\.(?:md|markdown|html?|png|jpe?g|webp|gif|svg)$/i.test(file)) continue;
    refs.push(`![[${file}]]`);
  }
  return refs.length > 0 ? [stripped, ...refs].join('\n') : stripped;
}

export function stripHostPrefixForSecretCheck(raw: string): string {
  if (URL_SCHEME_RE.test(raw) || WINDOWS_DRIVE_PATH_RE.test(raw)) return raw;
  const m = HOST_PREFIX_RE.exec(raw);
  return m ? raw.slice(m[0].length - m[2]!.length) : raw;
}

export function extractAliasLabel(ref: string, fallbackName: string): string {
  const pipeIdx = ref.indexOf('|');
  if (pipeIdx !== -1) {
    const alias = ref.slice(pipeIdx + 1).trim();
    if (alias) return alias;
  }
  return fallbackName;
}

export function extractReplyEmbedText(rawPayload: string | null | undefined): string {
  if (!rawPayload) return '';
  const trimmed = rawPayload.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('"')) {
    try {
      return extractFeedText(JSON.parse(trimmed));
    } catch {
      return rawPayload;
    }
  }
  return rawPayload;
}

export function extractSafePathNeedle(target: string | undefined, normOpts?: DeliverablePathNormOptions): string | null {
  if (!target) return null;
  const base = basenameCrossPlatform(target.split('#')[0] ?? target);
  if (!SAFE_PATH_NEEDLE_RE.test(base)) return null;
  if (normOpts?.aliases) {
    for (const toRaw of Object.values(normOpts.aliases)) {
      const toBase = basenameCrossPlatform(toRaw.replace(/\\/g, '/'));
      if (toBase === base || toBase.includes('.')) return null;
    }
  }
  return base;
}

export function queryDeliverablesFtsMatchesForArtifacts(
  db: DatabaseSync,
  rawQuery: string,
  normOpts?: DeliverablePathNormOptions,
): ArtifactFtsMatchSet | null {
  const trimmed = rawQuery.trim();
  if (!trimmed || !hasTable(db, 'deliverables_fts_v3')) return null;

  const plan = buildLexicalFtsQueryPlan(trimmed);
  const queries: string[] = [];
  if (plan.exactQuery) queries.push(plan.exactQuery);
  if (plan.broadenedQuery && plan.broadenedQuery !== plan.exactQuery) queries.push(plan.broadenedQuery);
  if (queries.length === 0) return null;

  const issuePaths = new Set<string>();
  const bodyCanonicalPaths = new Set<string>();
  const bodyRawPaths = new Set<string>();
  const matchedIssueIds = new Set<string>();

  let stmt: StatementSync;
  try {
    stmt = db.prepare(
      `SELECT d.source_id, d.file_path
       FROM deliverables_fts_v3
       JOIN deliverables d ON d.rowid = deliverables_fts_v3.rowid
       WHERE deliverables_fts_v3 MATCH ?
         AND d.source_kind = 'issue'
         AND d.removed_from_source = 0
       ORDER BY d.rowid DESC
       LIMIT ?`,
    );
  } catch {
    return null;
  }

  const runPass = (ftsExpr: string, bodyOnly: boolean): number => {
    try {
      const expr = bodyOnly ? `body : (${ftsExpr})` : ftsExpr;
      const rows = stmt.all(expr, ARTIFACTS_FTS_QUERY_LIMIT) as unknown as Array<{
        source_id: string;
        file_path: string;
      }>;
      for (const r of rows) {
        const cleanPath = (r.file_path ?? '').split('#')[0]?.trim() ?? '';
        if (!cleanPath) continue;
        const canonical = canonicalizeDeliverablePath(cleanPath, normOpts);
        if (bodyOnly) {
          bodyCanonicalPaths.add(canonical);
          bodyRawPaths.add(r.file_path);
        } else {
          issuePaths.add(`${r.source_id}\0${canonical}`);
          matchedIssueIds.add(r.source_id);
        }
      }
      return rows.length;
    } catch {
      return -1;
    }
  };

  let exactHits = 0;
  let anyFtsSucceeded = false;
  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i]!;
    const allCount = runPass(q, false);
    if (allCount >= 0) {
      anyFtsSucceeded = true;
      if (i === 0) exactHits = allCount;
      if (allCount > 0) runPass(q, true);
    }
  }
  if (exactHits === 0 && plan.zeroHitBroadenedQuery) {
    const zeroCount = runPass(plan.zeroHitBroadenedQuery, false);
    if (zeroCount >= 0) {
      anyFtsSucceeded = true;
      if (zeroCount > 0) runPass(plan.zeroHitBroadenedQuery, true);
    }
  }

  if (!anyFtsSucceeded) return null;
  return { issuePaths, bodyCanonicalPaths, bodyRawPaths, matchedIssueIds };
}

export function matchesArtifactQueryNeedle(
  item: Pick<WireHumanArtifactItem, 'label' | 'name' | 'path' | 'issueId' | 'issueTitle'>,
  dedupKey: string,
  needle: string,
  needleTokens: readonly string[],
  ftsMatches: ArtifactFtsMatchSet | null,
): boolean {
  if (!needle) return true;
  if (
    ftsMatches &&
    (ftsMatches.issuePaths.has(`${item.issueId}\0${dedupKey}`) ||
      ftsMatches.bodyCanonicalPaths.has(dedupKey))
  ) {
    return true;
  }
  const hay = `${item.label} ${item.name} ${item.path} ${item.issueId} ${item.issueTitle}`.toLowerCase();
  if (hay.includes(needle)) return true;
  if (needleTokens.length >= 2) {
    return needleTokens.every((tok) => hay.includes(tok));
  }
  return false;
}

export function extractSafeQSqlToken(needle: string, normOpts?: DeliverablePathNormOptions): string | null {
  if (!needle) return null;
  const prefixes = [...CANONICAL_PATH_PREFIXES_LOWER];
  if (normOpts?.canonicalHost) prefixes.push(`${normOpts.canonicalHost.toLowerCase()}:~/leafagent/`);
  if (normOpts?.aliases) {
    for (const toRaw of Object.values(normOpts.aliases)) prefixes.push(toRaw.replace(/\\/g, '/').toLowerCase());
  }
  let best: string | null = null;
  for (const token of needle.split(/\s+/)) {
    if (!SAFE_Q_TOKEN_RE.test(token) || prefixes.some((p) => p.includes(token))) continue;
    if (!best || token.length > best.length) best = token;
  }
  return best;
}

export function hasMetaArtifactMarker(rawMeta: string | null | undefined): boolean {
  return Boolean(rawMeta && rawMeta !== '{}' && (rawMeta.includes('![[') || rawMeta.includes('deliverables/') || rawMeta.includes('deliverables\\/')));
}

// A literal path (or its unchanged basename) is a necessary condition for
// an older open source to replace a closed slot. Skip unrelated bodies before
// Markdown parsing and path validation. If rewriting might synthesize the
// needle, fall back to the full parser.
export function candidatePathFilter(keys: Iterable<string>, normOpts?: DeliverablePathNormOptions) {
  const needles = new Set<string>();
  const hasAliases = normOpts?.aliases && Object.keys(normOpts.aliases).length > 0;
  for (const key of keys) {
    const start = key.lastIndexOf('deliverables/');
    const literal = !hasAliases && start >= 0 && !/\s/.test(key.slice(start))
      ? key.slice(start) : extractSafePathNeedle(key, normOpts);
    if (!literal) return () => true;
    needles.add(literal);
  }
  return (candidate: ArtifactSourceCandidate) => {
    const raw = candidate.sourceKind === 'deliverable' ? candidate.filePath : candidate.text;
    if (raw.includes('\x60')) return true;
    const text = raw.includes('\\') ? raw.replaceAll('\\', '/') : raw;
    for (const needle of needles) if (text.includes(needle)) return true;
    return false;
  };
}

export function buildPreExtractedMention(
  candidate: ArtifactSourceCandidate,
  rawPath: string,
  canonicalPath: string,
  dedupKey: string,
  name: string,
  label: string,
  format: string,
): PreExtractedArtifactMention | null {
  if (
    checkSecretRelativePath(rawPath) ||
    checkSecretRelativePath(stripHostPrefixForSecretCheck(rawPath)) ||
    checkSecretRelativePath(canonicalPath) ||
    checkSecretRelativePath(dedupKey)
  ) {
    return null;
  }
  const kind = mapFormatToArtifactKind(format, rawPath);
  const item: WireHumanArtifactItem = {
    id: `${candidate.id}:${canonicalPath}`,
    path: canonicalPath,
    rawPath,
    name,
    label,
    kind,
    format,
    issueId: candidate.id,
    issueTitle: candidate.title,
    issueStatus: candidate.status,
    updatedAt: candidate.at,
  };
  return {
    item,
    dedupKey,
    issuePathKey: `${item.issueId}\0${dedupKey}`,
    isClosed: isClosedStatus(candidate.status),
    formatLower: format.toLowerCase(),
    searchHayLower: `${item.label} ${item.name} ${item.path} ${item.issueId} ${item.issueTitle}`.toLowerCase(),
  };
}

export function finalizeBaseCorpusMentions(corpus: HumanArtifactsBaseCorpus): void {
  const candidates = corpus.candidates;
  const extracted = corpus.extractedByCandidateIdx;
  if (!candidates || !extracted) return;
  const offsets = new Int32Array(candidates.length + 1);
  const allMentions: PreExtractedArtifactMention[] = [];
  const openMentionIndices: number[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    offsets[i] = allMentions.length;
    const list = extracted[i];
    if (list && list.length > 0) {
      for (let j = 0; j < list.length; j += 1) {
        const m = list[j]!;
        if (!m.isClosed) openMentionIndices.push(allMentions.length);
        allMentions.push(m);
      }
    }
  }
  offsets[candidates.length] = allMentions.length;
  corpus.allMentions = allMentions;
  corpus.openMentionIndices = openMentionIndices;
  corpus.candidateMentionStartOffsets = offsets;
  corpus.candidates = null;
  corpus.openCandidateIndices = null;
  corpus.textCandidatesByIssue = null;
  corpus.aliasByIssuePath = null;
  corpus.aliasesParsedIssues = null;
  corpus.textEmbedsCache = null;
  corpus.retiredBodyKeys = null;
  corpus.extractedByCandidateIdx = null;
}

export function matchesPreExtractedMentionNeedle(
  m: PreExtractedArtifactMention,
  needle: string,
  needleTokens: readonly string[],
  ftsMatches: ArtifactFtsMatchSet | null,
): boolean {
  if (!needle) return true;
  if (
    ftsMatches &&
    (ftsMatches.issuePaths.has(m.issuePathKey) ||
      ftsMatches.bodyCanonicalPaths.has(m.dedupKey))
  ) {
    return true;
  }
  if (m.searchHayLower.includes(needle)) return true;
  if (needleTokens.length >= 2) {
    return needleTokens.every((tok) => m.searchHayLower.includes(tok));
  }
  return false;
}
