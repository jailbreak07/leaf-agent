import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubLiveLeafEnv } from '../../../platform/src/index.ts';

let sharedIsolatedTestHome: string | null = null;

function getSharedIsolatedTestHome(): string {
  if (sharedIsolatedTestHome && fs.existsSync(sharedIsolatedTestHome)) {
    return sharedIsolatedTestHome;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-h-'));
  sharedIsolatedTestHome = dir;
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });
  return dir;
}

const AMBIENT_USER_DIR_ENV_KEYS = [
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'LOCALAPPDATA',
  'APPDATA',
] as const;

/**
 * Build an isolated environment for `ctx` CLI tests by stripping all inherited
 * production Leaf runtime variables via `@leaf/platform`, scrubbing ambient XDG
 * paths, and isolating `HOME`/`USERPROFILE` before applying explicit test overrides.
 */
export function cleanCtxTestEnv(
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = scrubLiveLeafEnv(
    process.env,
    [
      'LEAF_TEST_FAST_SQLITE',
      'LEAF_PI_AI_PATH',
      // Keep the runner's shared V8 cache when each fixture gets a new HOME.
      // NODE_DISABLE_COMPILE_CACHE is preserved as well so an explicit opt-out
      // remains effective for child CLI processes.
      'NODE_COMPILE_CACHE',
      'NODE_DISABLE_COMPILE_CACHE',
    ],
    ['MAGPIE_', 'PI_PLUS_', 'FEISHU_'],
  );
  for (const key of AMBIENT_USER_DIR_ENV_KEYS) {
    delete env[key];
  }
  const hasHomeOverride = overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, 'HOME');
  const hasUserProfileOverride =
    overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, 'USERPROFILE');
  if (!hasHomeOverride || !hasUserProfileOverride) {
    const isolatedHome =
      hasHomeOverride && typeof overrides?.HOME === 'string' && overrides.HOME.length > 0
        ? overrides.HOME
        : getSharedIsolatedTestHome();
    if (!hasHomeOverride) env.HOME = isolatedHome;
    if (!hasUserProfileOverride) env.USERPROFILE = isolatedHome;
  }
  if (!overrides) return env;
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged;
}

export function makeIsolatedHomeEnv(
  tmpRoot: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const homeDir = path.join(tmpRoot, 'home');
  const tmpDir = path.join(tmpRoot, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  return cleanCtxTestEnv({
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    LEAF_CONSOLE_DIST_DIR: 'none',
    LEAF_MODEL_PROVIDER: 'mock',
    ...extra,
  });
}

/**
 * Test audit catalogue of instance-scoped `LEAF_*` secrets, paths, sockets, proxies, work roots,
 * node credentials, `agy-homes` roots, and parent-actor env vars that MUST NOT leak across
 * `--data-dir <dir>` boundaries.
 */
export const EXPLICIT_DATA_DIR_ISOLATED_ENV_KEYS = [
  'LEAF_DATA_DIR', 'LEAF_STATE_DB', 'LEAF_TRACES_DIR', 'LEAF_STATE_DIR',
  'LEAF_CTX_STATE_DB', 'LEAF_CTX_DATA_DIR', 'LEAF_CTX_TRACES_DIR', 'LEAF_CTX_KERNEL_SOCK',
  'LEAF_KERNEL_SOCKET', 'LEAF_ATTACHMENTS_DIR', 'LEAF_UPLOADS_DIR', 'LEAF_RUNTIME_STATE_PATH',
  'LEAF_CLI_PROBE_CACHE_PATH', 'LEAF_ADMISSION_STATE_FILE', 'LEAF_BASH_ADMISSION_STATE_FILE',
  'LEAF_BG_TASKS_STATE_FILE', 'LEAF_AGY_HOMES_DIR', 'LEAF_DELEGATE_HOMES_DIR',
  'LEAF_EPHEMERAL_HOME_ROOT', 'LEAF_DELEGATE_EPHEMERAL_HOME_ROOT',
  'LEAF_WORK_FILE_ROOTS', 'LEAF_WORK_PATH_ALIASES', 'LEAF_WORKTREE_BASE_DIR',
  'LEAF_COMMAND_WORKTREE_ROOT', 'LEAF_HOME',
  'LEAF_SETTINGS_PATH', 'LEAF_PROVIDER_KEYS_FILE', 'LEAF_POLICY_FILE', 'LEAF_POLICY_PATH',
  'LEAF_CONFIG', 'LEAF_CONFIG_DIR', 'LEAF_NODE_CAPABILITIES_PATH', 'LEAF_NODE_SETUP_POLICY_PATH',
  'LEAF_PLUGINS_CONFIG', 'LEAF_SLOT_POOLS_FILE', 'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE', 'LEAF_ENV_FILE',
  'LEAF_KERNEL_SOCK', 'LEAF_KERNEL_AUTH_TOKEN', 'LEAF_EXECD_SOCK', 'LEAF_EXECD_AUTH_TOKEN', 'LEAF_EXECD_AUTH_TOKEN_FILE',
  'LEAF_ROOT_TOKEN', 'LEAF_ROOT_TOKEN_SECRET', 'LEAF_ROOT_ALLOWED_ACTORS',
  'LEAF_CTX_PROXY_SOCK', 'LEAF_CTX_PROXY_DIR', 'LEAF_CTX_PROXY_TOKEN', 'LEAF_BG_PROXY_SOCK',
  'LEAF_VAULT_HMAC_SECRET', 'LEAF_VAULT_HMAC_SECRET_FILE', 'LEAF_VAULT_ENCRYPTION_KEY',
  'LEAF_VAULT_REQUIRE_ENCRYPTION',
  'LEAF_GATEWAY_URL', 'LEAF_GATEWAY_BASE_URL', 'LEAF_SESSION_SECRET', 'LEAF_AUTH_PASSPHRASE',
  'LEAF_EDITOR_TOKEN', 'LEAF_NODE_IDENTITY_FILE', 'LEAF_NODE_PRIVATE_KEY_FILE',
  'LEAF_NODE_TOKEN', 'LEAF_NODE_TOKEN_FILE', 'LEAF_NODE_TOKENS_FILE', 'LEAF_NODE_TOKENS_JSON',
  'LEAF_NODE_PAIRING_CODE', 'LEAF_NODE_PAIRING_CODE_FILE',
  'LEAF_FEISHU_APP_ID', 'LEAF_FEISHU_APP_SECRET', 'LEAF_FEISHU_ENCRYPT_KEY',
  'LEAF_FEISHU_VERIFICATION_TOKEN',
  'LEAF_ACTOR_ID', 'LEAF_PARENT_ID', 'LEAF_PROJECT_ID', 'LEAF_TURN_ID',
  'LEAF_LEASE_EPOCH', 'LEAF_SESSION_ID', 'LEAF_DELIVERABLES_DIR', 'LEAF_WORKTREE_ROOT',
] as const;
