// Pluggable runtime selector policy loader extracted from runtime-registry.ts
// so runtime-registry.ts stays comfortably under 750 LOC.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RuntimeRoutingPolicy } from '../../platform/src/index.ts';
import type {
  RuntimeRegistryAlert,
  RuntimeSelectorPolicy,
} from './runtime-registry.ts';
import { errorMessage } from './runner-primitives.ts';
import type { PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';

export interface LoadRuntimeSelectorPolicyOptions {
  readonly onAlert?: (alert: RuntimeRegistryAlert) => void;
  readonly now?: () => number;
  readonly policyOverride?: RuntimeRoutingPolicy;
  readonly throwOnError?: boolean;
  readonly workerLifecycle?: Pick<PersistentWorkerLifecycleManager, 'isProtectedFromEviction' | 'get'>;
}

/**
 * Pluggable policy loader: defaults to StickyWeightedRendezvousPolicy (`sticky-hrw`)
 * when unconfigured, with Redline 1 fail-safe fallback to DefaultFirstEnabledPolicy on errors.
 */
export async function loadRuntimeSelectorPolicyImpl(
  env: NodeJS.ProcessEnv,
  deps: {
    readonly createDefaultPolicy: () => RuntimeSelectorPolicy;
    readonly createStickyHrwPolicy: () => RuntimeSelectorPolicy;
  },
  opts?: LoadRuntimeSelectorPolicyOptions,
): Promise<RuntimeSelectorPolicy> {
  const now = opts?.now ?? Date.now;
  const emitFallback = (code: string, message: string, cause?: unknown): RuntimeSelectorPolicy => {
    try { opts?.onAlert?.({ level: 'critical', code, message, ts: now() }); } catch { /* ignore */ }
    if (opts?.throwOnError) {
      const err = new Error(message) as Error & { code?: string; cause?: unknown };
      err.code = code;
      if (cause !== undefined) err.cause = cause;
      throw err;
    }
    return deps.createDefaultPolicy();
  };

  const moduleSpec = opts?.policyOverride?.selector ? undefined : env.LEAF_RUNTIME_POLICY_MODULE?.trim();
  if (moduleSpec) {
    if (env.LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY !== '1') {
      return emitFallback(
        'policy_module_disabled',
        'LEAF_RUNTIME_POLICY_MODULE is disabled by default. Set LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY=1 only for trusted modules.',
      );
    }
    try {
      const importUrl = moduleSpec.startsWith('file://') || moduleSpec.startsWith('node:')
        ? moduleSpec : pathToFileURL(path.resolve(moduleSpec)).href;
      const mod = (await import(importUrl)) as Record<string, unknown>;
      const factory = typeof mod.createRuntimeSelectorPolicy === 'function'
        ? (mod.createRuntimeSelectorPolicy as (e: NodeJS.ProcessEnv) => unknown)
        : typeof mod.default === 'function' ? (mod.default as (e: NodeJS.ProcessEnv) => unknown) : null;
      const candidate = factory ? await factory(env) : mod.default;
      if (candidate && typeof candidate === 'object' && typeof (candidate as RuntimeSelectorPolicy).select === 'function' && typeof (candidate as RuntimeSelectorPolicy).name === 'string') {
        return candidate as RuntimeSelectorPolicy;
      }
      return emitFallback('policy_module_invalid', 'LEAF_RUNTIME_POLICY_MODULE did not export a valid RuntimeSelectorPolicy; falling back to default');
    } catch (err) {
      return emitFallback('policy_module_load_error', `Failed to load LEAF_RUNTIME_POLICY_MODULE (${errorMessage(err)}); falling back to default`, err);
    }
  }

  const policyKind = (opts?.policyOverride?.selector ?? env.LEAF_RUNTIME_POLICY ?? 'sticky-hrw').trim().toLowerCase() || 'sticky-hrw';
  if (policyKind === 'default') return deps.createDefaultPolicy();
  if (policyKind === 'sticky-hrw') return deps.createStickyHrwPolicy();
  if (policyKind === 'schedule-window') {
    try {
      const { loadShiftScheduleConfig, ScheduleWindowRotationPolicy } = await import('./shift-rotation-policy.ts');
      return new ScheduleWindowRotationPolicy(
        loadShiftScheduleConfig(env, opts?.policyOverride),
        opts?.workerLifecycle ? { workerLifecycle: opts.workerLifecycle } : undefined,
      );
    } catch (err) {
      return emitFallback('shift_schedule_load_error', `Failed to load schedule-window policy (${errorMessage(err)}); falling back to default`, err);
    }
  }

  return emitFallback('policy_unknown', `Unknown LEAF_RUNTIME_POLICY "${policyKind}"; falling back to default`);
}
