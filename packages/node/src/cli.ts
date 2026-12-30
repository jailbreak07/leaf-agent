// `leaf node` CLI subcommand entrypoint (Route A Milestone A1/A3).
// Zero dependency on @leaf/runner or @leaf/cli; execution runtime is injected via `opts.connectRuntime`.

import os from 'node:os';
import { redactSecrets } from '../../platform/src/index.ts';
import {
  parseCapabilities,
  parseNodeCliArgv,
  parseNodeMode,
  parseNodePlacement,
  parseOptionalNonNegInt,
  parseRuntimes,
} from './cli/args.ts';
import { runConnectSubcommand } from './cli/connect-command.ts';
import {
  NODE_CLI_HELP,
  STRING_OPTION_KEYS,
  type NodeCliConnectParams,
  type NodeCliMode,
  type RunNodeCliOptions,
  type SetupDoctorFetch,
} from './cli/contracts.ts';
import { runPairCodeSubcommand, runPairSubcommand } from './cli/pairing-commands.ts';
import { readTokenFileStrict } from './cli/secret-files.ts';
import { mergeAdvertisedCapabilities } from './leaf-sig.ts';
import { platformTag, sanitizePlatformCapabilities } from './platform-tags.ts';
import type { NodePlacement, NodeTransportMode, RuntimeCapability } from './protocol.ts';
import { loadRemoteNodeIdentity, type PersistedRemoteNodeIdentity } from './remote-pairing.ts';
import { runDoctorCliSubcommand, runSetupCliSubcommand } from './setup/cli-handlers.ts';

export { readTokenFileStrict };
export type { NodeCliConnectParams, NodeCliMode, RunNodeCliOptions };

export async function runNodeCli(argv: string[], opts: RunNodeCliOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const writeOut = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const writeErr = opts.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });

  const argResult = parseNodeCliArgv(argv);
  if (!argResult.ok) {
    writeErr(argResult.errorLine);
    return 2;
  }

  const { parsed, inlineApplyPlanId } = argResult;
  const v = parsed.values;
  const sub = parsed.positionals[0];
  if (v.help || !sub || sub === 'help') {
    writeOut(NODE_CLI_HELP);
    return 0;
  }
  const allowPlanIdPositional =
    sub === 'setup' && Boolean(v.apply) && !inlineApplyPlanId && parsed.positionals.length === 2;
  if (parsed.positionals.length > 1 && !allowPlanIdPositional) {
    writeErr(`leaf node: unexpected extra positional argument for "${redactSecrets(sub)}"\n`);
    return 2;
  }

  const strOpt = (key: string): string | undefined => {
    const val = v[key];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  };

  for (const key of STRING_OPTION_KEYS) {
    if (v[key] !== undefined && strOpt(key) === undefined) {
      writeErr(`leaf node: option --${key} must not be empty\n`);
      return 2;
    }
  }

  const explicitNodeIdVal = strOpt('node-id') || env.LEAF_NODE_ID?.trim() || undefined;
  const explicitNodeId = Boolean(explicitNodeIdVal);
  const nodeId = explicitNodeIdVal || os.hostname();
  const explicitCliUrl = strOpt('url');
  const rawUrl = explicitCliUrl || env.LEAF_CONTROL_PLANE_URL?.trim() || env.LEAF_NODE_URL?.trim();
  const dataDirOpt = strOpt('data-dir') || env.LEAF_DATA_DIR?.trim() || undefined;
  const identityFileOpt = strOpt('identity-file') || env.LEAF_NODE_IDENTITY_FILE?.trim() || undefined;
  const agents = Array.isArray(v.agent) ? v.agent.filter((a): a is string => typeof a === 'string') : [];
  const explicitAgents = agents.length > 0;
  const cliCapabilities = Array.isArray(v.capability) ? v.capability.filter((c): c is string => typeof c === 'string') : [];

  let mode: NodeCliMode;
  let placement: NodePlacement;
  let runtimes: RuntimeCapability[];
  let capabilities: string[] | undefined;
  let drainGraceMs: number | undefined;
  let timeoutMs: number | undefined;
  let ttlMs: number | undefined;
  let preloadedPairedIdentity: PersistedRemoteNodeIdentity | null | undefined;
  try {
    const explicitMode = strOpt('mode') ?? env.LEAF_NODE_MODE;
    let defaultMode: NodeCliMode = 'local';
    if (sub === 'connect' && !explicitMode?.trim()) {
      if (explicitCliUrl || identityFileOpt) {
        defaultMode = 'remote-cas';
      } else {
        preloadedPairedIdentity = loadRemoteNodeIdentity({
          dataDir: dataDirOpt,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
          ...(opts.platform ? { platform: opts.platform } : {}),
          env,
        });
        if (preloadedPairedIdentity) {
          defaultMode = 'remote-cas';
        }
      }
    }
    mode = parseNodeMode(explicitMode, defaultMode);
    placement = parseNodePlacement(strOpt('placement') ?? env.LEAF_NODE_PLACEMENT, mode);
    runtimes = parseRuntimes(agents);
    capabilities = parseCapabilities(cliCapabilities, env.LEAF_NODE_CAPABILITIES);
    drainGraceMs = parseOptionalNonNegInt(strOpt('drain-ms') ?? env.LEAF_NODE_DRAIN_MS, '--drain-ms');
    timeoutMs = parseOptionalNonNegInt(strOpt('timeout-ms'), '--timeout-ms');
    ttlMs = parseOptionalNonNegInt(strOpt('ttl-ms'), '--ttl-ms');
    if (ttlMs !== undefined && ttlMs < 1) {
      throw new Error(`Invalid --ttl-ms "${strOpt('ttl-ms')}" (expected positive integer)`);
    }
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    writeErr(`leaf node: ${msg}\n`);
    return 2;
  }

  const configDirOpt = strOpt('config-dir');

  if (sub === 'setup') {
    if (allowPlanIdPositional && !parsed.positionals[1]?.trim()) {
      writeErr('leaf node: option --apply must not be empty when given a plan-id\n');
      return 2;
    }
    return await runSetupCliSubcommand({
      planFlag: Boolean(v.plan),
      applyFlag: Boolean(v.apply),
      requestedPlanId: inlineApplyPlanId ?? (allowPlanIdPositional ? parsed.positionals[1]?.trim() : undefined),
      runtimeId: strOpt('runtime'),
      model: strOpt('model'),
      configDir: configDirOpt,
      dataDir: dataDirOpt,
      timeoutMs,
      json: Boolean(v.json),
      env,
      platform: opts.platform,
      homeDir: opts.homeDir,
      drivers: opts.setupDrivers,
      runCommand: opts.runCommand,
      fetchFn: opts.fetchImpl as unknown as SetupDoctorFetch,
      pathExists: opts.pathExists,
      now: opts.now,
      writeOut,
      writeErr,
    });
  }

  if (sub === 'doctor') {
    return await runDoctorCliSubcommand({
      verifyInference: Boolean(v['verify-inference']),
      timeoutMs,
      configDir: configDirOpt,
      dataDir: dataDirOpt,
      json: Boolean(v.json),
      env,
      platform: opts.platform,
      homeDir: opts.homeDir,
      drivers: opts.setupDrivers,
      runCommand: opts.runCommand,
      fetchFn: opts.fetchImpl as unknown as SetupDoctorFetch,
      pathExists: opts.pathExists,
      now: opts.now,
      writeOut,
    });
  }

  const transportMode: NodeTransportMode = mode === 'remote-cas' ? 'remote-cas' : 'local-fs';

  if (sub === 'info') {
    const effectivePlatform = opts.platform ?? process.platform;
    const effectiveArch = opts.arch ?? process.arch;
    const hostTag = platformTag(effectivePlatform, effectiveArch);
    const effectiveCaps = sanitizePlatformCapabilities(
      mergeAdvertisedCapabilities(capabilities ?? [], hostTag ? [hostTag] : []),
      { platform: effectivePlatform, arch: effectiveArch },
    );
    const payload = {
      nodeId,
      os: effectivePlatform,
      arch: effectiveArch,
      mode,
      transportMode,
      placement,
      runtimes,
      ...(effectiveCaps.length > 0 ? { capabilities: effectiveCaps } : {}),
    };
    const capSuffix = effectiveCaps.length > 0 ? ` capabilities=${effectiveCaps.join(',')}` : '';
    writeOut(
      v.json
        ? `${JSON.stringify(payload)}\n`
        : `nodeId=${nodeId} os=${payload.os}/${payload.arch} mode=${mode} placement=${placement} runtimes=${runtimes.map((r) => `${r.agentType}:${r.availableConcurrency}/${r.maxConcurrency}(${r.health})`).join(',')}${capSuffix}\n`,
    );
    return 0;
  }

  if (sub === 'pair-code') {
    return await runPairCodeSubcommand({
      explicitCliUrl,
      cliToken: strOpt('token'),
      cliTokenFile: strOpt('token-file'),
      cliPassphrase: strOpt('passphrase'),
      label: strOpt('label'),
      dataDirOpt,
      ttlMs,
      timeoutMs,
      json: Boolean(v.json),
      env,
      opts,
      writeOut,
      writeErr,
    });
  }

  if (sub === 'pair') {
    return await runPairSubcommand({
      rawUrl,
      cliCode: strOpt('code'),
      cliCodeFile: strOpt('code-file'),
      nodeId,
      explicitNodeId,
      label: strOpt('label'),
      dataDirOpt,
      identityFileOpt,
      json: Boolean(v.json),
      env,
      opts,
      writeOut,
      writeErr,
    });
  }

  if (sub === 'connect') {
    return await runConnectSubcommand({
      nodeId,
      explicitNodeId,
      cliUrl: explicitCliUrl,
      rawUrl,
      cliToken: strOpt('token'),
      cliTokenFile: strOpt('token-file'),
      cliPrivateKeyFile: strOpt('private-key-file'),
      identityFileOpt,
      preloadedPairedIdentity,
      mode,
      transportMode,
      placement,
      runtimes,
      explicitAgents,
      capabilities,
      dataDirOpt,
      stateDbOpt: strOpt('state-db'),
      tracesDirOpt: strOpt('traces-dir'),
      socketOpt: strOpt('socket'),
      policyFileOpt: strOpt('policy-file'),
      drainGraceMs,
      json: Boolean(v.json),
      env,
      opts,
      writeErr,
    });
  }

  writeErr(`Unknown leaf node subcommand: ${redactSecrets(sub)}\n`);
  return 2;
}
