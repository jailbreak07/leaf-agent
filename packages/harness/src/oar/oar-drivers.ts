// Thin HarnessDriver facades over upstream `@botiverse/oar` (^0.153.0) via external-bridge.ts.
// Preserves all Leaf driver IDs (`oar-claude`, `oar-codex`, `oar-agy`, `oar-opencode`), aliases,
// continuationKeys, capability descriptors, model matching/normalization, and generic runtime facade.

import { lookPath } from '../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type ProcessEnvHook,
  type ProcessLaunchWrapper,
  type ProcessSpawner,
  type ProviderBinding,
  type ProviderInstallationSpec,
} from '../contracts/driver.ts';
import type { HarnessSessionSpi } from '../contracts/session.ts';
import {
  normalizeOarModelName,
  openExternalOarSession,
  probeExternalOarInstallation,
  resolveExternalOarRuntime,
  tryLoadExternalOar,
  type ExternalOarLoader,
} from './external-bridge.ts';

const persistentCapabilities = {
  transport: 'stdio',
  supportsResume: true,
  supportsFork: false,
  supportsSteer: 'prompt_concurrent',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: true,
  supportsLiveModelSwitch: false,
  supportsLiveEffortSwitch: false,
  supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false,
  supportsStopTask: false,
  supportsPersistentSession: true,
  attribution: 'opaque',
} as const;

export const OAR_CLAUDE_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  supportsFork: true,
  supportsSteer: 'native',
  supportsStopTask: true,
  attribution: 'attributed',
  queue: { durable: false },
  refusedOptions: {
    maxTokens: 'claude persistent stream-json does not expose a per-session maxTokens flag',
    nativePermissions: 'claude persistent stream-json uses non-interactive permission flags',
    userQuestions: 'claude persistent stream-json does not expose host user-question answering',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_CODEX_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  supportsFork: true,
  supportsSteer: 'native',
  supportsNativeSandbox: true,
  supportsStopTask: true,
  attribution: 'nested',
  queue: { durable: true },
  refusedOptions: {
    disallowedTools: 'codex app-server does not expose a generic tool-name denylist',
    maxTokens: 'codex app-server does not expose a per-session maxTokens cap',
    nativePermissions: 'codex app-server runs with non-interactive approvalPolicy',
    userQuestions: 'codex app-server does not wire host user-question answering',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_AGY_ACP_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  queue: { durable: false },
  refusedOptions: {
    fork: 'agy ACP does not support verified native session forking',
    systemPrompt: 'agy ACP does not expose a verified systemPrompt replacement channel',
    disallowedTools: 'agy ACP ignores tool denylists',
    additionalDirectories: 'agy ACP can switch command cwd when additionalDirectories are supplied',
    outputSchema: 'agy ACP does not expose a final outputSchema channel',
    maxTokens: 'agy ACP does not expose a per-session maxTokens cap',
    userQuestions: 'agy ACP does not expose host user-question answering',
    mcpServerCredentials:
      'agy ACP persists session mcpServers (including env and headers) in plaintext into its SQLite conversation database; refusing MCP servers carrying credentials',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_OPENCODE_ACP_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  supportsFork: true,
  attribution: 'nested',
  queue: { durable: false },
  refusedOptions: {
    disallowedTools: 'opencode ACP does not expose a session tool denylist',
    outputSchema: 'opencode ACP does not expose a final outputSchema channel',
    maxTokens: 'opencode ACP does not expose a per-session maxTokens cap',
    userQuestions: 'opencode ACP does not expose host user-question answering',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_DEVIN_ACP_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  queue: { durable: false },
  refusedOptions: {
    fork: 'devin ACP does not expose verified native session forking',
    systemPrompt: 'devin ACP does not expose a verified systemPrompt replacement channel',
    appendSystemPrompt: 'devin ACP does not expose a verified appendSystemPrompt channel',
    disallowedTools: 'devin ACP does not expose a verified tool-denial channel',
    additionalDirectories: 'devin ACP does not verify primary cwd and tool scope enforcement for additionalDirectories',
    outputSchema: 'devin ACP does not expose a final outputSchema channel',
    maxTokens: 'devin ACP does not expose a per-session maxTokens cap',
    nativePermissions: 'devin ACP runs headless via Leaf permission/sandbox containment rather than interactive native prompts',
    userQuestions: 'devin ACP does not expose host user-question answering',
    mcpServerCredentials: 'devin ACP does not verify MCP server credential isolation; refusing entries with env or headers',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_KIMI_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  queue: { durable: false },
  refusedOptions: {
    fork: 'kimi ACP does not expose verified native session forking',
    systemPrompt: 'kimi ACP does not expose a per-session systemPrompt input',
    appendSystemPrompt: 'kimi ACP does not expose a per-session appendSystemPrompt input',
    disallowedTools: 'kimi ACP does not expose a session tool denylist',
    outputSchema: 'kimi ACP does not expose a final outputSchema channel',
    maxTokens: 'kimi ACP does not expose a per-session maxTokens cap',
    nativePermissions: 'kimi ACP runs headless via Leaf permission/sandbox containment rather than interactive native prompts',
    userQuestions: 'kimi ACP does not expose host user-question answering',
    mcpServerCredentials: 'kimi ACP does not verify MCP server credential isolation; refusing entries with env or headers',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_PI_CAPABILITIES: HarnessCapabilities = {
  ...persistentCapabilities,
  supportsSteer: 'native',
  queue: { durable: false },
  refusedOptions: {
    fork: 'pi RPC does not expose verified native session forking',
    additionalDirectories: 'pi RPC does not expose verified additionalDirectories enforcement',
    outputSchema: 'pi RPC does not expose a final outputSchema channel',
    maxTokens: 'pi RPC does not expose a per-session maxTokens cap',
    nativePermissions: 'pi RPC runs headless via Leaf permission/sandbox containment rather than interactive native prompts',
    userQuestions: 'pi RPC does not expose host user-question answering',
  },
  resumeSemantics: { model: 'immediate', cwdEnforced: true },
};

export const OAR_GENERIC_RUNTIME_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio',
  supportsResume: false,
  supportsFork: false,
  supportsSteer: 'none',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: false,
  supportsLiveModelSwitch: false,
  supportsLiveEffortSwitch: false,
  supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false,
  supportsStopTask: false,
  supportsPersistentSession: false,
  attribution: 'opaque',
  queue: { durable: false },
  refusedOptions: {
    resume: 'unverified OAR runtime does not declare verified session resume support',
    fork: 'unverified OAR runtime does not declare verified session fork support',
    systemPrompt: 'unverified OAR runtime does not declare verified systemPrompt support',
    appendSystemPrompt: 'unverified OAR runtime does not declare verified appendSystemPrompt support',
    mcpServers: 'unverified OAR runtime does not declare verified mcpServers support',
    mcpServerCredentials: 'unverified OAR runtime refuses inline MCP server credentials by default',
    disallowedTools: 'unverified OAR runtime does not declare verified disallowedTools enforcement',
    additionalDirectories: 'unverified OAR runtime does not declare verified additionalDirectories support',
    outputSchema: 'unverified OAR runtime does not declare verified outputSchema enforcement',
    maxTokens: 'unverified OAR runtime does not declare verified maxTokens enforcement',
    reasoningEffort: 'unverified OAR runtime does not declare verified reasoningEffort support',
    nativePermissions: 'unverified OAR runtime does not declare interactive native permission prompts',
    nativeSandbox:
      'unverified OAR runtime does not declare native sandbox support; supply an explicit host sandbox launchWrapper',
    userQuestions: 'unverified OAR runtime does not declare host user-question answering',
    images: 'unverified OAR runtime does not declare verified image input support',
  },
};

export interface OarBaseDriverOptions {
  readonly id?: string;
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly version?: string;
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly spawner?: ProcessSpawner;
  readonly launchWrapper?: ProcessLaunchWrapper;
  readonly envHook?: ProcessEnvHook;
  readonly isolateTmpDir?: boolean;
  readonly cancelGraceMs?: number;
  readonly contextWindow?: number;
  readonly maxLineBytes?: number;
  readonly externalOarLoader?: ExternalOarLoader;
}

export type OarClaudeDriverOptions = OarBaseDriverOptions;
export type OarCodexDriverOptions = OarBaseDriverOptions;
export type OarAcpEngine = 'agy' | 'opencode';
export interface OarAcpDriverOptions extends OarBaseDriverOptions {
  readonly engine: OarAcpEngine;
}
export interface OarRuntimeDriverOptions extends OarBaseDriverOptions {
  readonly runtimeId: string;
  readonly continuationKey?: string;
  readonly defaultBin?: string;
  readonly fallbackBinaryNames?: readonly string[];
  readonly binEnvKeys?: readonly string[];
  readonly capabilities?: HarnessCapabilities;
  readonly modelPrefixes?: readonly string[];
}

/** Declarative binding for any CLI backed by upstream `@botiverse/oar`. */
export interface OarProviderBinding extends ProviderBinding<OarBaseDriverOptions> {
  readonly protocol: 'oar';
  readonly runtimeId: string;
  readonly installation?: ProviderInstallationSpec;
  readonly capabilities?: HarnessCapabilities;
}

export function isOarProviderBinding(binding: ProviderBinding<OarBaseDriverOptions>): binding is OarProviderBinding {
  return (
    typeof binding.protocol === 'string' &&
    binding.protocol.trim().toLowerCase() === 'oar' &&
    typeof binding.runtimeId === 'string' &&
    binding.runtimeId.trim().length > 0
  );
}

function normalizePrefixes(prefixes: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of prefixes) {
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function oarDriverOptionsFromBinding(
  binding: OarProviderBinding,
  overrides: OarBaseDriverOptions = {},
): OarRuntimeDriverOptions {
  const derivedPrefixes =
    binding.modelPrefixes ??
    [binding.providerId, binding.runtimeId, binding.id, ...(binding.aliases ?? [])];
  return {
    ...overrides,
    runtimeId: binding.runtimeId,
    id: overrides.id ?? binding.id,
    continuationKey: binding.continuationKey,
    defaultBin: binding.installation?.defaultBin ?? binding.runtimeId,
    ...(binding.installation?.fallbackBinaryNames ? { fallbackBinaryNames: binding.installation.fallbackBinaryNames } : {}),
    ...(binding.installation?.binEnvKeys ? { binEnvKeys: binding.installation.binEnvKeys } : {}),
    ...(binding.installation?.version && !overrides.version ? { version: binding.installation.version } : {}),
    capabilities: binding.capabilities ?? OAR_GENERIC_RUNTIME_CAPABILITIES,
    modelPrefixes: normalizePrefixes(derivedPrefixes),
  };
}

export function createOarDriverFromBinding(
  binding: OarProviderBinding,
  overrides: OarBaseDriverOptions = {},
): HarnessDriver {
  if (binding.createDriver) {
    return binding.createDriver(overrides);
  }
  return new OarRuntimeDriver(oarDriverOptionsFromBinding(binding, overrides));
}

/** Generic HarnessDriver facade backed by any upstream `@botiverse/oar` Runtime (kimi, qwen, grok, factory, qoder, codebuddy, etc.). */
export class OarRuntimeDriver implements HarnessDriver {
  readonly id: string;
  readonly runtimeId: string;
  readonly transport = 'stdio' as const;
  readonly continuationKey: string;
  protected readonly opts: OarRuntimeDriverOptions;
  protected readonly caps: HarnessCapabilities;
  private readonly prefixes: readonly string[];

  constructor(opts: OarRuntimeDriverOptions) {
    this.opts = opts;
    this.runtimeId = opts.runtimeId;
    this.id = opts.id ?? `oar-${opts.runtimeId}`;
    this.continuationKey = opts.continuationKey ?? opts.runtimeId;
    this.caps = opts.capabilities ?? OAR_GENERIC_RUNTIME_CAPABILITIES;
    this.prefixes = normalizePrefixes(opts.modelPrefixes ?? [opts.runtimeId, `oar-${opts.runtimeId}`]);
  }

  protected resolveExplicitBin(env: NodeJS.ProcessEnv): string | undefined {
    const direct = this.opts.bin?.trim();
    if (direct) return direct;
    if (this.opts.binEnvKeys) {
      for (const key of this.opts.binEnvKeys) {
        const val = env[key]?.trim();
        if (val) return val;
      }
    }
    return undefined;
  }

  matchesModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return this.prefixes.some((p) => lower === p || lower.startsWith(`${p}/`));
  }

  normalizeModel(model: string): string {
    const sortedPrefixes = [...this.prefixes].sort((a, b) => b.length - a.length);
    let cur: string | undefined = model;
    for (let i = 0; i < 8 && cur; i += 1) {
      const normalized = normalizeOarModelName(this.runtimeId, cur);
      if (!normalized) return '';
      const lower = normalized.toLowerCase();
      let stripped = false;
      for (const prefix of sortedPrefixes) {
        if (lower === prefix) return '';
        if (lower.startsWith(`${prefix}/`)) {
          cur = normalized.slice(prefix.length + 1).trim();
          stripped = true;
          break;
        }
      }
      if (!stripped) return normalized;
    }
    return '';
  }

  protected resolveFallbackBin(env: NodeJS.ProcessEnv): string | undefined {
    const defaultBin = this.opts.defaultBin?.trim() || this.runtimeId;
    if (lookPath(defaultBin, { env })) return undefined;
    if (!this.opts.fallbackBinaryNames?.length) return undefined;
    for (const fallback of this.opts.fallbackBinaryNames) {
      const clean = fallback.trim();
      if (!clean) continue;
      const resolved = lookPath(clean, { env });
      if (resolved) return resolved;
    }
    return undefined;
  }

  private probeBinOnPath(bin: string, env: NodeJS.ProcessEnv): DriverInstallation {
    const resolved = lookPath(bin, { env });
    return {
      driverId: this.id,
      transport: this.transport,
      available: resolved !== null,
      ...(resolved ? { binPath: resolved } : { missReason: 'not_on_path' }),
    };
  }

  private probeDefaultBinsOnPath(env: NodeJS.ProcessEnv): DriverInstallation {
    const primary = this.probeBinOnPath(this.opts.defaultBin ?? this.runtimeId, env);
    if (primary.available) return primary;
    const fallbackBin = this.resolveFallbackBin(env);
    if (fallbackBin) {
      return {
        driverId: this.id,
        transport: this.transport,
        available: true,
        binPath: fallbackBin,
      };
    }
    return primary;
  }

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<DriverInstallation> {
    const merged = this.opts.defaultEnv ? { ...this.opts.defaultEnv, ...env } : env;
    const explicitBin = this.resolveExplicitBin(merged);
    if (explicitBin) return this.probeBinOnPath(explicitBin, merged);
    const mod = await tryLoadExternalOar(this.opts.externalOarLoader);
    const runtime = mod ? resolveExternalOarRuntime(mod, this.runtimeId) : null;
    if (runtime?.installation) {
      try {
        const envOverlay: Record<string, string | null> = {};
        let hasAgyAutoUpdateFlag = false;
        for (const [k, v] of Object.entries(merged)) {
          if (typeof v === 'string') {
            envOverlay[k] = v;
            if (k.toLowerCase() === 'agy_cli_disable_auto_update') {
              hasAgyAutoUpdateFlag = true;
            }
          }
        }
        if (this.runtimeId === 'antigravity' && !hasAgyAutoUpdateFlag) {
          envOverlay.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
        }
        const snap = await probeExternalOarInstallation(runtime, this.runtimeId, merged, envOverlay);
        if (snap.kind === 'available') {
          return {
            driverId: this.id,
            transport: this.transport,
            available: true,
            ...(snap.command ? { binPath: snap.command } : {}),
            ...(snap.version ? { version: snap.version } : {}),
          };
        }
        const fallbackBin = this.resolveFallbackBin(merged);
        if (fallbackBin) {
          return {
            driverId: this.id,
            transport: this.transport,
            available: true,
            binPath: fallbackBin,
          };
        }
        return { driverId: this.id, transport: this.transport, available: false, missReason: 'not_on_path' };
      } catch {
        // Fall through to PATH lookup
      }
    }
    return this.probeDefaultBinsOnPath(merged);
  }

  capabilities(_installation: DriverInstallation): HarnessCapabilities {
    return this.caps;
  }

  async open(options: HarnessOpenOptions): Promise<HarnessSessionSpi> {
    const normalizedModel =
      options.model !== undefined ? this.normalizeModel(options.model) || undefined : undefined;
    const mergedOptions: HarnessOpenOptions = {
      ...options,
      ...(options.model !== undefined ? { model: normalizedModel } : {}),
      ...(options.launchWrapper || !this.opts.launchWrapper ? {} : { launchWrapper: this.opts.launchWrapper }),
      ...(options.envHook || !this.opts.envHook ? {} : { envHook: this.opts.envHook }),
    };
    assertSupportedOpenOptions(this.id, this.caps, mergedOptions, {
      hostSandboxMechanism: 'launchWrapper',
    });
    const mergedLookupEnv: NodeJS.ProcessEnv = {
      ...(this.opts.defaultEnv ?? process.env),
      ...(options.env ?? {}),
    };
    const explicitBin = this.resolveExplicitBin(mergedLookupEnv);
    return openExternalOarSession({
      runtimeId: this.runtimeId,
      driverId: this.id,
      capabilities: this.caps,
      options: mergedOptions,
      bin: explicitBin,
      defaultBin: this.opts.defaultBin,
      fallbackBinaryNames: this.opts.fallbackBinaryNames,
      baseArgs: this.opts.baseArgs,
      version: this.opts.version,
      defaultEnv: this.opts.defaultEnv,
      isolateTmpDir: this.opts.isolateTmpDir,
      cancelGraceMs: this.opts.cancelGraceMs,
      contextWindow: this.opts.contextWindow,
      loader: this.opts.externalOarLoader,
    });
  }
}

export const OAR_CLAUDE_BINDING: OarProviderBinding = {
  id: 'oar-claude',
  providerId: 'claude',
  protocol: 'oar',
  runtimeId: 'claude',
  continuationKey: 'claude',
  aliases: ['claude', 'claude-code', 'claude-cli', 'claude-oar', 'claude-persistent'],
  modelPrefixes: ['claude', 'claude-code', 'claude-cli', 'oar-claude', 'claude-oar', 'claude-persistent'],
  installation: {
    defaultBin: 'claude',
    binEnvKeys: ['LEAF_CLAUDE_BIN', 'LEAF_DELEGATE_CLAUDE_BIN'],
  },
  capabilities: OAR_CLAUDE_CAPABILITIES,
  createDriver: (opts) => new OarClaudeDriver(opts),
};

export const OAR_CODEX_BINDING: OarProviderBinding = {
  id: 'oar-codex',
  providerId: 'codex',
  protocol: 'oar',
  runtimeId: 'codex',
  continuationKey: 'codex',
  aliases: ['codex', 'codex-cli', 'codex-oar', 'codex-app-server', 'codex-persistent'],
  modelPrefixes: ['codex', 'codex-cli', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent'],
  installation: {
    defaultBin: 'codex',
    binEnvKeys: ['LEAF_CODEX_BIN', 'LEAF_DELEGATE_CODEX_BIN'],
  },
  capabilities: OAR_CODEX_CAPABILITIES,
  createDriver: (opts) => new OarCodexDriver(opts),
};

export const OAR_AGY_ACP_BINDING: OarProviderBinding = {
  id: 'oar-agy',
  providerId: 'agy',
  protocol: 'oar',
  runtimeId: 'antigravity',
  continuationKey: 'agy',
  aliases: ['agy', 'agy-cli', 'agy-oar', 'agy-acp', 'antigravity-acp'],
  modelPrefixes: ['agy', 'agy-cli', 'oar-agy', 'agy-acp', 'agy-oar', 'antigravity', 'antigravity-acp'],
  installation: {
    defaultBin: 'agy',
    binEnvKeys: ['LEAF_AGY_BIN', 'LEAF_DELEGATE_AGY_BIN'],
  },
  capabilities: OAR_AGY_ACP_CAPABILITIES,
  createDriver: (opts) => new OarAcpDriver({ engine: 'agy', ...opts }),
};

export const OAR_OPENCODE_ACP_BINDING: OarProviderBinding = {
  id: 'oar-opencode',
  providerId: 'opencode',
  protocol: 'oar',
  runtimeId: 'opencode',
  continuationKey: 'opencode',
  aliases: ['opencode', 'opencode-acp', 'opencode-oar'],
  modelPrefixes: ['opencode', 'oar-opencode', 'opencode-acp', 'opencode-oar'],
  installation: {
    defaultBin: 'opencode',
    binEnvKeys: ['LEAF_OPENCODE_BIN', 'LEAF_DELEGATE_OPENCODE_BIN'],
  },
  capabilities: OAR_OPENCODE_ACP_CAPABILITIES,
  createDriver: (opts) => new OarAcpDriver({ engine: 'opencode', ...opts }),
};

/** Declarative Devin CLI / GPT-6.3 Astra binding backed by upstream `@botiverse/oar` (`devin acp`), zero custom driver glue. */
export const OAR_DEVIN_BINDING: OarProviderBinding = {
  id: 'oar-devin',
  providerId: 'devin',
  protocol: 'oar',
  runtimeId: 'devin',
  continuationKey: 'devin',
  aliases: ['devin', 'devin-cli', 'devin-acp', 'devin-oar'],
  modelPrefixes: ['devin', 'devin-cli', 'oar-devin', 'devin-acp', 'devin-oar'],
  installation: {
    defaultBin: 'devin',
    binEnvKeys: ['LEAF_DEVIN_BIN', 'LEAF_DELEGATE_DEVIN_BIN', 'OAR_DEVIN_BIN'],
  },
  capabilities: OAR_DEVIN_ACP_CAPABILITIES,
};

/** Declarative Kimi Code binding backed by upstream `@botiverse/oar` (`kimi acp`). */
export const OAR_KIMI_BINDING: OarProviderBinding = {
  id: 'oar-kimi',
  providerId: 'kimi',
  protocol: 'oar',
  runtimeId: 'kimi',
  continuationKey: 'kimi',
  aliases: ['kimi', 'kimi-cli', 'kimi-acp', 'kimi-oar'],
  modelPrefixes: ['kimi', 'kimi-cli', 'oar-kimi', 'kimi-acp', 'kimi-oar'],
  installation: {
    defaultBin: 'kimi',
    fallbackBinaryNames: ['kimi-code'],
    binEnvKeys: ['LEAF_KIMI_BIN', 'LEAF_DELEGATE_KIMI_BIN', 'OAR_KIMI_BIN'],
  },
  capabilities: OAR_KIMI_CAPABILITIES,
};

/** Declarative Pi CLI binding backed by upstream `@botiverse/oar` (`pi` standalone RPC subprocess). */
export const OAR_PI_BINDING: OarProviderBinding = {
  id: 'oar-pi',
  providerId: 'pi',
  protocol: 'oar',
  runtimeId: 'pi',
  continuationKey: 'pi',
  aliases: ['pi', 'pi-cli', 'pi-rpc', 'pi-oar'],
  modelPrefixes: ['pi', 'pi-cli', 'oar-pi', 'pi-rpc', 'pi-oar'],
  installation: {
    defaultBin: 'pi',
    binEnvKeys: ['LEAF_PI_BIN', 'LEAF_DELEGATE_PI_BIN', 'OAR_PI_BIN'],
  },
  capabilities: OAR_PI_CAPABILITIES,
};

export const BUILTIN_OAR_PROVIDER_BINDINGS: readonly OarProviderBinding[] = [
  OAR_CLAUDE_BINDING,
  OAR_CODEX_BINDING,
  OAR_AGY_ACP_BINDING,
  OAR_OPENCODE_ACP_BINDING,
  OAR_DEVIN_BINDING,
  OAR_KIMI_BINDING,
  OAR_PI_BINDING,
];

export class OarClaudeDriver extends OarRuntimeDriver {
  constructor(opts: OarClaudeDriverOptions = {}) {
    super(oarDriverOptionsFromBinding(OAR_CLAUDE_BINDING, opts));
  }
}

export class OarCodexDriver extends OarRuntimeDriver {
  constructor(opts: OarCodexDriverOptions = {}) {
    super(oarDriverOptionsFromBinding(OAR_CODEX_BINDING, opts));
  }
}

export class OarAcpDriver extends OarRuntimeDriver {
  readonly engine: OarAcpEngine;

  constructor(opts: OarAcpDriverOptions) {
    const binding = opts.engine === 'agy' ? OAR_AGY_ACP_BINDING : OAR_OPENCODE_ACP_BINDING;
    super(oarDriverOptionsFromBinding(binding, opts));
    this.engine = opts.engine;
  }
}
