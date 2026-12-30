import { redactSecrets } from '../../../../platform/src/index.ts';
import { loadRemoteNodeIdentity } from '../../remote-pairing.ts';
import type { FetchLike } from '../../scan/types.ts';
import {
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  RuntimeDriverRegistry,
} from '../drivers.ts';
import type { SetupStorePathOptions } from '../store.ts';
import {
  DOCTOR_EXIT_CODES,
  type DiscoveryContext,
  type DoctorExitCode,
  type RuntimeCommandProbe,
  type RuntimeEvidence,
  type SetupPlan,
} from '../types.ts';

export interface SharedSetupRuntimeOptions extends SetupStorePathOptions {
  readonly drivers?: RuntimeDriverRegistry;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchFn?: FetchLike;
  readonly pathExists?: (filePath: string) => boolean;
  readonly now?: () => number;
  readonly dataDir?: string;
}

export interface CreateSetupPlanOptions extends SharedSetupRuntimeOptions {
  readonly runtimeId?: string;
  readonly model?: string;
}

export interface ApplySetupPlanOptions extends SetupStorePathOptions {
  readonly now?: () => number;
  readonly dataDir?: string;
}

export interface VerifySetupRuntimeOptions extends SharedSetupRuntimeOptions {
  readonly model?: string;
  readonly prompt?: string;
  readonly skipInference?: boolean;
  readonly persistResult?: boolean;
  readonly cwd?: string;
  /** Optional already-inspected evidence from a prior discovery pass to avoid redundant probes (NB2). */
  readonly preInspectedEvidence?: RuntimeEvidence;
}

export function isSelectableState(state: RuntimeEvidence['state']): boolean {
  return state === 'unverified' || state === 'verified';
}

export function mapEvidenceToExitCode(ev: RuntimeEvidence): DoctorExitCode {
  if (ev.reasonCode === 'INSPECT_TIMEOUT' || ev.reasonCode === 'VERIFY_TIMEOUT') {
    return DOCTOR_EXIT_CODES.VERIFY_TIMEOUT;
  }
  switch (ev.state) {
    case 'unverified':
    case 'verified':
      return DOCTOR_EXIT_CODES.OK;
    case 'needs_sign_in':
      return DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED;
    case 'needs_selection':
      return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
    case 'not_found':
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
    case 'unavailable':
    case 'unsupported':
      return DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE;
    default:
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
  }
}

export function resolveSetupActionRequiredExitCode(
  plan: SetupPlan,
  requestedRuntimeId?: string,
): DoctorExitCode {
  if (plan.warnings.some((w) => w.code === 'INVALID_MODEL')) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }

  const targetId = requestedRuntimeId?.trim();
  if (targetId) {
    const targeted = plan.candidates.find((c) => c.runtimeId === targetId);
    if (!targeted) {
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
    }
    const mapped = mapEvidenceToExitCode(targeted);
    if (mapped !== DOCTOR_EXIT_CODES.OK) {
      return mapped;
    }
    // Fail-closed invariant: ACTION_REQUIRED must NEVER return exit 0.
    // Fall through to inspect non-selectable candidates below.
  }

  if (plan.candidates.some((c) => c.reasonCode === 'INSPECT_TIMEOUT' || c.reasonCode === 'VERIFY_TIMEOUT')) {
    return DOCTOR_EXIT_CODES.VERIFY_TIMEOUT;
  }
  if (plan.candidates.some((c) => c.state === 'needs_sign_in')) {
    return DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED;
  }
  if (plan.candidates.some((c) => c.state === 'needs_selection')) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }
  if (plan.candidates.some((c) => c.state === 'unavailable')) {
    return DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE;
  }
  if (plan.candidates.some((c) => isSelectableState(c.state))) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }
  return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
}

export function detectCloudMode(opts: { dataDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): 'disabled' | 'paired' {
  try {
    const identity = loadRemoteNodeIdentity({
      dataDir: opts.dataDir,
      env: opts.env,
    });
    return identity ? 'paired' : 'disabled';
  } catch {
    return 'disabled';
  }
}

/**
 * Parallel discovery & inspection across all registered drivers with per-driver fault isolation (NB1).
 * A throwing driver yields `state: 'unavailable'` evidence instead of crashing setup/doctor with exit 20.
 */
export async function discoverAndInspectAll(
  registry: RuntimeDriverRegistry,
  ctx: DiscoveryContext,
): Promise<RuntimeEvidence[]> {
  const now = ctx.now ?? (() => Date.now());
  const perDriver = await Promise.all(
    registry.list().map(async (driver): Promise<RuntimeEvidence[]> => {
      try {
        const candidates = await driver.discover(ctx);
        const inspected: RuntimeEvidence[] = [];
        for (const candidate of candidates) {
          try {
            inspected.push(await driver.inspect(candidate, ctx));
          } catch (err: unknown) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            inspected.push({
              runtimeId: candidate.runtimeId || driver.id,
              label: candidate.label || driver.label,
              kind: candidate.kind || driver.kind,
              state: 'unavailable',
              checkedAt: now(),
              inference: 'untested',
              reasonCode: 'DRIVER_INSPECT_ERROR',
              nextAction: `Driver inspection failed for ${driver.label}: ${msg}`,
            });
          }
        }
        return inspected;
      } catch (err: unknown) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        return [
          {
            runtimeId: driver.id,
            label: driver.label,
            kind: driver.kind,
            state: 'unavailable',
            checkedAt: now(),
            inference: 'untested',
            reasonCode: 'DRIVER_DISCOVER_ERROR',
            nextAction: `Driver discovery failed for ${driver.label}: ${msg}`,
          },
        ];
      }
    }),
  );
  return perDriver.flat();
}

export function sortEvidenceDeterministically(candidates: readonly RuntimeEvidence[]): RuntimeEvidence[] {
  const rank = new Map<string, number>();
  DEFAULT_RUNTIME_DRIVER_PRIORITY.forEach((id, idx) => rank.set(id, idx));
  // Keep the configured priority as a tie-breaker within each readiness tier.
  const preferred = (c: RuntimeEvidence) =>
    c.state === 'verified' || (c.state === 'unverified' && c.authenticated === true);
  return [...candidates].sort((a, b) => {
    if (preferred(a) !== preferred(b)) return preferred(a) ? -1 : 1;
    const ra = rank.get(a.runtimeId) ?? 999;
    const rb = rank.get(b.runtimeId) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.runtimeId.localeCompare(b.runtimeId);
  });
}
