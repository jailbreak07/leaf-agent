/**
 * Deliverable target sanitization and deterministic code-file path normalization
 * for search graph edges and temporal indexing.
 */

import { isSensitiveFilePath } from '../security-policy.ts';

const DELIVERABLE_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const DELIVERABLE_HOST_PREFIX_RE = /^[A-Za-z0-9._-]{2,}:(~[\\/]|\/)/;
const DELIVERABLE_VIRTUAL_FS_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;
const DELIVERABLE_CONTROL_CHAR_RE = /[\0-\x1f\x7f]/;
const DELIVERABLE_SHELL_FLAG_RE = /^-[A-Za-z](?:\s|$)/;
const DELIVERABLE_SHELL_BINARY_OP_RE =
  /\s(?:&&|\|\||==|!=|=~|-eq|-ne|-lt|-le|-gt|-ge|-ef|-nt|-ot|-a|-o)\s/;
const DELIVERABLE_SHELL_META_CHAR_RE = /[;|<>`*]/;
const DELIVERABLE_SHELL_VAR_RE = /\$(?:\{|\(|[A-Za-z_])/;
const DELIVERABLE_SPACED_SLASH_RE = /\s\/\s/;
const DELIVERABLE_HTTP_URL_RE = /^https?:\/\//i;
const DELIVERABLE_QUOTED_SINGLE_TOKEN_RE = /(?:^|\s)'[^']*'(?=\s|$)/;
const DELIVERABLE_SHELL_SINGLE_QUOTE_VAR_RE = /'\$|\$'/;

function hasShellQuoting(s: string): boolean {
  if (s.includes('"')) return true;
  if (!s.includes("'")) return false;
  if (s.startsWith("'") || s.endsWith("'")) return true;
  if (DELIVERABLE_QUOTED_SINGLE_TOKEN_RE.test(s)) return true;
  if (DELIVERABLE_SHELL_SINGLE_QUOTE_VAR_RE.test(s)) return true;
  return false;
}

const DELIVERABLE_PLACEHOLDER_STEMS: ReadonlySet<string> = new Set([
  'bar',
  'baz',
  'demo',
  'doc',
  'docs',
  'draft',
  'example',
  'file',
  'filename',
  'filepath',
  'foo',
  'input',
  'my-file',
  'note',
  'notes',
  'output',
  'path',
  'placeholder',
  'report',
  'sample',
  'target',
  'temp',
  'test',
  'tmp',
  'xxx',
  'your-file',
]);

export interface SanitizeDeliverableTargetOptions {
  /** When true, requires an absolute (`/…`), tilde (`~/…`), or host-prefixed (`host:/…`, `host:~/…`) path. */
  readonly requireAbsoluteOrTilde?: boolean;
  /** Whether the match used the `![[...]]` embed prefix (vs bare `[[...]]`). */
  readonly isEmbed?: boolean;
  /** Raw untrimmed inner text inside `[[...]]` (used to reject bash `[[ expr ]]` spacing). */
  readonly rawInner?: string;
}

/**
 * Validates that a deliverable target extracted from `![[...]]` / `[[...]]` (or persisted in
 * `deliverables.file_path`) is a genuine deliverable path (absolute, tilde, host-prefixed,
 * real relative path, real directory, git-range filename, or filename with apostrophe) and NOT
 * a bash `[[ ... ]]` test expression, shell snippet, ellipsis placeholder (`...`), glob wildcard
 * (`*`/`?`), path traversal (`..` segment), sensitive path, or dummy filename (`a.md`, `path.md`).
 */
export function isSanitizedDeliverableTarget(
  target: string,
  opts: SanitizeDeliverableTargetOptions = {},
): boolean {
  if (!target) return false;
  if (
    opts.isEmbed === false &&
    typeof opts.rawInner === 'string' &&
    /^\s/.test(opts.rawInner) &&
    /\s$/.test(opts.rawInner)
  ) {
    return false;
  }
  const trimmed = target.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (DELIVERABLE_CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('[[') || trimmed.includes(']]')) return false;
  if (trimmed.startsWith('!')) return false;
  if (DELIVERABLE_SHELL_FLAG_RE.test(trimmed)) return false;
  if (DELIVERABLE_SHELL_BINARY_OP_RE.test(trimmed)) return false;
  if (DELIVERABLE_SHELL_META_CHAR_RE.test(trimmed)) return false;
  if (hasShellQuoting(trimmed)) return false;
  if (!DELIVERABLE_HTTP_URL_RE.test(trimmed) && trimmed.includes('?')) return false;
  if (DELIVERABLE_SHELL_VAR_RE.test(trimmed)) return false;
  if (DELIVERABLE_SPACED_SLASH_RE.test(trimmed)) return false;
  if (trimmed.includes('...') || trimmed.includes('…')) return false;

  const hostMatch = !DELIVERABLE_WINDOWS_DRIVE_RE.test(trimmed)
    ? DELIVERABLE_HOST_PREFIX_RE.exec(trimmed)
    : null;
  const stripped = hostMatch
    ? trimmed.slice(hostMatch[0].length - hostMatch[1]!.length)
    : trimmed;
  if (
    !stripped ||
    stripped === '/' ||
    stripped === '\\' ||
    stripped === '~' ||
    stripped === '~/' ||
    stripped === '~\\'
  ) {
    return false;
  }

  const normalizedSlashes = stripped.replaceAll('\\', '/');
  const withoutTrailingSlash = normalizedSlashes.replace(/\/+$/, '');
  if (!withoutTrailingSlash || withoutTrailingSlash === '~' || /^[A-Za-z]:$/.test(withoutTrailingSlash)) {
    return false;
  }

  // Reject path traversal (`..`) segments across both `/` and `\` while allowing `..` inside a real filename (e.g. git range `a..b.md`)
  const segments = withoutTrailingSlash.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  const lastSeg = segments[segments.length - 1] ?? '';
  if (!lastSeg || lastSeg === '.' || lastSeg === '..') return false;

  if (DELIVERABLE_VIRTUAL_FS_RE.test(normalizedSlashes) || isSensitiveFilePath(stripped, { resolveSymlinks: false }).blocked) {
    return false;
  }

  const isWinDrive = DELIVERABLE_WINDOWS_DRIVE_RE.test(stripped);
  if (opts.requireAbsoluteOrTilde) {
    if (!normalizedSlashes.startsWith('/') && !normalizedSlashes.startsWith('~/') && !isWinDrive) {
      return false;
    }
    return true;
  }

  if (!normalizedSlashes.includes('/')) {
    if (!/\.[a-z0-9]{1,8}$/i.test(normalizedSlashes)) return false;
    const dotIdx = normalizedSlashes.lastIndexOf('.');
    const stem = dotIdx > 0 ? normalizedSlashes.slice(0, dotIdx) : '';
    if (stem.length < 2 || stem.endsWith('.') || DELIVERABLE_PLACEHOLDER_STEMS.has(stem.toLowerCase())) {
      return false;
    }
  }

  return true;
}

/**
 * Validator for deliverable entity nodes stored in `search_edges` / `search_temporal`:
 * rejects bash/shell syntax, globs, ellipses, `..` traversal segments, sensitive paths, and
 * bare dummy placeholders while preserving real relative deliverables, directories, git-range
 * filenames, and apostrophe filenames.
 */
export function isValidDeliverableGraphPath(rawPath: string): boolean {
  return isSanitizedDeliverableTarget(rawPath);
}

/**
 * Normalizes a code file path reference for deterministic edge matching:
 * strips leading `./`, collapses redundant slashes, and trims anchored line numbers.
 */
export function normalizeGraphCodeFilePath(rawPath: string): string | null {
  if (!rawPath) return null;
  let cleaned = rawPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/{2,}/g, '/');

  // Strip workspace/worktree prefixes down to repo-relative `packages/`, `apps/`, `scripts/`, `test/` when present
  const anchorMatch = /(?:^|\/)((?:packages|apps|scripts|test|contracts|bin|skills)\/.+)$/.exec(cleaned);
  if (anchorMatch) {
    cleaned = anchorMatch[1]!;
  }

  if (!cleaned || cleaned.length > 240 || cleaned.includes('..') || cleaned.startsWith('/')) {
    // Keep only safe basename if absolute path outside known repo anchors
    if (cleaned.startsWith('/')) {
      const base = cleaned.slice(cleaned.lastIndexOf('/') + 1);
      if (base && base.length <= 120 && /\.[a-z0-9]+$/i.test(base)) {
        return base;
      }
    }
    return null;
  }
  return cleaned;
}
