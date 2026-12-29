// Pure Codex CLI argument, sandbox, and stream adapter helpers used by CLI fallback and OAR bridging.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LEAF_MOUNT_PIN_DIRNAME,
  SYSTEM_PROTECTED_ROOTS,
  hasOnlyOwnGitRefEntries,
  isPathWithinOrEqual,
  resolveAdditionalWritableDirs,
  safeRealpathStrict,
} from '../../../platform/src/index.ts';
import {
  hasModelFlagArg,
  isHarnessEffort,
  stripOptionalQuotes,
  type HarnessEffort,
  type HarnessSandboxMode,
  type RuntimePermissionMode,
} from '../contracts/driver.ts';
import {
  isManagedNonConfigFailureKind,
  isRetryableFailure,
  redactSecrets,
  type ClassifiedFailure,
  type HarnessFailureKind,
} from '../contracts/failure.ts';
import type { NormalizedToolInput, NormalizedToolOutput, RuntimeEventBody } from '../contracts/records.ts';
import { AGY_TOOL_OUTPUT_MAX_BYTES, capAgyToolOutputText, capWireValue, normalizeAgyUsage, sliceUtf8Prefix } from './agy-stream-json.ts';
import {
  asJsonObject as asObj, classifyStreamJsonWireError, nonEmptyString as nonEmpty, nonNegativeNumber as nonNegNum,
  parseStreamJsonObjectLine, stripModelPrefixes,
  type StreamJsonLineAdapter, type StreamJsonParsedLine,
} from './stream-json-session.ts';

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
const BARE_CODEX_ALIASES = new Set<string>([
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
  /** Enables Codex 0.179.0 persistent goals mode (`-c features.goals=true`). */
  readonly goals?: boolean;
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

export interface ResolveCodexWritableRootsOptions {
  readonly cwd?: string;
  readonly additionalWritableDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hostHomeDir?: string;
}

/**
 * Resolves the deduplicated list of verified extra writable roots for Codex `workspace-write`:
 * 1. Verified linked git-worktree metadata dirs from `cwd` (`resolveCodexWorktreeWritableRoots`).
 * 2. Caller-declared `additionalWritableDirs`, each strictly verified via
 *    `validateExistingWritableMountDirSync` (rejecting forbidden roots/system trees,
 *    traversals, sensitive paths, non-directories, and symlink components).
 * 3. Issue-scoped `env.LEAF_DELIVERABLES_DIR` (only when it strictly matches
 *    `<baseDir>/deliverables/<Ixxxx>` via `parseIssueDeliverablesDirPath` AND passes
 *    `validateExistingWritableMountDirSync`).
 */
export function resolveCodexWritableRoots(opts: ResolveCodexWritableRootsOptions): string[] {
  return [...new Set([
    ...resolveCodexWorktreeWritableRoots(opts.cwd, { hostHomeDir: opts.hostHomeDir }),
    ...resolveAdditionalWritableDirs(opts),
  ])];
}

export function hasExplicitCodexWritableRootsArg(args: readonly string[]): boolean {
  return args.some(
    (a) => a === '--add-dir' || a.startsWith('--add-dir=') || a.includes('sandbox_workspace_write.writable_roots'),
  );
}

export interface ParseCodexStreamLineOptions {
  readonly nowMs?: number;
  readonly contextWindow?: number;
  readonly finalText?: string;
}

export interface CodexParsedLineResult extends StreamJsonParsedLine {
  readonly itemId?: string;
  readonly itemType?: string;
  readonly itemPhase?: 'started' | 'updated' | 'completed';
  readonly itemMessagePhase?: string;
  readonly itemText?: string;
  readonly itemIsDelta?: boolean;
}

const CODEX_SENTINEL_MODELS = new Set<string>(['default', 'auto', 'none', 'mock']);

const CODEX_MODEL_PREFIXES = [
  'codex-exec-oneshot/', 'codex-exec/', 'codex-cli/',
  'oar-codex/', 'codex-oar/', 'codex-app-server/', 'codex-persistent/', 'codex/',
] as const;

export function normalizeCodexModelName(rawModel: string | null | undefined): string | undefined {
  return stripModelPrefixes(
    rawModel,
    (lower) =>
      BARE_CODEX_ALIASES.has(lower) ||
      CODEX_SENTINEL_MODELS.has(lower) ||
      lower.startsWith('mock/') ||
      lower.startsWith('delegate:') ||
      lower.startsWith('api:'),
    CODEX_MODEL_PREFIXES,
  );
}

function isCodexSandboxConfigAssignment(raw: string): boolean {
  const unwrapped = stripOptionalQuotes(raw);
  const eq = unwrapped.indexOf('=');
  const key = eq === -1 ? unwrapped : unwrapped.slice(0, eq);
  const normKey = stripOptionalQuotes(key).toLowerCase();
  return normKey === 'sandbox_mode' || normKey === 'sandbox_workspace_write' || normKey.startsWith('sandbox_workspace_write.');
}

function hasExplicitCodexSandboxArg(args: readonly string[]): boolean {
  for (const tok of args) {
    if (tok === '--') break;
    if (
      tok === '--sandbox' ||
      tok.startsWith('--sandbox=') ||
      tok === '-s' ||
      tok.startsWith('-s=') ||
      (tok.length > 2 && tok.startsWith('-s'))
    ) {
      return true;
    }
  }
  return false;
}

/** Clamps Codex CLI tokens for read-only / plan execution: strips sandbox bypass/write flags and forces `read-only`. */
export function clampCodexReadOnlyTokens(
  tokens: readonly string[],
  opts?: { readonly stripSandboxFlags?: boolean },
): { args: string[]; hasSandbox: boolean } {
  const out: string[] = [];
  let hasSandbox = false;
  const stripSandboxFlags = opts?.stripSandboxFlags === true;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (
      tok === '--dangerously-bypass-approvals-and-sandbox' ||
      tok.startsWith('--dangerously-bypass-approvals-and-sandbox=') ||
      tok === '--full-auto' ||
      tok.startsWith('--full-auto=') ||
      tok === '--approve-for-me' ||
      tok.startsWith('--approve-for-me=')
    ) {
      continue;
    }
    if (tok === '--add-dir') {
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (tok.startsWith('--add-dir=')) {
      continue;
    }
    if (tok === '-c' || tok === '--config') {
      if (i + 1 < tokens.length && isCodexSandboxConfigAssignment(tokens[i + 1]!)) {
        i += 1;
        continue;
      }
    } else if (tok.startsWith('-c=') && isCodexSandboxConfigAssignment(tok.slice(3))) {
      continue;
    } else if (tok.startsWith('--config=') && isCodexSandboxConfigAssignment(tok.slice(9))) {
      continue;
    } else if (tok.length > 2 && tok.startsWith('-c') && isCodexSandboxConfigAssignment(tok.slice(2))) {
      continue;
    }
    if (tok === '--sandbox' || tok === '-s') {
      if (i + 1 < tokens.length) i += 1;
      if (!stripSandboxFlags) {
        hasSandbox = true;
        out.push(tok, 'read-only');
      }
      continue;
    }
    if (tok.startsWith('--sandbox=')) {
      if (!stripSandboxFlags) {
        hasSandbox = true;
        out.push('--sandbox=read-only');
      }
      continue;
    }
    if (tok.startsWith('-s=')) {
      if (!stripSandboxFlags) {
        hasSandbox = true;
        out.push('-s=read-only');
      }
      continue;
    }
    if (tok.length > 2 && tok.startsWith('-s')) {
      if (!stripSandboxFlags) {
        hasSandbox = true;
        out.push('-sread-only');
      }
      continue;
    }
    out.push(tok);
  }
  return { args: out, hasSandbox };
}

function normalizeCodexImageArgs(imagePaths?: readonly string[]): string[] {
  if (!imagePaths || imagePaths.length === 0) return [];
  const out: string[] = [];
  for (const raw of imagePaths) {
    const clean = nonEmpty(raw);
    if (clean) out.push('--image', clean);
  }
  return out;
}

/** Inserts `--image <path>` flags into prebuilt `codex exec` argv without letting variadic `--image` swallow subcommands or prompts. */
export function appendCodexImageArgs(args: readonly string[], imagePaths?: readonly string[]): string[] {
  const imageArgs = normalizeCodexImageArgs(imagePaths);
  if (imageArgs.length === 0) return [...args];
  const dashDashIdx = args.indexOf('--');
  const searchEnd = dashDashIdx === -1 ? args.length : dashDashIdx;
  const searchStart = args[0] === 'exec' ? 1 : 0;
  let resumeIdx = -1;
  for (let i = searchStart; i < searchEnd; i += 1) {
    if (args[i] === 'resume') {
      resumeIdx = i;
      break;
    }
  }
  if (resumeIdx !== -1) {
    return [...args.slice(0, resumeIdx + 1), ...imageArgs, ...args.slice(resumeIdx + 1)];
  }
  if (args[0] === 'exec' && args.length > 1 && args[1]!.startsWith('-') && args[1] !== '-' && args[1] !== '--') {
    return ['exec', ...imageArgs, ...args.slice(1)];
  }
  if (dashDashIdx !== -1) {
    return [...args.slice(0, dashDashIdx), ...imageArgs, ...args.slice(dashDashIdx)];
  }
  if (args.length > 0 && args[args.length - 1] === '-') {
    return [...args.slice(0, -1), ...imageArgs, '-'];
  }
  return [...args, ...imageArgs];
}

export function buildCodexCliArgs(req: CodexExecCliArgsRequest): string[] {
  const resume = nonEmpty(req.resumeSessionId);
  const rendered = req.baseArgs ? [...req.baseArgs] : [...CODEX_DEFAULT_CLI_ARGS];
  const keepLast =
    rendered.length > 0 &&
    (req.preserveTrailingToken === true ||
      (req.preserveTrailingToken !== false && rendered[rendered.length - 1] === '-'));
  const trailingPromptToken = keepLast ? rendered[rendered.length - 1]! : undefined;
  let head = keepLast ? rendered.slice(0, -1) : rendered;
  let extraArgs = [...(req.extraArgs ?? [])];
  const imageArgs = normalizeCodexImageArgs(req.imagePaths);
  const headResumeIdx = head.indexOf('resume', head[0] === 'exec' ? 1 : 0);
  const willAppendResume = Boolean(resume && !req.skipResumeInjection && !head.includes(resume));
  if (imageArgs.length > 0 && headResumeIdx !== -1) {
    head = [...head.slice(0, headResumeIdx + 1), ...imageArgs, ...head.slice(headResumeIdx + 1)];
  }
  const injected: string[] = imageArgs.length > 0 && headResumeIdx === -1 && !willAppendResume ? [...imageArgs] : [];

  // Orthogonal sandboxMode + approval mapping (fail-closed: read_only ALWAYS wins over permissionMode,
  // custom baseArgs templates, and extraArgs).
  // Explicit safe baseline: NEVER omit `--sandbox` + `approval_policy="never"`, which would
  // degrade clean/new CODEX_HOME accounts (no config.toml) into read-only + on-request.
  const isReadOnly = req.sandboxMode === 'read_only' || req.interactionMode === 'plan';
  if (isReadOnly) {
    const headClamped = clampCodexReadOnlyTokens(head);
    const extraClamped = clampCodexReadOnlyTokens(extraArgs);
    head = headClamped.args;
    extraArgs = extraClamped.args;
    if (!headClamped.hasSandbox && !extraClamped.hasSandbox) {
      injected.push('--sandbox', 'read-only');
    }
  } else if (!hasExplicitCodexSandboxArg(head)) {
    if (req.sandboxMode === 'workspace_write') {
      injected.push('--sandbox', 'workspace-write');
    } else {
      injected.push('--sandbox', 'danger-full-access');
    }
  }
  if (!head.some((a) => a.includes('approval_policy'))) {
    if (isReadOnly || req.permissionMode !== 'supervised') {
      injected.push('-c', 'approval_policy="never"');
    }
  }
  const allowWorkspaceNetwork =
    req.allowWorkspaceNetwork !== undefined
      ? req.allowWorkspaceNetwork
      : shouldAllowCodexWorkspaceNetwork(req.env);
  if (
    !isReadOnly &&
    req.sandboxMode === 'workspace_write' &&
    allowWorkspaceNetwork &&
    !head.some((a) => a.includes('sandbox_workspace_write.network_access')) &&
    !extraArgs.some((a) => a.includes('sandbox_workspace_write.network_access'))
  ) {
    injected.push('-c', 'sandbox_workspace_write.network_access=true');
  }
  if (
    !isReadOnly &&
    req.sandboxMode === 'workspace_write' &&
    !hasExplicitCodexWritableRootsArg(head) &&
    !hasExplicitCodexWritableRootsArg(extraArgs)
  ) {
    const writableRoots = resolveCodexWritableRoots({
      cwd: req.cwd,
      additionalWritableDirs: req.additionalWritableDirs,
      env: req.env,
    });
    if (writableRoots.length > 0) {
      injected.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
    }
  }

  const model = normalizeCodexModelName(req.model);
  const modelFlag = req.modelFlag === undefined ? '--model' : req.modelFlag;
  if (model && modelFlag && !req.skipModelInjection && !hasModelFlagArg(head, modelFlag)) {
    injected.push(modelFlag, model);
  }

  const validEffort = normalizeCodexCliEffort(req.effort);
  if (
    validEffort &&
    !req.skipEffortInjection &&
    !head.some((a) => a.includes('model_reasoning_effort'))
  ) {
    injected.push('-c', `model_reasoning_effort="${validEffort}"`);
  }

  if (
    req.goals === true &&
    !head.some((a) => a.includes('features.goals')) &&
    !extraArgs.some((a) => a.includes('features.goals'))
  ) {
    injected.push('-c', 'features.goals=true');
  }
  const hasSubagentsArg =
    head.some((a) => a === '--subagents' || a === '--no-subagents') ||
    extraArgs.some((a) => a === '--subagents' || a === '--no-subagents');
  if (!hasSubagentsArg) {
    if (req.subagents === true) injected.push('--subagents');
    else if (req.subagents === false) injected.push('--no-subagents');
  }

  const trailing: string[] = [];
  if (willAppendResume && resume) {
    if (!head.includes('resume')) trailing.push('resume');
    if (imageArgs.length > 0 && headResumeIdx === -1) trailing.push(...imageArgs);
    trailing.push(resume);
  }

  const needsPromptSeparator =
    trailingPromptToken !== undefined &&
    trailingPromptToken !== '-' &&
    imageArgs.length > 0 &&
    headResumeIdx === -1 &&
    !willAppendResume &&
    injected.length === imageArgs.length &&
    extraArgs.length === 0 &&
    trailing.length === 0 &&
    !head.includes('--');

  return trailingPromptToken !== undefined
    ? [...head, ...injected, ...extraArgs, ...trailing, ...(needsPromptSeparator ? ['--'] : []), trailingPromptToken]
    : [...head, ...injected, ...extraArgs, ...trailing];
}

const NON_ASSISTANT_BLOCK_TYPES = new Set<string>([
  'reasoning', 'reasoning_text', 'thinking', 'thought', 'summary_text', 'redacted_thinking',
  'tool_use', 'tool_call', 'function_call',
]);

function extractItemText(item: Record<string, unknown>, kind: 'message' | 'reasoning'): { text: string; isDelta: boolean } {
  if (typeof item.text === 'string') return { text: item.text, isDelta: false };
  if (typeof item.delta === 'string') return { text: item.delta, isDelta: true };
  if (typeof item.content === 'string') return { text: item.content, isDelta: false };
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const block of item.content) {
      const b = asObj(block);
      if (!b || typeof b.text !== 'string') continue;
      if (kind === 'message') {
        const bt = typeof b.type === 'string' ? b.type.trim().toLowerCase() : '';
        if (bt && NON_ASSISTANT_BLOCK_TYPES.has(bt)) continue;
      }
      parts.push(b.text);
    }
    if (parts.length > 0) return { text: parts.join(''), isDelta: false };
  }
  if (kind === 'reasoning') {
    if (typeof item.summary === 'string') return { text: item.summary, isDelta: false };
    if (Array.isArray(item.summary)) {
      const parts: string[] = [];
      for (const s of item.summary) {
        if (typeof s === 'string') parts.push(s);
        else {
          const b = asObj(s);
          if (b && typeof b.text === 'string') parts.push(b.text);
        }
      }
      if (parts.length > 0) return { text: parts.join('\n'), isDelta: false };
    }
  }
  return { text: '', isDelta: false };
}

function mapCodexErrorCodeToKind(code: string): { kind?: HarnessFailureKind; httpStatus?: number } {
  switch (code) {
    case 'contextWindowExceeded':
      return { kind: 'context_length' };
    case 'usageLimitExceeded':
      return { kind: 'quota' };
    case 'rateLimitExceeded':
      return { kind: 'rate_limited', httpStatus: 429 };
    case 'serverOverloaded':
    case 'policyCapacityUnavailable':
    case 'flexUnavailable':
    case 'responseTooManyFailedAttempts':
      return { kind: 'overloaded' };
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
      return { kind: 'provider' };
    case 'modelNotFound':
      return { kind: 'model_unavailable', httpStatus: 404 };
    case 'unauthorized':
      return { kind: 'auth', httpStatus: 401 };
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
    case 'sessionBudgetExceeded':
      return { kind: 'billing' };
    case 'internalServerError':
      return { kind: 'provider', httpStatus: 500 };
    default:
      return {};
  }
}

function extractCodexErrorInfo(
  obj: Record<string, unknown>,
  nested: Record<string, unknown> | null,
): { kind?: HarnessFailureKind; code?: string; httpStatus?: number; additionalDetails?: string; timing?: Record<string, unknown> } {
  const additionalDetails =
    nonEmpty(obj.additionalDetails) ??
    nonEmpty(obj.additional_details) ??
    nonEmpty(nested?.additionalDetails) ??
    nonEmpty(nested?.additional_details) ??
    undefined;
  const data = asObj(nested?.data) ?? asObj(obj.data);
  const rawInfo =
    obj.codexErrorInfo ?? obj.codex_error_info ?? nested?.codexErrorInfo ?? nested?.codex_error_info ??
    data?.codexErrorInfo ?? data?.codex_error_info;
  if (typeof rawInfo === 'string' && rawInfo.trim()) {
    const code = rawInfo.trim();
    const mapped = mapCodexErrorCodeToKind(code);
    return {
      code,
      ...(mapped.kind ? { kind: mapped.kind } : {}),
      ...(mapped.httpStatus !== undefined ? { httpStatus: mapped.httpStatus } : {}),
      ...(additionalDetails ? { additionalDetails } : {}),
    };
  }
  const infoObj = asObj(rawInfo);
  if (infoObj) {
    for (const [variant, rawVal] of Object.entries(infoObj)) {
      const inner = asObj(rawVal);
      const httpStatus = nonNegNum(inner?.httpStatusCode ?? inner?.http_status_code);
      const mapped = mapCodexErrorCodeToKind(variant);
      const effectiveHttpStatus = httpStatus ?? mapped.httpStatus;
      return {
        code: variant,
        timing: inner ?? infoObj,
        ...(mapped.kind ? { kind: mapped.kind } : {}),
        ...(effectiveHttpStatus !== undefined ? { httpStatus: effectiveHttpStatus } : {}),
        ...(additionalDetails ? { additionalDetails } : {}),
      };
    }
  }
  return additionalDetails ? { additionalDetails } : {};
}

function classifyCodexError(
  obj: Record<string, unknown>,
  nowMs: number,
  fallbackMsg?: string,
  inferredHttpStatus?: number,
): ClassifiedFailure {
  const nested = asObj(obj.error);
  const info = extractCodexErrorInfo(obj, nested);
  const effectiveStatus = inferredHttpStatus ?? info.httpStatus;

  // Include additionalDetails BEFORE wire classification so reset delays, auth, account_fatal,
  // and session_lost heuristics evaluate the full diagnostic text, and redactSecrets covers the
  // entire combined message (never re-append unredacted additionalDetails after redaction).
  let wireObj = obj;
  let effectiveFallbackMsg = fallbackMsg;
  let detailsIncludedInWireMsg = false;
  if (info.additionalDetails) {
    const details = info.additionalDetails;
    if (typeof obj.message === 'string' && obj.message.trim()) {
      if (!obj.message.includes(details)) {
        wireObj = { ...obj, message: `${obj.message.trim()} (${details})` };
      }
      detailsIncludedInWireMsg = true;
    } else if (typeof obj.error === 'string' && obj.error.trim()) {
      if (!obj.error.includes(details)) {
        wireObj = { ...obj, error: `${obj.error.trim()} (${details})` };
      }
      detailsIncludedInWireMsg = true;
    } else if (nested && typeof nested.message === 'string' && nested.message.trim()) {
      if (!nested.message.includes(details)) {
        wireObj = { ...obj, error: { ...nested, message: `${nested.message.trim()} (${details})` } };
      }
      detailsIncludedInWireMsg = true;
    } else if (effectiveFallbackMsg && effectiveFallbackMsg.trim()) {
      if (!effectiveFallbackMsg.includes(details)) {
        effectiveFallbackMsg = `${effectiveFallbackMsg.trim()} (${details})`;
      }
      detailsIncludedInWireMsg = true;
    } else {
      effectiveFallbackMsg = details;
      detailsIncludedInWireMsg = true;
    }
  }

  let base = classifyStreamJsonWireError(wireObj, nowMs, {
    fallbackMsg: effectiveFallbackMsg,
    fallbackHttpStatus: effectiveStatus,
    fallbackCode: info.code,
    timing: info.timing,
  });
  const lockedFatal = base.kind === 'account_fatal' && base.explicitAccountFatal === true;
  const canOverrideBase =
    !lockedFatal &&
    base.kind !== 'session_lost' &&
    base.kind !== 'cwd_mismatch' &&
    base.kind !== 'session_poisoned' &&
    base.kind !== 'cancelled' &&
    (base.kind === 'unknown' ||
      base.kind === 'runtime_exited' ||
      base.kind === 'provider' ||
      (info.kind !== 'provider' && (base.kind === 'account_fatal' || base.kind === 'auth')));
  if (info.kind && canOverrideBase) {
    const stripInvalidRequest = isManagedNonConfigFailureKind(info.kind);
    const {
      invalidRequest: prevInvalidRequest,
      explicitAccountFatal: _prevExplicitFatal,
      ...restBase
    } = base;
    base = {
      ...restBase,
      kind: info.kind,
      retryable: isRetryableFailure(info.kind),
      ...(!stripInvalidRequest && prevInvalidRequest ? { invalidRequest: true } : {}),
      ...(info.code && !base.code ? { code: info.code } : {}),
      ...(info.httpStatus !== undefined && base.httpStatus === undefined ? { httpStatus: info.httpStatus } : {}),
    };
  } else if (isManagedNonConfigFailureKind(base.kind) && base.invalidRequest) {
    const { invalidRequest: _ignoredInvalid, ...restBase } = base;
    base = restBase;
  }
  if (info.additionalDetails && !detailsIncludedInWireMsg) {
    const redactedDetails = redactSecrets(info.additionalDetails).trim();
    if (redactedDetails && !base.message.includes(redactedDetails)) {
      return { ...base, message: redactSecrets(`${base.message} (${redactedDetails})`) };
    }
  }
  return base;
}

function formatFileChanges(item: Record<string, unknown>): { filePath?: string; summary?: string } {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const paths: string[] = [];
  for (const c of changes) {
    const rec = asObj(c);
    const p = nonEmpty(rec?.path) ?? nonEmpty(rec?.file_path);
    if (p) paths.push(rec?.kind ? `${String(rec.kind)}:${p}` : p);
  }
  const rawPath = nonEmpty(asObj(changes[0])?.path) ?? nonEmpty(item.path);
  const firstPath = rawPath ? capAgyToolOutputText(rawPath) : undefined;
  const summary = paths.length > 0 ? sliceUtf8Prefix(paths.join(', '), 160) : firstPath;
  return { ...(firstPath ? { filePath: firstPath } : {}), ...(summary ? { summary } : {}) };
}

function formatOutputText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return capAgyToolOutputText(raw, AGY_TOOL_OUTPUT_MAX_BYTES);
  if (Array.isArray(raw)) {
    const joined = raw
      .map((b) => (typeof b === 'string' ? b : asObj(b)?.text && typeof asObj(b)?.text === 'string' ? String(asObj(b)!.text) : ''))
      .filter(Boolean)
      .join('\n');
    if (joined) return capAgyToolOutputText(joined, AGY_TOOL_OUTPUT_MAX_BYTES);
  }
  const rec = asObj(raw);
  if (rec) {
    const direct =
      typeof rec.aggregated_output === 'string' ? rec.aggregated_output
        : typeof rec.stdout === 'string' ? rec.stdout
          : typeof rec.output === 'string' ? rec.output
            : typeof rec.text === 'string' ? rec.text
              : typeof rec.content === 'string' ? rec.content : undefined;
    if (direct !== undefined) return capAgyToolOutputText(direct, AGY_TOOL_OUTPUT_MAX_BYTES);
    if (Array.isArray(rec.content)) {
      const joined = rec.content.map((b) => (asObj(b)?.text && typeof asObj(b)?.text === 'string' ? String(asObj(b)!.text) : '')).filter(Boolean).join('\n');
      if (joined) return capAgyToolOutputText(joined, AGY_TOOL_OUTPUT_MAX_BYTES);
    }
  }
  if (raw !== undefined && raw !== null) {
    try { return capAgyToolOutputText(JSON.stringify(raw), AGY_TOOL_OUTPUT_MAX_BYTES); } catch { /* ignore */ }
  }
  return undefined;
}

/** Pure NDJSON line parser normalizing `codex exec --json` frames into RuntimeEventBody[]. */
export function parseCodexStreamLine(line: string, opts: ParseCodexStreamLineOptions = {}): CodexParsedLineResult {
  const nowMs = opts.nowMs ?? Date.now();
  const decoded = parseStreamJsonObjectLine(line, 'codex');
  if (!decoded.ok) return decoded.result;
  const obj = decoded.obj;

  const kind = typeof obj.type === 'string' ? obj.type : '';
  const events: RuntimeEventBody[] = [];

  if (kind === 'thread.started') {
    const tid = nonEmpty(obj.thread_id) ?? nonEmpty(obj.threadId) ?? nonEmpty(obj.session_id) ?? undefined;
    if (tid) events.push({ type: 'session_opened', externalSessionId: tid, resumed: Boolean(obj.resumed) });
    return { frameType: 'codex/thread.started', native: obj, events, sessionReady: true, ...(tid ? { externalSessionId: tid } : {}) };
  }

  if (kind === 'turn.started') {
    return { frameType: 'codex/turn.started', native: obj, events, promptAccepted: true };
  }

  if (kind === 'item.started' || kind === 'item.updated' || kind === 'item.completed') {
    const phase = kind === 'item.started' ? 'started' : kind === 'item.updated' ? 'updated' : 'completed';
    const item = asObj(obj.item);
    if (!item) return { frameType: `codex/${kind}`, native: obj, events, itemPhase: phase };
    const itemType = nonEmpty(item.type) ?? 'unknown';
    const itemId = nonEmpty(item.id) ?? `${itemType}:0`;

    if (itemType === 'agent_message' || itemType === 'message') {
      const role = nonEmpty(item.role)?.toLowerCase();
      if (role === 'user' || role === 'system') {
        return { frameType: `codex/${kind}:${itemType}`, native: obj, events, itemId, itemType, itemPhase: phase };
      }
      const itemMessagePhase = nonEmpty(item.phase)?.toLowerCase() ?? undefined;
      const { text, isDelta } = extractItemText(item, 'message');
      if (text) events.push({ type: 'text_delta', text });
      return {
        frameType: `codex/${kind}:${itemType}`,
        native: obj,
        events,
        itemId,
        itemType,
        itemPhase: phase,
        ...(itemMessagePhase ? { itemMessagePhase } : {}),
        itemText: text,
        itemIsDelta: isDelta,
      };
    }

    if (itemType === 'reasoning') {
      const { text, isDelta } = extractItemText(item, 'reasoning');
      if (text) events.push({ type: 'thinking_delta', text });
      return { frameType: `codex/${kind}:reasoning`, native: obj, events, itemId, itemType, itemPhase: phase, itemText: text, itemIsDelta: isDelta };
    }

    if (itemType === 'command_execution') {
      const cmd = nonEmpty(item.command) ?? (Array.isArray(item.command) ? item.command.map(String).join(' ') : undefined);
      if (phase === 'started') {
        const input: NormalizedToolInput = { raw: capWireValue(item), ...(cmd ? { command: capAgyToolOutputText(cmd), summary: sliceUtf8Prefix(cmd, 160) } : {}) };
        events.push({ type: 'tool_started', callId: itemId, toolName: 'bash', writing: true, input });
      } else if (phase === 'completed') {
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : typeof item.exitCode === 'number' ? item.exitCode : undefined;
        const stdout = typeof item.aggregated_output === 'string'
          ? capAgyToolOutputText(item.aggregated_output, AGY_TOOL_OUTPUT_MAX_BYTES)
          : formatOutputText(item.output ?? item.stdout);
        const isError = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0) || Boolean(item.is_error);
        const output: NormalizedToolOutput = {
          raw: capWireValue(item), isError,
          ...(stdout !== undefined ? { stdout } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
        events.push({ type: 'tool_ended', callId: itemId, toolName: 'bash', output });
      }
      return { frameType: `codex/${kind}:command_execution`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'file_change') {
      const fc = formatFileChanges(item);
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName: 'file_change', writing: true, input: { raw: capWireValue(item), ...fc } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.is_error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName: 'file_change',
          output: { raw: capWireValue(item), isError, ...(fc.summary ? { stdout: fc.summary, summary: fc.summary } : {}) },
        });
      }
      return { frameType: `codex/${kind}:file_change`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'mcp_tool_call') {
      const server = nonEmpty(item.server);
      const tool = nonEmpty(item.tool) ?? nonEmpty(item.name) ?? 'mcp_tool';
      const toolName = server ? `${server}:${tool}` : tool;
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName, writing: false, input: { raw: capWireValue(item.arguments ?? item.input ?? item) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.error) || Boolean(item.is_error);
        const stdout = formatOutputText(item.result ?? item.output ?? item.error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName,
          output: { raw: capWireValue(item.result ?? item.output ?? item.error ?? item), isError, ...(stdout !== undefined ? { stdout } : {}) },
        });
      }
      return { frameType: `codex/${kind}:mcp_tool_call`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'web_search') {
      const query = nonEmpty(item.query) ?? undefined;
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName: 'web_search', writing: false, input: { raw: capWireValue(item), ...(query ? { summary: sliceUtf8Prefix(query, 160) } : {}) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.is_error);
        const stdout = formatOutputText(item.result ?? item.results ?? query);
        events.push({
          type: 'tool_ended', callId: itemId, toolName: 'web_search',
          output: { raw: capWireValue(item), isError, ...(stdout !== undefined ? { stdout } : {}), ...(query ? { summary: sliceUtf8Prefix(query, 160) } : {}) },
        });
      }
      return { frameType: `codex/${kind}:web_search`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'dynamic_tool_call') {
      const toolName = nonEmpty(item.tool) ?? nonEmpty(item.name) ?? 'dynamic_tool';
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName, writing: false, input: { raw: capWireValue(item.arguments ?? item.input ?? item) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || item.success === false || Boolean(item.error) || Boolean(item.is_error);
        const stdout = formatOutputText(item.contentItems ?? item.content_items ?? item.result ?? item.output ?? item.error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName,
          output: { raw: capWireValue(item.contentItems ?? item.content_items ?? item.result ?? item.output ?? item.error ?? item), isError, ...(stdout !== undefined ? { stdout } : {}) },
        });
      }
      return { frameType: `codex/${kind}:dynamic_tool_call`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'context_compaction') {
      events.push({ type: 'compaction_updated', phase: phase === 'completed' ? 'completed' : 'started' });
      return { frameType: `codex/${kind}:context_compaction`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'error') {
      const failure = classifyCodexError(item, nowMs);
      return { frameType: `codex/${kind}:error`, native: obj, events, failure, itemId, itemType, itemPhase: phase };
    }

    return { frameType: `codex/${kind}:${itemType}`, native: obj, events, itemId, itemType, itemPhase: phase };
  }

  if (kind === 'turn.completed') {
    const usage = normalizeAgyUsage(obj.usage, obj.total_cost_usd ?? obj.cost_usd, {
      cacheSemantics: 'subset',
      usageKind: 'turn_total',
    });
    if (usage) {
      events.push({
        type: 'usage_updated',
        usage,
        usageKind: 'turn_total',
        ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
        ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
      });
    }
    const finalText = typeof obj.final_response === 'string' && obj.final_response.trim()
      ? obj.final_response
      : opts.finalText;
    events.push({ type: 'turn_ended', outcome: 'completed', ...(finalText !== undefined ? { finalText } : {}) });
    return { frameType: 'codex/turn.completed', native: obj, events };
  }

  if (kind === 'error') {
    const nested = asObj(obj.error);
    const errMsg =
      nonEmpty(obj.message) ??
      (typeof obj.error === 'string' ? nonEmpty(obj.error) : null) ??
      nonEmpty(nested?.message);
    if (errMsg && RECONNECTING_RE.test(errMsg)) {
      const bareStatusMatch = /(?:^|[\s(:[,])(401|402|403|429)(?=$|[\s):,\]])/.exec(errMsg);
      const inferredStatus = bareStatusMatch ? Number(bareStatusMatch[1]) : undefined;
      const probeFailure = classifyCodexError(obj, nowMs, undefined, inferredStatus);
      const isSwallowForbidden =
        probeFailure.kind === 'account_fatal' ||
        probeFailure.kind === 'auth' ||
        probeFailure.kind === 'billing' ||
        probeFailure.kind === 'quota' ||
        probeFailure.kind === 'rate_limited' ||
        probeFailure.kind === 'model_unavailable' ||
        probeFailure.kind === 'context_length' ||
        probeFailure.kind === 'session_poisoned' ||
        probeFailure.kind === 'session_lost' ||
        probeFailure.kind === 'cwd_mismatch' ||
        probeFailure.kind === 'cancelled' ||
        (probeFailure.httpStatus !== undefined && probeFailure.httpStatus >= 400 && probeFailure.httpStatus < 500);
      if (isSwallowForbidden) {
        events.push({ type: 'turn_ended', outcome: probeFailure.kind === 'cancelled' ? 'cancelled' : 'failed', failure: probeFailure });
        return { frameType: 'codex/error', native: obj, events, failure: probeFailure };
      }
      const m = RECONNECT_ATTEMPT_RE.exec(errMsg);
      const attempt = m ? Number(m[1]) : undefined;
      events.push({
        type: 'provider_retry',
        active: true,
        message: redactSecrets(errMsg),
        ...(attempt !== undefined && Number.isFinite(attempt) ? { attempt } : {}),
      });
      return { frameType: 'codex/reconnecting', native: obj, events };
    }
  }

  if (kind === 'turn.failed' || kind === 'error') {
    const failure = classifyCodexError(obj, nowMs);
    events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    return { frameType: `codex/${kind}`, native: obj, events, failure };
  }

  return { frameType: kind ? `codex/${kind}` : 'codex/json', native: obj, events };
}

interface CodexMessageSegment {
  readonly itemId: string;
  phase?: string;
  text: string;
  readonly toolEpoch: number;
}

/** Stateful per-turn line adapter deduplicating streamed item text/reasoning and tracking finalText. */
export function createCodexStreamLineAdapter(opts: Pick<ParseCodexStreamLineOptions, 'contextWindow'> = {}): StreamJsonLineAdapter {
  let announcedSid: string | null = null;
  const streamedTextByItem = new Map<string, string>();
  const streamedReasoningByItem = new Map<string, string>();
  let messageSegments: CodexMessageSegment[] = [];
  const activeSegmentByItemId = new Map<string, CodexMessageSegment>();
  let toolEpoch = 0;

  const resetTurnTextState = (): void => {
    streamedTextByItem.clear();
    streamedReasoningByItem.clear();
    messageSegments = [];
    activeSegmentByItemId.clear();
    toolEpoch = 0;
  };

  const resolveFinalText = (): string | undefined => {
    const nonEmptySegments = messageSegments.filter((s) => s.text.trim().length > 0);
    if (nonEmptySegments.length === 0) {
      const rawNonEmpty = messageSegments.filter((s) => s.text.length > 0);
      return rawNonEmpty.length > 0 ? rawNonEmpty[rawNonEmpty.length - 1]!.text : undefined;
    }
    const finalAnswers = nonEmptySegments.filter((s) => s.phase === 'final_answer');
    if (finalAnswers.length > 0) {
      return finalAnswers[finalAnswers.length - 1]!.text;
    }
    const postTool = toolEpoch > 0 ? nonEmptySegments.filter((s) => s.toolEpoch === toolEpoch) : nonEmptySegments;
    const candidates = postTool.length > 0 ? postTool : nonEmptySegments;
    const nonCommentary = candidates.filter((s) => s.phase !== 'commentary');
    const preferred = nonCommentary.length > 0 ? nonCommentary : candidates;
    return preferred[preferred.length - 1]!.text;
  };

  const getOrCreateMessageSegment = (itemId: string, phase?: string): CodexMessageSegment => {
    let seg = activeSegmentByItemId.get(itemId);
    if (!seg) {
      seg = { itemId, ...(phase ? { phase } : {}), text: '', toolEpoch };
      messageSegments.push(seg);
      activeSegmentByItemId.set(itemId, seg);
    } else if (phase) {
      seg.phase = phase;
    }
    return seg;
  };

  const computeSuffix = (store: Map<string, string>, itemId: string, text: string, isDelta: boolean): string => {
    if (!text) return '';
    const prev = store.get(itemId) ?? '';
    if (isDelta) {
      store.set(itemId, prev + text);
      return text;
    }
    if (text.startsWith(prev)) {
      const suffix = text.slice(prev.length);
      store.set(itemId, text);
      return suffix;
    }
    // Non-prefix snapshot rewrite: never emit text.slice(prev.length), which produces duplicated/garbled deltas.
    return '';
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = parseCodexStreamLine(line, { nowMs, contextWindow: opts.contextWindow, finalText: resolveFinalText() });
      const events: RuntimeEventBody[] = [];

      if (parsed.frameType === 'codex/turn.started') {
        resetTurnTextState();
      }

      const isAgentMessage = parsed.itemType === 'agent_message' || parsed.itemType === 'message';
      if (isAgentMessage && parsed.itemId && parsed.itemMessagePhase) {
        getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
      }

      for (const ev of parsed.events) {
        if (ev.type === 'session_opened') {
          if (announcedSid === ev.externalSessionId && !ev.resumed) continue;
          announcedSid = ev.externalSessionId;
          events.push(ev);
          continue;
        }
        if (ev.type === 'tool_started' || ev.type === 'tool_ended') {
          toolEpoch += 1;
          events.push(ev);
          continue;
        }
        if (ev.type === 'text_delta' && parsed.itemId && isAgentMessage) {
          const suffix = computeSuffix(streamedTextByItem, parsed.itemId, ev.text, Boolean(parsed.itemIsDelta));
          const seg = getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
          seg.text = parsed.itemIsDelta ? (streamedTextByItem.get(parsed.itemId) ?? `${seg.text}${ev.text}`) : ev.text;
          if (suffix) events.push({ ...ev, text: suffix });
          continue;
        }
        if (ev.type === 'thinking_delta' && parsed.itemId && parsed.itemType === 'reasoning') {
          const suffix = computeSuffix(streamedReasoningByItem, parsed.itemId, ev.text, Boolean(parsed.itemIsDelta));
          if (suffix) events.push({ ...ev, text: suffix });
          continue;
        }
        events.push(ev);
      }

      if (parsed.itemPhase === 'completed' && parsed.itemId) {
        if (isAgentMessage) {
          if (parsed.itemText !== undefined && parsed.itemText.length > 0) {
            const seg = getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
            if (!seg.text) seg.text = parsed.itemText;
          }
          streamedTextByItem.delete(parsed.itemId);
          activeSegmentByItemId.delete(parsed.itemId);
        } else if (parsed.itemType === 'reasoning') {
          streamedReasoningByItem.delete(parsed.itemId);
        }
      }

      if (parsed.frameType === 'codex/turn.completed') {
        resetTurnTextState();
      }

      return { ...parsed, events };
    },
  };
}
