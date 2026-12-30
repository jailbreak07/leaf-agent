import { isAgyNoEffortModel, resolveAdditionalWritableDirs } from '../../../../platform/src/index.ts';
import { isHarnessEffort, type HarnessEffort, type HarnessOpenOptions } from '../../contracts/driver.ts';
import { agyModelHasPinnedEffort } from '../../drivers/agy-stream-json.ts';
import { CLAUDE_RO_DISALLOWED, claudeReadOnlyArgs, clampClaudeReadOnlyTokens, isClaudeNoEffortModel } from '../../drivers/cli-claude.ts';
import { hasExplicitCodexWritableRootsArg, resolveCodexWritableRoots } from '../../drivers/cli-codex.ts';

// Matches upstream @botiverse/oar/dist/runtimes/claude/effort.js (`CLAUDE_EFFORT_LEVELS`).
const VALID_CLAUDE_EFFORTS = new Set<HarnessEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
// Matches Codex Responses API / 0.179.0 scale (`'none'` omitted at bridge layer so models without `none` never crash open/turn).
const VALID_CODEX_EFFORTS = new Set<HarnessEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
// ACP & other OAR runtimes (`antigravity`, `opencode`, `devin`, etc.): `'none'` is Leaf's off/unset choice and `'persistent'` is Codex-only.
const VALID_ACP_OAR_EFFORTS = new Set<HarnessEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const RUNTIME_MODEL_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  claude: ['claude-stream-json/', 'claude-oneshot/', 'claude-code/', 'claude-cli/', 'oar-claude/', 'claude-oar/', 'claude-persistent/', 'claude/'],
  codex: ['codex-exec-oneshot/', 'codex-exec/', 'codex-cli/', 'oar-codex/', 'codex-oar/', 'codex-app-server/', 'codex-persistent/', 'codex/'],
  antigravity: ['antigravity-acp/', 'antigravity/', 'agy-stream-json/', 'agy-cli/', 'agy-acp/', 'agy-oar/', 'oar-agy/', 'agy/'],
  opencode: ['opencode-acp/', 'opencode-oar/', 'oar-opencode/', 'opencode/'],
  devin: ['devin-acp/', 'devin-cli/', 'devin-oar/', 'oar-devin/', 'devin/'],
  kimi: ['kimi-acp/', 'kimi-cli/', 'kimi-oar/', 'oar-kimi/', 'kimi/'],
  pi: ['pi-rpc/', 'pi-cli/', 'pi-oar/', 'oar-pi/', 'pi/'],
};

const BARE_MODEL_ALIASES: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: new Set(['claude', 'claude-code', 'claude-cli', 'oar-claude', 'claude-oar', 'claude-persistent', 'claude-stream-json', 'claude-oneshot']),
  codex: new Set(['codex', 'codex-cli', 'codex-exec', 'codex-exec-oneshot', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent']),
  antigravity: new Set(['agy', 'agy-cli', 'agy-acp', 'agy-oar', 'oar-agy', 'antigravity', 'antigravity-acp', 'agy-stream-json']),
  opencode: new Set(['opencode', 'opencode-acp', 'opencode-oar', 'oar-opencode']),
  devin: new Set(['devin', 'devin-cli', 'devin-acp', 'devin-oar', 'oar-devin']),
  kimi: new Set(['kimi', 'kimi-cli', 'kimi-acp', 'kimi-oar', 'oar-kimi', 'kimi-oneshot']),
  pi: new Set(['pi', 'pi-cli', 'pi-rpc', 'pi-oar', 'oar-pi']),
};

const SENTINEL_OAR_MODELS = new Set(['default', 'auto', 'none', 'mock']);

/** Strips Leaf driver prefixes and suppresses bare/default/foreign aliases before passing `model` to upstream OAR. */
export function normalizeOarModelName(
  runtimeId: string,
  rawModel: string | null | undefined,
): string | undefined {
  if (typeof rawModel !== 'string') return undefined;
  let cur = rawModel.trim();
  const bareSet = BARE_MODEL_ALIASES[runtimeId];
  const prefixes = RUNTIME_MODEL_PREFIXES[runtimeId] ?? [`oar-${runtimeId}/`, `${runtimeId}/`];
  while (cur) {
    const lower = cur.toLowerCase();
    if (SENTINEL_OAR_MODELS.has(lower) || lower.startsWith('mock/') || lower.startsWith('delegate:') || lower.startsWith('api:')) {
      return undefined;
    }
    if (bareSet?.has(lower) || lower === runtimeId || lower === `oar-${runtimeId}`) return undefined;
    let stripped = false;
    for (const prefix of prefixes) {
      if (lower.startsWith(prefix)) {
        cur = cur.slice(prefix.length).trim();
        stripped = true;
        break;
      }
    }
    if (stripped) continue;
    // Suppress prefixes explicitly belonging to a DIFFERENT runtime (e.g. `agy/...` when running `claude`).
    for (const [otherRuntime, otherPrefixes] of Object.entries(RUNTIME_MODEL_PREFIXES)) {
      if (otherRuntime === runtimeId) continue;
      if (otherPrefixes.some((prefix) => lower.startsWith(prefix))) return undefined;
      if (BARE_MODEL_ALIASES[otherRuntime]?.has(lower)) return undefined;
    }
    return cur;
  }
  return undefined;
}

export function normalizeOarEffort(
  runtimeId: string,
  effort: HarnessEffort | undefined,
  model?: string | null,
): string | undefined {
  if (!effort || !isHarnessEffort(effort)) return undefined;
  if (effort === 'none') return undefined;
  if (runtimeId === 'claude') {
    if (isClaudeNoEffortModel(model)) return undefined;
    return VALID_CLAUDE_EFFORTS.has(effort) ? effort : undefined;
  }
  if (runtimeId === 'codex') {
    return VALID_CODEX_EFFORTS.has(effort) ? effort : undefined;
  }
  if (runtimeId === 'antigravity') {
    const normalizedModel = normalizeOarModelName('antigravity', model);
    if (isAgyNoEffortModel(normalizedModel)) return undefined;
    if (agyModelHasPinnedEffort(normalizedModel)) return undefined;
    return VALID_ACP_OAR_EFFORTS.has(effort) ? effort : undefined;
  }
  return VALID_ACP_OAR_EFFORTS.has(effort) ? effort : undefined;
}

export function buildModelAndMcpOptions(runtimeId: string, options: HarnessOpenOptions) {
  const normalizedModel = normalizeOarModelName(runtimeId, options.model);
  const normalizedEffort = normalizeOarEffort(runtimeId, options.effort, normalizedModel);
  const effortFallback =
    normalizedEffort !== undefined
      ? options.effortFallback ?? (runtimeId === 'claude' ? 'lower' : undefined)
      : undefined;
  const forkOption =
    options.fork === true
      ? {}
      : options.fork && typeof options.fork === 'object'
        ? options.fork
        : undefined;
  const mcpServers =
    options.mcpServers && options.mcpServers.length > 0
      ? options.mcpServers.map((s) =>
          s.transport === 'stdio'
            ? {
                name: s.name,
                command: s.command ?? '',
                ...(s.args ? { args: [...s.args] } : {}),
                ...(s.env ? { env: { ...s.env } } : {}),
              }
            : {
                name: s.name,
                type: 'http' as const,
                url: s.url ?? '',
                ...(s.headers ? { headers: { ...s.headers } } : {}),
              },
        )
      : undefined;
  return { normalizedModel, normalizedEffort, effortFallback, forkOption, mcpServers };
}

// OAR adds --permission-prompts none for explicit modes. Claude applies allow
// rules first. Keep read-only workers able to inspect context and report back
// without pre-approving arbitrary shell commands or changing explicit plans.
const CLAUDE_REVIEW_COMMANDS = [
  'ctx show', 'ctx search', 'ctx issue list', 'ctx status', 'ctx inbox', 'ctx ps', 'ctx log', 'ctx post',
];
const CLAUDE_WORKSPACE_COMMANDS = ['ctx', 'git add', 'git commit', 'npm test', 'npm run'];

export function buildClaudePermissionAndToolOptions(
  options: HarnessOpenOptions,
  effectiveSandboxMode: HarnessOpenOptions['sandboxMode'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const isReadOnlyOrPlan = effectiveSandboxMode === 'read_only';
  let extra = [...(options.extraArgs ?? [])];
  const disallowed = new Set(options.disallowedTools);
  const directories = new Set(options.additionalDirectories);
  const explicitTools = extra.some((a) => /^--allowed(?:Tools|-tools)(?:=|$)/.test(a));
  const allowCommands = (commands: readonly string[]) => {
    if (explicitTools) return;
    const shells = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
    extra.push('--allowedTools', ...shells.flatMap((shell) =>
      commands.map((cmd) => `${shell}(${cmd} *)`)));
  };
  if (isReadOnlyOrPlan) {
    const clamped = clampClaudeReadOnlyTokens(extra, options.disallowedTools);
    extra = clamped.args;
    if (!clamped.hasPermMode) {
      if (options.interactionMode === 'plan' || options.permissionMode === 'supervised' || explicitTools) {
        extra.push('--permission-mode', 'plan');
      } else {
        extra.push('--permission-mode', 'dontAsk');
        allowCommands(CLAUDE_REVIEW_COMMANDS);
      }
    }
    for (const tool of CLAUDE_RO_DISALLOWED) disallowed.add(tool);
  } else {
    const hasExplicitPermFlag = extra.some((a) => {
      const flag = a.split('=', 1)[0];
      return flag === '--permission-mode' || flag === '--dangerously-skip-permissions';
    });
    if (!hasExplicitPermFlag) {
      if (options.permissionMode === 'supervised') {
        extra.push('--permission-mode', 'default');
      } else if (effectiveSandboxMode === 'workspace_write' || options.permissionMode === 'accept_edits') {
        extra.push('--permission-mode', 'acceptEdits');
        if (effectiveSandboxMode === 'workspace_write') allowCommands(CLAUDE_WORKSPACE_COMMANDS);
      }
    }
    if (effectiveSandboxMode === 'workspace_write') {
      for (const dir of resolveAdditionalWritableDirs({ additionalWritableDirs: options.additionalWritableDirs, env })) {
        directories.add(dir);
      }
    }
  }
  if (isReadOnlyOrPlan || (effectiveSandboxMode === 'workspace_write' && options.permissionMode !== 'supervised')) {
    extra.push(...claudeReadOnlyArgs(options.additionalReadOnlyDirs));
  }
  return { launchArgs: extra, disallowedTools: [...disallowed], additionalDirectories: [...directories] };
}

export function buildCodexLaunchArgs(
  options: HarnessOpenOptions,
  sanitizedEnv: NodeJS.ProcessEnv,
  clampedCodexLaunchArgs: readonly string[],
  supportsMultiAgentV2: boolean,
  isReadOnlyOrPlan: boolean,
): string[] | undefined {
  const normalizedArgs: string[] = [];
  let hasMultiAgentOverride = false;
  for (let i = 0; i < clampedCodexLaunchArgs.length; i += 1) {
    const tok = clampedCodexLaunchArgs[i]!;
    if (tok === '--subagents') {
      if (supportsMultiAgentV2) normalizedArgs.push('--enable', 'multi_agent_v2');
      hasMultiAgentOverride = true;
      continue;
    }
    if (tok === '--no-subagents') {
      if (supportsMultiAgentV2) normalizedArgs.push('--disable', 'multi_agent_v2');
      hasMultiAgentOverride = true;
      continue;
    }
    if (
      !supportsMultiAgentV2 &&
      (tok === '--enable' || tok === '--disable') &&
      clampedCodexLaunchArgs[i + 1] === 'multi_agent_v2'
    ) {
      hasMultiAgentOverride = true;
      i += 1;
      continue;
    }
    if (
      !supportsMultiAgentV2 &&
      (tok === '--enable=multi_agent_v2' || tok === '--disable=multi_agent_v2')
    ) {
      hasMultiAgentOverride = true;
      continue;
    }
    if (tok.includes('multi_agent_v2')) {
      hasMultiAgentOverride = true;
    }
    normalizedArgs.push(tok);
  }
  if (!hasMultiAgentOverride && supportsMultiAgentV2) {
    if (options.subagents === true) {
      normalizedArgs.push('--enable', 'multi_agent_v2');
    } else if (options.subagents === false) {
      normalizedArgs.push('--disable', 'multi_agent_v2');
    }
  }
  const effectiveCodexSandbox = sanitizedEnv.OAR_CODEX_SANDBOX?.trim().toLowerCase();
  const hasLeafCtxSock = Boolean(
    sanitizedEnv.LEAF_CTX_PROXY_SOCK?.trim() || sanitizedEnv.LEAF_KERNEL_SOCK?.trim(),
  );
  const hasWorkspaceNetOverride = normalizedArgs.some((a) =>
    a.includes('sandbox_workspace_write.network_access'),
  );
  if (
    effectiveCodexSandbox === 'workspace-write' &&
    hasLeafCtxSock &&
    !hasWorkspaceNetOverride &&
    sanitizedEnv.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK?.trim() !== '1'
  ) {
    // Codex 0.179.0 workspace-write defaults to network_access=false, whose Linux
    // seccomp BPF rejects connect(AF_UNIX) with EPERM and breaks `ctx post` / `ctx issue say`.
    // Enable workspace_write.network_access when a Leaf ctx socket is wired (no hardcoded
    // host paths; read-only remains strictly fail-closed without network_access).
    normalizedArgs.push('-c', 'sandbox_workspace_write.network_access=true');
  }
  if (
    !isReadOnlyOrPlan &&
    effectiveCodexSandbox === 'workspace-write' &&
    !hasExplicitCodexWritableRootsArg(normalizedArgs)
  ) {
    // Allow linked git worktrees (`git add`/`git commit`) plus validated
    // additionalWritableDirs / issue-scoped LEAF_DELIVERABLES_DIR inside Codex's
    // workspace-write sandbox (read_only / plan strictly never widens writable_roots).
    const writableRoots = resolveCodexWritableRoots({
      cwd: options.cwd,
      additionalWritableDirs: options.additionalWritableDirs,
      env: sanitizedEnv,
    });
    if (writableRoots.length > 0) {
      normalizedArgs.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
    }
  }
  return normalizedArgs.length > 0 ? normalizedArgs : undefined;
}

export function buildDevinLaunchArgs(
  launchArgs: readonly string[] | undefined,
  enforceInProcess: boolean,
): string[] | undefined {
  const raw = launchArgs ? [...launchArgs] : [];
  const sepIdx = raw.indexOf('--');
  const optTokens = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const tailTokens = sepIdx === -1 ? [] : raw.slice(sepIdx);

  if (enforceInProcess) {
    // Keep Devin local ACP strictly in-process inside Leaf's ProcessEnvelope/sandbox so per-turn
    // env, HOME/XDG isolation, read_only bwrap, and killTree teardown never bypass via a shared daemon.
    const filteredOpts: string[] = [];
    for (let i = 0; i < optTokens.length; i++) {
      const tok = optTokens[i]!;
      if (tok === '--process-model') {
        if (i + 1 < optTokens.length && !optTokens[i + 1]!.startsWith('-')) {
          i += 1;
        }
        continue;
      }
      if (tok.startsWith('--process-model=')) {
        continue;
      }
      filteredOpts.push(tok);
    }
    filteredOpts.push('--process-model', 'in-process');
    return [...filteredOpts, ...tailTokens];
  } else {
    const hasProcessModelOrCloud = optTokens.some((a) => {
      const flag = a.split('=', 1)[0];
      return flag === '--process-model' || flag === '--cloud';
    });
    const next = hasProcessModelOrCloud
      ? raw
      : [...optTokens, '--process-model', 'in-process', ...tailTokens];
    return next.length > 0 ? next : undefined;
  }
}
