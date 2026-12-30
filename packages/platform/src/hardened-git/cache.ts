import fs from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  FULL_GIT_OID_RE, GIT_CONFIG_INCLUDE_SECTION_RE, MAX_CACHEABLE_GIT_CONFIG_BYTES,
  MAX_DRIVER_CONFIG_CACHE_ENTRIES, MAX_GIT_PARENT_WALK_DEPTH, MAX_GIT_POINTER_FILE_BYTES,
  MAX_NEUTRALIZED_GIT_DRIVERS, MAX_PACKED_REFS_BYTES, MAX_PACKED_REFS_CACHE_ENTRIES,
  buildNeutralizedGitDriverConfigArgs,
} from './core.ts';
import { HARDENED_GIT_DEFAULT_TIMEOUT_MS } from './core.ts';
import { spawnHardenedGitRaw } from './runner.ts';
import type { GitDriverNeutralization, SafeGitRunResult } from './runner.ts';

export const GIT_DRIVER_CONFIG_QUERY_ARGS = [
  'config',
  '--includes',
  '--name-only',
  '--null',
  '--get-regexp',
  '^(filter\\.|diff\\.|merge\\..*\\.driver$)',
] as const;

const driverConfigCache = new Map<string, GitDriverNeutralization>();
const inFlightDriverConfigProbes = new Map<string, Promise<GitDriverNeutralization>>();
const configSlotIncludeCache = new Map<string, { sig: string; cacheable: boolean }>();
const packedRefsCache = new Map<string, { sig: string; refs: Map<string, string> }>();

/** Clears cached read-only Git driver config metadata (primarily for deterministic tests). */
export function clearHardenedGitCache(): void {
  driverConfigCache.clear();
  inFlightDriverConfigProbes.clear();
  configSlotIncludeCache.clear();
  packedRefsCache.clear();
}

function cloneDriverNeutralization(entry: GitDriverNeutralization): GitDriverNeutralization {
  return {
    safeToRun: entry.safeToRun,
    configArgs: [...entry.configArgs],
    ...(entry.skipReason ? { skipReason: entry.skipReason } : {}),
  };
}

async function inspectCacheableConfigSlot(filePath: string): Promise<string | null> {
  let st: fs.BigIntStats;
  try {
    st = await lstat(filePath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return '0';
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > BigInt(MAX_CACHEABLE_GIT_CONFIG_BYTES)) {
    return null;
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const hit = configSlotIncludeCache.get(filePath);
  if (hit && hit.sig === sig) {
    configSlotIncludeCache.delete(filePath);
    configSlotIncludeCache.set(filePath, hit);
    return hit.cacheable ? sig : null;
  }
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  // External `[include]` / `[includeIf]` targets can mutate independently of `.git/config` or
  // vary across branch switches; bypass cache so `git config --includes` evaluates them fresh.
  const cacheable = !GIT_CONFIG_INCLUDE_SECTION_RE.test(raw);
  configSlotIncludeCache.delete(filePath);
  if (configSlotIncludeCache.size >= MAX_DRIVER_CONFIG_CACHE_ENTRIES) {
    const oldest = configSlotIncludeCache.keys().next().value;
    if (oldest !== undefined) configSlotIncludeCache.delete(oldest);
  }
  configSlotIncludeCache.set(filePath, { sig, cacheable });
  return cacheable ? sig : null;
}

function readNonSymlinkFileWithinSync(baseDir: string, relSubpath: string, maxBytes: number): string | null {
  const parts = relSubpath.split('/');
  if (parts.length === 0) return null;
  let cur = baseDir;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return null;
    } else {
      if (!st.isFile() || st.size > maxBytes) return null;
    }
  }
  try {
    return fs.readFileSync(cur, 'utf8');
  } catch {
    return null;
  }
}

function lookupPackedRefOidSync(commonGitDir: string, refName: string): string | null {
  const packedPath = path.join(commonGitDir, 'packed-refs');
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(packedPath, { bigint: true });
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > BigInt(MAX_PACKED_REFS_BYTES)) {
    return null;
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  let entry = packedRefsCache.get(packedPath);
  if (!entry || entry.sig !== sig) {
    let raw: string;
    try {
      raw = fs.readFileSync(packedPath, 'utf8');
    } catch {
      return null;
    }
    const refs = new Map<string, string>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const oid = line.slice(0, spaceIdx).trim();
      const name = line.slice(spaceIdx + 1).trim();
      if (FULL_GIT_OID_RE.test(oid) && name.startsWith('refs/')) {
        refs.set(name, oid);
      }
    }
    packedRefsCache.delete(packedPath);
    if (packedRefsCache.size >= MAX_PACKED_REFS_CACHE_ENTRIES) {
      const oldest = packedRefsCache.keys().next().value;
      if (oldest !== undefined) packedRefsCache.delete(oldest);
    }
    entry = { sig, refs };
    packedRefsCache.set(packedPath, entry);
  }
  return entry.refs.get(refName) ?? null;
}

/**
 * Fast, zero-subprocess read-only `.git/HEAD` (+ loose/packed ref) inspection for cold first-screen
 * projections while full hardened `git status` probes run asynchronously in the background.
 * Never traverses symlinks or executes Git hooks/filters.
 */
export function readFastGitHeadBasisSync(cwd: string): { branch?: string; headSha?: string } | null {
  let cur = path.resolve(cwd);
  let gitDir: string | null = null;
  let commonGitDir: string | null = null;

  for (let depth = 0; depth < MAX_GIT_PARENT_WALK_DEPTH; depth += 1) {
    const dotGit = path.join(cur, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return null;
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonGitDir = dotGit;
        break;
      }
      if (st.isFile()) {
        if (st.size > MAX_GIT_POINTER_FILE_BYTES) return null;
        let pointerText: string;
        try {
          pointerText = fs.readFileSync(dotGit, 'utf8');
        } catch {
          return null;
        }
        const match = /^gitdir:\s*(.+?)\s*$/i.exec(pointerText.trim());
        if (!match?.[1]) return null;
        gitDir = path.resolve(cur, match[1]);
        try {
          const gitDirSt = fs.lstatSync(gitDir);
          if (gitDirSt.isSymbolicLink() || !gitDirSt.isDirectory()) return null;
        } catch {
          return null;
        }
        const commonDirRaw = readNonSymlinkFileWithinSync(gitDir, 'commondir', MAX_GIT_POINTER_FILE_BYTES);
        if (commonDirRaw !== null) {
          const relCommon = commonDirRaw.trim();
          if (!relCommon) return null;
          commonGitDir = path.resolve(gitDir, relCommon);
          try {
            const commonDirSt = fs.lstatSync(commonGitDir);
            if (commonDirSt.isSymbolicLink() || !commonDirSt.isDirectory()) return null;
          } catch {
            return null;
          }
        } else {
          commonGitDir = gitDir;
        }
        break;
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir || !commonGitDir) return null;
  const headRaw = readNonSymlinkFileWithinSync(gitDir, 'HEAD', MAX_GIT_POINTER_FILE_BYTES);
  if (!headRaw) return null;
  const headTrimmed = headRaw.trim();
  if (FULL_GIT_OID_RE.test(headTrimmed)) {
    return { headSha: headTrimmed };
  }
  const refMatch = /^ref:\s*(refs\/[^\s\x00-\x1f\x7f]+)\s*$/.exec(headTrimmed);
  if (!refMatch?.[1]) return null;
  const refName = refMatch[1];
  const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : undefined;
  const looseRaw =
    readNonSymlinkFileWithinSync(gitDir, refName, MAX_GIT_POINTER_FILE_BYTES) ??
    (commonGitDir !== gitDir ? readNonSymlinkFileWithinSync(commonGitDir, refName, MAX_GIT_POINTER_FILE_BYTES) : null);
  const looseOid = looseRaw?.trim();
  const headSha =
    looseOid && FULL_GIT_OID_RE.test(looseOid)
      ? looseOid
      : lookupPackedRefOidSync(commonGitDir, refName) ?? undefined;
  if (!branch && !headSha) return null;
  return {
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
  };
}

async function resolveCacheableGitConfigKey(cwd: string): Promise<string | null> {
  let cur = path.resolve(cwd);
  let gitDir: string | null = null;
  let commonGitDir: string | null = null;

  for (let depth = 0; depth < MAX_GIT_PARENT_WALK_DEPTH; depth += 1) {
    const dotGit = path.join(cur, '.git');
    let st: fs.Stats | null = null;
    try {
      st = await lstat(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return null;
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonGitDir = dotGit;
        break;
      }
      if (st.isFile()) {
        if (st.size > MAX_GIT_POINTER_FILE_BYTES) return null;
        let pointerText: string;
        try {
          pointerText = await readFile(dotGit, 'utf8');
        } catch {
          return null;
        }
        const match = /^gitdir:\s*(.+?)\s*$/i.exec(pointerText.trim());
        if (!match?.[1]) return null;
        gitDir = path.resolve(cur, match[1]);
        const commonDirFile = path.join(gitDir, 'commondir');
        try {
          const commonSt = await lstat(commonDirFile);
          if (commonSt.isSymbolicLink() || !commonSt.isFile() || commonSt.size > MAX_GIT_POINTER_FILE_BYTES) {
            return null;
          }
          const relCommon = (await readFile(commonDirFile, 'utf8')).trim();
          if (!relCommon) return null;
          commonGitDir = path.resolve(gitDir, relCommon);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            commonGitDir = gitDir;
          } else {
            return null;
          }
        }
        break;
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir || !commonGitDir) return null;

  let canonicalCommonGitDir: string;
  let canonicalGitDir: string;
  try {
    canonicalCommonGitDir = await realpath(commonGitDir);
    canonicalGitDir = gitDir === commonGitDir ? canonicalCommonGitDir : await realpath(gitDir);
  } catch {
    return null;
  }

  const commonCfgSig = await inspectCacheableConfigSlot(path.join(canonicalCommonGitDir, 'config'));
  if (commonCfgSig === null) return null;
  const gitDirCfgSig =
    canonicalGitDir !== canonicalCommonGitDir ? await inspectCacheableConfigSlot(path.join(canonicalGitDir, 'config')) : '0';
  if (gitDirCfgSig === null) return null;
  const worktreeCfgSig = await inspectCacheableConfigSlot(path.join(canonicalGitDir, 'config.worktree'));
  if (worktreeCfgSig === null) return null;

  // Linked worktrees without per-worktree overrides share the exact main-repo config signature.
  if (gitDirCfgSig === '0' && worktreeCfgSig === '0') {
    return `${canonicalCommonGitDir}|${commonCfgSig}|0|0`;
  }
  return `${canonicalCommonGitDir}|${canonicalGitDir}|${commonCfgSig}|${gitDirCfgSig}|${worktreeCfgSig}`;
}

async function queryNeutralizedGitDriverArgsUncached(
  cwd: string,
  opts: { timeoutMs?: number; maxBytes?: number },
): Promise<GitDriverNeutralization> {
  const res = await spawnHardenedGitRaw(
    cwd,
    GIT_DRIVER_CONFIG_QUERY_ARGS,
    {
      timeoutMs: opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS,
      maxBytes: opts.maxBytes ?? 256 * 1024,
    },
  );
  return parseDriverConfigResult(res);
}

export function parseDriverConfigResult(res: SafeGitRunResult): GitDriverNeutralization {
  if (res.timedOut || res.truncatedBytes) {
    return { safeToRun: false, configArgs: [], skipReason: 'config-error' };
  }
  // `git config --get-regexp` exits with code 1 when no keys match.
  if (res.exitCode === 1) {
    return { safeToRun: true, configArgs: [] };
  }
  if (!res.ok) {
    return { safeToRun: false, configArgs: [], skipReason: 'config-error' };
  }
  const parsed = buildNeutralizedGitDriverConfigArgs(
    res.stdout.toString('utf8'),
    MAX_NEUTRALIZED_GIT_DRIVERS,
    { includeMerge: true },
  );
  if (!parsed.ok) {
    return { safeToRun: false, configArgs: [], skipReason: 'unsafe-driver' };
  }
  return { safeToRun: true, configArgs: parsed.configArgs };
}

/**
 * Inspects effective repo-local git config (including `[include]`/`[includeIf]` and `config.worktree`)
 * and builds `-c` overrides that neutralize every `filter.<driver>.*` and `diff.<driver>.*` driver.
 * Fails closed if config inspection fails/truncates, if a driver name contains `=`/control chars
 * (which cannot be overridden via `-c name=value`), or if too many drivers are defined.
 */
export async function collectNeutralizedGitDriverArgs(
  cwd: string,
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<GitDriverNeutralization> {
  const cacheKey = await resolveCacheableGitConfigKey(cwd);
  if (!cacheKey) {
    return queryNeutralizedGitDriverArgsUncached(cwd, opts);
  }
  const hit = driverConfigCache.get(cacheKey);
  if (hit) {
    driverConfigCache.delete(cacheKey);
    driverConfigCache.set(cacheKey, hit);
    return cloneDriverNeutralization(hit);
  }
  const existing = inFlightDriverConfigProbes.get(cacheKey);
  if (existing) {
    return cloneDriverNeutralization(await existing);
  }
  const pending = queryNeutralizedGitDriverArgsUncached(cwd, opts).then((result) => {
    if (inFlightDriverConfigProbes.get(cacheKey) === pending) {
      inFlightDriverConfigProbes.delete(cacheKey);
      if (result.safeToRun || result.skipReason === 'unsafe-driver') {
        driverConfigCache.delete(cacheKey);
        if (driverConfigCache.size >= MAX_DRIVER_CONFIG_CACHE_ENTRIES) {
          const oldest = driverConfigCache.keys().next().value;
          if (oldest !== undefined) driverConfigCache.delete(oldest);
        }
        driverConfigCache.set(cacheKey, cloneDriverNeutralization(result));
      }
    }
    return result;
  });
  inFlightDriverConfigProbes.set(cacheKey, pending);
  return cloneDriverNeutralization(await pending);
}
