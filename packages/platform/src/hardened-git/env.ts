const GIT_SCRUB_ENV_KEYS_UPPER = new Set<string>([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_LITERAL_PATHSPECS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PROXY_COMMAND',
  'GIT_ALLOW_PROTOCOL',
  'GIT_ATTR_NOSYSTEM',
  'GIT_ATTR_SOURCE',
  'GIT_FSMONITOR_TEST',
  'GIT_UPLOAD_PACK',
  'GIT_RECEIVE_PACK',
  'GIT_DIFF_OPTS',
  'GIT_PROTOCOL',
]);

export interface BuildCleanGitEnvOptions {
  /** When true, sets `GIT_OPTIONAL_LOCKS=0` alongside `--no-optional-locks` to prevent read-only `.git/index.lock` contention. */
  noOptionalLocks?: boolean;
  /** Cleanly sets `GIT_INDEX_FILE` after scrubbing inherited git override variables. */
  gitIndexFile?: string;
  /** When true, also strips `LEAF_*` environment variables. */
  stripLeafEnv?: boolean;
  /** Optional raw environment variable overrides applied after scrubbing. */
  overrides?: NodeJS.ProcessEnv;
}

function isBuildCleanGitEnvOptions(
  value: NodeJS.ProcessEnv | BuildCleanGitEnvOptions | undefined,
): value is BuildCleanGitEnvOptions {
  if (!value || typeof value !== 'object') return false;
  return 'noOptionalLocks' in value || 'gitIndexFile' in value || 'stripLeafEnv' in value || 'overrides' in value;
}

/**
 * Returns a clean child env with inherited git repository-override variables scrubbed so
 * `git -C <dir>` can never be silently hijacked by caller `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`.
 *
 * Backward-compatibly accepts either legacy raw env overrides or `{ noOptionalLocks, gitIndexFile, stripLeafEnv, overrides }`
 * as the second argument (and optional options as the third argument).
 */
export function buildCleanGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overridesOrOptions?: NodeJS.ProcessEnv | BuildCleanGitEnvOptions,
  options?: BuildCleanGitEnvOptions,
): NodeJS.ProcessEnv {
  let resolvedOpts: BuildCleanGitEnvOptions = {};
  const rawOverrides: Array<NodeJS.ProcessEnv | undefined> = [];
  if (isBuildCleanGitEnvOptions(overridesOrOptions)) {
    rawOverrides.push(overridesOrOptions.overrides);
    resolvedOpts = {
      noOptionalLocks: overridesOrOptions.noOptionalLocks,
      gitIndexFile: overridesOrOptions.gitIndexFile,
      stripLeafEnv: overridesOrOptions.stripLeafEnv,
    };
  } else {
    rawOverrides.push(overridesOrOptions);
  }
  if (options) {
    rawOverrides.push(options.overrides);
    if (options.noOptionalLocks !== undefined) resolvedOpts.noOptionalLocks = options.noOptionalLocks;
    if (options.gitIndexFile !== undefined) resolvedOpts.gitIndexFile = options.gitIndexFile;
    if (options.stripLeafEnv !== undefined) resolvedOpts.stripLeafEnv = options.stripLeafEnv;
  }

  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (GIT_SCRUB_ENV_KEYS_UPPER.has(upper) || upper === 'GIT_CONFIG' || upper.startsWith('GIT_CONFIG_')) {
      continue;
    }
    if (resolvedOpts.stripLeafEnv && upper.startsWith('LEAF_')) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = '0';
  cleaned.GIT_CONFIG_NOSYSTEM = '1';
  cleaned.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  cleaned.GIT_ATTR_NOSYSTEM = '1';
  cleaned.GIT_ALLOW_PROTOCOL = '';
  cleaned.GIT_PAGER = 'cat';

  for (const raw of rawOverrides) {
    if (!raw) continue;
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined) delete cleaned[k];
      else cleaned[k] = v;
    }
  }

  // Git can otherwise use the macOS system language even when no locale is inherited.
  cleaned.LC_ALL = 'C';
  cleaned.LANG = 'C';
  cleaned.LANGUAGE = 'C';

  if (resolvedOpts.noOptionalLocks) {
    cleaned.GIT_OPTIONAL_LOCKS = '0';
  }
  if (resolvedOpts.gitIndexFile !== undefined && resolvedOpts.gitIndexFile.trim() !== '') {
    cleaned.GIT_INDEX_FILE = resolvedOpts.gitIndexFile;
  }

  return cleaned;
}
