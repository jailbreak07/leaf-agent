// Public exports for the 2A 5 Confused-Deputy Guardrails in @leaf/node.

export {
  classifyCapabilityTier,
  computeTurnCapabilityMount,
} from './turn-scope-guard.ts';
export type {
  ComputeTurnMountOptions,
  DeniedCapabilityReason,
  TurnCapabilityMount,
  TurnCapabilityMountResult,
} from './turn-scope-guard.ts';

export {
  PrivilegedAccessGate,
  appendNodeAuditRecord,
  resolveNodeAuditLogPath,
} from './privilege-audit-guard.ts';
export type {
  NodeAuditRecord,
  PrivilegedAccessGateOptions,
} from './privilege-audit-guard.ts';

export {
  OutboundSecretViolationError,
  assertCleanOutboundManifest,
  sanitizeOutboundManifestSummary,
  sanitizeOutboundText,
  sanitizeTurnCompletePayload,
  sanitizeTurnProgressPayload,
} from './outbound-redaction-guard.ts';
