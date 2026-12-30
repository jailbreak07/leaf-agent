import { resolveRuntimeCompactAtTokens } from '../../../platform/src/index.ts';
import { assembleCompactHandoff } from '../compact-handoff.ts';
import {
  RESUME_SESSION_NOT_FOUND_RE,
  RESUME_SESSION_NOT_FOUND_CODES,
  RESUME_SESSION_NOT_FOUND_REASONS,
  SESSION_IN_USE_RE,
} from './base.ts';
import { resolveDelegateWorktreePaths } from '../harness-child-env.ts';
import { formatRecoveryNotice, formatShiftRotationNotice } from '../harness-inbox-format.ts';
import { consumeOneShotCompactHint } from '../pi-core/compact.ts';
import { buildSystemPrompt, formatWorkerScope } from '../prompt-builder.ts';
import { asObj } from '../runner-primitives.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { PromptTruncationInfo } from '../turn-telemetry.ts';
import { buildAgyContinuityHistory } from './build.ts';
import { findLatestCompactId } from '../runtime-settings.ts';

function collectFailureTextCandidates(res: {
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): string[] {
  const candidates: string[] = [];
  if (typeof res.stderr === 'string' && res.stderr.trim()) candidates.push(res.stderr);
  if (typeof res.error === 'string' && res.error.trim()) candidates.push(res.error);
  if (typeof res.text === 'string' && res.text.trim()) candidates.push(res.text);
  for (const ev of res.events ?? []) {
    const e = asObj(ev);
    if (!e) continue;
    if (typeof e.message === 'string' && e.message.trim()) candidates.push(e.message);
    const failure = asObj(e.failure);
    if (failure && typeof failure.message === 'string' && failure.message.trim()) candidates.push(failure.message);
    const data = asObj(e.data);
    if (data) {
      if (typeof data.error === 'string' && data.error.trim()) candidates.push(data.error);
      if (typeof data.message === 'string' && data.message.trim()) candidates.push(data.message);
      const nr = asObj(data.result);
      if (nr && typeof nr.error === 'string' && nr.error.trim()) candidates.push(nr.error);
    }
  }
  return candidates;
}

/**
 * Detects Codex multi-process session lock contention (`-32600: thread <id> already has an active writer`
 * / OAR `SessionUnavailableError { reason: 'in_use' }` / `code: 'session_in_use'`).
 */
export function isSessionInUseFailure(res: {
  exitCode?: number | null;
  code?: string | null;
  reason?: string | null;
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): boolean {
  if (res.exitCode === 0) return false;
  if (res.code?.trim().toLowerCase() === 'session_in_use') return true;
  if (res.reason?.trim().toLowerCase() === 'in_use') return true;
  return collectFailureTextCandidates(res).some((s) => SESSION_IN_USE_RE.test(s));
}

export function resolveSessionInUseRetryDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LEAF_SESSION_IN_USE_RETRY_DELAY_MS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(10_000, parsed);
  }
  return 350;
}

export function waitAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isResumeSessionNotFoundFailure(res: {
  exitCode?: number | null;
  code?: string | null;
  reason?: string | null;
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): boolean {
  if (res.exitCode === 0) return false;
  if (isSessionInUseFailure(res)) return false;
  const normCode = res.code?.trim().toLowerCase();
  if (normCode && RESUME_SESSION_NOT_FOUND_CODES.has(normCode)) return true;
  const normReason = res.reason?.trim().toLowerCase();
  if (normReason && RESUME_SESSION_NOT_FOUND_REASONS.has(normReason)) return true;
  for (const ev of res.events ?? []) {
    const e = asObj(ev);
    if (!e) continue;
    const evCode = typeof e.code === 'string' ? e.code.trim().toLowerCase() : '';
    if (evCode && RESUME_SESSION_NOT_FOUND_CODES.has(evCode)) return true;
    const evReason = typeof e.reason === 'string' ? e.reason.trim().toLowerCase() : '';
    if (evReason && RESUME_SESSION_NOT_FOUND_REASONS.has(evReason)) return true;
    const failure = asObj(e.failure);
    if (failure) {
      const fCode = typeof failure.code === 'string' ? failure.code.trim().toLowerCase() : '';
      if (fCode && RESUME_SESSION_NOT_FOUND_CODES.has(fCode)) return true;
    }
  }
  return collectFailureTextCandidates(res).some((s) => RESUME_SESSION_NOT_FOUND_RE.test(s));
}

export function normalizeDelegatePromptModel(rawModel: string | null | undefined): string {
  const trimmed = (rawModel ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('delegate:')) {
    const rawSpec = trimmed.slice('delegate:'.length).trim();
    const slashIdx = rawSpec.indexOf('/');
    if (slashIdx !== -1) {
      const afterSlash = rawSpec.slice(slashIdx + 1).trim();
      if (afterSlash) return afterSlash;
    }
  }
  return trimmed;
}

export function resolveWorkerPromptMetadata(
  actor: ActorRecord,
  store: ReadOnlyLocalStore,
  explicit?: { workerScope?: string; sandboxMode?: string | null },
): { workerScope?: string } {
  if (actor.kind !== 'worker') return {};
  let peeked: ReturnType<ReadOnlyLocalStore['inbox']['peek']> = [];
  try {
    peeked = store.inbox.peek(actor.id, 64);
  } catch {
    peeked = [];
  }
  if (explicit?.workerScope?.trim()) {
    return { workerScope: explicit.workerScope.trim() };
  }
  const wt = resolveDelegateWorktreePaths(actor, peeked, store);
  const workerScope = formatWorkerScope({
    worktreeBranch: wt.branch,
    workDir: actor.workDir ?? wt.worktreeRoot,
    writeScope: wt.writeScope,
    sandboxMode: explicit?.sandboxMode ?? undefined,
  });
  return { workerScope };
}

export function buildDelegateResumeRecoveryPrompt(
  store: ReadOnlyLocalStore,
  actorId: string,
  prompt: string,
  opts?: {
    switchedRuntime?: boolean;
    previousRuntimeId?: string | null;
    newRuntimeId?: string | null;
    compactBoundary?: string;
    contextWindowTokens?: number;
    sandboxMode?: string | null;
    env?: NodeJS.ProcessEnv;
    onTruncation?: (info: PromptTruncationInfo) => void;
  },
): string {
  const compactBoundary = opts?.compactBoundary ?? findLatestCompactId(store, actorId);
  const compactHandoff = compactBoundary !== 'genesis'
    ? assembleCompactHandoff(store, actorId, compactBoundary, { env: opts?.env })
    : null;
  const compactMsg =
    compactBoundary !== 'genesis' && typeof store.messages.get === 'function'
      ? store.messages.get(compactBoundary)
      : undefined;
  const history = buildAgyContinuityHistory(store, actorId, {
    compactBoundary,
    ...(opts?.contextWindowTokens !== undefined ? { contextWindowTokens: opts.contextWindowTokens } : {}),
    onTruncation: opts?.onTruncation,
  });
  const reasonLine = opts?.switchedRuntime
    ? `Execution runtime switched (${opts.previousRuntimeId ?? 'previous'} -> ${opts.newRuntimeId ?? 'new'}); ` +
      `previous delegate CLI session could not be resumed in this fresh environment. ` +
      `Starting a clean session with recent conversation history below.`
    : 'Previous delegate CLI session could not be resumed in this fresh environment; ' +
      'starting a clean session with recent conversation history below.';
  const actor = store.actors.get(actorId);
  const needsSystemContext = Boolean(actor) && !prompt.includes('<leaf-system-context>');
  const systemBlock: string[] = [];
  if (needsSystemContext && actor) {
    const workerMeta = resolveWorkerPromptMetadata(actor, store, { sandboxMode: opts?.sandboxMode });
    const sys = buildSystemPrompt({
      actor,
      model: normalizeDelegatePromptModel(actor.model),
      store,
      env: opts?.env ?? process.env,
      runtimeMode: 'delegate',
      workerScope: workerMeta.workerScope,
      sandboxMode: opts?.sandboxMode,
      onTruncation: opts?.onTruncation,
    });
    systemBlock.push('<leaf-system-context>', sys, '</leaf-system-context>', '');
  }
  return [
    ...systemBlock,
    ...(compactHandoff
      ? [
          formatRecoveryNotice({
            reason: 'compact_handoff',
            boundary: compactBoundary,
            tsMs: compactMsg?.createdAt,
          }),
          '<compact-handoff>',
          compactHandoff,
          '</compact-handoff>',
          '',
        ]
      : []),
    formatRecoveryNotice({ reason: 'runtime_switch' }),
    '<session-continuity-recovery>',
    reasonLine,
    ...(history ? ['', history] : []),
    '</session-continuity-recovery>',
    '',
    prompt,
  ].join('\n');
}

export function augmentDelegateTurnPrompt(opts: {
  prompt: string;
  store: ReadOnlyLocalStore;
  actorId: string;
  actorKind?: string;
  compactBoundary: string;
  resumeSessionId: string | null;
  priorContextTokens: number;
  priorContextWindowTokens?: number;
  suggestCompactHint: boolean;
  alreadyHasRecovery?: boolean;
  compactAtTokens?: number;
  settingsPath?: string;
  policyFilePath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  onTruncation?: (info: PromptTruncationInfo) => void;
}): string {
  const resolvedActorKind =
    (opts.actorKind ?? opts.store.actors.get(opts.actorId)?.kind ?? '').trim().toLowerCase();
  const isWorker = resolvedActorKind === 'worker';
  let tailPrompt = opts.prompt;
  if (opts.suggestCompactHint && !isWorker && !tailPrompt.includes('<sys kind="shift_rotation"')) {
    const shiftNotice = formatShiftRotationNotice();
    const sysEndIdx = tailPrompt.indexOf('</leaf-system-context>');
    if (sysEndIdx !== -1) {
      const splitAt = sysEndIdx + '</leaf-system-context>'.length;
      tailPrompt = `${tailPrompt.slice(0, splitAt)}\n\n${shiftNotice}${tailPrompt.slice(splitAt)}`;
    } else {
      tailPrompt = `${shiftNotice}\n\n${tailPrompt}`;
    }
  }
  let out = tailPrompt;
  if (
    !opts.resumeSessionId &&
    opts.compactBoundary !== 'genesis' &&
    !opts.alreadyHasRecovery &&
    !/^<compact-handoff>$/m.test(tailPrompt) &&
    !tailPrompt.includes('<session-continuity-recovery>')
  ) {
    const handoff = assembleCompactHandoff(opts.store, opts.actorId, opts.compactBoundary, { env: opts.env });
    const compactMsg =
      typeof opts.store.messages.get === 'function' ? opts.store.messages.get(opts.compactBoundary) : undefined;
    const continuity = buildAgyContinuityHistory(opts.store, opts.actorId, {
      compactBoundary: opts.compactBoundary,
      ...(opts.priorContextWindowTokens !== undefined
        ? { contextWindowTokens: opts.priorContextWindowTokens }
        : {}),
      onTruncation: opts.onTruncation,
    });
    const blocks: string[] = [
      ...(handoff
        ? [
            formatRecoveryNotice({
              reason: 'compact_handoff',
              boundary: opts.compactBoundary,
              tsMs: compactMsg?.createdAt,
            }),
            '<compact-handoff>',
            handoff,
            '</compact-handoff>',
          ]
        : []),
      ...(continuity
        ? [
            ...(handoff ? [''] : []),
            formatRecoveryNotice({ reason: 'runtime_switch' }),
            '<session-continuity-recovery>',
            'Recent post-compact conversation history restored below.',
            '',
            continuity,
            '</session-continuity-recovery>',
          ]
        : []),
    ];
    if (blocks.length > 0) out = `${blocks.join('\n')}\n\n${tailPrompt}`;
  } else if (opts.resumeSessionId) {
    const compactAtTokens = resolveRuntimeCompactAtTokens({
      explicit: opts.compactAtTokens,
      settingsPath: opts.settingsPath,
      policyFilePath: opts.policyFilePath,
      dbPath: opts.dbPath ?? opts.store.dbPath,
      env: opts.env,
    });
    const hint = consumeOneShotCompactHint({
      scopeKey: `${opts.dbPath ?? opts.store.dbPath ?? ''}::${opts.actorId}`,
      compactBoundary: opts.compactBoundary,
      currentTokens: opts.priorContextTokens,
      contextWindowTokens: opts.priorContextWindowTokens,
      compactAtTokens,
      externalCli: true,
    });
    const hintText = hint.hintText;
    if (hintText) {
      out = `${hintText}\n\n${tailPrompt}`;
    }
  }
  return out;
}
