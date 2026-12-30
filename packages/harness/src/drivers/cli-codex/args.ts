import { hasModelFlagArg, stripOptionalQuotes, type HarnessEffort, type HarnessSandboxMode, type RuntimePermissionMode } from '../../contracts/driver.ts';
import { nonEmptyString as nonEmpty, stripModelPrefixes, type StreamJsonParsedLine } from '../stream-json-session.ts';
import { normalizeCodexCliEffort, CODEX_DEFAULT_CLI_ARGS, resolveCodexWorktreeWritableRoots, shouldAllowCodexWorkspaceNetwork, BARE_CODEX_ALIASES, type CodexExecCliArgsRequest } from './worktree.ts';
import { resolveAdditionalWritableDirs } from '../../../../platform/src/index.ts';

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

