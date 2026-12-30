import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONTROL_CHAR_RE,
  MAX_STDIN_KEY_BYTES,
  PolicyStore,
  SETUP_PROVIDER_OPTIONS_HELP,
  cliDispatchBlockReason,
  isCliRuntimeConfirmedInPolicy,
  isWorkspaceDirectory,
  nonEmpty,
  parseCanonicalCliDriverName,
  readJsonObjectSafe,
  validateProviderApiKeyEnv,
  validateWorkspaceDirCandidate,
  type RunLeafDoctorOptions,
  type RunLeafSetupOptions,
  type SetupRuntimeChoice,
} from '../shared.ts';
import { resolveDoctorSetupPaths } from '../diagnostics-tools.ts';
import { resolveDoctorSetupEnv } from '../gateway.ts';
import {
  assertNotSilentProductionOverwrite,
  assertRegularOrMissingConfigTargetSync,
  assertSafeParentDirForWriteSync,
  classifyApiKeyPrefix,
  inspectCorruptSetupConfigFiles,
  validateHttpUrlFlag,
} from '../providers.ts';

export type CorruptSetupConfigEntry = ReturnType<typeof inspectCorruptSetupConfigFiles>[number];

export interface SetupPreflightContext {
  readonly opts: RunLeafSetupOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly normalizedHomeDir: string | undefined;
  readonly effectiveHomeDir: string;
  readonly explicitDataDir: boolean;
  readonly dataDir: string;
  readonly settingsPath: string;
  readonly policyPath: string;
  readonly providerKeysPath: string;
  readonly doctorOpts: RunLeafDoctorOptions;
  readonly runtimeChoice: SetupRuntimeChoice;
  readonly workspace: string | null;
  readonly normalizedBaseUrl: string | undefined;
  readonly isLoopbackBaseUrl: boolean;
  readonly corruptConfigs: CorruptSetupConfigEntry[];
  readonly providerKeysCorrupt: boolean;
  readonly settingsCorrupt: boolean;
  readonly policyCorrupt: boolean;
  readonly previousSettings: Record<string, unknown>;
  readonly wasOnboardingCompleted: boolean;
  readonly previouslyBoundCli: string | null;
}

export interface SetupStagingArea {
  ensureDir(): string;
  stageKeysFile(providerKeysPath: string, copyExisting: boolean): string;
  cleanup(): void;
}

export interface CorruptConfigBackupTracker {
  commitOnce(): void;
  readonly backedUpPolicy: boolean;
}

function validateWorkspaceOption(
  rawWorkspaceOpt: string,
  paths: {
    effectiveHomeDir: string;
    dataDir: string;
    settingsPath: string;
    policyPath: string;
    providerKeysPath: string;
  },
): string {
  const rawWorkspace = rawWorkspaceOpt.trim();
  if (!rawWorkspace) {
    throw new Error('Invalid --workspace: path must be non-empty');
  }
  const isTildeWorkspace =
    rawWorkspace === '~' ||
    rawWorkspace === '~/' ||
    rawWorkspace === '~\\' ||
    rawWorkspace.startsWith('~/') ||
    rawWorkspace.startsWith('~\\');
  const wsCandidate = isTildeWorkspace
    ? rawWorkspace
    : path.isAbsolute(rawWorkspace)
      ? rawWorkspace
      : path.resolve(rawWorkspace);
  const checkedWs = validateWorkspaceDirCandidate(wsCandidate, {
    home: paths.effectiveHomeDir,
    protectedDirs: [
      ...new Set([
        paths.dataDir,
        path.dirname(paths.settingsPath),
        path.dirname(paths.policyPath),
        path.dirname(paths.providerKeysPath),
      ]),
    ],
    exemptSubdirs: [path.join(paths.dataDir, 'workspace')],
  });
  if (!checkedWs.ok) {
    throw new Error(`Invalid --workspace "${rawWorkspaceOpt}": ${checkedWs.reason}`);
  }
  if (!isWorkspaceDirectory(checkedWs.resolved)) {
    throw new Error(`Invalid --workspace "${rawWorkspaceOpt}": expected an existing directory`);
  }
  return checkedWs.resolved;
}

function validateApiKeyFromStdin(
  rawKey: string,
  opts: { provider?: RunLeafSetupOptions['provider']; normalizedBaseUrl?: string },
): void {
  if (Buffer.byteLength(rawKey, 'utf8') > MAX_STDIN_KEY_BYTES) {
    throw new Error(`--api-key-stdin input exceeds ${MAX_STDIN_KEY_BYTES} bytes`);
  }
  const stripped = rawKey.replace(/[\r\n]+$/, '').trim();
  if (stripped && CONTROL_CHAR_RE.test(stripped)) {
    throw new Error('--api-key-stdin must not contain embedded newlines or control characters');
  }
  if (stripped && !opts.provider && !opts.normalizedBaseUrl) {
    const classified = classifyApiKeyPrefix(stripped);
    if (classified.kind === 'unrecognized') {
      throw new Error(
        classified.hint
          ? `Cannot infer API provider from --api-key-stdin (${classified.hint}, or pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly)`
          : `Cannot infer API provider from --api-key-stdin (unrecognized key prefix; pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly, plus --base-url <url> --model <id> for custom OpenAI-compatible providers)`,
      );
    }
  }
}

export async function validateAndPreflightSetup(
  opts: RunLeafSetupOptions,
): Promise<SetupPreflightContext> {
  const env = await resolveDoctorSetupEnv(opts);
  const platform = opts.platform ?? process.platform;
  const {
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  } = resolveDoctorSetupPaths(opts, env, platform);

  assertNotSilentProductionOverwrite({
    explicitDataDir,
    force: Boolean(opts.force),
    dataDir,
    policyPath,
    env,
    platform,
  });

  const doctorOpts: RunLeafDoctorOptions = {
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    homeDir: opts.homeDir,
    gatewayUrl: opts.gatewayUrl,
    skipLocalModels: opts.skipLocalModels,
    timeoutMs: opts.timeoutMs,
    env,
    platform,
    nodeVersion: opts.nodeVersion,
    fetchFn: opts.fetchFn,
    now: opts.now,
  };
  const runtimeChoice: SetupRuntimeChoice = opts.runtime ?? 'auto';

  if (
    runtimeChoice !== 'auto' &&
    runtimeChoice !== 'api' &&
    (opts.provider !== undefined ||
      opts.apiMode !== undefined ||
      opts.baseUrl !== undefined ||
      opts.apiKeyEnv !== undefined ||
      opts.apiKeyFromStdin !== undefined)
  ) {
    throw new Error(
      `API options (--provider/--api-mode/--base-url/--api-key-env/--api-key-stdin) are only valid with --runtime api or --runtime auto (got --runtime ${runtimeChoice})`,
    );
  }

  const workspace =
    opts.workspace !== undefined
      ? validateWorkspaceOption(opts.workspace, {
          effectiveHomeDir,
          dataDir,
          settingsPath,
          policyPath,
          providerKeysPath,
        })
      : null;

  let normalizedBaseUrl: string | undefined;
  let isLoopbackBaseUrl = false;
  if (opts.baseUrl !== undefined) {
    const checked = validateHttpUrlFlag(opts.baseUrl, '--base-url');
    if (!checked.ok) throw new Error(checked.error);
    normalizedBaseUrl = checked.normalized;
    isLoopbackBaseUrl = checked.isLoopback;
  }
  if (opts.gatewayUrl !== undefined) {
    const checkedGw = validateHttpUrlFlag(opts.gatewayUrl, '--gateway-url');
    if (!checkedGw.ok) throw new Error(checkedGw.error);
  }
  if (opts.apiKeyFromStdin !== undefined) {
    validateApiKeyFromStdin(opts.apiKeyFromStdin, { provider: opts.provider, normalizedBaseUrl });
  }
  if (opts.apiKeyEnv !== undefined) {
    const envCheck = validateProviderApiKeyEnv(opts.apiKeyEnv);
    if (!envCheck.ok) {
      throw new Error(`Invalid --api-key-env "${opts.apiKeyEnv}": ${envCheck.error}`);
    }
  }

  // Preflight all target config files before any disk mutation so corrupt settings.json or policy.json
  // can never leave provider-keys.json or settings.json half-written. Symlinks and non-regular files
  // are always rejected even with --force.
  assertSafeParentDirForWriteSync(dataDir);
  assertRegularOrMissingConfigTargetSync(providerKeysPath);
  assertRegularOrMissingConfigTargetSync(settingsPath);
  assertRegularOrMissingConfigTargetSync(policyPath);

  const corruptConfigs = inspectCorruptSetupConfigFiles({
    providerKeysPath,
    settingsPath,
    policyPath,
    env,
  });
  if (corruptConfigs.length > 0 && !opts.force) {
    const summary = corruptConfigs.map((c) => `invalid ${c.basename} (${c.error})`).join('; ');
    throw new Error(
      `Refusing to overwrite ${summary}. Pass --force (e.g. \`leaf setup --force\`) to back up corrupted file(s) to *.corrupt.<timestamp>.bak and rebuild clean configuration.`,
    );
  }

  const previousSettings = readJsonObjectSafe(settingsPath).data;
  const wasOnboardingCompleted = previousSettings.onboardingCompleted === true;
  const previousCli = parseCanonicalCliDriverName(
    nonEmpty(previousSettings.rootRuntime) ?? nonEmpty(previousSettings['runtime.root']),
  );
  const previousPolicyDefault = new PolicyStore({
    policyFilePath: policyPath,
    env,
    warnStream: { write: () => true },
  }).getSnapshot().policy.defaultModel;
  const wasCliRuntimeConfirmed =
    wasOnboardingCompleted || isCliRuntimeConfirmedInPolicy(previousPolicyDefault, previousCli);
  const previouslyBoundCli =
    wasCliRuntimeConfirmed && !cliDispatchBlockReason(previousSettings, previousCli)
      ? previousCli
      : null;

  return {
    opts,
    env,
    platform,
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
    doctorOpts,
    runtimeChoice,
    workspace,
    normalizedBaseUrl,
    isLoopbackBaseUrl,
    corruptConfigs,
    providerKeysCorrupt: corruptConfigs.some((c) => c.filePath === providerKeysPath),
    settingsCorrupt: corruptConfigs.some((c) => c.filePath === settingsPath),
    policyCorrupt: corruptConfigs.some((c) => c.filePath === policyPath),
    previousSettings,
    wasOnboardingCompleted,
    previouslyBoundCli,
  };
}

export function createStagingArea(platform: NodeJS.Platform): SetupStagingArea {
  let stagingDir: string | undefined;

  const ensureDir = (): string => {
    if (!stagingDir) {
      stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-stage-'));
      if (platform !== 'win32') {
        try {
          fs.chmodSync(stagingDir, 0o700);
        } catch {
          // best-effort private temp dir permissions
        }
      }
    }
    return stagingDir;
  };

  return {
    ensureDir,
    stageKeysFile(providerKeysPath: string, copyExisting: boolean): string {
      const stagedKeysPath = path.join(ensureDir(), 'provider-keys.json');
      if (copyExisting && fs.existsSync(providerKeysPath)) {
        fs.copyFileSync(providerKeysPath, stagedKeysPath);
        if (platform !== 'win32') {
          try {
            fs.chmodSync(stagedKeysPath, 0o600);
          } catch {
            // best-effort staging file permissions
          }
        }
      }
      return stagedKeysPath;
    },
    cleanup(): void {
      if (!stagingDir) return;
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // best-effort staging cleanup
      }
    },
  };
}

export function createCorruptConfigBackupTracker(params: {
  corruptConfigs: readonly CorruptSetupConfigEntry[];
  policyPath: string;
  platform: NodeJS.Platform;
  now?: () => number;
  warnings: string[];
}): CorruptConfigBackupTracker {
  let backedUpPolicy = false;
  let backupsCommitted = false;

  return {
    get backedUpPolicy(): boolean {
      return backedUpPolicy;
    },
    commitOnce(): void {
      if (backupsCommitted || params.corruptConfigs.length === 0) return;
      backupsCommitted = true;
      const ts = (params.now ?? Date.now)();
      for (const item of params.corruptConfigs) {
        assertRegularOrMissingConfigTargetSync(item.filePath);
        if (!fs.existsSync(item.filePath)) continue;
        let backupPath = `${item.filePath}.corrupt.${ts}.bak`;
        let suffix = 1;
        while (fs.existsSync(backupPath)) {
          backupPath = `${item.filePath}.corrupt.${ts}.${suffix}.bak`;
          suffix += 1;
        }
        fs.renameSync(item.filePath, backupPath);
        if (params.platform !== 'win32') {
          try {
            fs.chmodSync(backupPath, 0o600);
          } catch {
            // best-effort permission tightening on backup
          }
        }
        if (item.filePath === params.policyPath) {
          backedUpPolicy = true;
        }
        params.warnings.push(`Backed up corrupted ${item.filePath} to ${backupPath}`);
      }
    },
  };
}
