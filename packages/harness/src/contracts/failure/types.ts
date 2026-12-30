// Canonical vendor-neutral failure contract types (zero runtime footprint).

export type HarnessFailureKind =
  | 'account_fatal'
  | 'auth'
  | 'quota'
  | 'rate_limited'
  | 'billing'
  | 'overloaded'
  | 'model_unavailable'
  | 'context_length'
  | 'session_poisoned'
  | 'session_lost'
  | 'cwd_mismatch'
  | 'provider'
  | 'runtime_exited'
  | 'cancelled'
  | 'unknown';

export type DeclarativeRuleOutcome = 'account_fatal' | 'proxy_error' | 'rate_limit' | 'auth_expired';

export interface ProviderErrorRule {
  readonly priority?: number;
  readonly outcome: DeclarativeRuleOutcome;
  readonly requireHttpStatus?: number;
  readonly rpcReasons?: readonly string[];
  readonly messagePatterns?: readonly string[];
}

export interface DetectAccountFatalOptions {
  readonly extraFatalPatterns?: readonly (string | RegExp)[];
  readonly env?: NodeJS.ProcessEnv;
  readonly includeSupplementaryPermissionPatterns?: boolean;
}

export interface ExtractRetryAfterOptions {
  readonly details?: readonly Record<string, unknown>[];
  readonly marginMs?: number;
  readonly nowMs?: number;
}

export interface StructuredErrorDetails {
  readonly httpStatus?: number;
  readonly codes: readonly string[];
  readonly details: ReadonlyArray<Record<string, unknown>>;
}

export interface ClassifiedFailure {
  readonly kind: HarnessFailureKind;
  readonly message: string;
  readonly retryable: boolean;
  readonly code?: string;
  readonly httpStatus?: number;
  readonly resetsAtMs?: number;
  readonly retryAfterMs?: number;
  readonly credential?: 'missing' | 'rejected';
  readonly needsHandoff?: boolean;
  readonly proxyError?: boolean;
  readonly authAmbiguous?: boolean;
  readonly invalidRequest?: boolean;
  readonly configRefused?: boolean;
  readonly refusedOption?: string;
  readonly explicitAccountFatal?: boolean;
  readonly ruleOutcome?: DeclarativeRuleOutcome;
  readonly cancellationSource?: 'explicit' | 'prose';
}

export interface FailureClassificationInput {
  readonly message?: string;
  readonly code?: string | number;
  readonly httpStatus?: number;
  readonly rpcCode?: number;
  readonly errorKind?: string;
  readonly data?: unknown;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | string | null;
  readonly aborted?: boolean;
  readonly cause?: unknown;
  readonly observedAtMs?: number;
  readonly rules?: readonly ProviderErrorRule[];
  readonly env?: NodeJS.ProcessEnv;
}
