/**
 * Static named imports from `@leaf/execd` for lazy-loaded `ctx` background-task commands.
 * Keeping these imports static lets `scripts/build-dist.mjs` unwrap the `@leaf/execd` barrel
 * into narrow leaf modules instead of dragging the full `execd/harness/kernel` namespace into
 * `ctx-bundle`, while preserving dynamic lazy loading from `wait-list.ts`.
 */
export {
  createExecdClient,
  DEFAULT_EXECD_SOCKET_PATH,
  formatDurationHuman,
  summarizeCommand,
} from '../../../../execd/src/index.ts';
