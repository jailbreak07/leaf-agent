import crypto from 'node:crypto';
import { resolvePlatformScanEnv } from '../../../../node/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { invalidateCliProbeCacheForCli, resolveSafeOnboardingCwd } from '../onboarding-cli-models.ts';
import { invalidateRecentCliScan } from '../onboarding-local-tools.ts';
import { resolveCliOnboardingActionSpec } from './command-spec.ts';
import { sanitizeOnboardingActionEnv } from './env.ts';
import {
  DEFAULT_JOB_BUCKET,
  findActiveCliOnboardingActionJob,
  getJobStore,
  invokeSettledOnce,
  isPromiseLike,
  pruneFinishedJobs,
  safeInvokeOnSettled,
  type InternalJobState,
  type TerminalCliOnboardingActionStatus,
} from './job-store.ts';
import {
  ANSI_ESCAPE_RE,
  CALLBACK_PARAM_SECRET_RE,
  EMAIL_RE,
  INTERACTIVE_AUTH_PROMPT_RE,
  KIMI_LOGIN_REJECTED_LINE_RE,
  extractSafeAuthUrl,
  extractSafeDeviceCode,
  isLoopbackRedirectAuthUrl,
  sanitizeActionOutputLines,
} from './output-parser.ts';
import { defaultCliOnboardingActionRunner } from './process-runner.ts';
import {
  MAX_OUTPUT_LINES,
  MAX_RAW_LINE_BUFFER_CHARS,
  type CliOnboardingActionJob,
  type CliOnboardingActionRunnerHandle,
  type CliOnboardingPostSuccessOutcome,
  type CliReauthMode,
  type StartCliOnboardingActionJobOptions,
} from './types.ts';

export async function startCliOnboardingActionJob(
  opts: StartCliOnboardingActionJobOptions,
): Promise<CliOnboardingActionJob> {
  const { ctx, cliId, action, nodeId, slotId } = opts;
  if (ctx.cliEnvironmentReady) await ctx.cliEnvironmentReady;
  const bucket: object = ctx.store ?? DEFAULT_JOB_BUCKET;
  const store = getJobStore(bucket);

  // Dedup: return existing active job for the same (cliId, action, nodeId, slotId).
  // Release this caller's onSettled resource immediately since no new job adopts it.
  const existingActive = findActiveCliOnboardingActionJob(ctx, { cliId, action, nodeId, slotId });
  if (existingActive) {
    await safeInvokeOnSettled(opts.onSettled);
    return existingActive;
  }

  const rawEnv = ctx.env ?? process.env;
  const sanitizedBaseEnv = sanitizeOnboardingActionEnv(rawEnv, {
    action,
    envUnset: opts.envUnset,
  });
  const resolved = resolveCliOnboardingActionSpec(cliId, action, {
    env: sanitizedBaseEnv,
    platform: process.platform,
    deviceAuth: opts.deviceAuth,
    clientLocality: opts.clientLocality,
    envAdditions: opts.envAdditions,
    envUnset: opts.envUnset,
  });
  const nowIso = new Date().toISOString();

  if (!resolved.ok) {
    await safeInvokeOnSettled(opts.onSettled);
    return {
      jobId: `cli-act-${crypto.randomUUID().slice(0, 12)}`,
      cliId,
      action,
      status: 'failed',
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: nowIso,
      exitCode: null,
      message: resolved.error,
      outputTail: [],
      fallbackCommand: resolved.fallbackCommand,
      authUrl: null,
      deviceCode: null,
      ...(resolved.reauthMode ?? opts.reauthMode
        ? { reauthMode: resolved.reauthMode ?? opts.reauthMode }
        : {}),
      ...(opts.clientLocality ? { clientLocality: opts.clientLocality } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(slotId ? { slotId } : {}),
    };
  }

  const spec = resolved.spec;
  const isDeviceAuth =
    action === 'login' && (spec.args.includes('--device-auth') || cliId === 'cli-kimi');
  const jobId = `cli-act-${crypto.randomUUID().slice(0, 12)}`;
  const controller = new AbortController();
  const initialJob: CliOnboardingActionJob = {
    jobId,
    cliId,
    action,
    status: 'running',
    startedAt: nowIso,
    updatedAt: nowIso,
    finishedAt: null,
    exitCode: null,
    message:
      action === 'install'
        ? `正在应用内安装 ${spec.displayName}…`
        : isDeviceAuth
          ? `正在启动 ${spec.displayName} 设备码登录流程，请打开授权链接并输入验证码…`
          : spec.acceptsStdinInput
            ? cliId === 'cli-antigravity'
              ? `正在启动 ${spec.displayName} 登录流程，生成链接后请打开完成授权并粘贴回填授权码…`
              : `正在启动 ${spec.displayName} 登录流程（如弹出浏览器请完成授权；若无头环境未弹出浏览器，可打开生成的链接并粘贴回填授权码）…`
            : `正在启动 ${spec.displayName} 登录流程（如弹出浏览器请完成授权）…`,
    outputTail: [],
    fallbackCommand: spec.fallbackCommand,
    authUrl: null,
    deviceCode: null,
    ...(spec.acceptsStdinInput ? { awaitingInput: false } : {}),
    ...(opts.reauthMode ? { reauthMode: opts.reauthMode } : isDeviceAuth ? { reauthMode: 'device_auth' as const } : {}),
    ...(opts.clientLocality ? { clientLocality: opts.clientLocality } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(slotId ? { slotId } : {}),
  };
  let resolveStartComplete!: () => void;
  const startCompletePromise = new Promise<void>((resolve) => {
    resolveStartComplete = resolve;
  });
  const record: InternalJobState = {
    job: initialJob,
    phase: 'running',
    terminalStatus: null,
    controller,
    handle: null,
    starting: true,
    startCompletePromise,
    acceptsStdinInput: spec.acceptsStdinInput === true,
    settledFired: false,
    onSettled: opts.onSettled,
    pendingFinalize: null,
  };
  store.set(jobId, record);
  pruneFinishedJobs(store);

  const runner = ctx.runCliOnboardingAction ?? defaultCliOnboardingActionRunner;
  const scanEnv = sanitizeOnboardingActionEnv(
    resolvePlatformScanEnv(sanitizedBaseEnv, undefined, process.platform),
    {
      action,
      envUnset: opts.envUnset,
    },
  );
  const cwd = resolveSafeOnboardingCwd(opts.workspaceDir, scanEnv);

  let rawLineBuffer = '';
  let authUrlLocked = false;
  let loopbackBlocked = false;
  let kimiLoginRejected = false;

  let handle: CliOnboardingActionRunnerHandle;
  try {
    handle = await runner(
      spec,
      { cwd, env: scanEnv, signal: controller.signal },
      {
        onOutput: (chunk) => {
          if (record.phase !== 'running') return;
          // Extract OAuth URL from untruncated, ANSI-stripped, line-reassembled chunks
          // BEFORE truncating outputTail lines to MAX_OUTPUT_LINE_CHARS.
          const strippedChunk = chunk.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          const combined = rawLineBuffer + strippedChunk;
          const parts = combined.split('\n');
          const trailing = parts.pop() ?? '';
          rawLineBuffer =
            trailing.length > MAX_RAW_LINE_BUFFER_CHARS
              ? trailing.slice(-MAX_RAW_LINE_BUFFER_CHARS)
              : trailing;

          let nextAuthUrl = record.job.authUrl;
          if (!authUrlLocked) {
            const completeUrl = extractSafeAuthUrl(parts);
            if (completeUrl) {
              nextAuthUrl = completeUrl;
              authUrlLocked = true;
            } else {
              const partialUrl = extractSafeAuthUrl([trailing]);
              if (partialUrl) {
                nextAuthUrl = partialUrl;
              }
            }
          }

          const newLines = sanitizeActionOutputLines(chunk);
          if (cliId === 'cli-kimi' && action === 'login' && newLines.some((line) => KIMI_LOGIN_REJECTED_LINE_RE.test(line))) {
            kimiLoginRejected = true;
          }
          const merged = newLines.length > 0 ? [...record.job.outputTail, ...newLines] : [...record.job.outputTail];
          const tail = merged.length > MAX_OUTPUT_LINES ? merged.slice(-MAX_OUTPUT_LINES) : merged;
          const detectedCode = record.job.deviceCode ?? extractSafeDeviceCode(tail);

          const detectedLoopback = Boolean(nextAuthUrl && isLoopbackRedirectAuthUrl(nextAuthUrl));
          if (detectedLoopback && record.job.clientLocality === 'remote' && !record.acceptsStdinInput) {
            // Hard intercept pure loopback dead link in remote mode when CLI does not accept stdin paste.
            loopbackBlocked = true;
            record.job = {
              ...record.job,
              updatedAt: new Date().toISOString(),
              authUrl: null,
              loopbackRedirect: true,
              loopbackBlocked: true,
              reauthMode: 'terminal_command',
              message: `检测到纯本机回环回调链接（localhost/127.0.0.1），远端浏览器无法直达且 ${spec.displayName} 暂不支持手动粘贴回执；已自动拦截死链，请复制下方终端命令在目标机器执行。`,
              outputTail: tail,
            };
            controller.abort();
            return;
          }

          const promptDetected =
            record.acceptsStdinInput &&
            (INTERACTIVE_AUTH_PROMPT_RE.test(strippedChunk) ||
              INTERACTIVE_AUTH_PROMPT_RE.test(parts.join('\n')) ||
              INTERACTIVE_AUTH_PROMPT_RE.test(trailing));
          const expectManualPaste =
            record.job.reauthMode === 'manual_code' ||
            cliId === 'cli-antigravity' ||
            (detectedLoopback && record.job.clientLocality === 'remote');
          const shouldAwaitInput =
            record.acceptsStdinInput &&
            (record.job.awaitingInput === true || promptDetected || (expectManualPaste && Boolean(nextAuthUrl)));
          const nextLoopbackRedirect = record.job.loopbackRedirect === true || detectedLoopback;
          const nextReauthMode: CliReauthMode | undefined =
            detectedLoopback && record.acceptsStdinInput && record.job.clientLocality === 'remote'
              ? 'manual_code'
              : record.job.reauthMode;

          if (
            newLines.length === 0 &&
            nextAuthUrl === record.job.authUrl &&
            detectedCode === record.job.deviceCode &&
            shouldAwaitInput === (record.job.awaitingInput === true) &&
            nextLoopbackRedirect === (record.job.loopbackRedirect === true) &&
            nextReauthMode === record.job.reauthMode
          ) {
            return;
          }

          const nextMessage =
            shouldAwaitInput && record.job.awaitingInput !== true
              ? detectedLoopback
                ? `请打开授权链接完成 ${spec.displayName} 登录；若浏览器跳转 localhost/127.0.0.1 显示无法访问属正常现象，请直接复制地址栏完整回调 URL 或授权码粘贴提交。`
                : `请打开下方授权链接完成 ${spec.displayName} 登录，并将授权码或跳转后的完整 URL 粘贴回填提交。`
              : record.job.message;

          record.job = {
            ...record.job,
            updatedAt: new Date().toISOString(),
            message: nextMessage,
            outputTail: tail,
            ...(nextAuthUrl ? { authUrl: nextAuthUrl } : {}),
            ...(detectedCode ? { deviceCode: detectedCode } : {}),
            ...(record.acceptsStdinInput ? { awaitingInput: shouldAwaitInput } : {}),
            ...(nextLoopbackRedirect ? { loopbackRedirect: true } : {}),
            ...(nextReauthMode ? { reauthMode: nextReauthMode } : {}),
          };
        },
        onFinish: (outcome) => {
          // Single atomic terminal-state guard: ignore late outcomes once
          // cancel or a prior finish has already claimed the transition out of 'running'.
          if (record.phase !== 'running') return;
          record.phase = 'finalizing';
          const nextStatus: TerminalCliOnboardingActionStatus = loopbackBlocked
            ? 'failed'
            : controller.signal.aborted
              ? 'cancelled'
              : outcome.ok && !kimiLoginRejected
                ? 'succeeded'
                : 'failed';
          record.terminalStatus = nextStatus;

          const commitFinalJob = (postSuccess: CliOnboardingPostSuccessOutcome | null) => {
            const doneIso = new Date().toISOString();
            const baseMessage = loopbackBlocked
              ? record.job.message
              : kimiLoginRejected
                ? `${spec.displayName} 登录未完成或已取消，请查看日志后重试，或复制下方命令在终端完成登录。`
                : outcome.message ||
                  (nextStatus === 'succeeded'
                    ? `${spec.displayName}${action === 'install' ? '安装' : '登录'}完成`
                    : nextStatus === 'cancelled'
                      ? '已取消当前操作'
                      : `${spec.displayName}${action === 'install' ? '安装' : '登录'}失败`);
            const finalMessage = postSuccess?.messageSuffix
              ? `${baseMessage}${postSuccess.messageSuffix}`
              : baseMessage;
            record.job = {
              ...record.job,
              status: nextStatus,
              updatedAt: doneIso,
              finishedAt: doneIso,
              exitCode: outcome.exitCode,
              ...(loopbackBlocked ? { authUrl: null, loopbackRedirect: true, loopbackBlocked: true, reauthMode: 'terminal_command' as const } : {}),
              ...(record.acceptsStdinInput ? { awaitingInput: false } : {}),
              message: redactSecrets(finalMessage)
                .replace(CALLBACK_PARAM_SECRET_RE, '$1$2=[REDACTED]')
                .replace(EMAIL_RE, '[REDACTED_EMAIL]'),
              ...(postSuccess?.authCleared !== undefined ? { authCleared: postSuccess.authCleared } : {}),
              ...(postSuccess?.slotStatus !== undefined ? { slotStatus: postSuccess.slotStatus } : {}),
              ...(postSuccess?.processesRecycled !== undefined ? { processesRecycled: postSuccess.processesRecycled } : {}),
              ...(postSuccess?.reauthEpoch !== undefined ? { reauthEpoch: postSuccess.reauthEpoch } : {}),
            };
          };

          if (nextStatus === 'succeeded') {
            invalidateCliProbeCacheForCli(cliId, {
              prober: ctx.probeCliModels,
              env: ctx.env,
            });
            invalidateRecentCliScan(ctx.store, cliId);
          }

          // Ordering invariant: ALWAYS commit the terminal job status BEFORE
          // releasing onSettled (slot credential lock), so no concurrent waiter can
          // acquire the lock and still observe this job as 'running'.
          const finishAndSettle = (postSuccess: CliOnboardingPostSuccessOutcome | null) => {
            try {
              commitFinalJob(postSuccess);
            } finally {
              const settledRes = invokeSettledOnce(record);
              if (settledRes) {
                record.pendingFinalize = settledRes.finally(() => {
                  record.phase = 'settled';
                  record.pendingFinalize = null;
                });
              } else {
                record.phase = 'settled';
              }
            }
          };

          if (nextStatus === 'succeeded' && opts.onSucceeded) {
            try {
              const hookRes = opts.onSucceeded();
              if (isPromiseLike<CliOnboardingPostSuccessOutcome | void>(hookRes)) {
                record.pendingFinalize = (async () => {
                  let postSuccess: CliOnboardingPostSuccessOutcome | null = null;
                  try {
                    const resolvedHook = await hookRes;
                    if (resolvedHook) postSuccess = resolvedHook;
                  } catch {
                    postSuccess = { authCleared: false };
                  }
                  try {
                    commitFinalJob(postSuccess);
                  } finally {
                    await invokeSettledOnce(record);
                  }
                })().finally(() => {
                  record.phase = 'settled';
                  record.pendingFinalize = null;
                });
                return;
              }
              finishAndSettle(hookRes ?? null);
              return;
            } catch {
              finishAndSettle({ authCleared: false });
              return;
            }
          }

          finishAndSettle(null);
        },
      },
    );
  } catch (err) {
    record.starting = false;
    if (record.phase === 'running') {
      record.phase = 'finalizing';
      record.terminalStatus = 'failed';
    }
    store.delete(jobId);
    try {
      await invokeSettledOnce(record);
    } finally {
      record.phase = 'settled';
      resolveStartComplete();
    }
    throw err;
  }
  record.handle = handle;
  record.starting = false;
  resolveStartComplete();
  if (record.pendingFinalize && record.job.status !== 'running') {
    await record.pendingFinalize;
  }
  return record.job;
}
