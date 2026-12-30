import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  actorDeliverablePath,
  buildRelativeDeliverableCandidates,
  directDeliverableCandidate,
  isForbiddenUploadRootPath,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
  leafWorkspacePath,
  redactSecrets,
} from '../../../platform/src/index.ts';
import {
  DEFAULT_LOCAL_DELIVERABLE_HOST,
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  extractFileLinksFromText,
  extractFilesFromNoteMeta,
  hasParentTraversalSegment,
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isBinaryDownloadFilename,
  isDeliverableFilePathCandidate,
  stripDeliverableHostPrefix,
} from '../../../store/src/index.ts';
import { computeSessionCapBinding } from '../auth.ts';
import { checkForbiddenWorkspacePath } from '../config.ts';
import {
  DELIVERABLE_PAGE_ASSET_ALLOWED_EXTS,
  DELIVERABLE_PAGE_ASSET_BLOCKED_BASENAMES,
  DELIVERABLE_PAGE_ASSET_BLOCKED_SEGMENTS,
  MARKDOWN_EXTS,
  MAX_DELIVERABLE_PAGE_ASSET_DEPTH,
  type DeliverableCapOptions,
  type DeliverableCapScope,
  type SafePathResult,
  type WorkFileResolveOptions,
} from './types.ts';

export {
  DEFAULT_LOCAL_DELIVERABLE_HOST,
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  extractFileLinksFromText,
  extractFilesFromNoteMeta,
  hasParentTraversalSegment,
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isBinaryDownloadFilename,
  isDeliverableFilePathCandidate,
};

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'openai-key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'tvly-key', regex: /\btvly-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|github_pat|glpat)_[A-Za-z0-9_]{16,}\b/g },
  { name: 'slack-token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'aws-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
];

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_OR_DEVICE_RE = /^(?:\\\\[^\\/]+\\[^\\/]+|\\\\[?.]\\)/;

function extnameCrossPlatform(filePath: string): string {
  return path.posix.extname(basenameCrossPlatform(filePath)).toLowerCase();
}

export function maskSecretText(text: string): string {
  let out = text;
  for (const { name, regex } of SECRET_PATTERNS) {
    out = out.replace(regex, `[redacted ${name}]`);
  }
  return redactSecrets(out);
}

export const DEFAULT_DELIVERABLE_CAP_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_DELIVERABLE_CAP_BUCKET_MS = 2 * 60 * 1000;
const MAX_DELIVERABLE_CAP_TTL_MS = 2 * 60 * 60 * 1000;
const CAP_EXP_B36_RE = /^[0-9a-z]{1,13}$/;
const CAP_BINDING_HEX_RE = /^[0-9a-f]{24}$/;
const CAP_MAC_HEX_RE = /^[0-9a-f]{32}$/;
const CAP_SHARD_RE = /^[a-z0-9_-]{1,16}$/;

function resolveDeliverableCapScope(secret: string, opts?: DeliverableCapOptions): DeliverableCapScope {
  if (opts?.scope) return opts.scope;
  if (opts?.sessionTokenId) {
    return { kind: 'session', id: computeSessionCapBinding(secret, opts.sessionTokenId) };
  }
  return { kind: 'local' };
}

function encodeDeliverableCapScope(scope: DeliverableCapScope): string {
  if (scope.kind === 'session') {
    if (
      (scope.role === 'owner' || scope.role === 'editor') &&
      typeof scope.issuedAtMs === 'number' &&
      Number.isSafeInteger(scope.issuedAtMs) &&
      scope.issuedAtMs > 0
    ) {
      return `s.${scope.id}.${scope.role === 'owner' ? 'o' : 'e'}.${scope.issuedAtMs.toString(36)}`;
    }
    return `s.${scope.id}`;
  }
  if (scope.kind === 'cred') return `k.${scope.id}`;
  return 'l';
}

function signDeliverableCapPayload(
  secret: string,
  deliverablePath: string,
  version: number,
  expB36: string,
  scopeEncoded: string,
  shard?: string | null,
): string {
  const shardSuffix = shard ? `:${shard}` : '';
  return crypto
    .createHmac('sha256', secret)
    .update(`deliverable-cap:v2:${deliverablePath}:${version}:${expB36}:${scopeEncoded}${shardSuffix}`)
    .digest('hex')
    .slice(0, 32);
}

export function computeDeliverableCap(
  secret: string,
  deliverablePath: string,
  version: number,
  opts?: DeliverableCapOptions,
): string {
  const nowMs =
    typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.floor(opts.nowMs) : Date.now();
  const rawTtl =
    typeof opts?.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? Math.floor(opts.ttlMs)
      : DEFAULT_DELIVERABLE_CAP_TTL_MS;
  const ttlMs = Math.min(Math.max(1, rawTtl), MAX_DELIVERABLE_CAP_TTL_MS);
  const explicitClock = opts?.nowMs !== undefined || opts?.ttlMs !== undefined;
  const rawBucket =
    typeof opts?.bucketMs === 'number' && Number.isFinite(opts.bucketMs) && opts.bucketMs >= 0
      ? Math.floor(opts.bucketMs)
      : explicitClock
        ? 0
        : DEFAULT_DELIVERABLE_CAP_BUCKET_MS;
  const bucketMs = rawBucket > 0 && rawBucket < ttlMs ? rawBucket : 0;
  const baseMs = bucketMs > 0 ? Math.floor(nowMs / bucketMs) * bucketMs : nowMs;
  let expiresAtMs = baseMs + ttlMs;
  if (typeof opts?.maxExpiresAtMs === 'number' && Number.isFinite(opts.maxExpiresAtMs)) {
    expiresAtMs = Math.min(expiresAtMs, Math.floor(opts.maxExpiresAtMs));
  }
  const expB36 = Math.max(1, expiresAtMs).toString(36);
  const scope = resolveDeliverableCapScope(secret, opts);
  const scopeEncoded = encodeDeliverableCapScope(scope);
  const shard = opts?.shard;
  if (shard !== undefined && shard !== null && !CAP_SHARD_RE.test(shard)) {
    throw new Error('Invalid deliverable capability shard');
  }
  const mac = signDeliverableCapPayload(secret, deliverablePath, version, expB36, scopeEncoded, shard);
  return shard ? `v2.${expB36}.${scopeEncoded}.${mac}.${shard}` : `v2.${expB36}.${scopeEncoded}.${mac}`;
}

export interface ParsedDeliverableCap {
  expiresAtMs: number;
  scope: DeliverableCapScope;
}

export function parseAndVerifyDeliverableCap(
  secret: string,
  deliverablePath: string,
  version: number,
  providedCap: string,
  nowMs = Date.now(),
  shard?: string | null,
): ParsedDeliverableCap | null {
  if (!providedCap || !Number.isSafeInteger(version) || version < 1) return null;
  const parts = providedCap.split('.');
  if (parts[0] !== 'v2') return null;
  const expB36 = parts[1];
  if (!expB36 || !CAP_EXP_B36_RE.test(expB36)) return null;
  const expiresAtMs = Number.parseInt(expB36, 36);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) return null;

  if (shard !== undefined && shard !== null && !CAP_SHARD_RE.test(shard)) return null;
  let scope: DeliverableCapScope;
  let providedMac: string;
  let tokenShard: string | null = null;
  if (parts[2] === 'l' && (parts.length === 4 || parts.length === 5)) {
    scope = { kind: 'local' };
    providedMac = parts[3]!;
    if (parts.length === 5) tokenShard = parts[4]!;
  } else if (parts[2] === 's' && CAP_BINDING_HEX_RE.test(parts[3]!) && (parts.length === 5 || parts.length === 6)) {
    scope = { kind: 'session', id: parts[3]! };
    providedMac = parts[4]!;
    if (parts.length === 6) tokenShard = parts[5]!;
  } else if (
    parts[2] === 's' &&
    CAP_BINDING_HEX_RE.test(parts[3]!) &&
    (parts[4] === 'o' || parts[4] === 'e') &&
    CAP_EXP_B36_RE.test(parts[5]!) &&
    (parts.length === 7 || parts.length === 8)
  ) {
    const issuedAtMs = Number.parseInt(parts[5]!, 36);
    if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) return null;
    scope = {
      kind: 'session',
      id: parts[3]!,
      role: parts[4] === 'o' ? 'owner' : 'editor',
      issuedAtMs,
    };
    providedMac = parts[6]!;
    if (parts.length === 8) tokenShard = parts[7]!;
  } else if (parts[2] === 'k' && CAP_BINDING_HEX_RE.test(parts[3]!) && (parts.length === 5 || parts.length === 6)) {
    scope = { kind: 'cred', id: parts[3]! };
    providedMac = parts[4]!;
    if (parts.length === 6) tokenShard = parts[5]!;
  } else {
    return null;
  }
  if (tokenShard !== null && !CAP_SHARD_RE.test(tokenShard)) return null;
  if (shard === undefined || shard === null ? tokenShard !== null : tokenShard !== shard) return null;
  if (!CAP_MAC_HEX_RE.test(providedMac)) return null;

  const expectedMac = signDeliverableCapPayload(
    secret,
    deliverablePath,
    version,
    expB36,
    encodeDeliverableCapScope(scope),
    tokenShard,
  );
  const bufA = Buffer.from(providedMac, 'utf8');
  const bufB = Buffer.from(expectedMac, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  if (nowMs > expiresAtMs) return null;
  return { expiresAtMs, scope };
}

export function checkDeliverablePageAssetPath(
  relAsset: string,
  authenticatedDownload = false,
): { ok: true; cleanedRel: string } | { ok: false; status: number; code: string; error: string } {
  const normalized = relAsset.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0') || normalized.endsWith('/')) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Invalid asset path' };
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset path escapes deliverable folder' };
  }
  if (segments.length - 1 > MAX_DELIVERABLE_PAGE_ASSET_DEPTH) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset path exceeds allowed directory depth' };
  }
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (seg.startsWith('.') || DELIVERABLE_PAGE_ASSET_BLOCKED_SEGMENTS.has(lower)) {
      return { ok: false, status: 403, code: 'forbidden', error: 'Asset path accesses restricted directory or hidden file' };
    }
  }
  const baseName = segments[segments.length - 1]!.toLowerCase();
  if (DELIVERABLE_PAGE_ASSET_BLOCKED_BASENAMES.has(baseName)) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset file is not an allowed HTML page subresource' };
  }
  const ext = extnameCrossPlatform(baseName);
  const textDownload = authenticatedDownload && (ext === '.txt' || MARKDOWN_EXTS.has(ext));
  if (!textDownload && !isBinaryDownloadFilename(normalized) && (!ext || !DELIVERABLE_PAGE_ASSET_ALLOWED_EXTS.has(ext))) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset file extension is not an allowed HTML page subresource' };
  }
  return { ok: true, cleanedRel: normalized };
}

function isWindowsPath(p: string): boolean {
  return WINDOWS_DRIVE_PATH_RE.test(p) || WINDOWS_UNC_OR_DEVICE_RE.test(p);
}

export function isWithinRoot(realTarget: string, realRoot: string): boolean {
  if (!realTarget || !realRoot) return false;
  if (process.platform === 'win32' || isWindowsPath(realTarget) || isWindowsPath(realRoot)) {
    const normTarget = path.win32.normalize(realTarget).toLowerCase();
    const normRoot = path.win32.normalize(realRoot).toLowerCase();
    const cleanTarget = /^[a-z]:\\$/.test(normTarget) ? normTarget : normTarget.replace(/\\+$/, '');
    const cleanRoot = /^[a-z]:\\$/.test(normRoot) ? normRoot : normRoot.replace(/\\+$/, '');
    if (cleanTarget === cleanRoot) return true;
    const prefix = cleanRoot.endsWith('\\') ? cleanRoot : `${cleanRoot}\\`;
    return cleanTarget.startsWith(prefix);
  }
  const normTarget = path.posix.normalize(realTarget);
  const normRoot = path.posix.normalize(realRoot);
  const cleanTarget = normTarget.length > 1 ? normTarget.replace(/\/+$/, '') : normTarget;
  const cleanRoot = normRoot.length > 1 ? normRoot.replace(/\/+$/, '') : normRoot;
  if (cleanTarget === cleanRoot) return true;
  const prefix = cleanRoot.endsWith('/') ? cleanRoot : `${cleanRoot}/`;
  return cleanTarget.startsWith(prefix);
}

function realpathOrUndefined(p: string): { real?: string; denied?: boolean } {
  try {
    return { real: fs.realpathSync(p) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return { denied: true };
    return {};
  }
}

interface WorkFileCandidate {
  path: string;
  workspace?: string;
}

// Settings store the physical workspace root. Rebase only the configured HOME
// prefix so the subsequent lstat walk still sees every link inside the workspace.
export function rebaseWorkFileHome(
  candidate: string,
  matchedRoot: string,
  home: string,
  probe = realpathOrUndefined,
): string {
  if (isWithinRoot(candidate, matchedRoot) || !path.isAbsolute(home) || !isWithinRoot(candidate, home)) return candidate;
  const realHome = probe(home).real;
  if (!realHome || realHome === home || !isWithinRoot(matchedRoot, realHome)) return candidate;
  const rebased = path.join(realHome, path.relative(home, candidate));
  return isWithinRoot(rebased, matchedRoot) ? rebased : candidate;
}

/** Both preview and metadata reads must remap the same cross-host paths inside the allowed roots. */
export function addRemappedCandidates(slashPath: string, roots: readonly string[], add: (candidate: string) => void): void {
  if (!slashPath.startsWith('/') && !slashPath.startsWith('~/') && !WINDOWS_DRIVE_PATH_RE.test(slashPath)) return;
  const report = actorDeliverablePath(slashPath);
  const workspace = leafWorkspacePath(slashPath)?.slice('~/LeafAgent/'.length);
  if (!report && !workspace) return;
  for (const root of roots) {
    const name = path.basename(root);
    if (workspace && name === 'LeafAgent') add(path.join(root, workspace));
    if (report) {
      const actorDir = name === 'deliverables' ? path.dirname(root) : root;
      if (path.basename(actorDir) === report.actor) add(directDeliverableCandidate(root, report.relative));
      else if (name !== 'deliverables') add(path.join(root, report.actor, report.relative));
    }
    // Older workspace links may refer to files outside the issue report tree.
    if (workspace && name !== 'LeafAgent') add(path.join(root, workspace.slice(workspace.indexOf('/') + 1)));
  }
}

function buildCandidates(asked: string, opts: WorkFileResolveOptions): WorkFileCandidate[] {
  // Markdown fragments are removed at link extraction. Here '#' belongs to the filename.
  const stripped = stripDeliverableHostPrefix(asked.trim());
  if (!stripped) return [];

  const home = opts.home ?? os.homedir();
  const strippedSlash = stripped.replace(/\\/g, '/');
  const out: WorkFileCandidate[] = [];
  const add = (p: string) => {
    const resolved = isWindowsPath(p) ? path.win32.resolve(p) : path.resolve(p);
    if (!out.some(c => c.path === resolved)) out.push({ path: resolved });
  };

  // 1. Explicit configured aliases (e.g. LEAF_WORK_PATH_ALIASES)
  if (opts.aliases) {
    for (const [prefix, target] of Object.entries(opts.aliases)) {
      const normPrefix = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
      const matches =
        normPrefix &&
        (WINDOWS_DRIVE_PATH_RE.test(normPrefix)
          ? strippedSlash.toLowerCase() === normPrefix.toLowerCase() ||
            strippedSlash.toLowerCase().startsWith(`${normPrefix.toLowerCase()}/`)
          : strippedSlash === normPrefix || strippedSlash.startsWith(`${normPrefix}/`));
      if (matches) {
        const tail = strippedSlash.slice(normPrefix.length).replace(/^\/+/, '');
        add(isWindowsPath(target) ? path.win32.join(target, tail) : path.join(target, tail));
      }
    }
  }

  // 2. Direct absolute (POSIX or Windows drive), ~/..., ~\..., or Obsidian Vault-relative deliverables/... path
  if (stripped === '~' || stripped.startsWith('~/') || stripped.startsWith('~\\')) {
    const tail = stripped.slice(2);
    add(isWindowsPath(home) ? path.win32.join(home, tail) : path.join(home, tail));
  } else if (WINDOWS_DRIVE_PATH_RE.test(stripped) || path.isAbsolute(stripped)) {
    add(stripped);
  } else if (isRelativeDeliverablePath(stripped)) {
    // A nested workspace can also be a fallback under its parent. Keep both groups.
    for (const workspace of opts.roots) {
      for (const candidate of buildRelativeDeliverableCandidates(stripped, [workspace])) {
        out.push({ path: candidate, workspace });
      }
    }
  }

  addRemappedCandidates(strippedSlash, opts.roots, add);
  return out;
}

export function resolveSafeWorkFilePath(
  askedPath: string,
  opts: WorkFileResolveOptions,
): SafePathResult {
  const asked = askedPath.trim();
  if (!asked) return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path is required' };
  if (asked.includes('\0')) return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Invalid path' };
  if (URL_SCHEME_RE.test(asked)) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'URI schemes are not allowed' };
  }

  // The shared candidate builder excludes sensitive names before filesystem lookup.
  const relative = stripDeliverableHostPrefix(asked).replaceAll('\\', '/');
  if (relative.startsWith('deliverables/')) {
    const secret = checkSecretRelativePath(relative);
    if (secret) return { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secret}, not shown` };
  }

  const homeDir = opts.home ?? os.homedir();
  const realRoots: string[] = [];
  for (const rawRoot of opts.roots) {
    const trimmed = rawRoot.trim();
    if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') continue;
    let expandedRoot = trimmed;
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      const segs = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
      if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) continue;
      expandedRoot = path.join(homeDir, ...segs);
    }
    const absRoot = path.resolve(expandedRoot);
    if (checkForbiddenWorkspacePath(absRoot, { home: homeDir })) continue;
    const probed = realpathOrUndefined(absRoot);
    if (
      probed.real &&
      !checkForbiddenWorkspacePath(probed.real, { home: homeDir }) &&
      !realRoots.includes(probed.real)
    ) {
      realRoots.push(probed.real);
    }
  }
  if (realRoots.length === 0) {
    return { ok: false, status: 403, code: 'forbidden', error: 'No readable working tree roots configured' };
  }

  const candidates = buildCandidates(asked, opts);
  if (candidates.length === 0) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path must be ~/..., deliverables/..., or absolute' };
  }

  let sawDenied = false;
  let sawOutside = false;

  const checkCandidate = (candidate: string): SafePathResult | undefined => {
    const probed = realpathOrUndefined(candidate);
    if (probed.denied) { sawDenied = true; return; }
    if (!probed.real) return;

    const matchedRoot = realRoots.find((root) => isWithinRoot(probed.real!, root));
    if (!matchedRoot) { sawOutside = true; return; }

    if (isForbiddenUploadRootPath(probed.real)) {
      return { ok: false, status: 403, code: 'forbidden', error: `${asked} is in a forbidden system path` };
    }

    const sensitiveReal = isSensitiveFilePath(probed.real, { homeDir, workFileRoots: realRoots });
    if (sensitiveReal.blocked) {
      return { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${sensitiveReal.reason ?? 'a sensitive file'}, not shown` };
    }

    const secretReal = checkSecretRelativePath(path.relative(matchedRoot, probed.real));
    if (secretReal) return { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretReal}, not shown` };

    // Also check the candidate spelling relative to any root to catch symlinks named .env -> ok.md
    for (const root of opts.roots) {
      const absRoot = path.resolve(root);
      if (isWithinRoot(candidate, absRoot)) {
        const secretNamed = checkSecretRelativePath(path.relative(absRoot, candidate));
        if (secretNamed) return { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretNamed}, not shown` };
      }
    }

    const candidatePath = rebaseWorkFileHome(candidate, matchedRoot, homeDir);
    return { ok: true, realPath: probed.real, root: matchedRoot, name: basenameCrossPlatform(probed.real), candidatePath };
  };

  // The index records the reference, not the workspace of the last write.
  // Preserve direct/Master/project precedence within each root, then compare live
  // file times across roots. A stable path tie-break survives reordering and restart.
  let fallback: SafePathResult | undefined;
  let newest: { result: SafePathResult; mtimeNs: bigint; path: string } | undefined;
  const matched = new Set<string>();
  for (const { path: candidate, workspace } of candidates) {
    // Cross-host fallback is for missing paths, never for a rejected local file.
    if (!workspace && (sawDenied || sawOutside)) break;
    if (workspace && matched.has(workspace)) continue;
    const result = checkCandidate(candidate);
    if (!result) continue;
    if (!workspace || realRoots.length === 1) return newest?.result ?? fallback ?? result;
    fallback ??= result;
    if (!result.ok) continue;
    try {
      const stat = fs.lstatSync(candidate, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) continue;
      matched.add(workspace);
      if (!newest || stat.mtimeNs > newest.mtimeNs ||
          (stat.mtimeNs === newest.mtimeNs && candidate < newest.path)) {
        newest = { result, mtimeNs: stat.mtimeNs, path: candidate };
      }
    } catch { /* File moved or became inaccessible between realpath and stat. */ }
  }
  if (newest) return newest.result;
  if (fallback) return fallback;

  if (sawDenied) return { ok: false, status: 403, code: 'forbidden', error: `${asked} is not readable by the service (permission denied)` };
  if (sawOutside) return { ok: false, status: 403, code: 'forbidden', error: `${asked} is outside the working tree` };
  return { ok: false, status: 404, code: 'not_found', error: `no file ${asked}` };
}

export type SymlinkCheckResult =
  | { ok: true; leafStat: fs.BigIntStats }
  | { ok: false; reason: 'symlink' | 'denied' | 'missing' };

function canonicalizeDarwinSystemPrefix(targetPath: string): string {
  if (process.platform !== 'darwin') return targetPath;
  for (const prefix of ['/tmp', '/var']) {
    if (targetPath === prefix || targetPath.startsWith(`${prefix}/`)) {
      return `/private${targetPath}`;
    }
  }
  return targetPath;
}

function expandLeadingHomePrefix(rawRoot: string, homeDir: string): string | null {
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') return null;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const segs = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) return null;
    return path.resolve(path.join(homeDir, ...segs));
  }
  return path.resolve(trimmed);
}

/**
 * Verifies that `candidatePath` lies lexically within `matchedRoot` (or an explicit raw root /
 * alias resolving inside `matchedRoot`) and that neither any intermediate directory segment nor
 * the leaf itself is a symbolic link. Returns the leaf `BigIntStats` on success.
 */
export function verifyNoSymlinkPathUnderRoot(
  candidatePath: string,
  matchedRoot: string,
  opts: WorkFileResolveOptions,
  probes?: {
    lstat?: (p: string) => { stat?: fs.BigIntStats; denied?: boolean };
    realpath?: (p: string) => { real?: string; denied?: boolean };
  },
): SymlinkCheckResult {
  const probeLstat =
    probes?.lstat ??
    ((p: string): { stat?: fs.BigIntStats; denied?: boolean } => {
      try {
        return { stat: fs.lstatSync(p, { bigint: true }) };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === 'EACCES' || code === 'EPERM' ? { denied: true } : {};
      }
    });
  const probeRealpath = probes?.realpath ?? realpathOrUndefined;

  const resolvedCandidate = isWindowsPath(candidatePath)
    ? path.win32.resolve(candidatePath)
    : path.resolve(candidatePath);

  let walkBase: string | null = null;
  let walkTarget = resolvedCandidate;
  if (isWithinRoot(resolvedCandidate, matchedRoot)) {
    walkBase = matchedRoot;
  } else {
    const homeDir = opts.home ?? os.homedir();
    for (const rawRoot of opts.roots) {
      const absRoot = expandLeadingHomePrefix(rawRoot, homeDir);
      if (!absRoot || !isWithinRoot(resolvedCandidate, absRoot)) continue;
      const real = probeRealpath(absRoot).real;
      if (real && real === matchedRoot) {
        walkBase = absRoot;
        break;
      }
    }
    if (!walkBase && opts.aliases) {
      for (const target of Object.values(opts.aliases)) {
        const absAlias = path.resolve(target);
        if (!isWithinRoot(resolvedCandidate, absAlias)) continue;
        const real = probeRealpath(absAlias).real;
        if (real && isWithinRoot(real, matchedRoot)) {
          walkBase = absAlias;
          break;
        }
      }
    }
    if (!walkBase) {
      const darwinCanonical = canonicalizeDarwinSystemPrefix(resolvedCandidate);
      if (darwinCanonical !== resolvedCandidate && isWithinRoot(darwinCanonical, matchedRoot)) {
        walkBase = matchedRoot;
        walkTarget = darwinCanonical;
      } else {
        for (const ambientBase of [homeDir, os.tmpdir()]) {
          if (!ambientBase) continue;
          const absAmbient = path.resolve(ambientBase);
          if (!isWithinRoot(resolvedCandidate, absAmbient)) continue;
          const realAmbient = probeRealpath(absAmbient).real;
          if (!realAmbient || realAmbient === absAmbient) continue;
          const relAmbient = path.relative(absAmbient, resolvedCandidate);
          const rebased = relAmbient ? path.join(realAmbient, relAmbient) : realAmbient;
          if (isWithinRoot(rebased, matchedRoot)) {
            walkBase = matchedRoot;
            walkTarget = rebased;
            break;
          }
        }
      }
    }
  }

  if (!walkBase) return { ok: false, reason: 'symlink' };

  const rel = isWindowsPath(walkBase)
    ? path.win32.relative(walkBase, walkTarget)
    : path.relative(walkBase, walkTarget);
  const segments = rel ? rel.split(/[\\/]+/).filter((seg) => seg && seg !== '.') : [];
  if (segments.length === 0) {
    const rootProbe = probeLstat(matchedRoot);
    if (rootProbe.denied) return { ok: false, reason: 'denied' };
    if (!rootProbe.stat) return { ok: false, reason: 'missing' };
    if (rootProbe.stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    return { ok: true, leafStat: rootProbe.stat };
  }

  let cursor = walkBase;
  let leafStat: fs.BigIntStats | undefined;
  for (const seg of segments) {
    if (seg === '..') return { ok: false, reason: 'symlink' };
    cursor = isWindowsPath(cursor) ? path.win32.join(cursor, seg) : path.join(cursor, seg);
    const segProbe = probeLstat(cursor);
    if (segProbe.denied) return { ok: false, reason: 'denied' };
    if (!segProbe.stat) return { ok: false, reason: 'missing' };
    if (segProbe.stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    leafStat = segProbe.stat;
  }

  return leafStat ? { ok: true, leafStat } : { ok: false, reason: 'missing' };
}
