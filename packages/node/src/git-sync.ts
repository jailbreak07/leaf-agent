// Shared Git incremental sync primitives and security validators for remote-cas.
// Domain implementations live in cohesive modules and are re-exported here for API compatibility.
export { buildNeutralizedGitDriverConfigArgs, parseGitStatusPorcelainZ, type GitStatusEntry } from '../../platform/src/index.ts';
export { writeAllToHandleAsync } from './blob-store.ts';
import { execGitAsyncForPlatform } from './git-sync/runtime.ts';
import type { ExecGitAsyncOptions } from './git-sync/runtime.ts';
const facadePlatform = process.platform;
export function execGitAsync(args: readonly string[], opts: ExecGitAsyncOptions): Promise<string> {
  return execGitAsyncForPlatform(args, opts, facadePlatform);
}
export * from './git-sync/runtime.ts';
export * from './git-sync/checkout.ts';
export * from './git-sync/bundle.ts';
export * from './git-sync/validation.ts';
