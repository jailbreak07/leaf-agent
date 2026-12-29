// Real built-in tools (bash, read, edit, write, post) wired to @leaf/execd
// shared tool executors, SandboxDriver & writeScope enforcement, zero hardcoded host paths.

import path from 'node:path';
import {
  deriveKernelAndDbPaths,
  executeSharedTool,
  parseSandboxDenyReadEnv,
  parseWaitsInput,
  parseWhenToDeliverAt,
  resolveShellCommand,
  type ResolvedShellCommand,
  type ResolveShellCommandOptions,
  type SandboxDriver,
  type SandboxPolicy,
  type WorkerCapabilityProxy,
  type WorkerExecutionLease,
} from '../../../execd/src/index.ts';
import type { InboxPostInput, WaitRegisterInput } from '../../../kernel/src/protocol/types.ts';
import type { ToolDeclaration } from '../pi-core/freeze.ts';
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from '../runner-ctx-proxy.ts';

export {
  parseWaitsInput,
  parseWhenToDeliverAt,
  resolveShellCommand,
  type ResolvedShellCommand,
  type ResolveShellCommandOptions,
};

/** Built-in tools guaranteed to be strictly read-only and idempotent (safe to auto-replay on transport disconnect). */
export const IDEMPOTENT_BUILTIN_TOOLS: ReadonlySet<string> = new Set(['read']);

export function isReplaySafeTool(toolName: string): boolean {
  return IDEMPOTENT_BUILTIN_TOOLS.has(toolName.trim().toLowerCase());
}

export const BUILTIN_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: 'bash',
    description:
      'Run a shell command inside the sandboxed worktree. Commands exceeding timeoutMs continue running in the background and return a taskId unless killOnTimeout is true.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Working directory inside writeScope, or an explicitly approved project root for git status during discovery' },
        timeoutMs: {
          type: 'number',
          description: 'Foreground wait window in milliseconds before backgrounding (default: 30000)',
        },
        waitMs: {
          type: 'number',
          description: 'Alias for timeoutMs: foreground wait window in milliseconds before backgrounding',
        },
        killOnTimeout: {
          type: 'boolean',
          description: 'When true, terminate the command on timeoutMs instead of backgrounding it',
        },
        notifyAfterMs: {
          type: 'number',
          description: 'Optional soft overdue reminder threshold in milliseconds for backgrounded commands',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'read',
    description: 'Read a UTF-8 text file with optional 1-indexed line offset and limit.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to cwd or absolute)' },
        offset: { type: 'number', description: '1-indexed starting line number' },
        limit: { type: 'number', description: 'Maximum number of lines to return' },
      },
      required: ['path'],
    },
  },
  {
    name: 'edit',
    description: 'Apply exact unique text replacements to a file inside writeScope.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path inside writeScope' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
            },
            required: ['oldText', 'newText'],
          },
        },
        oldText: { type: 'string', description: 'Single replacement target text' },
        newText: { type: 'string', description: 'Single replacement new text' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write',
    description: 'Write full UTF-8 content to a file inside writeScope (creating parent dirs).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path inside writeScope' },
        content: { type: 'string', description: 'Full file content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'post',
    description: 'Post a message to parent, user, or another actor inbox, and/or end the turn.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient: parent, user, or actorId (comma-separated)' },
        kind: { type: 'string', description: 'Inbox message kind. For streaming replies, specify message (default) or issue_say before body.' },
        refId: { type: 'string', description: 'Reference ID. Required for issue_say replies, e.g. I123.' },
        issueId: { type: 'string', description: 'Issue ID alias for refId. Supply either field.' },
        body: { type: 'string', description: 'Message body. For issue replies, supply the issue ID first.' },
        read: { type: 'string', description: 'Urgency: interrupt|now|soon|next' },
        key: { type: 'string', description: 'Optional deduplication key' },
        when: { type: 'string', description: 'Delayed delivery: e.g. 30m, 10s, 2h, 09:00, ISO date, or timestamp' },
        waits: { type: 'string', description: 'Wait condition: owner, agent:<id>, issue:<id>, until:<time>' },
        next: { type: 'string', description: 'One-line next step hint for waits/idle sweep' },
        end: { type: 'boolean', description: 'End current turn after posting' },
      },
      required: [],
    },
  },
];

export interface ToolRuntimeContext {
  /** Root directory of the actor worktree. */
  worktreeRoot: string;
  /** Paths allowed for write/edit/bash execution (relative to worktreeRoot or absolute inside it). */
  writeScope: readonly string[];
  /** Current working directory for relative paths (defaults to worktreeRoot). */
  cwd?: string;
  /** SandboxDriver from @leaf/execd used for bash execution. */
  sandbox: SandboxDriver;
  /** Optional extra SandboxPolicy fields (denyRead, denyWrite, network, etc.). */
  sandboxPolicy?: Partial<Omit<SandboxPolicy, 'worktreeRoot' | 'writeScope'>>;
  /** Actor ID executing these tools (used as senderId for post). */
  actorId: string;
  /** Actor kind (`root` | `project` | `worker` | `dream`); drives the capability-proxy allowlist. */
  actorKind?: string | null;
  /** Parent actor ID (target when post uses to: "parent"). */
  parentId?: string | null;
  /** Parent actor kind (`root` | `project` | ...); server-verified, NEVER caller-supplied. */
  parentKind?: string | null;
  /** Optional project ID associated with the executing actor. */
  projectId?: string | null;
  /** Optional server-verified capabilities (e.g. `["dream:pin"]`); NEVER derived from caller input. */
  capabilities?: readonly string[];
  /** Explicit server-verified Dream worker flag; NEVER inferred from `actorId` prefix. */
  isDreamWorker?: boolean;
  /** Default timeout in ms for bash (default: 30_000). */
  defaultTimeoutMs?: number;
  /** Optional extra environment variables passed to sandboxed bash executions. */
  env?: NodeJS.ProcessEnv;
  /** Optional host env used for deriving kernel.sock / state.db / LEAF_SANDBOX_DENY_READ (never forwarded raw to child env). */
  pathEnv?: NodeJS.ProcessEnv;
  /** Include LEAF_SANDBOX_DENY_READ from env in denyRead checks (default: true; always enforced for non-root actors). */
  includeEnvDenyRead?: boolean;
  /** Route bash kernel.sock access through WorkerCapabilityProxy and strip raw LEAF_KERNEL_SOCK (default: true; always enforced for non-root actors). */
  useWorkerCapabilityProxy?: boolean;
  /** Optional static authoritative execution lease for RunnerCtxProxy. */
  executionLease?: WorkerExecutionLease | null;
  /** Optional live authoritative execution lease getter (takes precedence over static `executionLease`). */
  getExecutionLease?: () => WorkerExecutionLease | null;
  /** Optional liveness check returning true once the owning tool executor has been closed. */
  isClosed?: () => boolean;
  /** Optional hook notified synchronously before awaiting `startRunnerCtxProxy` so shutdown can await & close starting proxies. */
  onProxyStarting?: (proxyPromise: Promise<StartedRunnerCtxProxy>) => void;
  /** Optional hook to register active WorkerCapabilityProxy instances for live lease updates / shutdown. */
  onProxyStarted?: (proxy: WorkerCapabilityProxy) => (() => void) | void;
}

export interface BuiltinToolResult {
  text: string;
  isError: boolean;
  exitCode?: number;
  backgrounded?: boolean;
  taskId?: string;
  interrupted?: boolean;
  interruptReason?: string;
  outboundInbox?: InboxPostInput[];
  waits?: WaitRegisterInput[];
  next?: string;
  endTurn?: boolean;
}

function parseOptionalExecutionLeaseFromEnv(env?: NodeJS.ProcessEnv): WorkerExecutionLease | null {
  const turnId = env?.LEAF_TURN_ID?.trim() || '';
  if (!turnId) return null;
  const rawEpoch = env?.LEAF_LEASE_EPOCH?.trim() || '';
  const leaseEpoch = rawEpoch && /^\d+$/.test(rawEpoch) ? Number.parseInt(rawEpoch, 10) : undefined;
  return leaseEpoch !== undefined && Number.isInteger(leaseEpoch) && leaseEpoch > 0
    ? { turnId, leaseEpoch }
    : { turnId };
}

function sameExecutionLease(
  a: WorkerExecutionLease | null | undefined,
  b: WorkerExecutionLease | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.turnId.trim() === b.turnId.trim() && (a.leaseEpoch ?? undefined) === (b.leaseEpoch ?? undefined);
}

/**
 * Execute one of the 5 built-in tools (bash, read, edit, write, post).
 */
export async function executeBuiltinTool(
  tool: string,
  args: Record<string, unknown>,
  ctx: ToolRuntimeContext,
  signal?: AbortSignal,
): Promise<BuiltinToolResult> {
  if (ctx.isClosed?.()) {
    return {
      text: `${tool} failed: tool executor is closed`,
      isError: true,
      exitCode: 1,
    };
  }
  const isRootActor = (ctx.actorKind ?? '').trim().toLowerCase() === 'root';
  // Fail-closed: non-root actors can NEVER disable LEAF_SANDBOX_DENY_READ or WorkerCapabilityProxy.
  const includeEnvDenyRead = isRootActor ? (ctx.includeEnvDenyRead ?? true) : true;
  const useWorkerCapabilityProxy = isRootActor ? (ctx.useWorkerCapabilityProxy ?? true) : true;

  const hostEnv = ctx.pathEnv ?? process.env;
  const mergedPathEnv: NodeJS.ProcessEnv | undefined =
    ctx.pathEnv || ctx.env
      ? (() => {
          const merged: NodeJS.ProcessEnv = { ...(ctx.pathEnv ?? {}), ...(ctx.env ?? {}) };
          if (hostEnv.TMPDIR?.trim()) merged.TMPDIR = hostEnv.TMPDIR.trim();
          else delete merged.TMPDIR;
          if (hostEnv.LEAF_CTX_PROXY_DIR?.trim()) merged.LEAF_CTX_PROXY_DIR = hostEnv.LEAF_CTX_PROXY_DIR.trim();
          else delete merged.LEAF_CTX_PROXY_DIR;
          return merged;
        })()
      : undefined;

  let effectiveSandboxPolicy = ctx.sandboxPolicy;
  if (includeEnvDenyRead) {
    const envDenyEntries = [
      ...parseSandboxDenyReadEnv(process.env),
      ...(ctx.pathEnv ? parseSandboxDenyReadEnv(ctx.pathEnv) : []),
    ];
    if (envDenyEntries.length > 0) {
      const mergedDenyRead = [...(ctx.sandboxPolicy?.denyRead ?? [])];
      for (const entry of envDenyEntries) {
        if (!mergedDenyRead.includes(entry)) mergedDenyRead.push(entry);
      }
      effectiveSandboxPolicy = {
        ...(ctx.sandboxPolicy ?? {}),
        denyRead: mergedDenyRead,
      };
    }
  }

  const baseCwd = ctx.cwd ?? ctx.worktreeRoot;
  let startedProxy: StartedRunnerCtxProxy | null = null;
  let unregisterProxy: (() => void) | void = undefined;
  let effectiveChildEnv = ctx.env;

  if (tool === 'bash' && useWorkerCapabilityProxy) {
    const rawArgCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0 ? args.cwd : null;
    const effectiveCwd = rawArgCwd
      ? path.isAbsolute(rawArgCwd)
        ? path.resolve(rawArgCwd)
        : path.resolve(baseCwd, rawArgCwd)
      : baseCwd;
    const derived = deriveKernelAndDbPaths(mergedPathEnv, effectiveCwd);
    const hasExistingProxyHint = Boolean(ctx.env?.LEAF_CTX_PROXY_SOCK?.trim());
    const hasKernelSocket = Boolean(derived.upstreamKernelSock);

    if (hasKernelSocket || hasExistingProxyHint) {
      const baseRuntimeEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.env ?? {})) {
        if (typeof v === 'string' && k !== 'LEAF_KERNEL_SOCK' && k !== 'LEAF_KERNEL_AUTH_TOKEN' && k !== 'LEAF_ROOT_TOKEN_SECRET') {
          baseRuntimeEnv[k] = v;
        }
      }
      const hasLiveLeaseGetter = typeof ctx.getExecutionLease === 'function';
      const hasLeaseScope =
        hasLiveLeaseGetter ||
        ctx.executionLease !== undefined ||
        Boolean(ctx.env?.LEAF_TURN_ID?.trim());
      const resolvedExecutionLease = hasLiveLeaseGetter
        ? ctx.getExecutionLease!()
        : ctx.executionLease !== undefined
          ? ctx.executionLease
          : parseOptionalExecutionLeaseFromEnv(ctx.env);
      const hadActiveLease = Boolean(resolvedExecutionLease);

      try {
        const proxyPromise = startRunnerCtxProxy({
          kernelSockPath: derived.upstreamKernelSock,
          actorId: ctx.actorId,
          actorKind: ctx.actorKind ?? null,
          parentId: ctx.parentId ?? null,
          parentKind: ctx.parentKind ?? null,
          projectId: ctx.projectId ?? mergedPathEnv?.LEAF_PROJECT_ID ?? null,
          ...(ctx.isDreamWorker !== undefined ? { isDreamWorker: ctx.isDreamWorker } : {}),
          ...(ctx.capabilities ? { capabilities: ctx.capabilities } : {}),
          baseRuntimeEnv,
          ...(hasLeaseScope ? { executionLease: resolvedExecutionLease } : {}),
          env: hostEnv,
        });
        ctx.onProxyStarting?.(proxyPromise);
        startedProxy = await proxyPromise;
        const proxySock = startedProxy.proxySocketPath ?? startedProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null;
        if (hasKernelSocket && !proxySock) {
          throw new Error('RunnerCtxProxy started without a socket path');
        }
        if (ctx.isClosed?.() || signal?.aborted) {
          startedProxy.proxy?.setExecutionLease(null);
          await startedProxy.close().catch(() => {});
          startedProxy = null;
          if (signal?.aborted) {
            const reason = typeof signal.reason === 'string' ? signal.reason : 'aborted';
            return {
              text: `bash failed: aborted during worker capability proxy startup (${reason})`,
              isError: true,
              exitCode: 1,
              interrupted: true,
              interruptReason: reason,
            };
          }
          return {
            text: 'bash failed: tool executor closed during worker capability proxy startup',
            isError: true,
            exitCode: 1,
          };
        }
        if (hasLiveLeaseGetter) {
          const latestLease = ctx.getExecutionLease!();
          startedProxy.proxy?.setExecutionLease(latestLease);
          if (latestLease) {
            startedProxy.runtimeEnv.LEAF_TURN_ID = latestLease.turnId;
            if (
              typeof latestLease.leaseEpoch === 'number' &&
              Number.isInteger(latestLease.leaseEpoch) &&
              latestLease.leaseEpoch > 0
            ) {
              startedProxy.runtimeEnv.LEAF_LEASE_EPOCH = String(latestLease.leaseEpoch);
            } else {
              delete startedProxy.runtimeEnv.LEAF_LEASE_EPOCH;
            }
          } else {
            delete startedProxy.runtimeEnv.LEAF_TURN_ID;
            delete startedProxy.runtimeEnv.LEAF_LEASE_EPOCH;
          }
          if (hadActiveLease && (!latestLease || !sameExecutionLease(resolvedExecutionLease, latestLease))) {
            startedProxy.proxy?.setExecutionLease(null);
            await startedProxy.close().catch(() => {});
            startedProxy = null;
            return {
              text: 'bash failed: execution lease revoked during worker capability proxy startup',
              isError: true,
              exitCode: 1,
            };
          }
        }
        if (startedProxy.proxy && ctx.onProxyStarted) {
          unregisterProxy = ctx.onProxyStarted(startedProxy.proxy);
        }
        if (ctx.isClosed?.()) {
          if (typeof unregisterProxy === 'function') {
            try { unregisterProxy(); } catch { /* ignore */ }
            unregisterProxy = undefined;
          }
          startedProxy.proxy?.setExecutionLease(null);
          await startedProxy.close().catch(() => {});
          startedProxy = null;
          return {
            text: 'bash failed: tool executor closed during worker capability proxy startup',
            isError: true,
            exitCode: 1,
          };
        }
        effectiveChildEnv = startedProxy.runtimeEnv;
      } catch (proxyErr) {
        if (typeof unregisterProxy === 'function') {
          try { unregisterProxy(); } catch { /* ignore */ }
          unregisterProxy = undefined;
        }
        await startedProxy?.close().catch(() => {});
        startedProxy = null;
        const msg = proxyErr instanceof Error ? proxyErr.message : String(proxyErr);
        return {
          text: `bash failed: worker capability proxy unavailable: ${msg}`,
          isError: true,
          exitCode: 1,
        };
      }
    } else if (ctx.env && ('LEAF_KERNEL_SOCK' in ctx.env || 'LEAF_KERNEL_AUTH_TOKEN' in ctx.env || 'LEAF_ROOT_TOKEN_SECRET' in ctx.env)) {
      const stripped: NodeJS.ProcessEnv = { ...ctx.env };
      delete stripped.LEAF_KERNEL_SOCK;
      delete stripped.LEAF_KERNEL_AUTH_TOKEN;
      delete stripped.LEAF_ROOT_TOKEN_SECRET;
      effectiveChildEnv = stripped;
    }
  }

  try {
    return await executeSharedTool(
      tool,
      args,
      {
        worktreeRoot: ctx.worktreeRoot,
        cwd: baseCwd,
        writeScope: ctx.writeScope,
        sandbox: ctx.sandbox,
        sandboxPolicy: effectiveSandboxPolicy,
        actorId: ctx.actorId,
        actorKind: ctx.actorKind ?? null,
        parentId: ctx.parentId,
        projectId: ctx.projectId ?? mergedPathEnv?.LEAF_PROJECT_ID ?? null,
        ...(ctx.capabilities ? { capabilities: ctx.capabilities } : {}),
        ...(ctx.isDreamWorker !== undefined ? { isDreamWorker: ctx.isDreamWorker } : {}),
        env: effectiveChildEnv,
        ...(mergedPathEnv ? { pathEnv: mergedPathEnv } : {}),
        defaultTimeoutMs: ctx.defaultTimeoutMs,
        includeEnvDenyRead,
        useWorkerCapabilityProxy,
      },
      signal,
    );
  } finally {
    if (typeof unregisterProxy === 'function') {
      try { unregisterProxy(); } catch { /* ignore */ }
    }
    if (startedProxy) {
      await startedProxy.close().catch(() => {});
    }
  }
}
