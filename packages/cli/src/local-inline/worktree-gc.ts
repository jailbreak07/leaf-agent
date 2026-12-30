import type { KernelRequest, RunningKernel } from '../../../kernel/src/index.ts';
import {
  redactSecrets,
  shouldRunnerOwnWorktreeGc,
} from '../../../platform/src/index.ts';
import type {
  WorktreeGcCoordinatorHandle,
  WorktreeGcCoordinatorOptions,
} from '../../../runner/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import type { LeafUpConfig } from '../config.ts';
import type { StackExitInfo } from '../supervisor.ts';
import type { InlineWorktreeGcHandle } from './types.ts';

// Mount the handle immediately, but only load the runner's GC coordinator when
// an inline runner activates periodic GC or when runOnce() is called explicitly.
function mountInlineWorktreeGc(
  options: WorktreeGcCoordinatorOptions,
  onError: (err: unknown) => void,
): InlineWorktreeGcHandle {
  let stopped = false;
  let coordinator: WorktreeGcCoordinatorHandle | undefined;
  let loading: Promise<void> | null = null;
  const ensureLoaded = (): Promise<void> => {
    if (stopped || coordinator) return Promise.resolve();
    if (!loading) {
      loading = import('../../../runner/src/index.ts').then(({ startWorktreeGcCoordinator }) => {
        if (!stopped) coordinator = startWorktreeGcCoordinator(options);
      });
    }
    return loading;
  };
  return {
    activate() {
      if (stopped || coordinator || loading) return;
      void ensureLoaded().catch(onError);
    },
    async runOnce(override) {
      if (stopped) return { ran: false, skippedReason: 'stopped' };
      await ensureLoaded();
      return coordinator ? coordinator.runOnce(override) : { ran: false, skippedReason: 'stopped' };
    },
    async whenIdle() {
      if (loading) await loading;
      await coordinator?.whenIdle();
    },
    stop() {
      stopped = true;
      coordinator?.stop();
    },
  };
}

export function maybeMountInlineWorktreeGc(opts: {
  config: LeafUpConfig;
  kernel: RunningKernel;
  settingsPath: string;
  inlineEnv: NodeJS.ProcessEnv;
  environmentReady: Promise<void>;
  isStopping: () => boolean;
  onFatalError: (reason: string, exitInfo: StackExitInfo) => void;
}): InlineWorktreeGcHandle | null {
  const { config, kernel, settingsPath, inlineEnv, environmentReady, isStopping, onFatalError } = opts;
  if (!shouldRunnerOwnWorktreeGc('runner-inline-1', inlineEnv)) {
    return null;
  }
  let localPruner: ReturnType<(typeof import('../local-worktree-gc.ts'))['createLocalWorktreePruner']> | null = null;
  return mountInlineWorktreeGc({
    client: {
      request: <T>(req: Record<string, unknown>): Promise<T> =>
        kernel.server.handleRequest(
          { ...req, id: 'inproc:worktree-gc' } as KernelRequest,
          'inproc:worktree-gc',
        ) as Promise<T>,
    },
    store: { db: kernel.db.raw },
    execdClient: {
      async pruneWorktrees(params) {
        await environmentReady;
        if (isStopping()) throw new Error('Inline stack stopping');
        if (!localPruner) {
          const { createLocalWorktreePruner } = await import('../local-worktree-gc.ts');
          if (isStopping()) throw new Error('Inline stack stopping');
          localPruner = createLocalWorktreePruner({
            dataDir: config.dataDir,
            stateDbPath: config.stateDbPath,
            settingsPath,
            env: inlineEnv,
          });
        }
        return localPruner.pruneWorktrees(params);
      },
    },
    dbPath: config.stateDbPath,
    runnerId: 'runner-inline-1',
    env: inlineEnv,
  }, (err) => {
    if (isStopping()) return;
    const error = redactSecrets(errorMessage(err));
    process.stderr.write(`[leaf] worktree GC failed to start: ${error}\n`);
    onFatalError('GC_START_FAILURE', { reason: 'GC_START_FAILURE', unexpected: true, error });
  });
}
