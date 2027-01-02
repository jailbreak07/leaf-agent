/**
 * Declarative Open-Source / Host-Ops boundary registry for the `ctx` CLI.
 *
 * Single source of truth separating:
 * - The 14 generic open-source collaboration primitives (`OSS_CORE_CTX_VERBS`)
 * - The 1 self-hosted host-ops / private debugging top-level verb (`HOST_OPS_CTX_VERBS`)
 */

export type CtxBoundaryTier = 'oss-core' | 'optional-skill' | 'host-ops';

export type CtxHelpSection = 'inspect' | 'communicate' | 'orchestrate' | 'host-ops';

export const HOST_OPS_SKILL_PATH = 'skills/.optional/host-ops/SKILL.md';

export const HOST_OPS_DOCS_PATH = 'docs/self-hosting.md';

export const HOST_OPS_HELP_HINT = `Host Ops & Debug surface — see ${HOST_OPS_DOCS_PATH} for operator guardrails.`;

export const OSS_CORE_CTX_VERBS = [
  'show',
  'status',
  'ps',
  'log',
  'search',
  'post',
  'inbox',
  'wait',
  'issue',
  'note',
  'compact',
  'cancel',
  'delegate',
  'actor',
] as const;

export type OssCoreCtxVerb = (typeof OSS_CORE_CTX_VERBS)[number];

export const HOST_OPS_CTX_VERBS = ['sql'] as const;

export type HostOpsCtxVerb = (typeof HOST_OPS_CTX_VERBS)[number];

export type CanonicalCtxVerb = OssCoreCtxVerb | HostOpsCtxVerb;

export interface CtxVerbBoundarySpec {
  readonly verb: CanonicalCtxVerb;
  readonly tier: Exclude<CtxBoundaryTier, 'optional-skill'>;
  readonly section: CtxHelpSection;
  readonly hostOpsSubcommands?: readonly string[];
  readonly optionalSubcommands?: readonly string[];
}

export const CTX_VERB_BOUNDARY_REGISTRY: Readonly<Record<CanonicalCtxVerb, CtxVerbBoundarySpec>> = Object.freeze({
  show: { verb: 'show', tier: 'oss-core', section: 'inspect' },
  status: {
    verb: 'status',
    tier: 'oss-core',
    section: 'inspect',
    hostOpsSubcommands: ['status --diag'],
  },
  ps: {
    verb: 'ps',
    tier: 'oss-core',
    section: 'inspect',
    optionalSubcommands: ['ps --pipeline'],
  },
  log: {
    verb: 'log',
    tier: 'oss-core',
    section: 'inspect',
    optionalSubcommands: ['log --stats'],
  },
  search: {
    verb: 'search',
    tier: 'oss-core',
    section: 'inspect',
    optionalSubcommands: ['search --scope files'],
    hostOpsSubcommands: ['search --all-workspaces'],
  },
  post: { verb: 'post', tier: 'oss-core', section: 'communicate' },
  inbox: { verb: 'inbox', tier: 'oss-core', section: 'communicate' },
  wait: { verb: 'wait', tier: 'oss-core', section: 'communicate' },
  issue: { verb: 'issue', tier: 'oss-core', section: 'communicate' },
  note: {
    verb: 'note',
    tier: 'oss-core',
    section: 'communicate',
    optionalSubcommands: ['note friction add', 'note friction list'],
  },
  compact: { verb: 'compact', tier: 'oss-core', section: 'communicate' },
  cancel: { verb: 'cancel', tier: 'oss-core', section: 'communicate' },
  delegate: { verb: 'delegate', tier: 'oss-core', section: 'orchestrate' },
  actor: { verb: 'actor', tier: 'oss-core', section: 'orchestrate' },
  sql: {
    verb: 'sql',
    tier: 'host-ops',
    section: 'host-ops',
    hostOpsSubcommands: ['sql "<SELECT ...>"', 'sql --tables', 'sql --schema'],
  },
});

export function renderCtxHelpText(): string {
  const requiredBodyExample = process.platform === 'win32' ? '--file "body.txt"' : "<<'EOF'";
  return [
    'ctx - Leaf Agent CLI',
    'Usage: ctx <command> [args] [--json]   (--json may also precede the command)   (run `ctx <command> --help` for full flags)',
    '',
    `Core Collaboration (${OSS_CORE_CTX_VERBS.length} OSS primitives):`,
    '  Inspect (read-only):',
    '    show <id>[#L1-L20]... [-n] [--all|--full]  status [--actor ID]',
    '    eval [--file <script.ts|->] [--data JSON | --body-file <path>]  (single capability-proxy connection)',
    '    ps [--all] [--timers|--waits|--bg|--pipeline]',
    '    log [--actor ID] [--grep Q] [--limit N]  search <query> [--scope S] [--limit N]',
    '  Communicate & Track:',
    '    post --to <id> [--body T | --file <path|->] [--when EXPR] [--waits SPEC] [--end]',
    '    inbox [--all|--take|--history] [--limit N]  wait <target> [--register-only] | list | extend <bgId>',
    '    issue create|list|show|set|say|resolve|close|reopen <id> ...  (--file <path|->)',
    '    note [-m TEXT | --file <path|->] [--pin] | pin|unpin|list | friction add|list',
    '    compact [--file <path|-> | -m TEXT]    cancel <wait-*|inbox:N|key|bg-*>',
    '  Orchestrate (Coordinator):',
    '    delegate <cli|api|auto> ("goal" | --file <path|-> | -m T) --issue Ixxxx [--lead|--candidate|--ephemeral] [--role ROLE] [--sandbox-mode MODE] [--worktree | --worktree-glob G]',
    '      [--sandbox-mode read_only|workspace_write|full_access] (default: full_access, subject to policy)',
    '    actor kill|hold|resume|set|list ...',
    '',
    `Host Ops & Debug (operator guide: ${HOST_OPS_DOCS_PATH}):`,
    '  status --diag [--summary]',
    '  sql "<SELECT ...>" [--limit N] [--full] | sql --tables | --schema [TABLE]',
    '',
    `Tip: use \`${requiredBodyExample}\` on write commands (post, issue say, note, compact, delegate) to preserve backticks & \`$\`.`,
    '',
  ].join('\n');
}
