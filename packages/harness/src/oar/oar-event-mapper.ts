// Pure OAR-to-Leaf secret scrubber, failure classifier, control outcome/request translator,
// and stateful per-session RuntimeEventBody mapper (usage scope cache, active inputId guard).
// Zero top-level await.

export {
  asObj,
  createSecretScrubber,
  type SecretScrubber,
} from './oar-event-mapper/scrubber.ts';
export {
  buildClassifiedFailureFromOar,
  mapOarControlOutcome,
  mapOarRequestBody,
  resolveOarTurnFailureReason,
  type ExternalOarControlResult,
} from './oar-event-mapper/control-and-failure.ts';
export {
  createOarEventMapper,
  type OarEventMapContext,
  type OarEventMapper,
} from './oar-event-mapper/session-mapper.ts';
