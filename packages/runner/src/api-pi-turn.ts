import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ControlledPiConfig } from '../../execd/src/index.ts';
import type { BoundarySpendAccountingItem } from '../../kernel/src/index.ts';
import { providerRoute, startControlledProviderProxy } from './controlled-provider-proxy.ts';
import { getPosixSunPathMaxBytes, POSIX_FALLBACK_TMP_DIR } from '../../platform/src/index.ts';
import { normalizeAgyEffort, runDelegateTurn } from './harness-turn-runner.ts';
import type { HarnessTurnBaseParams } from './harness-turn-types.ts';
import type { RunnerLoopConfig } from './runner-loop.ts';
import type { PolicyEffortLevel } from '../../platform/src/index.ts';
import type { ModelProvider } from './pi-core/provider.ts';
import { getBoundaryCommitInterruptedReason } from './boundary-client.ts';
import { turnWorkspaceBudget } from './turn-workspace-budget.ts';
import type { TurnTrace } from './turn-trace.ts';
import { buildApiStepUsageTelemetry } from './usage-accounting.ts';

export interface ControlledPiTurn {
  config: ControlledPiConfig;
  providerKind: string;
  result?: { stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted'; text: string };
  /** Full arguments from the controlled wire, before display truncation. */
  toolCalls: { callId: string; tool: string; args: Record<string, unknown> }[];
  cwd?: string;
  urlRejection?: 'ssrf_blocked' | 'invalid_provider_url';
  packageDirs: string[];
  items: BoundarySpendAccountingItem[];
  billing: 'local_free' | 'billed';
  checkpointSeq: number;
  upstreamStatus?: number;
  upstreamRetryAfterMs?: number;
  canDispatch?: () => boolean;
  onStep?: (tokens: number, toolStep: boolean) => void;
  waitForAccounting(): Promise<void>;
}

/** Minimal context required by the OAR-backed API route. Keeping this separate
 * from the retired mock transaction loop prevents production API turns from
 * depending on its store-hydration implementation. */
export interface BundledPiTurnContext extends HarnessTurnBaseParams {
  config: RunnerLoopConfig;
  turnIssueId?: string | null;
  roleEffort?: PolicyEffortLevel;
  onEvent?: (event: import('./pi-core/provider.ts').StreamEvent) => void;
}

/**
 * Allocate the provider socket in a six-character `mkdtemp` directory while
 * respecting the kernel's Unix-domain socket byte limit. Nested TMPDIR values
 * are common in desktop tests and can leave the canonical path over macOS's
 * 103-byte `sun_path` limit. The short fallback keeps the directory basename
 * accepted by `prepareControlledPi` and remains private to this process.
 */
export async function createControlledPiSocketDir(tempRoot = os.tmpdir()): Promise<string> {
  const maxBytes = getPosixSunPathMaxBytes(process.platform);
  const create = async (base: string): Promise<string> =>
    realpath(await mkdtemp(path.join(base, 'leaf-pi-')));

  let dir = await create(tempRoot);
  if (Buffer.byteLength(path.join(dir, 'provider.sock'), 'utf8') <= maxBytes) return dir;

  await rm(dir, { recursive: true, force: true });
  dir = await create(POSIX_FALLBACK_TMP_DIR);
  if (Buffer.byteLength(path.join(dir, 'provider.sock'), 'utf8') > maxBytes) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`Controlled Pi provider socket path exceeds ${maxBytes}-byte Unix-domain socket limit`);
  }
  return dir;
}

/** Pi owns the tool loop. The existing delegate path owns the lease, ctx
 * proxy, session resume, prompt append, and final boundary commit. */
export async function runBundledPiTurn(ctx: BundledPiTurnContext, trace: TurnTrace, provider: ModelProvider, model: string, rpcEntry: string) {
  const { actor, config, client, turnId, sessionId, leaseEpoch, turnIssueId } = ctx;
  const route = providerRoute(provider, model);
  const billing = route.localFree ? 'local_free' : 'billed';
  const { check } = turnWorkspaceBudget(ctx, billing);
  // Both bwrap and Seatbelt may deny outbound TCP. Bind just the turn socket
  // there. Windows uses the authenticated ephemeral loopback port directly.
  // Sandboxed children receive the canonical socket bind. Keeping the symlinked
  // TMPDIR spelling here makes bwrap mount the real socket while the child still
  // resolves the unmounted alias, yielding ENOENT under symlinked temp roots.
  const socketDir = process.platform === 'win32' ? undefined : await createControlledPiSocketDir();
  const items: BoundarySpendAccountingItem[] = [];
  try {
    await using proxy = await startControlledProviderProxy({
      route, trace, signal: ctx.turnAbort.signal, socketDir,
      beforeRequest() {
        if (!controlledPi.canDispatch?.()) return false;
        const blocked = check();
        if (blocked) throw new Error(blocked);
      },
      onResponse(status, retryAfterMs) {
        controlledPi.upstreamStatus = status;
        controlledPi.upstreamRetryAfterMs = retryAfterMs;
        controlledPi.result = undefined;
      },
      onResult(stopReason, text, calls) {
        controlledPi.result = { stopReason, text };
        for (const call of calls) controlledPi.toolCalls.push(call);
      },
      onUrlRejection(code) { controlledPi.urlRejection = code; },
      async checkpoint(usage, occurredAt, toolStep) {
        const { contextTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = buildApiStepUsageTelemetry(usage);
        if (contextTokens > 0) controlledPi.onStep?.(contextTokens, toolStep);
        const item: BoundarySpendAccountingItem = {
          accountingId: `acct:${sessionId}:${turnId}:e${leaseEpoch ?? 0}:pi:${items.length + 1}`,
          kind: 'main', inputTokens, outputTokens, costCents: usage.costCents,
          apiUsage: {
            costMicrocents: Math.round((usage.rawCostCents ?? usage.costCents) * 1e6), occurredAt,
            model, cacheReadTokens, cacheWriteTokens, ...(turnIssueId ? { issueId: turnIssueId } : {}),
            ...(usage.billingMode === 'local_free' ? { localFree: true } : {}),
            ...(usage.pricingUnknown ? { pricingUnknown: true } : {}),
          },
        };
        items.push(item);
        try {
          const result = await client.commitBoundary({
            actorId: actor.id, turnId, leaseEpoch, idempotencyKey: 'acct-checkpoint:' + item.accountingId,
            spendItems: [item],
          });
          controlledPi.checkpointSeq = result.seq;
        } catch (cause) {
          if (getBoundaryCommitInterruptedReason(cause)) throw cause;
          throw Object.assign(new Error('Durable spend checkpoint failed for ' + item.accountingId, { cause }),
            { code: 'SPEND_CHECKPOINT_FAILED' });
        }
      },
    });
    const piRequire = createRequire(rpcEntry);
    const controlledPi: ControlledPiTurn = {
      providerKind: route.kind, billing, items, toolCalls: [], checkpointSeq: 0, waitForAccounting: proxy.waitForAccounting,
      packageDirs: [
        path.resolve(rpcEntry, '../../..'),
        path.dirname(piRequire.resolve('jiti/package.json')),
        // Pi's resize worker needs its WASM decoder even for tiny, already validated uploads.
        path.dirname(piRequire.resolve('@silvia-odwyer/photon-node')),
      ],
      config: { model: route.endpoint.model, token: proxy.token, baseUrl: proxy.baseUrl, socketPath: proxy.socketPath },
    };
    return await runDelegateTurn({
      ...ctx, trace, controlledPi, requireSandboxedDelegate: config.requireSandboxedDelegate,
      delegateExecutor: config.delegateExecutor ?? await config.getBundledPiExecutor?.(),
      ephemeralHome: false, runtimeRegistry: undefined, skillsDirs: config.skillsDirs, onEvent: config.onEvent,
      effort: normalizeAgyEffort(config.reasoningEffort ?? ctx.roleEffort),
    });
  } finally {
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
  }
}
