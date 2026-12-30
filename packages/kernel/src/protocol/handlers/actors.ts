/** Actor lifecycle handler facade. */
export {
  execActorHold,
  execActorKill,
  execActorQuarantine,
  execActorResume,
  execHoldAffectedAndNotifyMaster,
} from './actors/read.ts';
export type { ActorRecordWithHoldReason } from './actors/read.ts';
export {
  preResolveActorWorkspacePaths,
  execActorGet,
  execActorList,
} from './actors/read.ts';
export { precomputeActorHostBindings, execActorUpsert } from './actors/upsert.ts';
export { execActorPatch } from './actors/patch.ts';
