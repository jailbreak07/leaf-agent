// D7 §4.5 machine-consumable `runNodeDoctor()` implementation.
// Strictly read-only (0 config writes) and performs 0 paid inference calls by default.
// Reuses already-inspected evidence on `--verify-inference` (NB2), maps exit codes consistently (B4),
// and redacts caught error messages (B5).

import { defaultDrivers } from '@leaf/platform/provider-descriptors';
import { redactSecrets } from '../../../platform/src/index.ts';
import {
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
} from './drivers.ts';
import {
  detectCloudMode,
  discoverAndInspectAll,
  isSelectableState,
  mapEvidenceToExitCode,
  sortEvidenceDeterministically,
  verifySetupRuntime,
  type SharedSetupRuntimeOptions,
} from './engine.ts';
import { SetupPolicyStoreError, loadNodeSetupPolicy } from './store.ts';
import {
  DOCTOR_EXIT_CODES,
  type DoctorCheck,
  type DoctorReport,
} from './types.ts';

const DEFAULT_DOCTOR_DISCOVER_TIMEOUT_MS = 4_000;
const SUPPORTED_DOCTOR_DRIVER_IDS = defaultDrivers
  .filter((driver) => driver.kind !== 'desktop_app')
  .map((driver) => driver.id);

function formatOrList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

export interface RunNodeDoctorOptions extends SharedSetupRuntimeOptions {
  readonly verifyInference?: boolean;
  readonly prompt?: string;
  readonly localNodeState?: 'running' | 'stopped' | 'error';
}

/**
 * D7 §4.5 machine-consumable factual diagnostic report.
 * Strictly read-only (0 config writes) and performs 0 paid inference calls unless
 * `options.verifyInference === true`.
 */
export async function runNodeDoctor(options: RunNodeDoctorOptions = {}): Promise<DoctorReport> {
  const now = options.now ?? (() => Date.now());
  const kernelState = options.localNodeState ?? 'running';
  const cloud = detectCloudMode({
    dataDir: options.dataDir,
    env: options.env,
    platform: options.platform,
  });

  const remoteOnly = cloud === 'paired' && kernelState === 'stopped';
  const standaloneChildCandidate = cloud === 'disabled' && kernelState === 'stopped';
  const localKernelOptional = remoteOnly || standaloneChildCandidate;
  const localNode = remoteOnly ? 'unknown' : kernelState;

  try {
    const registry = options.drivers ?? createDefaultRuntimeDriverRegistry();
    // NB2: bound discovery/inspect timeout independently from verifyInference timeout
    const discoverTimeoutMs = Math.min(
      options.timeoutMs ?? DEFAULT_DOCTOR_DISCOVER_TIMEOUT_MS,
      DEFAULT_DOCTOR_DISCOVER_TIMEOUT_MS,
    );
    const ctx = buildDiscoveryContext({
      env: options.env,
      platform: options.platform,
      homeDir: options.homeDir,
      timeoutMs: discoverTimeoutMs,
      signal: options.signal,
      runCommand: options.runCommand,
      fetchFn: options.fetchFn,
      pathExists: options.pathExists,
      now,
    });

    const policy = loadNodeSetupPolicy(options);
    const defaultRuntime = policy?.defaultRuntimeId ?? null;
    const rawCandidates = await discoverAndInspectAll(registry, ctx);
    const candidates = sortEvidenceDeterministically(rawCandidates);

    const checks: DoctorCheck[] = [];
    if (remoteOnly) {
      checks.push({
        id: 'local.kernel',
        status: 'skipped',
        reasonCode: 'LOCAL_KERNEL_NOT_REQUIRED',
        detail: 'Local Kernel IPC unreachable. Paired nodes do not require a local Kernel.',
      });
    } else if (standaloneChildCandidate) {
      checks.push({
        id: 'local.kernel',
        status: 'skipped',
        reasonCode: 'LOCAL_KERNEL_NOT_REQUIRED',
        detail:
          'Local Kernel IPC is not running. Child nodes do not require a local Kernel; pair via `leaf node pair --url <gateway-url> --code <code>` and run `leaf node connect` (or run `leaf up` for a local control plane).',
        nextAction: 'leaf node pair --url <gateway-url> --code <code>',
      });
    } else {
      checks.push({
        id: 'local.node',
        status: localNode === 'running' ? 'ok' : 'fail',
        ...(localNode !== 'running'
          ? { reasonCode: 'LOCAL_NODE_UNAVAILABLE', nextAction: 'leaf up' }
          : {}),
      });
    }
    if (cloud === 'paired') {
      checks.push({
        id: 'remote.connection',
        status: 'skipped',
        detail: 'Pairing identity found. Live connection to the control plane was not checked.',
      });
    }
    checks.push({
      id: 'runtime.discovery',
      status: 'ok',
      detail: `Discovered ${candidates.length} runtime candidate(s).`,
    });

    function report(
      status: DoctorReport['status'],
      exitCode: DoctorReport['exitCode'],
      overrides: Partial<Pick<DoctorReport, 'defaultRuntime' | 'inference' | 'candidates'>> = {},
    ): DoctorReport {
      return {
        schemaVersion: 1,
        status,
        exitCode,
        localNode,
        cloud,
        defaultRuntime,
        inference: 'untested',
        checkedAt: now(),
        candidates,
        checks,
        ...overrides,
      };
    }

    if (!localKernelOptional && localNode !== 'running') {
      return report('error', DOCTOR_EXIT_CODES.INTERNAL_ERROR);
    }

    if (!defaultRuntime) {
      if (candidates.some((c) => isSelectableState(c.state))) {
        checks.push({
          id: 'runtime.selection',
          status: 'required',
          reasonCode: 'NO_RUNTIME_SELECTED',
          nextAction: 'leaf setup',
        });
        return report('action_required', DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED, { defaultRuntime: null });
      }

      const timedOut = candidates.find(
        (c) => c.reasonCode === 'INSPECT_TIMEOUT' || c.reasonCode === 'VERIFY_TIMEOUT',
      );
      if (timedOut) {
        checks.push({
          id: 'runtime.selection',
          status: 'fail',
          reasonCode: timedOut.reasonCode ?? 'INSPECT_TIMEOUT',
          nextAction: timedOut.nextAction ?? 'Retry `leaf doctor` or increase --timeout-ms.',
        });
        return report('action_required', DOCTOR_EXIT_CODES.VERIFY_TIMEOUT, { defaultRuntime: null });
      }

      const needsSignIn = candidates.find((c) => c.state === 'needs_sign_in');
      if (needsSignIn) {
        checks.push({
          id: 'runtime.selection',
          status: 'required',
          reasonCode: needsSignIn.reasonCode ?? 'AUTH_REQUIRED',
          nextAction: needsSignIn.nextAction ?? 'Complete third-party sign-in and re-run `leaf setup`.',
        });
        return report('action_required', DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED, { defaultRuntime: null });
      }

      const needsSelection = candidates.find((c) => c.state === 'needs_selection');
      if (needsSelection) {
        checks.push({
          id: 'runtime.selection',
          status: 'required',
          reasonCode: needsSelection.reasonCode ?? 'NO_LOCAL_MODELS',
          nextAction: needsSelection.nextAction ?? 'Select or pull a local model and re-run `leaf setup`.',
        });
        return report('action_required', DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED, { defaultRuntime: null });
      }

      const unavailable = candidates.find((c) => c.state === 'unavailable');
      if (unavailable) {
        checks.push({
          id: 'runtime.selection',
          status: 'fail',
          reasonCode: unavailable.reasonCode ?? 'RUNTIME_UNAVAILABLE',
          nextAction: unavailable.nextAction ?? 'Repair or install a supported runtime and re-run `leaf setup`.',
        });
        return report('action_required', DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE, { defaultRuntime: null });
      }

      checks.push({
        id: 'runtime.selection',
        status: 'required',
        reasonCode: 'NO_SUPPORTED_RUNTIME',
        nextAction: `Install a supported local runtime (${formatOrList(SUPPORTED_DOCTOR_DRIVER_IDS)}) and run \`leaf setup\`.`,
      });
      return report('action_required', DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME, { defaultRuntime: null });
    }

    const activeEvidence = candidates.findLast((c) => c.runtimeId === defaultRuntime);
    if (!activeEvidence) {
      checks.push({
        id: 'runtime.selection',
        status: 'fail',
        reasonCode: 'NO_SUPPORTED_RUNTIME',
        detail: `Configured default runtime "${defaultRuntime}" was not found.`,
        nextAction: 'leaf setup',
      });
      return report('action_required', DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME);
    }

    if (!isSelectableState(activeEvidence.state)) {
      const exitCode = mapEvidenceToExitCode(activeEvidence);
      checks.push({
        id: 'runtime.selection',
        status: exitCode === DOCTOR_EXIT_CODES.VERIFY_TIMEOUT || exitCode === DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE ? 'fail' : 'required',
        reasonCode: activeEvidence.reasonCode ?? activeEvidence.state.toUpperCase(),
        nextAction: activeEvidence.nextAction ?? 'leaf setup',
      });
      return report('action_required', exitCode);
    }

    checks.push({
      id: 'runtime.selection',
      status: 'ok',
      detail: `Selected default runtime "${defaultRuntime}".`,
    });

    if (options.verifyInference === true) {
      const verified = await verifySetupRuntime(defaultRuntime, {
        ...options,
        persistResult: false, // keep `doctor` strictly read-only
        preInspectedEvidence: activeEvidence, // NB2: avoid redundant discover/inspect
      });
      const updatedCandidates = verified.evidence
        ? candidates.map((c) => (c.runtimeId === defaultRuntime ? verified.evidence! : c))
        : candidates;

      if (verified.outcome === 'READY') {
        checks.push({
          id: 'runtime.inference',
          status: 'ok',
          detail: `Verified inference succeeded for "${defaultRuntime}" in ${verified.latencyMs}ms.`,
        });
        return report('ready', DOCTOR_EXIT_CODES.OK, {
          inference: 'succeeded',
          candidates: updatedCandidates,
        });
      }

      checks.push({
        id: 'runtime.inference',
        status: 'fail',
        reasonCode: verified.reasonCode ?? 'INFERENCE_FAILED',
        nextAction: verified.nextAction,
      });
      return report('action_required', verified.exitCode, {
        inference: 'failed',
        candidates: updatedCandidates,
      });
    }

    checks.push({
      id: 'runtime.inference',
      status: 'skipped',
      reasonCode: 'INFERENCE_NOT_TESTED',
      nextAction: 'leaf doctor --verify-inference',
    });

    return report('configured_unverified', DOCTOR_EXIT_CODES.OK);
  } catch (err: unknown) {
    const code = err instanceof SetupPolicyStoreError ? err.code : 'INTERNAL_ERROR';
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    return {
      schemaVersion: 1,
      status: 'error',
      exitCode: DOCTOR_EXIT_CODES.INTERNAL_ERROR,
      localNode: 'error',
      cloud,
      defaultRuntime: null,
      inference: 'untested',
      checkedAt: now(),
      candidates: [],
      checks: [
        {
          id: 'leaf.internal',
          status: 'fail',
          reasonCode: code,
          detail: message,
          nextAction: 'Inspect Leaf setup policy file or re-run `leaf setup`.',
        },
      ],
    };
  }
}
