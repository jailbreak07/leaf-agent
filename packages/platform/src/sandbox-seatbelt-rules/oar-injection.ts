// OAR-managed temp file & Pi RPC directory extraction, plus atomic runtime injection
// of read-only and scoped writable rules into existing macOS Seatbelt (.sb) profiles.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrivateFileError, readRegularFileStrictSync, writeAtomicPrivateFileSync } from '../fs-atomic-private.ts';
import {
  DEFAULT_MAC_DENY_READ_PATHS,
  MACOS_PROTECTED_USER_PATHS,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  SEATBELT_PROFILE_DIR_PREFIX,
  SeatbeltProfileError,
  assertSafeAbsolutePosixPath,
  escapeSeatbeltString,
  isSeatbeltPosixSubpath,
  normalizeDarwinAliasPath,
  safeRealpathSync,
} from './primitives.ts';
import { collectDenyEntryFilters } from './rule-compiler.ts';

const OAR_TEMP_FILE_CLI_FLAGS = new Set([
  '--mcp-config',
  '--system-prompt-file',
  '--append-system-prompt-file',
]);

const SEATBELT_BIN_RE = /(?:^|[\/\\])sandbox-exec$/i;
const MAX_SEATBELT_PROFILE_BYTES = 512 * 1024;
const WINDOWS_FILE_TYPE_MASK = 0xf000;
const WINDOWS_FILE_TYPE_PIPE = 0x1000;

function isWindowsNamedPipe(stat: fs.Stats): boolean {
  // Node 24 deliberately reports isFIFO()/isSocket() as false on win32 even
  // when libuv classified the inherited Named Pipe as FILE_TYPE_PIPE. The
  // mode bits still carry that classification. Keep the other file kinds out
  // so fd 3 inherited from `ignore` (NUL), a regular file, or a directory is
  // never forwarded as Pi's RPC channel.
  return process.platform === 'win32' &&
    (stat.mode & WINDOWS_FILE_TYPE_MASK) === WINDOWS_FILE_TYPE_PIPE &&
    !stat.isFile() &&
    !stat.isDirectory() &&
    !stat.isCharacterDevice() &&
    !stat.isSymbolicLink();
}

/**
 * Only Pi RPC requests OAR's extra pipe. fd 3 otherwise often belongs to
 * libuv. On Darwin, Node's duplex stdio pipe is a socket pair, while
 * libuv can allocate a wakeup FIFO on the unused fd 3.
 */
export function hasOarRpcPipe(env: NodeJS.ProcessEnv): boolean {
  if (!env.OAR_PI_RPC_DIRECTORY) return false;
  try {
    const fd = fs.fstatSync(3);
    return fd.isSocket() || (process.platform !== 'darwin' && (fd.isFIFO() || isWindowsNamedPipe(fd)));
  } catch {
    return false;
  }
}

function resolveOarManagedTempFilePath(raw: string | undefined, realTmpRoot: string): string | null {
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return null;
  const real = safeRealpathSync(raw);
  if (!real) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  const rel = path.relative(realTmpRoot, real);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const topSeg = rel.split(path.sep)[0];
  if (!topSeg || !topSeg.startsWith('oar-')) return null;
  return real;
}

/**
 * Extracts existing OAR-managed regular temp files strictly inside `<tmpRoot>/oar-*`
 * (plus POSIX `/tmp/oar-*` fallback when `allowPosixTmpFallback` is true) from CLI flags
 * (`--mcp-config`, `--system-prompt-file`, `--append-system-prompt-file`) and
 * `OPENCODE_CONFIG_CONTENT` JSON `instructions` entries.
 */
export function extractOarTempFilePaths(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  tmpRootOverride?: string,
  allowPosixTmpFallback = false,
): string[] {
  const roots: string[] = [];
  const primary = safeRealpathSync(tmpRootOverride ?? os.tmpdir()) ?? path.resolve(tmpRootOverride ?? os.tmpdir());
  roots.push(primary);
  if (allowPosixTmpFallback && process.platform !== 'win32') {
    const posixTmp = safeRealpathSync('/tmp') ?? '/tmp';
    if (!roots.includes(posixTmp)) roots.push(posixTmp);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const addIfOarTemp = (raw: string | undefined): void => {
    for (const root of roots) {
      const resolved = resolveOarManagedTempFilePath(raw, root);
      if (resolved) {
        if (!seen.has(resolved)) {
          seen.add(resolved);
          out.push(resolved);
        }
        return;
      }
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const flag = arg.slice(0, eq);
      if (OAR_TEMP_FILE_CLI_FLAGS.has(flag)) addIfOarTemp(arg.slice(eq + 1));
    } else if (OAR_TEMP_FILE_CLI_FLAGS.has(arg)) {
      addIfOarTemp(args[i + 1]);
      i += 1;
    }
  }

  const rawOpencodeCfg = env.OPENCODE_CONFIG_CONTENT?.trim();
  if (rawOpencodeCfg) {
    try {
      const parsed = JSON.parse(rawOpencodeCfg) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.instructions)) {
        for (const item of parsed.instructions) {
          if (typeof item === 'string') addIfOarTemp(item);
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  return out;
}

/**
 * Extracts the live Pi RPC directory created after a launch wrapper is built.
 * The directory must be a direct `oar-pi-rpc-*` child of the host temp root,
 * owned by this uid, and a real directory. This intentionally grants one
 * session directory instead of the shared temp root.
 */
export function extractOarRpcDirectoryPaths(
  env: NodeJS.ProcessEnv = process.env,
  tmpRootOverride?: string,
  allowPosixTmpFallback = false,
): string[] {
  const raw = env.OAR_PI_RPC_DIRECTORY?.trim();
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return [];
  const roots: string[] = [];
  const primary = safeRealpathSync(tmpRootOverride ?? os.tmpdir()) ?? path.resolve(tmpRootOverride ?? os.tmpdir());
  roots.push(primary);
  if (allowPosixTmpFallback && process.platform !== 'win32') {
    const posixTmp = safeRealpathSync('/tmp') ?? '/tmp';
    if (!roots.includes(posixTmp)) roots.push(posixTmp);
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(raw);
  } catch {
    return [];
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return [];
  const real = safeRealpathSync(raw);
  if (!real) return [];
  for (const root of roots) {
    const rel = path.relative(root, real);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    if (parts.length === 1 && parts[0]?.startsWith('oar-pi-rpc-')) return [real];
  }
  return [];
}

/**
 * Injects read-only `(literal "...")` rules for extra files (such as runtime-generated OAR
 * temp config/prompt files) into an existing SBPL profile string:
 * - Inserts `(allow file-read* ...)` strictly BEFORE the final hard `(deny file-read* ...)` block
 *   so last-match-wins sensitive-path denies can never be weakened.
 * - Appends `(deny file-write* ...)` at the end so injected files remain strictly read-only.
 * - Rejects Scheme injection, traversal, internal profile/control dirs, and protected user paths.
 */
export function injectReadOnlyPathsIntoSeatbeltProfile(
  profileContent: string,
  extraReadPaths: readonly string[],
  options: { readonly homeDir?: string } = {},
): string {
  if (extraReadPaths.length === 0) return profileContent;
  if (typeof profileContent !== 'string' || !profileContent.includes('(version 1)')) {
    throw new SeatbeltProfileError('INVALID_POLICY', 'Seatbelt profile content must include (version 1)');
  }
  const hardDenyReadAnchor = profileContent.lastIndexOf('\n(deny file-read*');
  if (hardDenyReadAnchor === -1) {
    throw new SeatbeltProfileError(
      'INVALID_POLICY',
      'Seatbelt profile content is missing final (deny file-read* ...) block',
    );
  }

  const resolvedHome = normalizeDarwinAliasPath(
    assertSafeAbsolutePosixPath(
      options.homeDir?.trim() || safeRealpathSync(os.homedir()) || path.resolve(os.homedir()),
      'homeDir',
    ),
  );
  const protectedDeny = collectDenyEntryFilters(resolvedHome, [
    ...MACOS_PROTECTED_USER_PATHS,
    ...DEFAULT_MAC_DENY_READ_PATHS,
    ...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  ]);
  const deniedSubpathsLower = protectedDeny.subpaths.map((p) => p.toLowerCase());
  const deniedRegexes = protectedDeny.regexes.map((pattern) => new RegExp(pattern));

  const literalSet = new Set<string>();
  for (const raw of extraReadPaths) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const safeRaw = assertSafeAbsolutePosixPath(trimmed, 'extraReadPaths entry');
    const norm = normalizeDarwinAliasPath(safeRaw);
    const normLower = norm.toLowerCase();
    if (
      normLower === resolvedHome.toLowerCase() ||
      norm.split('/').some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
      deniedSubpathsLower.some((denied) => isSeatbeltPosixSubpath(denied, normLower)) ||
      deniedRegexes.some((re) => re.test(norm) || re.test(safeRaw))
    ) {
      continue;
    }
    literalSet.add(norm);
    if (safeRaw !== norm) literalSet.add(safeRaw);
  }

  const literals = [...literalSet].sort();
  if (literals.length === 0) return profileContent;

  const allowBlock = [
    '',
    ';; Runtime-injected read-only literals (e.g. OAR temp configs; strictly before final hard denies)',
    '(allow file-read*',
    ...literals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
    ')',
  ].join('\n');

  const denyWriteBlock = [
    '',
    ';; Keep runtime-injected read-only literals non-writable',
    '(deny file-write*',
    ...literals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
    ')',
    '',
  ].join('\n');

  const beforeHardDeny = profileContent.slice(0, hardDenyReadAnchor);
  const fromHardDeny = profileContent.slice(hardDenyReadAnchor);
  return `${beforeHardDeny}${allowBlock}${fromHardDeny.endsWith('\n') ? fromHardDeny : `${fromHardDeny}\n`}${denyWriteBlock}`;
}

/** Injects validated Pi RPC directories as readable and writable Seatbelt subpaths. */
export function injectWritablePathsIntoSeatbeltProfile(
  profileContent: string,
  writablePaths: readonly string[],
): string {
  if (writablePaths.length === 0) return profileContent;
  const paths = writablePaths.map((p) => escapeSeatbeltString(normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(p, 'writablePaths entry'))));
  const readAnchor = profileContent.lastIndexOf('\n(deny file-read*');
  const readBlock = `\n;; Runtime-injected Pi RPC directory read access\n(allow file-read*\n${paths.map((p) => `  (subpath "${p}")`).join('\n')}\n)`;
  const withRead = readAnchor >= 0
    ? `${profileContent.slice(0, readAnchor)}${readBlock}${profileContent.slice(readAnchor)}`
    : `${profileContent}${readBlock}\n`;
  const writeBlock = `\n;; Runtime-injected Pi RPC directory write access\n(allow file-write*\n${paths.map((p) => `  (subpath "${p}")`).join('\n')}\n)\n`;
  return `${withRead}${writeBlock}`;
}

/**
 * Injects read-only paths into an existing `/usr/bin/sandbox-exec -f <profilePath> -- ...`
 * invocation by atomically writing a private `0600` sibling `.sb` profile in the same profile
 * directory (refusing symlinks) and returning updated argv referencing the new profile.
 */
export function injectRoPathsIntoExistingSeatbelt(
  bin: string,
  args: readonly string[],
  extraRoFiles: readonly string[],
  options: { readonly homeDir?: string; readonly allowCustomSeatbeltBin?: boolean } = {},
): readonly string[] {
  if (extraRoFiles.length === 0) return args;
  if (!options.allowCustomSeatbeltBin && !SEATBELT_BIN_RE.test(bin)) return args;

  const sepIdx = args.indexOf('--');
  const limit = sepIdx === -1 ? args.length : sepIdx;
  let profileFlagIdx = -1;
  for (let i = 0; i + 1 < limit; i += 1) {
    if (args[i] === '-f') {
      profileFlagIdx = i;
      break;
    }
  }
  if (profileFlagIdx === -1) return args;

  const baseProfilePath = args[profileFlagIdx + 1];
  if (!baseProfilePath || !path.isAbsolute(baseProfilePath)) return args;

  let baseContent: string;
  try {
    baseContent = readRegularFileStrictSync(baseProfilePath, {
      maxBytes: MAX_SEATBELT_PROFILE_BYTES,
      forbidHardlinks: false,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      throw new SeatbeltProfileError('INVALID_PATH', `Refusing symlinked or non-regular Seatbelt profile: ${baseProfilePath}`);
    }
    throw new SeatbeltProfileError(
      'IO_ERROR',
      `Failed to read Seatbelt profile for injection: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const updatedContent = injectReadOnlyPathsIntoSeatbeltProfile(baseContent, extraRoFiles, {
    homeDir: options.homeDir,
  });
  if (updatedContent === baseContent) return args;

  const profileDir = path.dirname(baseProfilePath);
  const injectedProfilePath = path.join(
    profileDir,
    `profile-oar-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sb`,
  );
  try {
    writeAtomicPrivateFileSync(injectedProfilePath, updatedContent, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: false,
      fsyncParentDir: true,
    });
  } catch (err: unknown) {
    throw new SeatbeltProfileError(
      'IO_ERROR',
      `Failed to write injected Seatbelt profile atomically: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const nextArgs = [...args];
  nextArgs[profileFlagIdx + 1] = injectedProfilePath;
  return nextArgs;
}

/** Injects scoped writable paths into an existing sandbox-exec profile. */
export function injectRwPathsIntoExistingSeatbelt(
  bin: string,
  args: readonly string[],
  writablePaths: readonly string[],
  options: { readonly allowCustomSeatbeltBin?: boolean } = {},
): readonly string[] {
  if (writablePaths.length === 0) return args;
  if (!options.allowCustomSeatbeltBin && !SEATBELT_BIN_RE.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  const limit = sepIdx === -1 ? args.length : sepIdx;
  let profileFlagIdx = -1;
  for (let i = 0; i + 1 < limit; i += 1) if (args[i] === '-f') { profileFlagIdx = i; break; }
  if (profileFlagIdx === -1) return args;
  const baseProfilePath = args[profileFlagIdx + 1];
  if (!baseProfilePath || !path.isAbsolute(baseProfilePath)) return args;
  let baseContent: string;
  try {
    baseContent = readRegularFileStrictSync(baseProfilePath, { maxBytes: MAX_SEATBELT_PROFILE_BYTES, forbidHardlinks: false });
  } catch (err) {
    throw new SeatbeltProfileError('IO_ERROR', `Failed to read Seatbelt profile for writable injection: ${err instanceof Error ? err.message : String(err)}`);
  }
  const updatedContent = injectWritablePathsIntoSeatbeltProfile(baseContent, writablePaths);
  const profileDir = path.dirname(baseProfilePath);
  const injectedProfilePath = path.join(profileDir, `profile-oar-rw-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sb`);
  try {
    writeAtomicPrivateFileSync(injectedProfilePath, updatedContent, { mode: 0o600, dirMode: 0o700, ensureDir: false, fsyncParentDir: true });
  } catch (err) {
    throw new SeatbeltProfileError('IO_ERROR', `Failed to write writable Seatbelt profile atomically: ${err instanceof Error ? err.message : String(err)}`);
  }
  const nextArgs = [...args];
  nextArgs[profileFlagIdx + 1] = injectedProfilePath;
  return nextArgs;
}
