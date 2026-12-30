// Command compatibility facade. Implementations live in cohesive submodules.
export { cmdDelegate } from './work/delegate-command.ts';
export { buildActorPath, type ActorHierarchyNode } from './work/delegate.ts';
export { cmdKill } from './work/kill.ts';
export { cmdPost, parsePostWhenTime } from './work/post.ts';
export {
  cmdHold,
  cmdPs,
  cmdResume,
  cmdWait,
  parseWorktreeCommandArgs,
} from './work-ps.ts';
