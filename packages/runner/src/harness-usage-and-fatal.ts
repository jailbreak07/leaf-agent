// Harness turn session ID extraction, token usage parsing & merging,
// structured/stderr account_fatal classification, and ctx post --end detection.

import {
  detectAccountFatal as detectHarnessAccountFatal,
  normalizeAgyUsage,
} from '../../harness/src/index.ts';
import {
  nonEmpty,
  type DelegateAccountFatalInfo,
  type DelegateExecutionResult,
  type DelegateUsage,
} from './harness-turn-helpers.ts';
import { classifySlotFailure, type ProviderErrorRule } from './provider-error-classifier.ts';
import { asObj } from './runner-primitives.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';
import {
  isImmediateCtxPostEndInboxRecord,
  isScheduledOrDelayedInboxRecord,
} from './turn-retry-policy.ts';

/**
 * Returns true when a raw native CLI wire frame carries an explicit provider-reported
 * instantaneous `context_tokens` / `contextTokens` field (as opposed to a synthesized
 * `input + cacheRead + cacheWrite` sum produced by `normalizeAgyUsage`).
 */
export function hasExplicitContextTokensInNativeFrame(native: unknown): boolean {
  const obj = asObj(native);
  if (!obj) return false;
  const hasPosCtx = (candidate: unknown): boolean => {
    const rec = asObj(candidate);
    if (!rec) return false;
    const raw = rec.context_tokens ?? rec.contextTokens;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0;
  };
  if (hasPosCtx(obj) || hasPosCtx(obj.usage) || hasPosCtx(obj.stats)) return true;
  const res = asObj(obj.result);
  if (res && (hasPosCtx(res) || hasPosCtx(res.usage) || hasPosCtx(res.stats))) return true;
  const msg = asObj(obj.message);
  if (msg && hasPosCtx(msg.usage)) return true;
  const su = asObj(obj.step_update);
  if (su && hasPosCtx(su.usage)) return true;
  return false;
}

export function extractExternalSessionId(res: DelegateExecutionResult): string | null {
  const direct = nonEmpty(res.externalSessionId) ?? nonEmpty(res.conversationId);
  if (direct) return direct;
  for (let i = (res.events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const ev = asObj(res.events![i]);
    if (!ev) continue;
    const raw = asObj(ev.data) ?? ev;
    const found =
      nonEmpty(raw.externalSessionId) ??
      nonEmpty(raw.conversationId) ??
      nonEmpty(raw.conversation_id) ??
      nonEmpty(raw.sessionId) ??
      nonEmpty(raw.session_id);
    if (found) return found;
  }
  return null;
}

function parseUsagePreservingOptional(raw: unknown): DelegateUsage | undefined {
  const norm = normalizeAgyUsage(raw);
  if (!norm) return undefined;
  const u = asObj(raw) ?? {};
  const inputDetails = asObj(u.input_tokens_details ?? u.prompt_tokens_details);
  const hasTotal = u.totalTokens !== undefined || u.total_tokens !== undefined;
  const hasCtx =
    u.contextTokens !== undefined ||
    u.context_tokens !== undefined ||
    u.cached_input_tokens !== undefined ||
    u.cached_tokens !== undefined ||
    inputDetails?.cached_tokens !== undefined ||
    inputDetails?.cachedTokens !== undefined;
  return {
    inputTokens: norm.inputTokens,
    outputTokens: norm.outputTokens,
    ...(norm.thinkingTokens !== undefined ? { thinkingTokens: norm.thinkingTokens } : {}),
    ...(norm.cacheReadTokens !== undefined ? { cacheReadTokens: norm.cacheReadTokens } : {}),
    ...(norm.cacheWriteTokens !== undefined ? { cacheWriteTokens: norm.cacheWriteTokens } : {}),
    ...(hasTotal && norm.totalTokens !== undefined ? { totalTokens: norm.totalTokens } : {}),
    ...(hasCtx && norm.contextTokens !== undefined ? { contextTokens: norm.contextTokens } : {}),
    ...(typeof u.inputTokensIncludesCache === 'boolean'
      ? { inputTokensIncludesCache: u.inputTokensIncludesCache }
      : typeof norm.inputTokensIncludesCache === 'boolean'
        ? { inputTokensIncludesCache: norm.inputTokensIncludesCache }
        : {}),
    ...(norm.usageKind !== undefined ? { usageKind: norm.usageKind } : {}),
    ...(norm.costCents !== undefined ? { costCents: norm.costCents } : {}),
  };
}

function positiveContextFromEvent(ev: Record<string, unknown>): number | undefined {
  if (ev.stale) return undefined;
  const raw = ev.contextTokens ?? ev.context_tokens;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

function isContextOnlyUsage(u: DelegateUsage): boolean {
  return (
    u.contextTokens !== undefined &&
    u.contextTokens > 0 &&
    u.inputTokens === 0 &&
    u.outputTokens === 0 &&
    (u.cacheReadTokens ?? 0) === 0 &&
    (u.cacheWriteTokens ?? 0) === 0 &&
    (u.thinkingTokens ?? 0) === 0 &&
    (u.costCents ?? 0) === 0
  );
}

export function extractDelegateUsage(res: DelegateExecutionResult): DelegateUsage | undefined {
  if (res.usage) {
    const { inputTokens = 0, outputTokens = 0 } = res.usage;
    return parseUsagePreservingOptional(res.usage) ?? { ...res.usage, inputTokens, outputTokens };
  }
  let latestUsage: DelegateUsage | undefined;
  let latestStale = false;
  let latestContextOnlyCtx: number | undefined;
  for (let i = (res.events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const ev = asObj(res.events![i]);
    if (!ev) continue;
    let parsed: DelegateUsage | undefined;
    const isUsageEvent = ev.type === 'usage' || ev.type === 'usage_updated';
    if (isUsageEvent) {
      parsed = parseUsagePreservingOptional(ev.usage ?? ev);
      if (parsed) {
        if (ev.stale) {
          delete parsed.contextTokens;
        } else if (!(parsed.contextTokens && parsed.contextTokens > 0)) {
          const topCtx = positiveContextFromEvent(ev);
          if (topCtx !== undefined) parsed.contextTokens = topCtx;
        }
      }
    } else {
      const data = asObj(ev.data) ?? ev;
      if (data.usage) {
        parsed = parseUsagePreservingOptional(data.usage);
        if (parsed && ev.stale) delete parsed.contextTokens;
      }
    }
    if (!parsed) continue;
    if (!latestUsage) {
      if (isContextOnlyUsage(parsed)) {
        latestContextOnlyCtx = parsed.contextTokens;
        latestUsage = parsed;
        continue;
      }
      latestUsage = parsed;
      latestStale = Boolean(ev.stale);
      if (latestStale || (latestUsage.contextTokens !== undefined && latestUsage.contextTokens > 0)) {
        return latestUsage;
      }
      continue;
    }
    if (latestContextOnlyCtx !== undefined && !isContextOnlyUsage(parsed)) {
      return { ...parsed, contextTokens: latestContextOnlyCtx };
    }
    if (!latestStale && !(latestUsage.contextTokens && latestUsage.contextTokens > 0)) {
      const isSubagent = Array.isArray(ev.agentPath) && ev.agentPath.length > 0;
      if (!ev.stale && !isSubagent && parsed.contextTokens !== undefined && parsed.contextTokens > 0) {
        return { ...latestUsage, contextTokens: parsed.contextTokens };
      }
    }
  }
  return latestUsage;
}

function extractAccountFatalRecord(
  rec: Record<string, unknown>,
): DelegateAccountFatalInfo & { reason: string } {
  const httpStatus =
    typeof rec.httpStatus === 'number'
      ? rec.httpStatus
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : undefined;
  return {
    reason: nonEmpty(rec.reason ?? rec.message) ?? 'account_fatal',
    errorCode: nonEmpty(rec.errorCode ?? rec.code) ?? 'ACCOUNT_FATAL_403',
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

function classifyRuleAccountFatal(
  params: { text?: string; stderr?: string; httpStatus?: number; errorCode?: string; reason: string },
  opts?: { errorRules?: readonly ProviderErrorRule[]; env?: NodeJS.ProcessEnv },
): { outcome: string; fatal: (DelegateAccountFatalInfo & { reason: string }) | null } | null {
  const effectiveEnv = opts?.env ?? process.env;
  if (!opts?.errorRules?.length && !effectiveEnv.LEAF_PROVIDER_ERROR_RULES_JSON) return null;
  const classified = classifySlotFailure({
    text: params.text,
    stderr: params.stderr,
    httpStatus: params.httpStatus,
    errorCode: params.errorCode,
    rules: opts?.errorRules,
    env: effectiveEnv,
  });
  return {
    outcome: classified.outcome,
    fatal:
      classified.outcome === 'account_fatal'
        ? {
            reason: params.reason,
            errorCode: classified.errorCode ?? params.errorCode ?? 'ACCOUNT_FATAL_403',
            ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
          }
        : null,
  };
}

export function detectStderrAccountFatalNarrow(
  stderr: string,
  opts?: { errorRules?: readonly ProviderErrorRule[]; env?: NodeJS.ProcessEnv },
): (DelegateAccountFatalInfo & { reason: string }) | null {
  const trimmed = stderr.trim();
  if (!trimmed) return null;
  const ruleHit = classifyRuleAccountFatal({ stderr: trimmed, reason: trimmed.slice(0, 512) }, opts);
  if (ruleHit?.fatal) return ruleHit.fatal;
  if (ruleHit && ruleHit.outcome !== 'transient_error') return null;
  const harnessFatal = detectHarnessAccountFatal(
    trimmed,
    undefined,
    undefined,
    opts?.env !== undefined ? { env: opts.env } : undefined,
  );
  if (harnessFatal) {
    const httpStatus = harnessFatal.httpStatus;
    return {
      reason: trimmed.slice(0, 512),
      errorCode: httpStatus === 403 ? 'http_403' : 'account_fatal',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }
  return null;
}

export function detectAccountFatal(
  res: DelegateExecutionResult,
  opts?: { errorRules?: readonly ProviderErrorRule[]; env?: NodeJS.ProcessEnv },
): (DelegateAccountFatalInfo & { reason: string }) | null {
  if (res.accountFatal && typeof res.accountFatal === 'object') {
    return extractAccountFatalRecord(res.accountFatal as unknown as Record<string, unknown>);
  }
  for (const rawEv of res.events ?? []) {
    const ev = asObj(rawEv);
    if (!ev) continue;
    if (ev.type === 'account_fatal' || ev.kind === 'account_fatal') {
      return extractAccountFatalRecord(ev);
    }
    const fail = asObj(ev.failure);
    if (ev.type === 'turn_ended' && fail) {
      const httpStatus = typeof fail.httpStatus === 'number' ? fail.httpStatus : undefined;
      const failCode = nonEmpty(fail.code) ?? undefined;
      const failMsg = nonEmpty(fail.message) ?? 'account_fatal';
      const ruleHit = classifyRuleAccountFatal({ text: failMsg, httpStatus, errorCode: failCode, reason: failMsg }, opts);
      if (ruleHit?.fatal) return ruleHit.fatal;
      if (ruleHit && ruleHit.outcome !== 'transient_error') continue;
      if (fail.kind === 'account_fatal') {
        return { reason: failMsg, errorCode: failCode ?? 'ACCOUNT_FATAL_403', ...(httpStatus !== undefined ? { httpStatus } : {}) };
      }
    }
    if (ev.type === 'error' && typeof ev.message === 'string') {
      const evStatus =
        typeof ev.status === 'number' ? ev.status : typeof ev.httpStatus === 'number' ? ev.httpStatus : typeof ev.statusCode === 'number' ? ev.statusCode : undefined;
      const evCode = typeof ev.code === 'string' ? ev.code : typeof ev.errorCode === 'string' ? ev.errorCode : undefined;
      const ruleHit = classifyRuleAccountFatal(
        { text: ev.message, httpStatus: evStatus, errorCode: evCode, reason: ev.message.trim() },
        opts,
      );
      if (ruleHit?.fatal) return ruleHit.fatal;
      if (ruleHit && ruleHit.outcome !== 'transient_error') continue;
      const harnessFatal = detectHarnessAccountFatal(ev.message, evStatus, evCode, {
        includeSupplementaryPermissionPatterns: true,
        ...(opts?.env !== undefined ? { env: opts.env } : {}),
      });
      if (harnessFatal) {
        const finalStatus = evStatus ?? harnessFatal.httpStatus;
        return {
          reason: ev.message.trim(),
          errorCode: evCode ?? harnessFatal.code ?? 'ACCOUNT_FATAL_403',
          ...(finalStatus !== undefined ? { httpStatus: finalStatus } : {}),
        };
      }
    }
  }
  if (res.exitCode !== 0 && res.stderr) return detectStderrAccountFatalNarrow(res.stderr, opts);
  return null;
}

export function detectEndedByCtxPost(
  res: DelegateExecutionResult,
  store: ReadOnlyLocalStore,
  actorId: string,
  turnStartedAt: number,
  opts?: {
    preTurnSentMaxSeq?: number;
    turnId?: string;
    senderKind?: ActorRecord['kind'] | string | null;
    parentId?: string | null;
  },
): boolean {
  if (res.endedByCtxPost === true) return true;
  if (
    (res.events ?? []).some((e) => {
      const ev = asObj(e);
      if (
        !ev ||
        (ev.type !== 'ctx_op' && ev.type !== 'ctx_post') ||
        (ev.op !== 'post' && ev.type !== 'ctx_post') ||
        !(ev.end === true || ev.endTurn === true || ev.endedTurn === true)
      ) {
        return false;
      }
      return !isScheduledOrDelayedInboxRecord({
        deliverAt: typeof ev.deliverAt === 'number' ? ev.deliverAt : undefined,
        createdAt: typeof ev.createdAt === 'number' ? ev.createdAt : undefined,
        payload: ev,
      });
    })
  ) {
    return true;
  }
  const isRootActorId = (id: string): boolean => store.actors?.get?.(id)?.kind === 'root';
  return store.inbox
    .sentSince(actorId, turnStartedAt)
    .some((m) => {
      if (opts?.preTurnSentMaxSeq !== undefined && m.seq <= opts.preTurnSentMaxSeq) return false;
      if (opts?.turnId) {
        const msgTurnId =
          typeof m.payload.turnId === 'string' && m.payload.turnId.trim()
            ? m.payload.turnId.trim()
            : null;
        if (msgTurnId && msgTurnId !== opts.turnId) return false;
      }
      return isImmediateCtxPostEndInboxRecord(m, {
        senderActorId: actorId,
        senderKind: opts?.senderKind,
        parentId: opts?.parentId,
        isRootActorId,
      });
    });
}
