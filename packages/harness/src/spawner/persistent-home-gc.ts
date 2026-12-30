// Public persistent per-actor delegate home GC barrel. Domain implementations live under ./persistent-home-gc/.

export * from './persistent-home-leases.ts';
export {
  GC_QUARANTINE_PREFIX,
  cleanupOrphanQuarantines,
  makeQuarantinePath,
  markQuarantineInFlight,
  removeQuarantinedPath,
  type CleanupOrphanQuarantinesOptions,
  type CleanupOrphanQuarantinesReport,
} from './persistent-home-gc/quarantine.ts';
export {
  sweepStalePersistentHomes,
  type SweepStalePersistentHomesOptions,
  type SweepStalePersistentHomesReport,
} from './persistent-home-gc/sweep.ts';
export {
  evictActorPersistentHomes,
  type EvictActorPersistentHomesOptions,
  type EvictActorPersistentHomesReport,
} from './persistent-home-gc/evict-actor.ts';
