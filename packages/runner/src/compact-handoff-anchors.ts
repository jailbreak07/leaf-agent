// Keep the compact schema and factual anchor audit independent of the store and SQLite.
import { isOwnerInboxMessage } from '../../platform/src/owner-inbox.ts';

export interface CompactAnchorSource {
  id?: string;
  kind?: string;
  from?: string;
  text: string;
}

export interface ExtractedFactualAnchors {
  filePaths: string[];
  commitShas: string[];
  issueIds: string[];
  workerAndBranchIds: string[];
  ownerConstraints: string[];
  errorRootCauses: string[];
  verificationResults: string[];
}

export const COMPACT_HANDOFF_REQUIRED_SECTIONS = [
  'Goal & Owner Redlines',
  'Verified State & Anchors',
  'Active Workers, Branches & Waits',
  'Ruled-Out Errors & Blockers',
  'Verification Status',
  'Next Steps',
] as const;

export const COMPACT_HANDOFF_LLM_PROMPT = [
  'Context window compaction triggered. Produce a concise, high-signal structured handoff note so the next session continues seamlessly with ZERO factual amnesia and ZERO re-debugging.',
  'Live runtime inventory in `<world>`: Kernel automatically injects bound `<issue>`, `<open_owner_requests>`, Root `<active_issues>`, `<workers>`, `<waits>`, `<scheduled_messages>` (auto-deliver — do NOT re-schedule), and `<background_commands>` on fresh starts and state changes, without carrying task intent, worktree paths, or causal context. Carry active worker IDs (with true parent/owner), unmerged branch/worktree paths, task intent, and WHY waits/timers/jobs/requests exist; verify live status in `<world>` before acting, and NEVER duplicate static `<leaf-system-context>` or non-conflicting `<memory>`.',
  'Core fidelity rules: (1) Reconcile backward from cutoff — raw tool outputs beat prose (including your own last sent report); NEVER rewrite an unresolved failure, non-zero exit, blocked actor, overdue run, partial `k/n` count, or non-empty violation field in structured output as clean or complete; bind metrics/SHAs to exact entry IDs/timestamps, drop closed/answered items, keep peer/reviewer role-gated duties under `Waiting on`, and place owed factual corrections at `Actionable now #1`. (2) Retain all session-wide Owner mandates/corrections, strict `<ch:owner>` vs `[HYPOTHESIS]` attribution, verbatim paths/commands, active operational traps/positions from earlier notes, warnings/obligations printed in passing or failing tool outputs, and explicit `SUPERSEDED — DO NOT FOLLOW: <old claim> -> <new truth> (<source id>)` overrides. (3) Distill to <= 25%–30% (< 35%) of history: one canonical section per fact, collapsing closed archives into 1 summary line + cold trigger signpost.',
  'Use these exact 6 sections (terse thematic bullets; signal over prose; latest Owner input wins):',
  '## Goal & Owner Redlines',
  '- Active objective, acceptance/rejection bars, all session-wide Owner mandates/corrections (with source ID; tag model guesses `[HYPOTHESIS]`), scope redlines, and active `SUPERSEDED — DO NOT FOLLOW` overrides.',
  '## Verified State & Anchors',
  '- Confirmed cutoff facts bound to exact entry IDs/timestamps, verbatim `path/to/file.ts:line` anchors, commit SHAs, active issue/PR IDs, env facts, and 1-line archive summaries with trigger signposts (`ctx show <id>` + when to read + unique delta).',
  '## Active Workers, Branches & Waits',
  '- Active worker IDs (`del-...`) with true parent/owner, unmerged branch/worktree paths, task intent, and WHY `<waits>`, `<scheduled_messages>` (do NOT re-schedule), `<background_commands>`, or open requests exist (verify live in `<world>`; keep overdue runs & blocks verbatim; or `None`).',
  '## Ruled-Out Errors & Blockers',
  '- Failing commands, error signatures/root causes, Why-Not causal chains (`rejected option -> observed trap -> retry condition`), tool-surfaced operational rules, and unresolved failures/non-empty violation fields kept verbatim.',
  '## Verification Status',
  '- Checks already executed with exact pass/fail counts & baselines, open gate/telemetry failures, and a 1-line list of remaining closing gates.',
  '## Next Steps',
  '- 1. Actionable now: <owed factual correction if any sent report conflicted with raw tool truth; active violation fixes & overdue checks; then prioritized unblocked actions with verbatim paths/commands> | 2. Waiting on: <pending external reviews/worker replies/Owner decisions + expected receipt — verify live in `<world>` before acting>.',
  'Pre-output anti-omission check: verify zero dropped Owner corrections, `SUPERSEDED` overrides, verbatim `file:line` paths/commands, commit SHAs, worker/branch/timer IDs, owed corrections, Why-Not/tool-surfaced rules, unresolved failures, or test counts, and zero cross-section duplication or contradictions. Output ONLY the handoff markdown (no tool calls).',
].join('\n');

// Leaf-native top-level directories preserved with legacy extensionless matching (e.g. `packages/kernel/**` -> `packages/kernel`).
const LEAF_ROOT_DIRS = new Set(['packages', 'apps', 'scripts', 'skills', 'test', 'deploy', 'docs', 'bench', 'config', 'deliverables']);

// Common multi-language project root directories (allowed without extension when >= 3 segments or carrying `:line`).
const COMMON_PROJECT_ROOT_DIRS = new Set([
  ...LEAF_ROOT_DIRS,
  'src', 'lib', 'crates', 'cmd', 'internal', 'pkg', 'tests', 'spec', 'specs', 'app', 'api',
  'core', 'common', 'shared', 'services', 'modules', 'include', 'inc', 'tools', 'config', 'configs',
  'infra', 'migrations', 'proto', 'protos', 'examples', 'benches', 'fixtures', 'e2e',
  'server', 'client', 'frontend', 'backend', 'components', 'pages', 'routes', 'plugins', 'schemas',
  'deliverables', 'web', 'worker', 'workers', 'bin', 'bins', 'k8s', 'helm', 'terraform', 'docker',
  '.github', '.gitlab', '.circleci', '.vscode',
]);

// Known source/config/doc file extensions (lowercased, without leading dot).
const KNOWN_FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'pyx', 'pxd', 'ipynb',
  'rs', 'go', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'zig', 'nim', 'asm', 's',
  'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'cs', 'fs', 'vb',
  'rb', 'rake', 'php', 'swift', 'm', 'mm', 'dart', 'ex', 'exs', 'erl', 'hrl',
  'lua', 'pl', 'pm', 'r', 'jl', 'clj', 'cljs', 'hs', 'ml', 'mli', 'elm', 'sol',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'sql', 'prisma', 'graphql', 'gql', 'proto', 'avsc', 'thrift',
  'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'svg',
  'md', 'mdx', 'rst', 'txt', 'adoc',
  'tf', 'tfvars', 'hcl', 'nix', 'cmake', 'mk', 'dockerfile', 'lock', 'patch', 'diff',
]);

// Well-known extensionless build/project filenames.
const KNOWN_EXTENSIONLESS_FILENAMES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'justfile', 'rakefile',
  'gemfile', 'procfile', 'jenkinsfile', 'vagrantfile', 'brewfile', 'build', 'workspace', 'cmakelists',
]);

// Bare-domain first segments rejected to prevent URLs like `github.com/org/repo/src/index.ts`.
const DOMAIN_FIRST_SEGMENT_RE =
  /^(?:www\.|localhost(?::\d+)?$|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|io|dev|ai|co|edu|gov|app|xyz|me|info|biz|cn|uk|de|jp|fr|ca|au|in|ru|br|nl|se|ch|gg|tv|sh|cloud|site|online|tech|store|blog|news|page|link|local|internal|localhost)(?::\d+)?$)/i;
const VERSION_SEGMENT_RE = /^v?\d+(?:\.\d+)+$/i;
const PURE_NUMERIC_SEGMENT_RE = /^\d+$/;
const SLASH_WORD_EXCLUSION_RE =
  /^(?:test\/(?:prod|dev|staging|stage|qa|uat|live|bench)|docs\/(?:code|tests)|deploy\/(?:rollback|dev|prod|staging))$/i;

// Candidate relative POSIX file path with at least one `/` and optional `:line`, `:start-end`, or `:line:col`.
const FILE_PATH_RE =
  /(?:^|[\s(`'"[（【「『，。：；、])((?:\.\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+(?::\d+(?:(?:-\d+)|(?::\d+))?)?)/g;

function normalizeAndValidateFilePath(rawCandidate: string, nextChar?: string): string | null {
  const stripped = rawCandidate.replace(/[),.;:`'"]+$/, '');
  if (!stripped) return null;
  const lineMatch = stripped.match(/^(.+?)(:\d+(?:(?:-\d+)|(?::\d+))?)?$/);
  if (!lineMatch) return null;
  const rawPath = lineMatch[1]!;
  const lineSuffix = lineMatch[2] ?? '';
  const hasLine = lineSuffix.length > 0;
  if (!hasLine && nextChar === '?') return null;

  const normPath =
    rawPath.startsWith('./') && rawPath.slice(2).includes('/') ? rawPath.replace(/^(?:\.\/)+/, '') : rawPath;
  const segments = normPath.split('/');
  if (segments.length < 2) return null;
  if (segments.some((s) => s.length === 0)) return null;

  const lastSeg = segments[segments.length - 1]!;
  if (lastSeg === '.' || lastSeg === '..') return null;
  if (segments.every((s) => PURE_NUMERIC_SEGMENT_RE.test(s))) return null;

  const firstSeg = segments.find((s) => s !== '.' && s !== '..');
  if (!firstSeg) return null;
  if (DOMAIN_FIRST_SEGMENT_RE.test(firstSeg)) return null;
  if (VERSION_SEGMENT_RE.test(firstSeg) || PURE_NUMERIC_SEGMENT_RE.test(firstSeg)) return null;
  if (VERSION_SEGMENT_RE.test(lastSeg)) return null;
  if (!hasLine && SLASH_WORD_EXCLUSION_RE.test(normPath)) return null;

  const extMatch = lastSeg.match(/\.([A-Za-z0-9]+)$/);
  const ext = extMatch ? extMatch[1]!.toLowerCase() : '';
  const hasKnownExt = ext.length > 0 && KNOWN_FILE_EXTENSIONS.has(ext);
  const isKnownBuildFile = KNOWN_EXTENSIONLESS_FILENAMES.has(lastSeg.toLowerCase());
  if (hasKnownExt || isKnownBuildFile) {
    return `${normPath}${lineSuffix}`;
  }

  const firstLower = firstSeg.toLowerCase();
  if (LEAF_ROOT_DIRS.has(firstLower)) {
    if (!hasLine && PURE_NUMERIC_SEGMENT_RE.test(lastSeg)) return null;
    return `${normPath}${lineSuffix}`;
  }
  if (COMMON_PROJECT_ROOT_DIRS.has(firstLower)) {
    if (hasLine || (segments.length >= 3 && !PURE_NUMERIC_SEGMENT_RE.test(lastSeg))) {
      return `${normPath}${lineSuffix}`;
    }
  }
  return null;
}
const SHA_CONTEXT_RE =
  /\b(?:commit|sha|rev|merged?|base|head|cherry-pick|parent)\b[^a-f0-9\n]{0,18}\b([0-9a-f]{7,40})\b|\b([0-9a-f]{7,12})\s+(?:on\s+)?(?:main|leaf\/|feat\/|fix\/)/gi;
const ISSUE_ID_RE = /\b(I\d{3,5})\b/g;
const WORKER_OR_BRANCH_RE =
  /\b((?:del|worker|proj|agent|bg|cmd|wait)-[A-Za-z0-9_-]{1,40}|(?:leaf|feat|fix|chore|release|proposal|hotfix)\/[A-Za-z0-9._/-]{2,64})\b/g;
const OWNER_CONSTRAINT_RE =
  /\b(?:must not|do not (?:touch|ask|let|modify|delete|drop)|stop asking|never\b|redline|strict file boundar|forbidden|non-negotiable|keep\s+--?keep|hard constraint|always ask before)\b|(?:禁止|红线|严格边界|不要(?:修改|动|删|再)|严禁|绝不(?:允许)?|别(?:动|删|再)|不准|不允许|不能删|只保留|彻底砍掉|先停下请示|先给.*拍板)/i;
const OWNER_CONSTRAINT_ALLOWED_KINDS = new Set([
  '',
  'input',
  'user',
  'user_message',
  'issue_say',
  'issue.approved',
  'issue.rejected',
]);
const NON_OWNER_OPEN_TAG_RE = /^<(ch:(?:worker|parent|dream|external)|sys|fyi|world|compact-handoff)\b[^>]*>/i;
const NON_OWNER_CLOSE_TAG_RE = /^<\/(ch:(?:worker|parent|dream|external)|sys|fyi|world|compact-handoff)>/i;
const NON_OWNER_SELF_CLOSE_PREFIX_RE = /^<(?:recovery-notice)\b[^>]*\/?>$/i;

function isOwnerConstraintSource(src: CompactAnchorSource): boolean {
  const from = typeof src.from === 'string' ? src.from.trim() : '';
  if (!from) return false;
  const kind = typeof src.kind === 'string' ? src.kind.trim().toLowerCase() : '';
  if (!OWNER_CONSTRAINT_ALLOWED_KINDS.has(kind)) return false;
  if (!isOwnerInboxMessage({ senderId: from, kind: kind || undefined })) return false;
  const trimmed = src.text.trimStart();
  if (
    (NON_OWNER_OPEN_TAG_RE.test(trimmed) || NON_OWNER_SELF_CLOSE_PREFIX_RE.test(trimmed.split('\n', 1)[0]?.trim() ?? '')) &&
    !/<ch:owner\b/i.test(trimmed)
  ) {
    return false;
  }
  return true;
}

function computeNonOwnerLineMask(lines: readonly string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let activeTag: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (activeTag) {
      mask[i] = true;
      const closeMatch = trimmed.match(NON_OWNER_CLOSE_TAG_RE);
      if (closeMatch && closeMatch[1]!.toLowerCase() === activeTag) {
        activeTag = null;
      } else if (trimmed.toLowerCase().includes(`</${activeTag}>`)) {
        activeTag = null;
      }
      continue;
    }
    if (NON_OWNER_SELF_CLOSE_PREFIX_RE.test(trimmed)) {
      mask[i] = true;
      continue;
    }
    const openMatch = trimmed.match(NON_OWNER_OPEN_TAG_RE);
    if (openMatch) {
      const tag = openMatch[1]!.toLowerCase();
      mask[i] = true;
      const closedOnSameLine = trimmed.toLowerCase().includes(`</${tag}>`) || /\/>\s*$/.test(trimmed);
      if (!closedOnSameLine) {
        activeTag = tag;
      }
    }
  }
  return mask;
}
const ERROR_ROOT_CAUSE_RE =
  /\b(?:ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|AssertionError|TypeError|SyntaxError|ReferenceError|HTTP\s+[45]\d\d|ruled out|root cause|dead[- ]end|rejected approach|failed with|exit code [1-9]\d*)\b|(?:死路|已排除|根因|报错)/i;
const VERIFICATION_RESULT_RE = new RegExp(
  [
    // Leaf / Node / JS / TS commands
    String.raw`\bcheck:arch\b`,
    String.raw`\bbuild:dist\b`,
    String.raw`\bnode\s+--test\b`,
    String.raw`\b(?:vitest|jest|mocha|playwright|cypress)\b`,
    String.raw`\bnpm\s+(?:test|run\s+(?:test|check|build|lint|typecheck|verify)[\w:-]*)`,
    String.raw`\b(?:pnpm|yarn|bun)\s+(?:test|check|build|lint|typecheck|verify|run\s+(?:test|check|build|lint|typecheck|verify)[\w:-]*)`,
    String.raw`\bnpx\s+(?:vitest|jest|tsc|eslint|playwright|mocha)\b`,
    String.raw`\bdeno\s+(?:test|check|lint)\b`,
    String.raw`\btsc\s+--noEmit\b`,
    // Python commands
    String.raw`\bpytest\b`,
    String.raw`\bpython3?\s+-m\s+(?:pytest|unittest|mypy|ruff|flake8)\b`,
    String.raw`\b(?:uv|poetry|pipenv)\s+run\s+(?:pytest|unittest|mypy|ruff|tox|nox)\b`,
    String.raw`\b(?:mypy|ruff\s+check|flake8|tox|nox)\b`,
    // Rust commands
    String.raw`\bcargo\s+(?:test|check|build|clippy|nextest|bench)\b`,
    // Go commands
    String.raw`\bgo\s+(?:test|vet|build)\b`,
    String.raw`\bgolangci-lint\b`,
    // Make / C / C++ / Bazel / JVM / .NET / Ruby / PHP / Elixir / Swift / Dart
    String.raw`\b(?:make|gmake|just)\s+(?:test|check|build|lint|verify|all)\b`,
    String.raw`\b(?:ctest|phpunit|rspec)\b`,
    String.raw`\bcmake\s+--build\b`,
    String.raw`\bbazel\s+(?:test|build)\b`,
    String.raw`(?:\b|\.?\/)(?:mvnw?|gradlew?)\s+(?:test|verify|package|check|build)\b`,
    String.raw`\bdotnet\s+(?:test|build)\b`,
    String.raw`\brake\s+test\b`,
    String.raw`\bmix\s+(?:test|compile)\b`,
    String.raw`\bswift\s+(?:test|build)\b`,
    String.raw`\b(?:flutter|dart)\s+(?:test|analyze|build)\b`,
    // Cross-language test result summaries
    String.raw`\b\d+\/\d+\s+(?:pass|passed|green)\b`,
    String.raw`\bpass\s+\d+[\s,]+fail\s+\d+\b`,
    String.raw`\b\d+\s+(?:tests?\s+)?(?:passed|failed|green)(?:\b|[,;])`,
    String.raw`\btest\s+result:\s*(?:ok|FAILED)\.\s*\d+\s+passed\b`,
    String.raw`\bTests:\s+\d+\s+(?:passed|failed)\b`,
    String.raw`---\s+(?:PASS|FAIL):`,
  ].join('|'),
  'i',
);

function pushUniqueBounded(target: string[], seen: Set<string>, value: string, limit: number): void {
  const cleaned = value.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length < 3) return;
  const key = cleaned.toLowerCase();
  if (seen.has(key) || target.length >= limit) return;
  seen.add(key);
  target.push(cleaned);
}

function normalizeAnchorLine(line: string, maxChars = 180): string {
  const cleaned = line.trim().replace(/^[-*•\d.)\s]+/, '').replace(/\s+/g, ' ');
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * Deterministically extracts high-entropy factual anchors from conversation entries (newest-first
 * so the most recent Owner redlines, commit SHAs, file paths, worker IDs, error root causes, and
 * verification results win under bounded budgets).
 */
export function extractFactualAnchors(
  sources: readonly CompactAnchorSource[],
  opts: { maxPerCategory?: number } = {},
): ExtractedFactualAnchors {
  const maxPerCat = Math.max(2, opts.maxPerCategory ?? 12);
  const out: ExtractedFactualAnchors = {
    filePaths: [],
    commitShas: [],
    issueIds: [],
    workerAndBranchIds: [],
    ownerConstraints: [],
    errorRootCauses: [],
    verificationResults: [],
  };
  const seen = {
    filePaths: new Set<string>(),
    commitShas: new Set<string>(),
    issueIds: new Set<string>(),
    workerAndBranchIds: new Set<string>(),
    ownerConstraints: new Set<string>(),
    errorRootCauses: new Set<string>(),
    verificationResults: new Set<string>(),
  };

  for (let i = sources.length - 1; i >= 0; i -= 1) {
    const src = sources[i];
    if (!src?.text) continue;
    const text = src.text;

    for (const m of text.matchAll(FILE_PATH_RE)) {
      const raw = m[1];
      if (!raw) continue;
      const nextChar = m.index !== undefined ? text[m.index + m[0].length] : undefined;
      const p = normalizeAndValidateFilePath(raw, nextChar);
      if (p) pushUniqueBounded(out.filePaths, seen.filePaths, p, maxPerCat);
    }
    for (const m of text.matchAll(SHA_CONTEXT_RE)) {
      const sha = m[1] ?? m[2];
      if (sha && /[a-f]/i.test(sha) && /\d/.test(sha)) {
        pushUniqueBounded(out.commitShas, seen.commitShas, sha.toLowerCase(), maxPerCat);
      }
    }
    for (const m of text.matchAll(ISSUE_ID_RE)) {
      if (m[1]) pushUniqueBounded(out.issueIds, seen.issueIds, m[1], maxPerCat);
    }
    for (const m of text.matchAll(WORKER_OR_BRANCH_RE)) {
      const id = m[1]?.replace(/[),.;:`'"]+$/, '');
      if (id) pushUniqueBounded(out.workerAndBranchIds, seen.workerAndBranchIds, id, maxPerCat);
    }

    const allowOwnerConstraints = isOwnerConstraintSource(src);
    const lines = text.split('\n');
    const nonOwnerLineMask = allowOwnerConstraints ? computeNonOwnerLineMask(lines) : null;
    for (let li = lines.length - 1; li >= 0; li -= 1) {
      const rawLine = lines[li]?.trim() ?? '';
      if (!rawLine || rawLine.length < 8) continue;
      if (allowOwnerConstraints && !nonOwnerLineMask?.[li] && OWNER_CONSTRAINT_RE.test(rawLine)) {
        pushUniqueBounded(out.ownerConstraints, seen.ownerConstraints, normalizeAnchorLine(rawLine), Math.min(6, maxPerCat));
      }
      if (ERROR_ROOT_CAUSE_RE.test(rawLine)) {
        pushUniqueBounded(out.errorRootCauses, seen.errorRootCauses, normalizeAnchorLine(rawLine), Math.min(6, maxPerCat));
      }
      if (VERIFICATION_RESULT_RE.test(rawLine)) {
        pushUniqueBounded(out.verificationResults, seen.verificationResults, normalizeAnchorLine(rawLine), Math.min(6, maxPerCat));
      }
    }
  }
  return out;
}

function extractRecallTokens(norm: string): string[] {
  const asciiTokens = norm
    .split(/[^a-z0-9_./:-]+/)
    .filter((t) => t.length >= 4 && !/^(?:this|that|with|from|must|have|been|were|will|into|only|just|then|when)$/.test(t));
  const cjkRuns = norm.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const cjkBigrams: string[] = [];
  const seenCjk = new Set<string>();
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!seenCjk.has(bg)) {
        seenCjk.add(bg);
        cjkBigrams.push(bg);
      }
    }
  }
  return [...asciiTokens, ...cjkBigrams];
}

function isAnchorPreservedInText(category: keyof ExtractedFactualAnchors, anchor: string, haystackLower: string): boolean {
  const norm = anchor.toLowerCase();
  if (haystackLower.includes(norm)) return true;
  if (category === 'filePaths') {
    const withoutLine = norm.replace(/:\d+(?:[:-]\d+)?$/, '');
    if (withoutLine !== norm && haystackLower.includes(withoutLine)) return true;
  }
  if (category === 'commitShas' && norm.length >= 7) {
    return haystackLower.includes(norm.slice(0, 7));
  }
  if (category === 'ownerConstraints' || category === 'errorRootCauses' || category === 'verificationResults') {
    const tokens = extractRecallTokens(norm);
    if (tokens.length === 0) return false;
    const minHits = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.55));
    const hits = tokens.filter((t) => haystackLower.includes(t)).length;
    return hits >= minHits;
  }
  return false;
}

/**
 * Formats extracted anchors (or only those missing from an existing handoff) as a compact
 * deterministic `[compacted-anchors]` digest bounded to `maxChars` UTF-8 characters.
 */
export function formatFactualAnchorDigest(
  anchors: ExtractedFactualAnchors,
  opts: { existingText?: string; maxChars?: number; header?: string } = {},
): string {
  const maxChars = Math.max(256, opts.maxChars ?? 3_200);
  const existingLower = (opts.existingText ?? '').toLowerCase();
  const pickMissing = (cat: keyof ExtractedFactualAnchors, list: readonly string[]): string[] =>
    existingLower ? list.filter((item) => !isAnchorPreservedInText(cat, item, existingLower)) : [...list];

  const rows: string[] = [];
  const issues = pickMissing('issueIds', anchors.issueIds);
  const shas = pickMissing('commitShas', anchors.commitShas);
  const workers = pickMissing('workerAndBranchIds', anchors.workerAndBranchIds);
  const files = pickMissing('filePaths', anchors.filePaths);
  const constraints = pickMissing('ownerConstraints', anchors.ownerConstraints);
  const errors = pickMissing('errorRootCauses', anchors.errorRootCauses);
  const checks = pickMissing('verificationResults', anchors.verificationResults);

  if (issues.length > 0) rows.push(`- Issues: ${issues.join(', ')}`);
  if (shas.length > 0) rows.push(`- Commits/SHAs: ${shas.join(', ')}`);
  if (workers.length > 0) rows.push(`- Workers/Branches: ${workers.join(', ')}`);
  if (files.length > 0) rows.push(`- Paths: ${files.join(', ')}`);
  if (constraints.length > 0) rows.push(`- Owner Constraints: ${constraints.join(' | ')}`);
  if (errors.length > 0) rows.push(`- Ruled-Out Errors/Blockers: ${errors.join(' | ')}`);
  if (checks.length > 0) rows.push(`- Verification: ${checks.join(' | ')}`);

  if (rows.length === 0) return '';
  const header = opts.header ?? '[compacted-anchors] Auto-preserved exact facts from compacted entries:';
  const out = [header];
  let used = header.length;
  for (const row of rows) {
    if (used + row.length + 1 > maxChars) {
      const rem = maxChars - used - 2;
      if (rem >= 24) out.push(`${row.slice(0, rem)}…`);
      break;
    }
    out.push(row);
    used += row.length + 1;
  }
  return out.join('\n');
}
