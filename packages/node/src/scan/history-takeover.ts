// Deterministic read-only local user-history & active-project scanner ("takeover scan").
// Shared by both CLI (`leaf setup scan-work`) and desktop first-run onboarding.
// Security invariants:
//   - Strictly read-only; never modifies files or acquires git locks (GIT_OPTIONAL_LOCKS=0).
//   - Never reads OAuth tokens, Cookies, Keychains, .env, SSH keys, or credential files.
//   - Defends against symlink escapes outside explicit whitelisted roots.
//   - Extracts ONLY human-authored user messages (skips assistant output & tool results).
//   - Deterministically redacts secrets and enforces a hard UTF-8 JSON `maxBytes` ceiling.

export {
  CLI_DEFAULT_SOURCES,
  DEFAULT_TAKEOVER_DAYS,
  DEFAULT_TAKEOVER_MAX_BYTES,
  DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS,
  DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT,
  DEFAULT_TAKEOVER_MAX_PROJECTS,
  DEFAULT_TAKEOVER_MAX_RULE_CHARS,
  MAX_TAKEOVER_MAX_BYTES,
  MIN_TAKEOVER_MAX_BYTES,
  TAKEOVER_HISTORY_SOURCES,
  TAKEOVER_SESSION_DIRS,
  resolveTakeoverSessionDir,
} from './history-takeover/types.ts';
export type {
  HistoryTakeoverScanOptions,
  HistoryTakeoverScanResult,
  TakeoverGitSummary,
  TakeoverHistorySource,
  TakeoverProjectSummary,
  TakeoverRuleDoc,
  TakeoverSourceStats,
  TakeoverUserMessage,
} from './history-takeover/types.ts';
export { redactTakeoverText, truncateUnicodeSafe } from './history-takeover/redaction.ts';
export { scanLocalHistoryTakeover } from './history-takeover/orchestrator.ts';
