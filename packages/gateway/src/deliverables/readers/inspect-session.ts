import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  directDeliverableCandidate,
  isForbiddenUploadRootPath,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
} from '../../../../platform/src/index.ts';
import { stripDeliverableHostPrefix } from '../../../../store/src/index.ts';
import { checkForbiddenWorkspacePath } from '../../config.ts';
import {
  addRemappedCandidates,
  basenameCrossPlatform,
  checkSecretRelativePath,
  isWithinRoot,
  rebaseWorkFileHome,
  verifyNoSymlinkPathUnderRoot,
} from '../paths.ts';
import {
  type DeliverableFileMeta,
  type SafePathResult,
  type WireFileFormat,
  type WorkFileResolveOptions,
} from '../types.ts';
import { formatStatFingerprintFromBigInt } from './cache.ts';
import {
  getDeliverableStatFingerprint,
  inspectDeliverableMeta,
  inspectResolvedDeliverableMeta,
} from './inspect-meta.ts';

const DELIVERABLE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DELIVERABLE_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const DELIVERABLE_WINDOWS_UNC_OR_DEVICE_RE = /^(?:\\\\[^\\/]+\\[^\\/]+|\\\\[?.]\\)/;
const DELIVERABLE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const isDeliverableWindowsPath = (p: string): boolean =>
  DELIVERABLE_WINDOWS_DRIVE_RE.test(p) || DELIVERABLE_WINDOWS_UNC_OR_DEVICE_RE.test(p);

function sameWorkFileResolveOptions(a: WorkFileResolveOptions, b: WorkFileResolveOptions): boolean {
  if (a === b) return true;
  if ((a.home ?? '') !== (b.home ?? '')) return false;
  if (a.roots.length !== b.roots.length) return false;
  for (let i = 0; i < a.roots.length; i += 1) {
    if (a.roots[i] !== b.roots[i]) return false;
  }
  const aAliases = a.aliases;
  const bAliases = b.aliases;
  if (aAliases === bAliases) return true;
  if (!aAliases || !bAliases) {
    const nonEmpty = aAliases ?? bAliases;
    return !nonEmpty || Object.keys(nonEmpty).length === 0;
  }
  const aKeys = Object.keys(aAliases);
  const bKeys = Object.keys(bAliases);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (aAliases[key] !== bAliases[key]) return false;
  }
  return true;
}

export interface DeliverableInspectSession {
  getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null;
  inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null;
}

/**
 * Ephemeral, single-request deliverable inspection session that memoizes canonical root/parent
 * `realpathSync`, sibling workspace `readdirSync`, and per-path resolution/stat fingerprints
 * strictly within the lifetime of ONE request (never shared across requests).
 */
export function createDeliverableInspectSession(baseOpts: WorkFileResolveOptions): DeliverableInspectSession {
  const homeDir = baseOpts.home ?? os.homedir();
  const absOptsRoots = baseOpts.roots.map((r) => path.resolve(r));
  const aliasEntries: Array<{ normPrefix: string; lowerPrefix: string; isWinPrefix: boolean; target: string }> = [];
  if (baseOpts.aliases) {
    for (const [prefix, target] of Object.entries(baseOpts.aliases)) {
      const normPrefix = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!normPrefix) continue;
      aliasEntries.push({
        normPrefix,
        lowerPrefix: normPrefix.toLowerCase(),
        isWinPrefix: DELIVERABLE_WINDOWS_DRIVE_RE.test(normPrefix),
        target,
      });
    }
  }

  let realRootsResolved = false;
  let realRoots: string[] = [];
  const siblingDirNamesByRoot = new Map<string, string[]>();
  const parentDirRealpathCache = new Map<string, { real?: string; denied?: boolean }>();
  const lstatCache = new Map<string, { stat?: fs.BigIntStats; denied?: boolean }>();
  const candidateRealpathCache = new Map<string, { real?: string; denied?: boolean }>();
  const resolvedPathCache = new Map<string, { result: SafePathResult; realStat?: fs.BigIntStats }>();
  const fingerprintCache = new Map<string, string | null>();

  const realpathDirect = (p: string): { real?: string; denied?: boolean } => {
    const cached = candidateRealpathCache.get(p);
    if (cached !== undefined) return cached;
    let outcome: { real?: string; denied?: boolean };
    try {
      outcome = { real: fs.realpathSync(p) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      outcome = code === 'EACCES' || code === 'EPERM' ? { denied: true } : {};
    }
    candidateRealpathCache.set(p, outcome);
    return outcome;
  };

  const getRealRoots = (): string[] => {
    if (realRootsResolved) return realRoots;
    realRootsResolved = true;
    const out: string[] = [];
    for (const rawRoot of baseOpts.roots) {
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
      const probed = realpathDirect(absRoot);
      if (
        probed.real &&
        !checkForbiddenWorkspacePath(probed.real, { home: homeDir }) &&
        !out.includes(probed.real)
      ) {
        out.push(probed.real);
      }
    }
    realRoots = out;
    return realRoots;
  };

  const getSiblingDeliverableDirs = (absRoot: string): string[] => {
    const cached = siblingDirNamesByRoot.get(absRoot);
    if (cached !== undefined) return cached;
    let names: string[];
    try {
      names = fs
        .readdirSync(absRoot, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            Boolean(entry.name) &&
            !entry.name.startsWith('.') &&
            entry.name !== 'node_modules' &&
            entry.name !== 'Master',
        )
        .map((entry) => entry.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .filter((dirName) => {
          try {
            return fs.existsSync(path.join(absRoot, dirName, 'deliverables'));
          } catch {
            return false;
          }
        });
    } catch {
      names = [];
    }
    siblingDirNamesByRoot.set(absRoot, names);
    return names;
  };

  const probeParentDir = (parentDir: string): { real?: string; denied?: boolean } => {
    const cached = parentDirRealpathCache.get(parentDir);
    if (cached !== undefined) return cached;
    const outcome = realpathDirect(parentDir);
    parentDirRealpathCache.set(parentDir, outcome);
    return outcome;
  };

  const probeLstat = (targetPath: string): { stat?: fs.BigIntStats; denied?: boolean } => {
    const cached = lstatCache.get(targetPath);
    if (cached !== undefined) return cached;
    let outcome: { stat?: fs.BigIntStats; denied?: boolean };
    try {
      outcome = { stat: fs.lstatSync(targetPath, { bigint: true }) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      outcome = code === 'EACCES' || code === 'EPERM' ? { denied: true } : {};
    }
    lstatCache.set(targetPath, outcome);
    return outcome;
  };

  const probeCandidate = (
    candidate: string,
  ): { real?: string; denied?: boolean; candidateStat?: fs.BigIntStats; realStat?: fs.BigIntStats } => {
    const parentDir = path.dirname(candidate);
    const leaf = path.basename(candidate);
    if (parentDir === candidate || !leaf || leaf === '.' || leaf === '..') {
      return realpathDirect(candidate);
    }
    const parentProbe = probeParentDir(parentDir);
    if (parentProbe.denied) return { denied: true };
    if (!parentProbe.real) return {};

    const lstProbe = probeLstat(candidate);
    if (lstProbe.denied) return { denied: true };
    if (!lstProbe.stat) return {};

    if (lstProbe.stat.isSymbolicLink()) {
      const symReal = realpathDirect(candidate);
      if (symReal.denied) return { denied: true };
      if (!symReal.real) return {};
      return { real: symReal.real, candidateStat: lstProbe.stat };
    }

    if (process.platform === 'linux') {
      const realPath = path.join(parentProbe.real, leaf);
      return { real: realPath, candidateStat: lstProbe.stat, realStat: lstProbe.stat };
    }

    const directReal = realpathDirect(candidate);
    if (directReal.denied) return { denied: true };
    if (!directReal.real) return {};
    return { real: directReal.real, candidateStat: lstProbe.stat, realStat: lstProbe.stat };
  };

  const buildSessionCandidates = (
    asked: string,
  ): Array<{ path: string; workspace?: string; isSibling?: boolean }> => {
    const stripped = stripDeliverableHostPrefix(asked.trim());
    if (!stripped) return [];

    const strippedSlash = stripped.replace(/\\/g, '/');
    const out: Array<{ path: string; workspace?: string; isSibling?: boolean }> = [];
    const seenNonWorkspace = new Set<string>();
    const add = (p: string) => {
      const resolved = isDeliverableWindowsPath(p) ? path.win32.resolve(p) : path.resolve(p);
      if (!seenNonWorkspace.has(resolved)) {
        seenNonWorkspace.add(resolved);
        out.push({ path: resolved });
      }
    };

    for (const entry of aliasEntries) {
      const matches = entry.isWinPrefix
        ? strippedSlash.toLowerCase() === entry.lowerPrefix ||
          strippedSlash.toLowerCase().startsWith(`${entry.lowerPrefix}/`)
        : strippedSlash === entry.normPrefix || strippedSlash.startsWith(`${entry.normPrefix}/`);
      if (matches) {
        const tail = strippedSlash.slice(entry.normPrefix.length).replace(/^\/+/, '');
        add(isDeliverableWindowsPath(entry.target) ? path.win32.join(entry.target, tail) : path.join(entry.target, tail));
      }
    }

    if (stripped === '~' || stripped.startsWith('~/') || stripped.startsWith('~\\')) {
      const tail = stripped.slice(2);
      add(isDeliverableWindowsPath(homeDir) ? path.win32.join(homeDir, tail) : path.join(homeDir, tail));
    } else if (DELIVERABLE_WINDOWS_DRIVE_RE.test(stripped) || path.isAbsolute(stripped)) {
      add(stripped);
    } else if (isRelativeDeliverablePath(stripped)) {
      const relSlash = stripped.trim().replaceAll('\\', '/');
      for (const workspace of baseOpts.roots) {
        if (typeof workspace !== 'string') continue;
        const trimmedRoot = workspace.trim();
        if (!trimmedRoot || DELIVERABLE_CONTROL_CHAR_RE.test(trimmedRoot)) continue;
        const absRoot = path.resolve(trimmedRoot);
        const seenInWorkspace = new Set<string>();
        const addWorkspaceCandidate = (cand: string, isSibling = false) => {
          const resolved = path.resolve(cand);
          if (!seenInWorkspace.has(resolved)) {
            seenInWorkspace.add(resolved);
            out.push({ path: resolved, workspace, isSibling });
          }
        };
        addWorkspaceCandidate(directDeliverableCandidate(absRoot, relSlash));
        addWorkspaceCandidate(path.join(absRoot, 'Master', relSlash));
        for (const dirName of getSiblingDeliverableDirs(absRoot)) {
          addWorkspaceCandidate(path.join(absRoot, dirName, relSlash), true);
        }
      }
    }

    addRemappedCandidates(strippedSlash, baseOpts.roots, add);
    return out;
  };

  const resolvePathInSession = (askedPath: string): { result: SafePathResult; realStat?: fs.BigIntStats } => {
    const cached = resolvedPathCache.get(askedPath);
    if (cached !== undefined) return cached;

    const storeAndReturn = (entry: { result: SafePathResult; realStat?: fs.BigIntStats }) => {
      resolvedPathCache.set(askedPath, entry);
      return entry;
    };

    const asked = askedPath.trim();
    if (!asked) return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path is required' } });
    if (asked.includes('\0')) return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Invalid path' } });
    if (DELIVERABLE_URL_SCHEME_RE.test(asked)) {
      return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'URI schemes are not allowed' } });
    }

    const relative = stripDeliverableHostPrefix(asked).replaceAll('\\', '/');
    if (relative.startsWith('deliverables/')) {
      const secret = checkSecretRelativePath(relative);
      if (secret) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secret}, not shown` } });
    }

    const roots = getRealRoots();
    if (roots.length === 0) {
      return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: 'No readable working tree roots configured' } });
    }

    const candidates = buildSessionCandidates(asked);
    if (candidates.length === 0) {
      return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path must be ~/..., deliverables/..., or absolute' } });
    }

    let sawDenied = false;
    let sawOutside = false;

    const checkCandidate = (
      candidate: string,
      isSibling: boolean,
    ): { result: SafePathResult; candidateStat?: fs.BigIntStats; realStat?: fs.BigIntStats } | undefined => {
      const probed = probeCandidate(candidate);
      if (probed.denied) {
        if (!isSibling) sawDenied = true;
        return;
      }
      if (!probed.real) return;

      const matchedRoot = roots.find((root) => isWithinRoot(probed.real!, root));
      if (!matchedRoot) { sawOutside = true; return; }

      if (isForbiddenUploadRootPath(probed.real)) {
        return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is in a forbidden system path` } };
      }

      const sensitiveReal = isSensitiveFilePath(probed.real, { homeDir, workFileRoots: roots });
      if (sensitiveReal.blocked) {
        return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${sensitiveReal.reason ?? 'a sensitive file'}, not shown` } };
      }

      const secretReal = checkSecretRelativePath(path.relative(matchedRoot, probed.real));
      if (secretReal) return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretReal}, not shown` } };

      for (const absRoot of absOptsRoots) {
        if (isWithinRoot(candidate, absRoot)) {
          const secretNamed = checkSecretRelativePath(path.relative(absRoot, candidate));
          if (secretNamed) return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretNamed}, not shown` } };
        }
      }

      const candidatePath = rebaseWorkFileHome(candidate, matchedRoot, homeDir, realpathDirect);
      return {
        result: { ok: true, realPath: probed.real, root: matchedRoot, name: basenameCrossPlatform(probed.real), candidatePath },
        candidateStat: probed.candidateStat,
        realStat: probed.realStat,
      };
    };

    let fallback: { result: SafePathResult; realStat?: fs.BigIntStats } | undefined;
    let newest: { result: SafePathResult; realStat?: fs.BigIntStats; mtimeNs: bigint; path: string } | undefined;
    const matched = new Set<string>();
    for (const { path: candidate, workspace, isSibling } of candidates) {
      if (!workspace && (sawDenied || sawOutside)) break;
      if (workspace && matched.has(workspace)) continue;
      const checked = checkCandidate(candidate, isSibling === true);
      if (!checked) continue;
      if (!workspace || roots.length === 1) {
        return storeAndReturn(newest ? { result: newest.result, realStat: newest.realStat } : fallback ?? { result: checked.result, realStat: checked.realStat });
      }
      fallback ??= { result: checked.result, realStat: checked.realStat };
      if (!checked.result.ok) continue;
      const stat = checked.candidateStat ?? probeLstat(candidate).stat;
      if (!stat || !stat.isFile() || stat.nlink !== 1n) continue;
      matched.add(workspace);
      if (!newest || stat.mtimeNs > newest.mtimeNs || (stat.mtimeNs === newest.mtimeNs && candidate < newest.path)) {
        newest = { result: checked.result, realStat: checked.realStat, mtimeNs: stat.mtimeNs, path: candidate };
      }
    }
    if (newest) return storeAndReturn({ result: newest.result, realStat: newest.realStat });
    if (fallback) return storeAndReturn(fallback);

    if (sawDenied) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is not readable by the service (permission denied)` } });
    if (sawOutside) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is outside the working tree` } });
    return storeAndReturn({ result: { ok: false, status: 404, code: 'not_found', error: `no file ${asked}` } });
  };

  return {
    getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null {
      if (!sameWorkFileResolveOptions(baseOpts, opts)) {
        return getDeliverableStatFingerprint(askedPath, opts);
      }
      if (!opts.roots || opts.roots.length === 0) return 'missing';
      if (fingerprintCache.has(askedPath)) return fingerprintCache.get(askedPath) ?? null;
      const { result: resolved } = resolvePathInSession(askedPath);
      if (!resolved.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return 'missing';
      }
      const targetPath = resolved.candidatePath ?? resolved.realPath;
      const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts, {
        lstat: probeLstat,
        realpath: realpathDirect,
      });
      if (!linkCheck.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return 'missing';
      }
      const fp = formatStatFingerprintFromBigInt(resolved.realPath, linkCheck.leafStat);
      fingerprintCache.set(askedPath, fp);
      return fp;
    },

    inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null {
      if (!sameWorkFileResolveOptions(baseOpts, opts)) {
        return inspectDeliverableMeta(askedPath, format, opts);
      }
      if (!opts.roots || opts.roots.length === 0) return null;
      const { result: resolved } = resolvePathInSession(askedPath);
      if (!resolved.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return null;
      }
      const targetPath = resolved.candidatePath ?? resolved.realPath;
      const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts, {
        lstat: probeLstat,
        realpath: realpathDirect,
      });
      if (!linkCheck.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return null;
      }
      const { meta, statForFingerprint, missing } = inspectResolvedDeliverableMeta(
        resolved.realPath,
        targetPath,
        format,
        linkCheck.leafStat,
      );
      fingerprintCache.set(
        askedPath,
        missing ? 'missing' : formatStatFingerprintFromBigInt(resolved.realPath, statForFingerprint),
      );
      return meta;
    },
  };
}
