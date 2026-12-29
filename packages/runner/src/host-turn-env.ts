// Shared host-side ActorToolExecutor factory and model provider env resolvers,
// re-exporting sandbox policy, worker env hygiene, worktree resolution, root token minting,
// engine halt alerting, and runtime pool loaders from `host-turn-runtime-env.ts`.
// Reused by both `HostTurnExecutor` (`runner-daemon.ts` + `node-daemon.ts`) and CLI helpers.

import path from 'node:path';
import { validDiscoveryProject } from './discovery.ts';
import { pinReadRootParent, resolveAttachmentEnv } from './inbox-attachments.ts';
import { DEFAULT_BUNDLED_SKILLS_DIR, readableSkillsForActor } from './prompt-builder.ts';
import {
  createExecdToolExecutor,
  createSandboxDriver,
  type ExecdClient,
  type ExecdToolExecutor,
  type SandboxDriver,
  type SandboxPolicy,
  type WorkerCapabilityProxy,
} from '../../execd/src/index.ts';
import type { ToolCallSpec } from './pi-core/calls.ts';
import {
  defaultLocalProvider, ensureRootDeliverablesDirSync, extractApiModelFromDelegatePrefix,
  isGitWorkspace, isRelativeDeliverablePath, managedReportWorkspace, parseIssueDeliverablesDirPath, parseTestForceDriver,
} from '../../platform/src/index.ts';
import {
  applyWorkerEnvHygiene,
  buildRuntimePolicyEnvOverlay,
  buildToolRuntimeEnv,
  createEngineHaltAlertHandler,
  discoverConfiguredRuntimeAgentTypes,
  emitJsonLine,
  isLeafInternalManagementEnvKey,
  isReadOnlyReleasePath,
  loadConfiguredLocalRuntimes,
  resolveActorWorktreeRoot,
  resolveLocalExecutionSandboxPolicy,
  resolveReadOnlyReleasePaths,
  resolveWorkerTmpDir,
  runtimeSelectorPolicyKey,
  type LoadedLocalRuntimesResult,
  type LocalExecutionSandboxPolicy,
  type ToolRuntimeEnvOptions,
} from './host-turn-runtime-env.ts';
import { createModelProvider, stripApiModelPrefix, type ModelProvider } from './pi-core/provider.ts';
import {
  PROVIDER_KIND_ALIASES,
  buildModelProviderConfigForKind,
  hasNonOfficialProxyProvider,
  loadEffectiveProviderKeysEnv,
  readProviderEnvForKind,
  selectAutoConfiguredProviderKind,
  type RealApiProviderKind,
} from './provider-keys-resolver.ts';
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from './runner-ctx-proxy.ts';
import { ToolExecutorBridge } from './tools/executor-bridge.ts';

export {
  applyWorkerEnvHygiene,
  buildRuntimePolicyEnvOverlay,
  buildToolRuntimeEnv,
  createEngineHaltAlertHandler,
  discoverConfiguredRuntimeAgentTypes,
  emitJsonLine,
  isLeafInternalManagementEnvKey,
  isReadOnlyReleasePath,
  loadConfiguredLocalRuntimes,
  resolveActorWorktreeRoot,
  resolveLocalExecutionSandboxPolicy,
  resolveReadOnlyReleasePaths,
  resolveWorkerTmpDir,
  runtimeSelectorPolicyKey,
  type LoadedLocalRuntimesResult,
  type LocalExecutionSandboxPolicy,
  type ToolRuntimeEnvOptions,
};

export interface CreateActorToolExecutorOptions {
  dbPath: string; tracesDir: string; socketPath: string; actorId: string;
  actorKind?: string | null; parentId?: string | null; projectId?: string | null;
  isDreamWorker?: boolean; capabilities?: readonly string[]; actorWorkDir?: string | null;
  actorWorktreeRoot?: string | null; writeScope?: readonly string[];
  deliverablesDir?: string | null;
  deliverablesDirs?: readonly string[];
  coordinatorWorkDir?: string | null;
  skillsDirs?: readonly string[];
  sandboxMode?: 'read_only' | 'workspace_write' | 'full_access'; sandbox?: SandboxDriver; strictIsolationPolicy?: boolean;
  execdClient?: ExecdClient; mode?: string; runnerId?: string; env?: NodeJS.ProcessEnv; cwd?: string;
}

export interface ToolExecutionLeaseIdentity {
  readonly turnId: string;
  readonly leaseEpoch?: number;
}

export type ActorToolExecutor = (ToolExecutorBridge | ExecdToolExecutor) & {
  readonly retainedProxyCount?: number;
  setExecutionLease?: (lease: ToolExecutionLeaseIdentity | null, projects?: readonly string[], selectedProject?: string) => void;
  closeTurnIfIdle?: (onIdle?: () => void) => Promise<boolean>;
  forceClose?: () => Promise<void>;
  close?: () => Promise<void>;
  runtime?: {
    worktreeRoot: string;
    cwd?: string;
    writeScope: string[];
    sandbox?: SandboxDriver;
    actorId: string;
    parentId: string | null;
    env: NodeJS.ProcessEnv;
    execdSocketPath?: string;
  };
};

export interface ResolveActorReadOnlyRootsOptions {
  readonly dbPath?: string | null;
  readonly actorKind?: string | null;
  readonly actorWorkDir?: string | null;
  readonly coordinatorWorkDir?: string | null;
  readonly skillsDirs?: readonly string[];
  readonly bundledSkillsDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the minimal read-only host roots for an actor's uploads (`files/`, `images/`),
 * attachments, and readable skills (bundled + actor-visible workspace/configured skills)
 * so API file tools, bash sandboxes, and CLI delegates can read them without relaxing
 * write permissions or bloating worker `<available_skills>` prompts.
 */
export function resolveActorReadOnlyRoots(opts: ResolveActorReadOnlyRootsOptions): string[] {
  const env = opts.env ?? process.env;
  const { LEAF_UPLOADS_DIR: uploads, LEAF_ATTACHMENTS_DIR: attachments } = resolveAttachmentEnv(opts.dbPath, env);
  const bundledDir = opts.bundledSkillsDir ?? DEFAULT_BUNDLED_SKILLS_DIR;
  const skills = readableSkillsForActor(opts.actorKind, {
    workDir: opts.actorWorkDir,
    env,
    coordinatorWorkDir: opts.coordinatorWorkDir,
    skillsDirs: opts.skillsDirs,
    bundledSkillsDir: bundledDir,
  });
  // A configured or bundled catalog can live under a release alias (/opt/leaf/current).
  // Pin that trusted parent only, never resolve the individual skill or a workspace link.
  const catalogs = new Set(
    [...(opts.skillsDirs ?? []), env.LEAF_SKILLS_DIR, bundledDir]
      .flatMap((dir) => dir?.split(path.delimiter) ?? [])
      .map((dir) => dir.trim())
      .filter(Boolean)
      .map((dir) => path.resolve(dir)),
  );
  return [
    ...new Set([
      ...(uploads ? ['files', 'images'].map((dir) => path.join(uploads, dir)) : []),
      ...(attachments ? [attachments] : []),
      ...skills.map((skill) => {
        const root = path.dirname(skill.location);
        return catalogs.has(path.dirname(root)) ? pinReadRootParent(root) : root;
      }),
    ]),
  ];
}

export function createActorToolExecutor(opts: CreateActorToolExecutorOptions): ActorToolExecutor {
  const env = opts.env ?? process.env;
  const actorWorktree = resolveActorWorktreeRoot(opts.actorWorktreeRoot ?? opts.actorWorkDir, env, opts.cwd);
  const actorWorkDir = opts.actorWorkDir?.trim()
    ? resolveActorWorktreeRoot(opts.actorWorkDir, env, opts.cwd)
    : actorWorktree;
  const execdSock = env.LEAF_EXECD_SOCK?.trim();
  const writeScope = opts.sandboxMode === 'read_only'
    ? []
    : (opts.writeScope !== undefined ? [...opts.writeScope] : ['.']);
  const effectiveDeliverablesDirs =
    writeScope.length > 0
      ? [
          ...new Set(
            [
              ...(opts.deliverablesDirs ?? []),
              ...(typeof opts.deliverablesDir === 'string' && opts.deliverablesDir.trim()
                ? [opts.deliverablesDir.trim()]
                : []),
            ]
              .map((dir) => dir.trim())
              .filter(Boolean),
          ),
        ]
      : [];
  const effectiveDeliverablesDir = effectiveDeliverablesDirs[0] ?? null;
  const readOnlyRoots = resolveActorReadOnlyRoots({
    dbPath: opts.dbPath,
    actorKind: opts.actorKind,
    actorWorkDir: opts.actorWorkDir,
    coordinatorWorkDir: opts.coordinatorWorkDir,
    skillsDirs: opts.skillsDirs,
    env,
  });
  // The executor predates the Kernel claim. Lease the selected cwd or
  // temporary reads only for that batch, including on reused executors.
  const filePolicy: Partial<Omit<SandboxPolicy, 'worktreeRoot' | 'writeScope'>> = {
    ...(effectiveDeliverablesDirs.length > 0 ? { rwBinds: effectiveDeliverablesDirs } : {}),
    ...(readOnlyRoots.length > 0 ? { roBinds: readOnlyRoots, fileReadRoots: readOnlyRoots } : {}),
  };
  const gitRoot = opts.actorKind === 'root' && writeScope.length > 0 && isGitWorkspace(actorWorktree);
  const managed = gitRoot ? managedReportWorkspace(opts.dbPath, env, 'ensure') : null;
  const managedReports = managed ? ensureRootDeliverablesDirSync(managed, { hostHomeDir: env.HOME ?? env.USERPROFILE }) : null;
  if (managedReports) filePolicy.rwBinds = [managedReports];
  const workerReports = opts.actorKind === 'worker'
    ? effectiveDeliverablesDirs
        .map((dir) => parseIssueDeliverablesDirPath(dir))
        .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null)
    : [];
  let leaseProject: string | undefined;
  // Resolve report references against the same persistent root for local and
  // execd calls. Leave all other project paths relative to the selected cwd.
  const resolveReportCall = (spec: ToolCallSpec) => {
    if (!leaseProject && !gitRoot && workerReports.length === 0) return spec;
    if (!['read', 'write', 'edit'].includes(spec.tool) || typeof spec.args?.path !== 'string') return spec;
    const cwd = leaseProject ?? actorWorkDir;
    const relative = path.relative(cwd, path.resolve(cwd, spec.args.path));
    if (!isRelativeDeliverablePath(relative)) return spec;
    if (workerReports.length > 0) {
      const matched = workerReports.find((r) => relative.startsWith(path.join('deliverables', r.issueId) + path.sep));
      if (!matched) return spec;
      return { ...spec, args: { ...spec.args, path: path.resolve(matched.baseDir, relative) } };
    }
    if (gitRoot && !managedReports) throw new Error('Managed report directory unavailable');
    return { ...spec, args: { ...spec.args, path: path.resolve(managed ?? actorWorktree, relative) } };
  };
  const setProjectLease = (selected?: string, projects: readonly string[] = []) => {
    if (opts.actorKind !== 'root') return;
    if (selected && !validDiscoveryProject(selected, env)) throw new Error('Selected project directory changed');
    leaseProject = selected;
    const reports = gitRoot ? managedReports : selected && selected !== actorWorktree && writeScope.length
      ? ensureRootDeliverablesDirSync(actorWorktree, { hostHomeDir: env.HOME ?? env.USERPROFILE }) : null;
    const writable = reports ?? effectiveDeliverablesDir;
    if (writable) filePolicy.rwBinds = [writable];
    else delete filePolicy.rwBinds;
    if (!projects.length && !filePolicy.readOnlyProjects) return;
    const roots = [...new Set([...readOnlyRoots, ...projects])];
    filePolicy.roBinds = filePolicy.fileReadRoots = roots;
    if (projects.length) filePolicy.readOnlyProjects = projects;
    else delete filePolicy.readOnlyProjects;
  };
  const runtimeEnv = buildToolRuntimeEnv({
    dbPath: opts.dbPath,
    tracesDir: opts.tracesDir,
    socketPath: opts.socketPath,
    actorId: opts.actorId,
    actorKind: opts.actorKind,
    parentId: opts.parentId,
    projectId: opts.projectId,
    worktreeRoot: actorWorktree,
    deliverablesDir: managedReports ?? effectiveDeliverablesDir,
    mode: opts.mode,
    runnerId: opts.runnerId,
    env,
  });

  if (execdSock) {
    let activeExecutionLease: ToolExecutionLeaseIdentity | null = null;
    const buildLiveExecdRuntimeEnv = (): Record<string, string> => {
      const snap: Record<string, string> = {};
      for (const [k, v] of Object.entries(runtimeEnv)) {
        if (typeof v === 'string' && k !== 'LEAF_KERNEL_SOCK' && k !== 'LEAF_KERNEL_AUTH_TOKEN' && k !== 'TMPDIR' && k !== 'TEMP' && k !== 'TMP') snap[k] = v;
      }
      if (activeExecutionLease) {
        snap.LEAF_TURN_ID = activeExecutionLease.turnId;
        if (
          typeof activeExecutionLease.leaseEpoch === 'number' &&
          Number.isInteger(activeExecutionLease.leaseEpoch) &&
          activeExecutionLease.leaseEpoch > 0
        ) {
          snap.LEAF_LEASE_EPOCH = String(activeExecutionLease.leaseEpoch);
        } else {
          delete snap.LEAF_LEASE_EPOCH;
        }
      }
      return snap;
    };
    const execdRuntimeEnv = buildLiveExecdRuntimeEnv();
    const activeBashProxies = new Set<WorkerCapabilityProxy>();
    const setExecutionLease: NonNullable<ActorToolExecutor['setExecutionLease']> = (lease, projects, selectedProject) => {
      setProjectLease(lease ? selectedProject : undefined, lease ? projects : undefined);
      runtimeEnv.LEAF_WORKTREE_ROOT = execdRuntimeEnv.LEAF_WORKTREE_ROOT = leaseProject ?? actorWorktree;
      activeExecutionLease = lease ? { ...lease } : null;
      for (const proxy of activeBashProxies) {
        proxy.setExecutionLease(activeExecutionLease);
      }
      if (lease) {
        runtimeEnv.LEAF_TURN_ID = lease.turnId;
        execdRuntimeEnv.LEAF_TURN_ID = lease.turnId;
        if (
          typeof lease.leaseEpoch === 'number' &&
          Number.isInteger(lease.leaseEpoch) &&
          lease.leaseEpoch > 0
        ) {
          const epochStr = String(lease.leaseEpoch);
          runtimeEnv.LEAF_LEASE_EPOCH = epochStr;
          execdRuntimeEnv.LEAF_LEASE_EPOCH = epochStr;
        } else {
          delete runtimeEnv.LEAF_LEASE_EPOCH;
          delete execdRuntimeEnv.LEAF_LEASE_EPOCH;
        }
      } else {
        delete runtimeEnv.LEAF_TURN_ID;
        delete runtimeEnv.LEAF_LEASE_EPOCH;
        delete execdRuntimeEnv.LEAF_TURN_ID;
        delete execdRuntimeEnv.LEAF_LEASE_EPOCH;
      }
    };
    const retainedProxyCleanups = new Set<() => Promise<void>>();
    let inFlightCalls = 0;
    let turnFinished = false;
    let onIdleCallback: (() => void) | undefined;
    let origCloseRef: (() => Promise<void>) | null = null;
    const RETAINED_NOT_FOUND_GRACE_MS = 5_000;
    const drainCloseIfQuiescent = async () => {
      if (turnFinished && inFlightCalls === 0 && retainedProxyCleanups.size === 0) {
        const cb = onIdleCallback;
        onIdleCallback = undefined;
        await origCloseRef?.().catch(() => {});
        cb?.();
      }
    };

    const execdExecutor = createExecdToolExecutor({
      ...(opts.execdClient ? { client: opts.execdClient } : { socketPath: execdSock }),
      authToken: env.LEAF_EXECD_AUTH_TOKEN,
      tracesDir: opts.tracesDir,
      workDir: actorWorkDir,
      leaseWorktreeRoot: () => leaseProject,
      worktreeRoot: actorWorktree,
      writeScope,
      sandboxPolicy: filePolicy,
      actorId: opts.actorId,
      actorKind: opts.actorKind ?? null,
      parentId: opts.parentId ?? null,
      projectId: opts.projectId ?? env.LEAF_PROJECT_ID ?? null,
      runtimeEnv: execdRuntimeEnv,
      prepareCallRuntimeEnv: async (spec, _baseRuntimeEnv) => {
        // Always materialize live runtime env (with current LEAF_TURN_ID / LEAF_LEASE_EPOCH
        // and stripped LEAF_KERNEL_SOCK) per tool call rather than relying on the pre-acquire snapshot.
        const liveBaseRuntimeEnv = buildLiveExecdRuntimeEnv();
        if (spec.tool !== 'bash') {
          return { runtimeEnv: liveBaseRuntimeEnv };
        }
        const started = await startRunnerCtxProxy({
          kernelSockPath: opts.socketPath,
          actorId: opts.actorId,
          actorKind: opts.actorKind ?? null,
          parentId: opts.parentId ?? null,
          projectId: opts.projectId ?? env.LEAF_PROJECT_ID ?? null,
          ...(opts.isDreamWorker !== undefined ? { isDreamWorker: opts.isDreamWorker } : {}),
          ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
          baseRuntimeEnv: liveBaseRuntimeEnv,
          execdClient: execdExecutor.client,
          executionLease: activeExecutionLease,
          env,
        });
        if (started.proxy) activeBashProxies.add(started.proxy);
        const closeStarted = async () => {
          if (started.proxy) activeBashProxies.delete(started.proxy);
          await started.close();
        };
        return {
          runtimeEnv: started.runtimeEnv,
          ...(started.bgNotifyToken ? { bgNotifyToken: started.bgNotifyToken } : {}),
          cleanup: async (result) => {
            if (result?.backgrounded === true && result.taskId) {
              const taskId = result.taskId;
              const retainedAt = Date.now();
              let closed = false;
              let successfulPolls = 0;
              let pollInFlight = false;
              let drainTimer: NodeJS.Timeout | undefined;
              const closeRetained = async () => {
                if (closed) return;
                closed = true;
                clearInterval(poll);
                if (drainTimer) clearTimeout(drainTimer);
                retainedProxyCleanups.delete(closeRetained);
                await closeStarted();
                await drainCloseIfQuiescent();
              };
              const poll = setInterval(async () => {
                if (closed || pollInFlight) return;
                pollInFlight = true;
                try {
                  const st = await execdExecutor.client.bgStatus({
                    taskId,
                    callerActorId: opts.actorId,
                    callerActorKind: opts.actorKind ?? 'worker',
                  });
                  successfulPolls += 1;
                  if (st.settled === true) {
                    clearInterval(poll);
                    drainTimer = setTimeout(() => {
                      void closeRetained();
                    }, 100);
                    drainTimer.unref();
                  }
                } catch (err) {
                  const errCode =
                    err &&
                    typeof err === 'object' &&
                    'code' in err &&
                    typeof (err as { code?: unknown }).code === 'string'
                      ? (err as { code: string }).code
                      : '';
                  if (
                    (errCode === 'TASK_NOT_FOUND' || errCode === 'PERMISSION_DENIED') &&
                    (successfulPolls >= 1 || Date.now() - retainedAt >= RETAINED_NOT_FOUND_GRACE_MS)
                  ) {
                    await closeRetained();
                  }
                } finally {
                  pollInFlight = false;
                }
              }, 500);
              poll.unref();
              retainedProxyCleanups.add(closeRetained);
              return;
            }
            await closeStarted();
          },
        };
      },
    });
    const origClose = execdExecutor.close.bind(execdExecutor);
    const origExecuteCall: typeof execdExecutor.executeCall = execdExecutor.executeCall.bind(execdExecutor);
    origCloseRef = origClose;
    const closeTurnIfIdle = async (onIdle?: () => void): Promise<boolean> => {
      turnFinished = true;
      if (inFlightCalls === 0 && retainedProxyCleanups.size === 0) {
        await origClose();
        onIdle?.();
        return true;
      }
      if (onIdle) {
        const prev = onIdleCallback;
        onIdleCallback = prev ? () => { prev(); onIdle(); } : onIdle;
      }
      return false;
    };
    const forceClose = async (): Promise<void> => {
      turnFinished = true;
      const cb = onIdleCallback;
      onIdleCallback = undefined;
      await Promise.allSettled([...retainedProxyCleanups].map((fn) => fn()));
      await origClose();
      cb?.();
    };
    const adapted = Object.assign(execdExecutor, {
      executeCall: async (...args: Parameters<typeof origExecuteCall>) => {
        turnFinished = false;
        inFlightCalls += 1;
        try {
          return await origExecuteCall(args[0], resolveReportCall(args[1]), args[2]);
        } finally {
          inFlightCalls -= 1;
          await drainCloseIfQuiescent();
        }
      },
      setExecutionLease,
      closeTurnIfIdle,
      forceClose,
      async close(): Promise<void> { await closeTurnIfIdle(); },
      runtime: {
        get worktreeRoot() { return leaseProject ?? actorWorktree; },
        get cwd() { return leaseProject ?? actorWorkDir; },
        writeScope, actorId: opts.actorId,
        parentId: opts.parentId ?? null, env: runtimeEnv, execdSocketPath: execdSock,
      },
    }) as ActorToolExecutor;
    Object.defineProperty(adapted, 'retainedProxyCount', {
      get: () => retainedProxyCleanups.size, enumerable: true, configurable: true,
    });
    return adapted;
  }

  const sandboxPolicy = resolveLocalExecutionSandboxPolicy({
    mode: opts.mode, env, requestedSandboxMode: opts.sandboxMode, strictIsolationPolicy: opts.strictIsolationPolicy,
  });
  const effectiveSandbox = opts.sandbox ?? createSandboxDriver({ mode: sandboxPolicy.sandboxDriverMode, env });

  let activeExecutionLease: ToolExecutionLeaseIdentity | null = null;
  let closed = false;
  const activeBashProxies = new Set<WorkerCapabilityProxy>();
  const startingBashProxies = new Set<Promise<StartedRunnerCtxProxy>>();

  const local = new ToolExecutorBridge({
    tracesDir: opts.tracesDir,
    runtime: {
      worktreeRoot: actorWorktree, cwd: actorWorkDir, writeScope, sandbox: effectiveSandbox,
      sandboxPolicy: filePolicy,
      actorId: opts.actorId,
      actorKind: opts.actorKind ?? null,
      parentId: opts.parentId ?? null,
      projectId: opts.projectId ?? env.LEAF_PROJECT_ID ?? null,
      ...(opts.isDreamWorker !== undefined ? { isDreamWorker: opts.isDreamWorker } : {}),
      ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      env: runtimeEnv,
      pathEnv: env,
      includeEnvDenyRead: true,
      useWorkerCapabilityProxy: true,
      getExecutionLease: () => activeExecutionLease,
      isClosed: () => closed,
      onProxyStarting: (promise) => {
        startingBashProxies.add(promise);
        void promise.then(
          (started) => {
            startingBashProxies.delete(promise);
            if (closed) {
              started.proxy?.setExecutionLease(null);
              void started.close().catch(() => {});
            }
          },
          () => {
            startingBashProxies.delete(promise);
          },
        );
      },
      onProxyStarted: (proxy) => {
        if (closed) {
          proxy.setExecutionLease(null);
          void proxy.close().catch(() => {});
          return () => {};
        }
        proxy.setExecutionLease(activeExecutionLease);
        activeBashProxies.add(proxy);
        return () => {
          activeBashProxies.delete(proxy);
        };
      },
    },
  });
  const executeLocal = local.executeCall.bind(local);
  local.executeCall = (batch, spec, signal) => executeLocal(batch, resolveReportCall(spec), signal);

  const bridge = local as ActorToolExecutor;
  bridge.setExecutionLease = (lease, projects, selectedProject) => {
    setProjectLease(!closed && lease ? selectedProject : undefined, !closed && lease ? projects : undefined);
    bridge.runtime!.worktreeRoot = runtimeEnv.LEAF_WORKTREE_ROOT = leaseProject ?? actorWorktree;
    bridge.runtime!.cwd = leaseProject ?? actorWorkDir;
    if (closed) {
      activeExecutionLease = null;
      delete runtimeEnv.LEAF_TURN_ID;
      delete runtimeEnv.LEAF_LEASE_EPOCH;
      return;
    }
    activeExecutionLease = lease ? { ...lease } : null;
    for (const proxy of activeBashProxies) {
      proxy.setExecutionLease(activeExecutionLease);
    }
    if (lease) {
      runtimeEnv.LEAF_TURN_ID = lease.turnId;
      if (
        typeof lease.leaseEpoch === 'number' &&
        Number.isInteger(lease.leaseEpoch) &&
        lease.leaseEpoch > 0
      ) {
        runtimeEnv.LEAF_LEASE_EPOCH = String(lease.leaseEpoch);
      } else {
        delete runtimeEnv.LEAF_LEASE_EPOCH;
      }
    } else {
      delete runtimeEnv.LEAF_TURN_ID;
      delete runtimeEnv.LEAF_LEASE_EPOCH;
    }
  };
  bridge.forceClose = async (): Promise<void> => {
    closed = true;
    activeExecutionLease = null;
    delete runtimeEnv.LEAF_TURN_ID;
    delete runtimeEnv.LEAF_LEASE_EPOCH;
    while (activeBashProxies.size > 0 || startingBashProxies.size > 0) {
      const proxies = [...activeBashProxies];
      activeBashProxies.clear();
      const starting = [...startingBashProxies];
      startingBashProxies.clear();
      await Promise.allSettled([
        ...proxies.map((proxy) => {
          proxy.setExecutionLease(null);
          return proxy.close();
        }),
        ...starting.map(async (proxyPromise) => {
          try {
            const started = await proxyPromise;
            started.proxy?.setExecutionLease(null);
            await started.close();
          } catch {
            // Starting proxy failed; nothing left to close.
          }
        }),
      ]);
    }
  };
  bridge.close = async (): Promise<void> => {
    await bridge.forceClose?.();
  };
  return bridge;
}

export type RealProviderKind = RealApiProviderKind;

export function resolveModelProviderFromEnv(
  env?: NodeJS.ProcessEnv,
  opts?: { explicitEnvProvided?: boolean; settings?: Record<string, unknown> },
): { provider?: ModelProvider; providerKind: RealProviderKind | 'mock' } {
  const explicitEnvProvided = opts?.explicitEnvProvided ?? env !== undefined;
  const inputEnv = env ?? process.env;
  const forcedTest = parseTestForceDriver(inputEnv.LEAF_TEST_FORCE_DRIVER);
  if (forcedTest?.kind === 'mock') return { provider: undefined, providerKind: 'mock' };

  const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(inputEnv, explicitEnvProvided);
  const explicit =
    (forcedTest?.kind === 'api' ? forcedTest.apiProviderHint : undefined) ??
    effectiveEnv.LEAF_MODEL_PROVIDER?.trim().toLowerCase();
  if (explicit === 'mock') return { provider: undefined, providerKind: 'mock' };

  const explicitKind = explicit ? PROVIDER_KIND_ALIASES[explicit] : undefined;
  if (explicitKind) {
    const { config } = buildModelProviderConfigForKind({
      kind: explicitKind,
      effectiveEnv,
      fileData,
    });
    return { provider: createModelProvider(config), providerKind: explicitKind };
  }

  const autoKind = selectAutoConfiguredProviderKind(effectiveEnv, fileData, opts?.settings);
  if (autoKind) {
    const { config } = buildModelProviderConfigForKind({
      kind: autoKind,
      effectiveEnv,
      fileData,
    });
    return { provider: createModelProvider(config), providerKind: autoKind };
  }

  return { provider: undefined, providerKind: 'mock' };
}

export function resolveProviderForActorModel(
  actorModel: string | null | undefined,
  defaultProvider: ModelProvider | undefined,
  cache: Map<string, ModelProvider>,
  env?: NodeJS.ProcessEnv,
  opts?: { explicitEnvProvided?: boolean; settings?: Record<string, unknown> },
): ModelProvider | undefined {
  const effectiveActorModel = extractApiModelFromDelegatePrefix(actorModel) ?? actorModel;
  if (!defaultProvider || !effectiveActorModel || effectiveActorModel.startsWith('delegate:')) return defaultProvider;
  const explicitEnvProvided = opts?.explicitEnvProvided ?? env !== undefined;
  const inputEnv = env ?? process.env;
  const forcedTest = parseTestForceDriver(inputEnv.LEAF_TEST_FORCE_DRIVER);
  if (forcedTest?.kind === 'mock') return undefined;
  if ((forcedTest?.kind === 'api' && forcedTest.apiProviderHint) || inputEnv.LEAF_MODEL_PROVIDER?.trim()) {
    return defaultProvider;
  }
  const cleaned = stripApiModelPrefix(effectiveActorModel);
  const slash = cleaned.indexOf('/');
  const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(inputEnv, explicitEnvProvided);
  if (slash <= 0) {
    // For unqualified bare models (e.g. `qwen3:8b`), honor active/default provider slot if configured
    const activeDefault = selectAutoConfiguredProviderKind(effectiveEnv, fileData, opts?.settings);
    if (activeDefault && activeDefault !== defaultProvider.kind) {
      let cachedDefault = cache.get(activeDefault);
      if (!cachedDefault) {
        const { config } = buildModelProviderConfigForKind({
          kind: activeDefault,
          effectiveEnv,
          fileData,
        });
        cachedDefault = createModelProvider(config);
        cache.set(activeDefault, cachedDefault);
      }
      return cachedDefault;
    }
    return defaultProvider;
  }
  const prefix = cleaned.slice(0, slash).trim().toLowerCase();
  const targetKind = PROVIDER_KIND_ALIASES[prefix] ?? null;
  if (!targetKind || targetKind === defaultProvider.kind) {
    return defaultProvider;
  }

  if (defaultProvider.kind === 'custom' && hasNonOfficialProxyProvider('custom', effectiveEnv, fileData)) {
    const custom = readProviderEnvForKind('custom', effectiveEnv, fileData);
    const url = URL.parse(custom.baseUrl ?? '');
    // Preserve explicit provider switches from a local, unqualified model (e.g. Ollama).
    const localModel = custom.fileEntry?.model;
    const localSwitch = url && defaultLocalProvider(url) && localModel && !localModel.includes('/');
    if (!localSwitch || !fileData.byKind.get(targetKind)?.hasCreds) return defaultProvider;
  }
  if (!readProviderEnvForKind(targetKind, effectiveEnv, fileData).hasCreds) {
    // Relays may intentionally serve vendor-qualified names. Official APIs cannot.
    if (defaultProvider.kind === 'mock' || hasNonOfficialProxyProvider(defaultProvider.kind, effectiveEnv, fileData)) {
      return defaultProvider;
    }
    throw new Error(`未配置 ${targetKind} 的 API Key，请在设置中添加凭证或切换模型。`);
  }

  let cached = cache.get(targetKind);
  if (!cached) {
    const { config } = buildModelProviderConfigForKind({
      kind: targetKind,
      effectiveEnv,
      fileData,
    });
    cached = createModelProvider(config);
    cache.set(targetKind, cached);
  }
  return cached;
}
