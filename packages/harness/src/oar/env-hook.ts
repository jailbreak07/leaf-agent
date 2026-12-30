// OAR ProcessSpawner & child environment injection hook:
// - Strips host internal daemon tokens & nested parent agent session markers
// - Allocates an isolated 0700 TMPDIR/TEMP/TMP directory cleaned up on dispose
// - Defaults external coding agent CLIs to full-access unless explicitly restricted.

import fs from 'node:fs';
import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  CLOUD_HOST_CREDENTIAL_ENV_KEYS,
  LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS,
  allowsLocalAmbientCliEnv,
  applyHeadlessPagerEnvInPlace,
  isLocalCliProviderEnvKey,
} from '../../../platform/src/index.ts';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  HarnessOpenOptions,
  HarnessSandboxMode,
  ProcessEnvHook,
  RuntimePermissionMode,
} from '../contracts/driver.ts';

// A persistent child keeps its startup environment across turns. With a ctx
// proxy, let the proxy stamp its live lease instead of pinning turn one.
export function stripProxiedSessionLease(env: NodeJS.ProcessEnv): void {
  if (!env.LEAF_CTX_PROXY_SOCK?.trim()) return;
  delete env.LEAF_TURN_ID;
  delete env.LEAF_LEASE_EPOCH;
}

/** Host daemon/gateway secret keys that MUST NEVER leak into child environments (neither baseEnv nor extraEnv). */
export const ALWAYS_STRIPPED_HOST_SECRET_KEYS: ReadonlySet<string> = new Set([
  'LEAF_ADMIN_TOKEN',
  'LEAF_GATEWAY_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_AUTH_TOKEN',
  'LEAF_AUTH_PASSPHRASE',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_SESSION_SECRET',
  'LEAF_EDITOR_TOKEN',
  'LEAF_FEISHU_APP_SECRET',
  'LEAF_FEISHU_ALERT_WEBHOOK_URL',
  'FEISHU_APP_SECRET',
  'LARKSUITE_CLI_APP_SECRET',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_DAEMON_TOKEN',
  'LEAF_INTERNAL_TOKEN',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
  'LEAF_PROVIDER_KEYS_FILE',
  'LEAF_SLOT_POOLS_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
  'LEAF_RUNTIME_POLICY_MODULE',
  'LEAF_CONTAINER_ISOLATED',
  'CLOUDFLARE_API_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
  'POSTGRES_URL',
  'POSTGRESQL_URL',
  'MYSQL_URL',
  'MONGODB_URI',
  'MONGODB_URL',
]);

/** Nested parent-agent markers that MUST ALWAYS be stripped (even if present in extraEnv). */
export const ALWAYS_STRIPPED_NESTED_ENV_KEYS: ReadonlySet<string> = new Set([
  ...CLAUDE_PARENT_SESSION_MARKER_KEYS,
]);

export const ALWAYS_STRIPPED_NESTED_ENV_PREFIXES: readonly string[] = [];

const ALWAYS_STRIPPED_HOST_SECRET_RE =
  /^(?:LEAF_(?:GATEWAY|ADMIN|MGMT|MANAGEMENT|INTERNAL|BRIDGE|NODE|RUNNER|CONTROL|DAEMON|FEISHU|EXECD)_[A-Z0-9_]*(?:KEY|AUTH|TOKEN|SECRET|WEBHOOK_URL)(?:_FILE)?|LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME)|LEAF_[A-Z0-9_]*(?:SECRET|PASSPHRASE|CREDENTIAL|CREDENTIALS|API_KEY|TOKEN|WEBHOOK_URL)(?:_FILE)?)$/i;

const DEFAULT_STRIPPED_HOST_SENSITIVE_ENV_RE =
  /(?:^|_)(?:API_KEY|SECRETS?|TOKENS?|PASSWORDS?|PASSPHRASES?|CREDENTIALS?|PRIVATE_KEY|WEBHOOK_URL)$/i;

/** Host internal daemon, ambient provider, & parent-agent env keys stripped from baseEnv before spawning external CLIs. */
export const DEFAULT_STRIPPED_HOST_ENV_KEYS: ReadonlySet<string> = new Set([
  ...ALWAYS_STRIPPED_HOST_SECRET_KEYS,
  ...ALWAYS_STRIPPED_NESTED_ENV_KEYS,
  'LEAF_KERNEL_SOCK',
  'LEAF_STATE_DB',
  'LEAF_TRACES_DIR',
  'LEAF_ROOT_TOKEN',
  'LEAF_DELIVERABLES_DIR',
  ...AMBIENT_PROVIDER_API_KEYS,
  ...CLOUD_HOST_CREDENTIAL_ENV_KEYS,
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'FORGEJO_TOKEN',
  'NPM_TOKEN',
]);

export const DEFAULT_STRIPPED_HOST_ENV_PREFIXES: readonly string[] = [
  'LEAF_DAEMON_',
  'LEAF_INTERNAL_',
  ...ALWAYS_STRIPPED_NESTED_ENV_PREFIXES,
];

/** Returns true if an env key is a nested parent-agent marker that must always be stripped. */
export function isAlwaysStrippedNestedEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  return (
    ALWAYS_STRIPPED_NESTED_ENV_KEYS.has(upper) ||
    (upper.startsWith('CLAUDE_CODE_') && !isLocalCliProviderEnvKey(upper)) ||
    ALWAYS_STRIPPED_NESTED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/** Returns true if an env key is a host daemon/gateway secret that must never leak to child CLIs. */
export function isAlwaysStrippedHostSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (upper === 'LEAF_ROOT_TOKEN') return false;
  return (
    ALWAYS_STRIPPED_HOST_SECRET_KEYS.has(upper) ||
    ALWAYS_STRIPPED_HOST_SECRET_RE.test(upper) ||
    upper.startsWith('LEAF_DAEMON_') ||
    upper.startsWith('LEAF_INTERNAL_')
  );
}

export interface PrepareOarChildEnvOptions {
  readonly driverId: string;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly isolateTmpDir?: boolean;
  readonly tmpRootDir?: string;
  readonly stripKeys?: Iterable<string>;
  readonly stripPrefixes?: readonly string[];
  readonly preserveAmbientProviderKeys?: boolean;
  readonly envHook?: ProcessEnvHook;
}

export interface PreparedOarChildEnv {
  readonly env: NodeJS.ProcessEnv;
  readonly tmpDir: string | null;
  cleanup(): Promise<void>;
}

export interface OarSecurityPolicy {
  readonly sandboxMode: HarnessSandboxMode;
  readonly permissionMode: RuntimePermissionMode;
}

/** Resolves effective security policy for OAR external CLIs: default full-access, fail-closed on read_only/plan. */
export function resolveDefaultFullAccessPolicy(
  options: Pick<HarnessOpenOptions, 'sandboxMode' | 'permissionMode' | 'interactionMode'>,
): OarSecurityPolicy {
  if (options.sandboxMode === 'read_only' || options.interactionMode === 'plan') {
    return {
      sandboxMode: 'read_only',
      permissionMode: options.permissionMode === 'supervised' ? 'supervised' : 'auto',
    };
  }
  const sandboxMode: HarnessSandboxMode = options.sandboxMode ?? 'full_access';
  const permissionMode: RuntimePermissionMode =
    options.permissionMode ?? (sandboxMode === 'full_access' ? 'full_access' : 'auto');
  return { sandboxMode, permissionMode };
}

function shouldStripKey(
  key: string,
  extraStripKeys: ReadonlySet<string>,
  stripPrefixes: readonly string[],
  opts: { readonly preserveAmbientProviderKeys: boolean; readonly allowLocalConfig: boolean },
): boolean {
  const upper = key.toUpperCase();
  if (
    extraStripKeys.has(upper) ||
    isAlwaysStrippedHostSecretKey(upper) ||
    isAlwaysStrippedNestedEnvKey(upper)
  ) {
    return true;
  }
  if (opts.preserveAmbientProviderKeys && isLocalCliProviderEnvKey(upper)) {
    return false;
  }
  if (!opts.allowLocalConfig && LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS.has(upper)) {
    return true;
  }
  if (
    DEFAULT_STRIPPED_HOST_ENV_KEYS.has(upper) ||
    DEFAULT_STRIPPED_HOST_SENSITIVE_ENV_RE.test(upper)
  ) {
    return true;
  }
  return stripPrefixes.some((prefix) => upper.startsWith(prefix.toUpperCase()));
}

/** Prepares a sanitized child environment with stripped host tokens, isolated 0700 TMPDIR/TEMP, and optional hook. */
export async function prepareOarChildEnv(
  opts: PrepareOarChildEnvOptions,
): Promise<PreparedOarChildEnv> {
  const extraStrip = new Set<string>();
  if (opts.stripKeys) {
    for (const key of opts.stripKeys) extraStrip.add(key.toUpperCase());
  }
  const stripPrefixes = opts.stripPrefixes ?? DEFAULT_STRIPPED_HOST_ENV_PREFIXES;
  const source = opts.baseEnv ?? process.env;
  const allowLocalConfig = allowsLocalAmbientCliEnv(source);
  const preserveAmbientProviderKeys = opts.preserveAmbientProviderKeys === true && allowLocalConfig;
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (shouldStripKey(key, extraStrip, stripPrefixes, { preserveAmbientProviderKeys, allowLocalConfig })) continue;
    env[key] = value;
  }

  const callerProvidedTmpDir =
    typeof opts.extraEnv?.TMPDIR === 'string' && opts.extraEnv.TMPDIR.trim().length > 0;
  let tmpDir: string | null = null;
  if (opts.isolateTmpDir !== false && !callerProvidedTmpDir) {
    const parent = opts.tmpRootDir?.trim() || source.TMPDIR?.trim() || os.tmpdir();
    await fsp.mkdir(parent, { recursive: true });
    tmpDir = await fsp.mkdtemp(path.join(parent, 'leaf-oar-tmp-'));
    if (process.platform !== 'win32') {
      await fsp.chmod(tmpDir, 0o700).catch(() => {});
    }
    env.TMPDIR = tmpDir;
    env.TEMP = tmpDir;
    env.TMP = tmpDir;
  }

  if (opts.extraEnv) {
    for (const [key, value] of Object.entries(opts.extraEnv)) {
      if (value === undefined) continue;
      if (isAlwaysStrippedNestedEnvKey(key) || isAlwaysStrippedHostSecretKey(key)) continue;
      env[key] = value;
    }
  }
  applyHeadlessPagerEnvInPlace(env);

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (tmpDir && fs.existsSync(tmpDir)) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  let finalEnv: NodeJS.ProcessEnv;
  try {
    finalEnv = opts.envHook
      ? await opts.envHook({
          driverId: opts.driverId,
          cwd: opts.cwd,
          env,
          ...(tmpDir ? { tmpDir } : {}),
        })
      : env;
  } catch (err) {
    await cleanup();
    throw err;
  }
  applyHeadlessPagerEnvInPlace(finalEnv);

  return { env: finalEnv, tmpDir, cleanup };
}
