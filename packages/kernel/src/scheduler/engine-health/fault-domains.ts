export const FAULT_DOMAINS = [
  "local_infra",
  "account_auth",
  "session_client",
  "provider_outage",
] as const;
export type FaultDomain = (typeof FAULT_DOMAINS)[number];
const EXPLICIT_BENIGN_ABORT_OR_TOOL_RE =
  /\b(?:user_abort|abort_signal|user_input_interrupt|inbox_interrupt|turn_cancelled|turn_canceled|turn_interrupted|runner_sig[a-z]+|node_sigterm|node_sigint|drain_timeout|abort_err|err_canceled|logical_tool_error|tool_error|tool_failed|tool_execution_error|tool_timeout|step_boundary_interrupt)\b/i;
const FREE_TEXT_BENIGN_ABORT_RE = /\b(?:cancelled|canceled|aborted)\b/i;
const LOCAL_NON_PROVIDER_FAILURE_RE =
  /\b(?:WORKTREE_REJECTED|WRITE_SCOPE_VIOLATION|SANDBOX_ERROR|INVALID_PARAMS|METHOD_NOT_FOUND|FRAME_TOO_LARGE|delegate_sandbox_required|execd_disconnected|acquire_failed|ENOENT|EACCES|EPERM|EROFS|ENOTDIR|EISDIR|execd|sandbox)\b|worktreeRoot\s+(?:is\s+read-only|not\s+writable|does\s+not\s+exist|is\s+not\s+a\s+directory|must\s+be)|Refusing\s+read-only\s+deployment\s+path|Write\s+scope\s+violation|writeScope\s+is\s+empty|escapes\s+worktree\s+root|Tool\s+"[^"]+"\s+is\s+forbidden\s+when\s+writeScope\s+is\s+empty|Invalid\s+or\s+missing\s+execd\s+auth|Failed\s+to\s+connect\s+to\s+leaf-execd|Cannot\s+resolve\s+@earendil-works\/pi-ai|workDir\s+must\s+be|missing\s+work(?:dir|tree)|no\s+work_dir\s+configured|^(?:delegate_exit_code:|actor_not_found|actor_killed|actor_closed|actor_terminal)\b/i;
const ACCOUNT_AUTH_FAILURE_RE =
  /\b(?:account_fatal(?:_\d+)?|delegate_rate_limited_429|rate_limited_429|[a-z0-9_]+_cli_rate_limited_429|[a-z0-9_]+_cli_auth_required|delegate_auth_required|slot_auth_required|slot_at_capacity|all_slots_cooldown|slot_start_interval|all_slots_halted|http\s*(?:401|403|429)|rate[_ -]?limit(?:ed)?(?:_error)?|too[_ ]+many[_ ]+requests|resource[_ ]+exhausted|quota[_ -]?exceeded|unauthorized|forbidden|unauthenticated|authentication[_ ](?:error|required|failed)|auth_error|auth_required|auth_expired|permission_error|permission_denied|invalid[_ ]api[_ ]key|api[_ ]key[_ ](?:invalid|expired)|access_token_expired|token_expired)\b|run\s+['"]?agy['"]?\s+to\s+log\s+in/i;
const SESSION_CLIENT_FAILURE_RE =
  /\b(?:http\s*4(?:00|04|05|06|09|10|13|14|15|22)|invalid_request_error|client_400_non_retryable|context_length(?:_exceeded)?|model_404|model_not_found|tool_history_incomplete)\b|incomplete\s+tool\s+history|unexpected\s+tool_use_id|tool_use\s+ids\s+were\s+found\s+without\s+tool_result/i;
const PROVIDER_OUTAGE_FAILURE_RE =
  /\b(?:http\s*5\d\d|server_error|internal[_ ]server[_ ]error|service[_ ]unavailable|bad[_ ]gateway|gateway[_ ]timeout|overloaded(?:_error)?|upstream\s+(?:failure|error|timeout|overloaded|unavailable)|upstream_unavailable|provider_unavailable|cli_launch_failed|transport_error|provider_launch_failed|econnreset|econnrefused|econnaborted|etimedout|eai_again|enotfound|enetunreach|ehostunreach|und_err_|socket\s+hang\s+up|connection\s+(?:reset|refused|aborted|closed)|read\s+aborted|stream\s+aborted|fetch\s+failed|network\s+error|stream\s+truncated|premature\s+close|provider_error)\b/i;
export function classifyFaultDomain(
  reason: string | null | undefined,
): FaultDomain {
  if (!reason) return "local_infra";
  const trimmed = reason.trim();
  if (!trimmed) return "local_infra";
  if (
    EXPLICIT_BENIGN_ABORT_OR_TOOL_RE.test(trimmed) ||
    LOCAL_NON_PROVIDER_FAILURE_RE.test(trimmed)
  )
    return "local_infra";
  if (ACCOUNT_AUTH_FAILURE_RE.test(trimmed)) return "account_auth";
  if (SESSION_CLIENT_FAILURE_RE.test(trimmed)) return "session_client";
  if (PROVIDER_OUTAGE_FAILURE_RE.test(trimmed)) return "provider_outage";
  if (FREE_TEXT_BENIGN_ABORT_RE.test(trimmed)) return "local_infra";
  return "local_infra";
}
export function isLocalNonProviderFailureReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  const trimmed = reason.trim();
  if (!trimmed) return false;
  if (
    EXPLICIT_BENIGN_ABORT_OR_TOOL_RE.test(trimmed) ||
    LOCAL_NON_PROVIDER_FAILURE_RE.test(trimmed)
  )
    return true;
  if (
    ACCOUNT_AUTH_FAILURE_RE.test(trimmed) ||
    SESSION_CLIENT_FAILURE_RE.test(trimmed) ||
    PROVIDER_OUTAGE_FAILURE_RE.test(trimmed)
  )
    return false;
  return FREE_TEXT_BENIGN_ABORT_RE.test(trimmed);
}
export function isProviderCircuitBreakerReason(
  reason: string | null | undefined,
): boolean {
  return classifyFaultDomain(reason) === "provider_outage";
}
