import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LEAF_MOUNT_PIN_DIRNAME, SYSTEM_PROTECTED_ROOTS, hasOnlyOwnGitRefEntries, isPathWithinOrEqual, resolveAdditionalWritableDirs, safeRealpathStrict } from '../../../../platform/src/index.ts';
import { isHarnessEffort, type HarnessEffort, type HarnessSandboxMode, type RuntimePermissionMode } from '../../contracts/driver.ts';

// Matches OpenAI Responses API reasoning_effort + Codex 0.179.0 (`max`, `persistent`).
const VALID_CODEX_EFFORTS = new Set<HarnessEffort>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'persistent',
]);

/** Validates a requested effort against Codex CLI's native `model_reasoning_effort` scale without rewriting. */
export function normalizeCodexCliEffort(effort: HarnessEffort | undefined): HarnessEffort | undefined {
  if (!effort || !isHarnessEffort(effort)) return undefined;
  return VALID_CODEX_EFFORTS.has(effort) ? effort : undefined;
}
export const BARE_CODEX_ALIASES = new Set<string>([
  'codex', 'codex-cli', 'codex-exec', 'codex-exec-oneshot',
  'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent',
]);
const RECONNECTING_RE = /^reconnecting\b/i;
const RECONNECT_ATTEMPT_RE = /^reconnecting\b[^\d]*(\d+)(?:\s*\/\s*\d+)?/i;

export const CODEX_DEFAULT_CLI_ARGS: readonly string[] = ['exec', '--json', '--skip-git-repo-check', '-'];

export interface CodexExecCliArgsRequest {
  readonly resumeSessionId?: string | null;
  readonly model?: string;
  readonly effort?: HarnessEffort;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly interactionMode?: 'default' | 'plan';
  /** Enables (`--subagents`) or disables (`--no-subagents`) native Codex multi-agent subagents. */
  readonly subagents?: boolean;
  /** Enables `-c sandbox_workspace_write.network_access=true` in `workspace_write` so AF_UNIX `ctx` sockets work. */
  readonly allowWorkspaceNetwork?: boolean;
  /** Optional process env used to derive `allowWorkspaceNetwork` when not set explicitly. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional working directory used to detect linked git worktree metadata dirs in `workspace_write`. */
  readonly cwd?: string;
  /** Additional host directories explicitly granted write access in `workspace_write` sandbox mode (ignored in `read_only`). */
  readonly additionalWritableDirs?: readonly string[];
  /** Optional pre-rendered custom template args (operator `LEAF_DELEGATE_CODEX_ARGS` / `customSpec.argsTemplate`). */
  readonly baseArgs?: readonly string[];
  /** Custom model flag name (defaults to `--model`; pass empty string to skip). */
  readonly modelFlag?: string;
  readonly skipModelInjection?: boolean;
  readonly skipEffortInjection?: boolean;
  readonly skipResumeInjection?: boolean;
  /** Keep the last token of `baseArgs` at the end (defaults to true when `baseArgs` ends with `-`). */
  readonly preserveTrailingToken?: boolean;
  /** Deprecated: kept for backwards type compatibility; no longer suppresses Codex native sandbox. */
  readonly outerSandbox?: boolean;
  /** Optional local image file paths passed via repeated `--image <path>` flags to `codex exec`. */
  readonly imagePaths?: readonly string[];
  readonly extraArgs?: readonly string[];
}

export function shouldAllowCodexWorkspaceNetwork(env?: NodeJS.ProcessEnv): boolean {
  if (!env) return false;
  return (
    Boolean(env.LEAF_CTX_PROXY_SOCK?.trim() || env.LEAF_KERNEL_SOCK?.trim()) &&
    env.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK?.trim() !== '1'
  );
}

const LEAF_PINNED_HEAD_FILENAME = 'leaf-pinned-head';
const MAX_GIT_META_FILE_BYTES = 4096;

function safeLstatSync(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function safeStatSync(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function readSmallRegularFileSync(filePath: string): string | null {
  const st = safeLstatSync(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_GIT_META_FILE_BYTES) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function validateScopedHeadsRef(rawRef: string): string | null {
  if (!/^refs\/heads\/[^\s\x00-\x1f\x7f]+$/.test(rawRef)) return null;
  if (
    rawRef.includes('..') ||
    rawRef.includes('\\') ||
    rawRef.includes('//') ||
    rawRef.endsWith('/') ||
    rawRef.includes('/./') ||
    rawRef.endsWith('/.') ||
    rawRef.endsWith('.lock')
  ) {
    return null;
  }
  if (rawRef === 'refs/heads/main' || rawRef === 'refs/heads/master') return null;
  return rawRef;
}

function readHeadBranchRefSync(gitDir: string): string | null {
  const raw = readSmallRegularFileSync(path.join(gitDir, 'HEAD'))?.trim();
  if (!raw) return null;
  const match = /^ref:\s*(refs\/heads\/[^\s]+)$/.exec(raw);
  return match?.[1] ? validateScopedHeadsRef(match[1]) : null;
}

function parseExclusiveCodexHeadsRef(
  rawRef: string,
): { ownBranchBase: string; parentSegments: readonly string[]; parentRefPrefix: string } | null {
  const valid = validateScopedHeadsRef(rawRef);
  if (!valid) return null;
  const segments = valid.slice('refs/heads/'.length).split('/');
  if (segments.length < 3) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === LEAF_MOUNT_PIN_DIRNAME) return null;
  }
  const parentSegments = segments.slice(0, -1);
  return {
    ownBranchBase: segments[segments.length - 1]!,
    parentSegments,
    parentRefPrefix: `refs/heads/${parentSegments.join('/')}/`,
  };
}

function resolveNoSymlinkSubdirSync(
  realBaseDir: string,
  segments: readonly string[],
  createIfMissing = false,
): string | null {
  let cur = realBaseDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st = safeLstatSync(cur);
    if (!st && createIfMissing) {
      try {
        fs.mkdirSync(cur, { recursive: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      }
      st = safeLstatSync(cur);
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  const realCur = safeRealpathStrict(cur);
  return realCur && realCur === path.join(realBaseDir, ...segments) ? realCur : null;
}

function prepareExclusiveCodexDirSync(
  commonDir: string,
  baseSegments: readonly string[],
  parentSegments: readonly string[],
  ownBranchBase: string,
): string | null {
  const fullSegments = [...baseSegments, ...parentSegments];
  const existing = resolveNoSymlinkSubdirSync(commonDir, fullSegments, false);
  if (existing && !hasOnlyOwnGitRefEntries(existing, ownBranchBase, parentSegments)) return null;
  const dir = existing ?? resolveNoSymlinkSubdirSync(commonDir, fullSegments, true);
  if (!dir || !hasOnlyOwnGitRefEntries(dir, ownBranchBase, parentSegments)) return null;
  return dir;
}

function isExclusiveCodexRefFreeOfSiblings(
  commonDir: string,
  authorizedRef: string,
  parentRefPrefix: string,
  selfGitDir: string,
  primaryHead: string | null,
): boolean {
  if (primaryHead && primaryHead.startsWith(parentRefPrefix)) return false;

  const worktreesDir = path.join(commonDir, 'worktrees');
  const excludeBase = path.basename(selfGitDir);
  try {
    for (const ent of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const wtGitDir = path.join(worktreesDir, ent.name);
      const realWtGitDir = safeRealpathStrict(wtGitDir) ?? wtGitDir;
      if (ent.name === excludeBase && realWtGitDir === selfGitDir) continue;
      const pinnedPath = path.join(wtGitDir, LEAF_PINNED_HEAD_FILENAME);
      let sibRef: string | null = null;
      if (safeLstatSync(pinnedPath)) {
        const pinnedRaw = readSmallRegularFileSync(pinnedPath)?.trim();
        sibRef = pinnedRaw ? validateScopedHeadsRef(pinnedRaw) : null;
      } else {
        sibRef = readHeadBranchRefSync(wtGitDir);
      }
      if (sibRef && sibRef.startsWith(parentRefPrefix)) return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }

  const packedPath = path.join(commonDir, 'packed-refs');
  const packedStat = safeLstatSync(packedPath);
  if (packedStat) {
    if (packedStat.isSymbolicLink() || !packedStat.isFile()) return false;
    let content: string;
    try {
      content = fs.readFileSync(packedPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      return false;
    }
    for (const line of content.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const m = /^([0-9a-f]{40,64})\s+(refs\/[^\s]+)$/.exec(line);
      if (m?.[2] && m[2] !== authorizedRef && m[2].startsWith(parentRefPrefix)) return false;
    }
  }
  return true;
}

/**
 * Resolves the minimal verified host git-worktree directories Codex `workspace-write` needs to run
 * `git add` / `git commit` inside a linked git worktree:
 * - Always requires a non-symlink `.git` file pointing to `<commonDir>/worktrees/<id>` whose
 *   `<gitDir>/gitdir` back-pointer resolves back to this worktree (blocks forged `.git` pointers).
 * - Grants ONLY this worktree's `<gitDir>`, `<commonDir>/objects`, and (strictly when the branch
 *   lives in a verified exclusive per-worktree subdirectory at depth >= 2 under `refs/heads/`,
 *   e.g. `refs/heads/leaf/<worker>/head`, with zero sibling refs) `<commonDir>/refs/heads/<ns>/<w>`
 *   and `<commonDir>/logs/refs/heads/<ns>/<w>`. NEVER exposes the main repo working tree, main `.git`
 *   root, `.git/config`, `.git/hooks`, `refs/heads`, shared `refs/heads/leaf`, or sibling worktrees.
 */
export function resolveCodexWorktreeWritableRoots(
  cwd: string | undefined,
  opts: { readonly hostHomeDir?: string } = {},
): string[] {
  const trimmedCwd = cwd?.trim();
  if (!trimmedCwd) return [];
  const startDir = safeRealpathStrict(path.resolve(trimmedCwd));
  if (!startDir) return [];
  const hostHomeDir =
    safeRealpathStrict(path.resolve(opts.hostHomeDir ?? os.homedir())) ??
    path.resolve(opts.hostHomeDir ?? os.homedir());

  let worktreeRoot: string | null = null;
  let dotGitPath: string | null = null;
  let cur = startDir;
  for (let depth = 0; depth < 32; depth += 1) {
    const candidate = path.join(cur, '.git');
    const st = safeLstatSync(candidate);
    if (st) {
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GIT_META_FILE_BYTES) {
        return [];
      }
      worktreeRoot = cur;
      dotGitPath = candidate;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!worktreeRoot || !dotGitPath) return [];

  const dotGitText = readSmallRegularFileSync(dotGitPath);
  const gitdirMatch = dotGitText ? /^gitdir:\s*(.+)$/m.exec(dotGitText) : null;
  const rawGitDir = gitdirMatch?.[1]?.trim();
  if (!rawGitDir || rawGitDir.includes('\0')) return [];

  const candidateGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(worktreeRoot, rawGitDir);
  const realGitDir = safeRealpathStrict(candidateGitDir);
  if (!realGitDir || SYSTEM_PROTECTED_ROOTS.has(realGitDir) || realGitDir === hostHomeDir) return [];
  if (path.basename(path.dirname(realGitDir)) !== 'worktrees') return [];
  if (!safeStatSync(realGitDir)?.isDirectory() || !safeStatSync(path.join(realGitDir, 'HEAD'))?.isFile()) {
    return [];
  }

  // Back-pointer verification: `<realGitDir>/gitdir` must resolve back to this worktree's `.git` file.
  const backPtrRaw = readSmallRegularFileSync(path.join(realGitDir, 'gitdir'))?.trim();
  if (!backPtrRaw || backPtrRaw.includes('\0')) return [];
  const resolvedBackPtr = safeRealpathStrict(path.resolve(realGitDir, backPtrRaw));
  const resolvedDotGit = safeRealpathStrict(dotGitPath);
  if (
    !resolvedBackPtr ||
    !resolvedDotGit ||
    (resolvedBackPtr !== resolvedDotGit && resolvedBackPtr !== worktreeRoot)
  ) {
    return [];
  }

  const roots: string[] = [realGitDir];
  const pushUniqueDir = (dir: string | null): void => {
    if (!dir || roots.includes(dir)) return;
    if (SYSTEM_PROTECTED_ROOTS.has(dir) || dir === hostHomeDir) return;
    if (safeStatSync(dir)?.isDirectory()) roots.push(dir);
  };

  const relCommon = readSmallRegularFileSync(path.join(realGitDir, 'commondir'))?.trim();
  if (!relCommon || relCommon.includes('\0')) return roots;
  const commonDir = safeRealpathStrict(path.resolve(realGitDir, relCommon));
  if (
    !commonDir ||
    SYSTEM_PROTECTED_ROOTS.has(commonDir) ||
    commonDir === hostHomeDir ||
    path.dirname(path.dirname(realGitDir)) !== commonDir ||
    !safeStatSync(path.join(commonDir, 'HEAD'))?.isFile() ||
    !safeStatSync(path.join(commonDir, 'objects'))?.isDirectory()
  ) {
    return roots;
  }

  const realObjects = safeRealpathStrict(path.join(commonDir, 'objects'));
  if (realObjects && isPathWithinOrEqual(realObjects, commonDir)) {
    pushUniqueDir(realObjects);
  }

  const primaryHead = readHeadBranchRefSync(commonDir);
  const pinnedPath = path.join(realGitDir, LEAF_PINNED_HEAD_FILENAME);
  const pinnedStat = safeLstatSync(pinnedPath);
  let authorizedRef: string | null = null;
  if (pinnedStat) {
    const pinnedRaw = readSmallRegularFileSync(pinnedPath)?.trim();
    authorizedRef = pinnedRaw ? validateScopedHeadsRef(pinnedRaw) : null;
  } else {
    authorizedRef = readHeadBranchRefSync(realGitDir);
  }
  if (authorizedRef && authorizedRef === primaryHead) {
    authorizedRef = null;
  }

  const exclusiveRef = authorizedRef ? parseExclusiveCodexHeadsRef(authorizedRef) : null;
  if (
    authorizedRef &&
    exclusiveRef &&
    isExclusiveCodexRefFreeOfSiblings(
      commonDir,
      authorizedRef,
      exclusiveRef.parentRefPrefix,
      realGitDir,
      primaryHead,
    )
  ) {
    // Only expose a verified exclusive per-worktree ref dir (depth >= 2 under `refs/heads/`,
    // e.g. `refs/heads/leaf/<worker>`), NEVER `refs/heads` or shared `refs/heads/leaf`.
    // Safely recreate the exclusive ref/log directory when `git pack-refs --all --prune` ran prior to launch.
    const realRefParent = prepareExclusiveCodexDirSync(
      commonDir,
      ['refs', 'heads'],
      exclusiveRef.parentSegments,
      exclusiveRef.ownBranchBase,
    );
    if (realRefParent) {
      pushUniqueDir(realRefParent);

      const realLogRefParent = prepareExclusiveCodexDirSync(
        commonDir,
        ['logs', 'refs', 'heads'],
        exclusiveRef.parentSegments,
        exclusiveRef.ownBranchBase,
      );
      if (realLogRefParent) {
        pushUniqueDir(realLogRefParent);
      }
    }
  }

  return roots;
}

