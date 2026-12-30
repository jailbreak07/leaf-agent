// Channel-agnostic outbound dispatcher public entry point.
// Retain a direct runtime import of the converged upload security policy on
// this entry point while attachment validation executes in `./outbound-dispatcher/payload.ts`.
import { UploadSecurityError, validateSafeUploadPath } from '../../platform/src/index.ts';

void UploadSecurityError;
void validateSafeUploadPath;

export {
  DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS,
  type OutboundChannelAdapter,
  type OutboundDispatcherOptions,
  type OutboundHealthMetrics,
  type SendSystemAlertOptions,
  type SystemAlertInput,
  type SystemAlertResult,
  type SystemAlertSeverity,
} from './outbound-dispatcher/payload.ts';

export { OutboundDispatcher } from './outbound-dispatcher/dispatcher.ts';
