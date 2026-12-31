// Official-interface-only CLI RuntimeDriver factory (discover / inspect / execute).
//
// Security & Epistemic Invariants:
//   1. NEVER reads, copies, uploads, or parses third-party credential files to claim ready/verified.
//   2. Strictly enforces:
//        discovered !== verified
//        configured !== authenticated
//        authenticated !== inference succeeded
//   3. Default discover() and inspect() perform ZERO paid inference calls.
//   4. Validates model identifiers and isolates prompts from CLI option parsing (B2).
//   5. Uses @leaf/platform `resolveWindowsDirectLaunch` for safe zero-shell `.cmd`/`.bat` shims on win32.
//   6. execute(request, signal) supports AbortSignal cancellation and timeout.

import { storageProviderEnvSpecs } from '@leaf/platform/provider-descriptors';
import type { RemoteTraceEvent, TurnTelemetry } from '../../protocol.ts';
import { sanitizeCliProbeEnv } from '../../scan/cli-probe-env.ts';
import {
  detectLocalCliAuthEnvVar,
  isInvalidCliAuthStatusOutput,
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  parseOfficialCliAuthStatusOutput,
  resolveCodingCliBinaryPath,
} from '../../scan/local-probes.ts';
import { getEnvVar, lookupBinaryOnPath, resolvePlatformScanEnv } from '../../scan/platform-paths.ts';
import { allowsLocalAmbientCliEnv, redactSecrets } from '../../../../platform/src/index.ts';
import type {
  DiscoveryContext,
  RuntimeCandidate,
  RuntimeCommandProbe,
  RuntimeCommandProbeResult,
  RuntimeDriver,
  RuntimeEvidence,
  TurnEvent,
  TurnRequest,
  TurnResultMetrics,
} from '../types.ts';
import {
  clearCliRuntimeAuthFailure,
  invalidateCliAuthProbeCaches,
  isCliRuntimeAuthQuarantined,
  recordCliRuntimeAuthFailure,
} from './auth-quarantine.ts';
import {
  AUTH_ERROR_RE,
  formatUnsupportedSandboxMessage,
  normalizeRemoteCliModel,
  parseVersionString,
  resolveDeliverablesDirForSandbox,
  resolveRemoteCliEffort,
  sanitizeCliExecuteEnv,
  validateRuntimeEffortArg,
  validateRuntimeModelArg,
  validateRuntimeSessionIdArg,
  type CliDriverSpec,
} from './cli-contracts.ts';
import {
  DEFAULT_INSPECT_TIMEOUT_MS,
  buildDiscoveryContext,
  defaultRuntimeCommandProbe,
  prepareCliLaunch,
} from './command-probe.ts';
import { interruptedStepUsage, plainCliDiagnostic } from './output-metrics.ts';
import {
  createCliStreamProgressExtractor,
  createThrottledDeltaChannel,
} from './stream-progress.ts';

export function createOfficialCliDriver(spec: CliDriverSpec): RuntimeDriver {
  return {
    id: spec.id,
    label: spec.label,
    kind: 'cli',
    sandboxModes: spec.sandboxModes,
    supportsSessionResume: spec.supportsSessionResume,
    supportsCapabilityMount: (mount) => mount.capabilities.every((cap) => cap === `cli:${spec.id}`),

    async discover(context: DiscoveryContext): Promise<RuntimeCandidate[]> {
      // Strictly binary discovery on augmented PATH only; ZERO third-party credential file reads!
      const effectiveEnv = resolvePlatformScanEnv(context.env, context.homeDir, context.platform);
      const binaryPath =
        spec.id === 'gemini'
          ? lookupBinaryOnPath(spec.binaryName, effectiveEnv, context.platform)
          : resolveCodingCliBinaryPath(spec.id, effectiveEnv, context.platform);
      if (!binaryPath) return [];
      return [{ runtimeId: spec.id, label: spec.label, kind: 'cli', binaryPath }];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = buildDiscoveryContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      const binaryPath = candidate.binaryPath;
      if (!binaryPath) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          state: 'not_found',
          checkedAt,
          inference: 'untested',
          reasonCode: 'CLI_NOT_FOUND',
          nextAction: `Install ${spec.label} (\`${spec.binaryName}\`) and re-run \`leaf setup\`.`,
        };
      }

      const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(ctx.env);
      const probe: RuntimeCommandProbe = ctx.runCommand ?? defaultRuntimeCommandProbe;
      const versionLaunch = prepareCliLaunch(
        binaryPath,
        spec.versionArgs,
        sanitizeCliProbeEnv(ctx.env, { preserveAmbientProviderKeys }),
        ctx.platform,
      );
      const res = await probe(versionLaunch.bin, versionLaunch.args, {
        env: versionLaunch.env,
        timeoutMs: Math.min(ctx.timeoutMs, DEFAULT_INSPECT_TIMEOUT_MS),
        signal: ctx.signal,
      });

      if (res.timedOut || res.aborted) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          state: 'unavailable',
          checkedAt,
          inference: 'untested',
          reasonCode: 'INSPECT_TIMEOUT',
          nextAction: `Check \`${spec.binaryName} --version\` in your terminal; inspection timed out.`,
        };
      }

      const combined = `${res.stdout}\n${res.stderr}`;
      if (AUTH_ERROR_RE.test(combined)) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          version: parseVersionString(res.stdout, res.stderr),
          state: 'needs_sign_in',
          checkedAt,
          inference: 'untested',
          reasonCode: 'AUTH_REQUIRED',
          nextAction: spec.signInAction,
        };
      }

      if (res.exitCode !== 0) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          state: 'unavailable',
          checkedAt,
          inference: 'untested',
          reasonCode: 'CLI_UNAVAILABLE',
          nextAction: `Verify that \`${spec.binaryName} --version\` succeeds in your terminal.`,
        };
      }

      // In server/managed/strict modes, host keys are isolated from the CLI.
      // In local/desktop modes, align with cli-probe-env and local-probes so
      // valid ambient API keys and cloud-provider env vars are recognized.
      const id = spec.id;
      const geminiAuthEnvVars = storageProviderEnvSpecs.gemini.primaryKeyVars;
      const detectedAuthEnv = id === 'gemini'
        ? (geminiAuthEnvVars.find(key => getEnvVar(ctx.env, key, ctx.platform)?.trim()) ?? null)
        : detectLocalCliAuthEnvVar(id, ctx.env, ctx.platform);
      const auth = id === 'gemini' ? undefined : OFFICIAL_CLI_AUTH_STATUS_COMMANDS[id];
      const authEnv = auth
        ? { ...sanitizeCliProbeEnv(ctx.env, { preserveAmbientProviderKeys }), ...auth.extraEnv }
        : undefined;
      const authLaunch = auth && authEnv
        ? prepareCliLaunch(binaryPath, auth.args, authEnv, ctx.platform)
        : undefined;
      const status = auth && getEnvVar(ctx.env, 'LEAF_SKIP_CLI_AUTH_PROBE', ctx.platform)?.trim() !== '1'
        ? await probe(authLaunch!.bin, authLaunch!.args, {
            env: authLaunch!.env,
            timeoutMs: Math.min(ctx.timeoutMs, DEFAULT_INSPECT_TIMEOUT_MS),
            signal: ctx.signal,
          })
        : undefined;
      let login = id === 'gemini' ? 'unknown' : parseOfficialCliAuthStatusOutput(id, status);
      if (
        preserveAmbientProviderKeys &&
        detectedAuthEnv &&
        login !== 'authenticated' &&
        (id === 'gemini' ||
          (status &&
            !status.timedOut &&
            status.exitCode !== null &&
            !isInvalidCliAuthStatusOutput(status) &&
            (login === 'unauthenticated' || (login === 'unknown' && status.exitCode === 0))))
      ) {
        login = 'authenticated';
      }
      if (login === 'authenticated') {
        clearCliRuntimeAuthFailure(id, binaryPath, ctx);
      }
      const isolatedKey = Boolean(detectedAuthEnv && !preserveAmbientProviderKeys);
      if (
        login === 'unauthenticated' ||
        (isolatedKey && login !== 'authenticated') ||
        (login !== 'authenticated' && isCliRuntimeAuthQuarantined(id, binaryPath, ctx, checkedAt))
      ) {
        return {
          runtimeId: id, label: spec.label, kind: 'cli', binaryPath, checkedAt,
          version: parseVersionString(res.stdout, res.stderr),
          state: 'needs_sign_in', inference: 'untested', reasonCode: 'AUTH_REQUIRED',
          nextAction: !isolatedKey ? spec.signInAction : id === 'gemini'
            ? `Leaf isolates host API keys. Unset ${geminiAuthEnvVars.join(' and ')} before retrying. ${spec.signInAction}`
            : `Leaf isolates host API keys. ${spec.signInAction}`,
        };
      }

      // Epistemic invariant: discovered + healthy CLI binary is `unverified` (NOT `verified`)
      // until an explicit user-approved inference turn succeeds.
      return {
        runtimeId: spec.id,
        label: spec.label,
        kind: 'cli',
        binaryPath,
        version: parseVersionString(res.stdout, res.stderr),
        state: 'unverified',
        ...(login === 'authenticated' ? { authenticated: true } : {}),
        checkedAt,
        inference: 'untested',
        nextAction: `Run \`leaf doctor --verify-inference\` or send your first message to verify ${spec.label}.`,
      };
    },

    async *execute(
      request: TurnRequest,
      signal: AbortSignal,
      rawContext?: Partial<DiscoveryContext>,
    ): AsyncIterable<TurnEvent> {
      const ctx = buildDiscoveryContext(rawContext);
      const now = ctx.now ?? (() => Date.now());
      const startedAt = now();

      if (request.sandboxMode !== undefined && !this.sandboxModes?.includes(request.sandboxMode)) {
        yield {
          type: 'error',
          code: 'UNSUPPORTED_SANDBOX',
          message: formatUnsupportedSandboxMessage({
            driverId: spec.id,
            driverLabel: spec.label,
            sandboxMode: request.sandboxMode,
            supportedModes: this.sandboxModes,
          }),
          timestamp: now(),
        };
        return;
      }
      if (request.capabilityMount?.capabilities.length && !this.supportsCapabilityMount?.(request.capabilityMount)) {
        yield { type: 'error', code: 'UNSUPPORTED_MOUNT', message: `${spec.id} cannot enforce requested tool grants`, timestamp: now() };
        return;
      }
      const modelCheck = validateRuntimeModelArg(request.model);
      if (!modelCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_MODEL',
          message: modelCheck.reason,
          timestamp: now(),
        };
        return;
      }
      const effortCheck = validateRuntimeEffortArg(request.effort);
      if (!effortCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_EFFORT',
          message: effortCheck.reason,
          timestamp: now(),
        };
        return;
      }
      const sessionCheck = spec.supportsSessionResume
        ? validateRuntimeSessionIdArg(request.resumeSessionId)
        : ({ ok: true as const, value: undefined });
      if (!sessionCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_SESSION_ID',
          message: sessionCheck.reason,
          timestamp: now(),
        };
        return;
      }
      if (request.prompt.includes('\0')) {
        yield {
          type: 'error',
          code: 'INVALID_PROMPT',
          message: 'Prompt must not contain NUL bytes.',
          timestamp: now(),
        };
        return;
      }

      const candidates = await this.discover(ctx);
      const binaryPath = candidates[0]?.binaryPath;

      if (!binaryPath) {
        invalidateCliAuthProbeCaches(spec.id, ctx, startedAt);
        yield {
          type: 'error',
          code: 'NO_SUPPORTED_RUNTIME',
          message: `${spec.label} (\`${spec.binaryName}\`) was not found on PATH.`,
          timestamp: now(),
        };
        return;
      }

      const effectiveModel = normalizeRemoteCliModel(spec.id, modelCheck.value);
      const effectiveEffort = resolveRemoteCliEffort({
        driverId: spec.id,
        model: effectiveModel,
        effort: effortCheck.value,
        binaryPath,
        cwd: request.cwd,
        ctx,
      });

      yield {
        type: 'started',
        runtimeId: spec.id,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(sessionCheck.value ? { sessionId: sessionCheck.value } : {}),
        timestamp: startedAt,
      };

      const probe = ctx.runCommand ?? defaultRuntimeCommandProbe;
      const sandboxDeliverablesDir = request.deliverablesDir
        ? resolveDeliverablesDirForSandbox(request.deliverablesDir, ctx.platform)
        : undefined;
      const invocation = spec.buildExecuteInvocation({
        prompt: request.prompt,
        model: effectiveModel,
        mode: request.sandboxMode,
        effort: effectiveEffort,
        subagents: request.subagents,
        resumeSessionId: sessionCheck.value,
        deliverablesDir: sandboxDeliverablesDir,
        binaryPath,
        env: ctx.env,
        platform: ctx.platform,
      });
      const executeEnv = {
        ...sanitizeCliExecuteEnv(ctx.env, { preserveAmbientProviderKeys: allowsLocalAmbientCliEnv(ctx.env) }),
        ...(request.deliverablesDir ? { LEAF_DELIVERABLES_DIR: request.deliverablesDir } : {}),
      };
      const executeLaunch = prepareCliLaunch(binaryPath, invocation.args, executeEnv, ctx.platform);
      const deltaChannel = createThrottledDeltaChannel(now);
      const progressExtractor = createCliStreamProgressExtractor({
        now,
        onExtracted: (extracted) => {
          deltaChannel.push(extracted);
        },
        extractJsonLine: spec.createStreamLineExtractor?.(),
        ignorePlainStdoutProgress: spec.ignorePlainStdoutProgress,
      });
      let probeResult: RuntimeCommandProbeResult | undefined;
      let probeErr: unknown;
      let hasProbeErr = false;
      const probePromise = Promise.resolve()
        .then(() =>
          probe(
            executeLaunch.bin,
            executeLaunch.args,
            {
              env: executeLaunch.env,
              cwd: request.cwd,
              timeoutMs: Math.max(50, request.timeoutMs ?? ctx.timeoutMs),
              signal,
              ...(invocation.stdin !== undefined ? { stdin: invocation.stdin } : {}),
              ...(spec.postResultReclaimMs !== undefined ? { postResultReclaimMs: spec.postResultReclaimMs } : {}),
              onStdoutChunk: (chunk) => progressExtractor.push('stdout', chunk),
              onStderrChunk: (chunk) => progressExtractor.push('stderr', chunk),
            },
          ),
        )
        .then(
          (result) => {
            probeResult = result;
            progressExtractor.flush();
            deltaChannel.close();
          },
          (err: unknown) => {
            probeErr = err;
            hasProbeErr = true;
            progressExtractor.flush();
            deltaChannel.close();
          },
        );

      let streamedAssistantText = false;
      try {
        while (true) {
          const item = await deltaChannel.next();
          if (!item) break;
          if (item.text.length > 0) streamedAssistantText = true;
          const deltaEvent: TurnEvent & { readonly traceEvents?: readonly RemoteTraceEvent[]; readonly telemetry?: TurnTelemetry } = {
            type: 'delta',
            text: item.text,
            timestamp: item.timestamp,
            ...(item.events.length > 0 ? { traceEvents: item.events } : {}),
            ...(item.telemetry ? { telemetry: item.telemetry } : {}),
          };
          yield deltaEvent;
        }
        await probePromise;
      } finally {
        deltaChannel.dispose();
      }
      if (hasProbeErr) throw probeErr;
      const res = probeResult!;

      const finishedAt = now();
      const parsedOutput = spec.parseExecuteOutput
        ? spec.parseExecuteOutput(res.stdout)
        : { text: res.stdout.trim() };
      const usage = parsedOutput.usage;
      const model = parsedOutput.model || effectiveModel;
      const metrics: TurnResultMetrics = {
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        ...(parsedOutput.modelUsage ? { modelUsage: parsedOutput.modelUsage } : {}),
      };
      if (signal.aborted || res.aborted || res.timedOut) {
        // Reaping can interrupt the last line. Bill complete records already
        // in the bounded collectors and preserve a redacted diagnostic tail.
        const stderr = redactSecrets(res.stderr.trim()).slice(-4096);
        const partial = !usage && spec.supportsInterruptedStepUsage
          ? interruptedStepUsage(res.stdout) : undefined;
        yield {
          type: 'error',
          code: 'VERIFY_TIMEOUT',
          message: `${spec.label} verification timed out or was cancelled.`,
          ...metrics,
          ...(partial ? { usage: partial, stepUsage: true } : {}),
          ...(stderr ? { stderr } : {}),
          timestamp: finishedAt,
        };
        return;
      }
      if (res.exitCode !== 0 || parsedOutput.isError) {
        const stderr = res.stderr.split(/\r?\n/)
          .filter(line => line.trim() !== 'Reading additional input from stdin. Close stdin to start the turn.')
          .join('\n').trim();
        const errDetail = parsedOutput.errorMessage || stderr || plainCliDiagnostic(res.stdout)
          || (res.exitCode !== 0 ? `${spec.label} exited with code ${res.exitCode}` : `${spec.label} returned an error.`);
        const isAuth = AUTH_ERROR_RE.test(errDetail);
        if (isAuth) {
          invalidateCliAuthProbeCaches(spec.id, ctx, finishedAt);
          recordCliRuntimeAuthFailure(spec.id, binaryPath, ctx, finishedAt);
        }
        yield {
          type: 'error',
          code: isAuth ? 'AUTH_REQUIRED' : 'INFERENCE_FAILED',
          message: redactSecrets(errDetail),
          ...metrics,
          timestamp: finishedAt,
        };
        return;
      }

      clearCliRuntimeAuthFailure(spec.id, binaryPath, ctx);

      const text = parsedOutput.text.trim();
      if (!text) {
        yield {
          type: 'error',
          code: 'EMPTY_INFERENCE_RESPONSE',
          ...metrics,
          message: `${spec.label} returned an empty response.`,
          timestamp: finishedAt,
        };
        return;
      }

      const parsedSidCheck = spec.supportsSessionResume && parsedOutput.sessionId
        ? validateRuntimeSessionIdArg(parsedOutput.sessionId)
        : undefined;
      const effectiveSessionId =
        parsedSidCheck && parsedSidCheck.ok && parsedSidCheck.value
          ? parsedSidCheck.value
          : sessionCheck.value;

      if (spec.resolvePostTurnContext && usage?.inputTokens && !usage.contextTokens && parsedOutput.sessionId) {
        const context = await spec.resolvePostTurnContext(ctx, parsedOutput.sessionId, startedAt, finishedAt);
        if (context) usage.contextTokens = context;
      }

      if (!streamedAssistantText) {
        yield { type: 'delta', text, timestamp: finishedAt };
      }
      yield {
        type: 'completed',
        text,
        runtimeId: spec.id,
        ...metrics,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        latencyMs: Math.max(0, finishedAt - startedAt),
        timestamp: finishedAt,
      };
    },
  };
}
