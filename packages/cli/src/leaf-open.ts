import {
  lookPath,
  normalizeGatewayConnectUrl,
  redactSecrets,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { cliErrorWriter, errorMessage, nonEmptyString } from './cli-output.ts';
import { inspectLocalRuntime } from './local-lifecycle.ts';
import { probeGatewayHealthzDetails } from './local-runtime-state.ts';
import {
  LEAF_OPEN_HELP,
  OpenRuntimeError,
  OpenUsageError,
  formatOpenHuman,
  parseOpenArgs,
  validateGatewayBaseUrl,
  type LeafOpenReport,
  type OpenLaunchOutcome,
  type OpenLaunchRequest,
  type OpenWorkspaceInfo,
  type ParsedOpenArgs,
  type RunLeafOpenCliOptions,
} from './leaf-open/args.ts';
import {
  buildLaunchCandidates,
  buildSystemOpenCommand,
  launchWithArgv,
  resolveRunningDesktopBinary,
} from './leaf-open/launcher.ts';
import {
  bindWorkspaceViaGateway,
  buildConsoleOpenUrl,
  buildDesktopOpenDeepLink,
  resolveOpenWorkspace,
} from './leaf-open/workspace.ts';

export {
  LEAF_OPEN_HELP,
  type LeafOpenReport,
  type OpenLaunchOutcome,
  type OpenLaunchRequest,
  type OpenWorkspaceInfo,
  type RunLeafOpenCliOptions,
} from './leaf-open/args.ts';
export { buildSystemOpenCommand } from './leaf-open/launcher.ts';
export {
  buildConsoleOpenUrl,
  buildDesktopOpenDeepLink,
  resolveOpenWorkspace,
} from './leaf-open/workspace.ts';

export async function runLeafOpenCli(
  argv: readonly string[],
  io: RunLeafOpenCliOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter([...argv], io.stderr);
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const lookPathFn = io.lookPathFn ?? lookPath;
  const inspectRuntimeFn = io.inspectRuntime ?? inspectLocalRuntime;
  const probeGatewayFn: (gatewayUrl: string, timeoutMs: number) => Promise<{ ok: boolean; detail?: string }> =
    io.probeGateway ??
    (async (url: string, timeoutMs: number) => {
      const res = await probeGatewayHealthzDetails(url, timeoutMs);
      return { ok: res.ok };
    });
  const resolveDesktopBinaryFn = io.resolveDesktopBinary ?? resolveRunningDesktopBinary;
  const launchTargetFn = io.launchTarget ?? launchWithArgv;

  let parsed: ParsedOpenArgs;
  try {
    parsed = parseOpenArgs(argv);
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : 2;
  }

  if (parsed.help) {
    stdout(LEAF_OPEN_HELP);
    return 0;
  }

  const hasExplicitDataDir = Boolean(parsed.dataDir);
  const dataDir = parsed.dataDir
    ? resolveConfiguredPath(parsed.dataDir, platform)
    : resolveDefaultLocalDataDir({
        env,
        platform,
        ...(io.homeDir ? { homeDir: io.homeDir } : {}),
      });

  let workspace: OpenWorkspaceInfo;
  try {
    workspace = await resolveOpenWorkspace(parsed.targetDir, { cwd: io.cwd, env, dataDir });
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : 2;
  }

  const nonInteractivePreview = parsed.printUrl || parsed.dryRun;

  let gatewayUrl: string | null = null;
  let gatewayReachable = false;
  let desktopAlive = false;
  let desktopPid: number | null = null;

  try {
    const envGatewayUrl = !hasExplicitDataDir
      ? nonEmptyString(env.LEAF_GATEWAY_URL) ?? nonEmptyString(env.LEAF_GATEWAY_BASE_URL)
      : undefined;

    if (parsed.gatewayUrl || envGatewayUrl) {
      const label = parsed.gatewayUrl ? '--gateway-url' : 'LEAF_GATEWAY_URL';
      gatewayUrl = validateGatewayBaseUrl(parsed.gatewayUrl ?? envGatewayUrl!, label);
      if (nonInteractivePreview) {
        gatewayReachable = false;
      } else {
        const probe = await probeGatewayFn(gatewayUrl, parsed.timeoutMs);
        gatewayReachable = probe.ok;
        if (!gatewayReachable) {
          throw new OpenRuntimeError(
            `Leaf Gateway at ${redactSecrets(gatewayUrl)} is not reachable${probe.detail ? ` (${probe.detail})` : ''}. Start Leaf with \`leaf up\` or check ${label}.`,
          );
        }
      }
    } else {
      const runtime = await inspectRuntimeFn({
        dataDir,
        hasExplicitDataDir,
        env,
        timeoutMs: parsed.timeoutMs,
        platform,
      });
      desktopAlive = runtime.desktopAlive;
      desktopPid = runtime.desktopPid;
      gatewayUrl = runtime.gatewayUrl ? normalizeGatewayConnectUrl(runtime.gatewayUrl).replace(/\/+$/, '') : null;

      if (gatewayUrl) {
        const probe = await probeGatewayFn(gatewayUrl, parsed.timeoutMs);
        gatewayReachable = probe.ok;
      }
      const runtimeReachable =
        gatewayReachable ||
        desktopAlive ||
        Boolean(gatewayUrl && (runtime.pidAlive || runtime.kernelReachable));

      if (!runtimeReachable) {
        throw new OpenRuntimeError(
          `No running Leaf Gateway or Desktop app found for data dir "${dataDir}". Start Leaf with \`leaf up\` (or launch Leaf Desktop), or pass --gateway-url <http(s)://...>.`,
        );
      }
    }
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : err instanceof OpenRuntimeError ? err.exitCode : 1;
  }

  const consoleUrl = gatewayUrl ? buildConsoleOpenUrl(gatewayUrl, workspace.workspaceDir) : null;
  const deepLink = buildDesktopOpenDeepLink(workspace.workspaceDir);

  if (!consoleUrl && !(desktopAlive && deepLink)) {
    stderr(`leaf open: Unable to construct workbench URL for "${workspace.workspaceDir}".\n`);
    return 1;
  }

  const buildReport = (
    action: LeafOpenReport['action'],
    launcher: LeafOpenReport['launcher'],
  ): LeafOpenReport => ({
    schemaVersion: 1,
    ok: true,
    action,
    workspaceDir: workspace.workspaceDir,
    cwd: workspace.cwd,
    ...(workspace.relativeCwd ? { relativeCwd: workspace.relativeCwd } : {}),
    isGitRepo: workspace.isGitRepo,
    ...(workspace.gitBranch ? { gitBranch: workspace.gitBranch } : {}),
    dataDir,
    gatewayUrl,
    gatewayReachable,
    desktopAlive,
    url: consoleUrl,
    deepLink,
    launcher,
  });

  if (parsed.printUrl) {
    const report = buildReport('printed', { kind: 'none', reason: 'suppressed by --print-url' });
    stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
    return 0;
  }

  // The CLI is the trusted local binding path. Browser URLs and desktop deep links remain
  // navigation-only, while this request persists the selected workspace before launch.
  if (gatewayUrl && gatewayReachable && !parsed.dryRun) {
    try {
      await (io.bindWorkspace ?? bindWorkspaceViaGateway)(gatewayUrl, workspace.workspaceDir, dataDir, env);
    } catch (err: unknown) {
      stderr(`leaf open: Unable to bind workspace: ${redactSecrets(errorMessage(err))}\n`);
      return 1;
    }
  }

  // Build ordered launch candidates (Desktop focus via single-instance/deep-link first when active,
  // then OS browser launcher for the Console URL).
  const { launchCandidates, headlessReason } = buildLaunchCandidates({
    desktopAlive,
    desktopPid,
    deepLink,
    consoleUrl,
    platform,
    env,
    lookPathFn,
    resolveDesktopBinaryFn,
  });

  if (parsed.dryRun) {
    const primary = launchCandidates[0];
    const report = buildReport(
      'dry_run',
      primary
        ? { kind: primary.kind, command: primary.command, args: primary.args }
        : { kind: 'none', reason: headlessReason ?? 'no GUI launcher available' },
    );
    stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
    return 0;
  }

  let lastReason = headlessReason;
  for (const candidate of launchCandidates) {
    const outcome = await launchTargetFn(candidate);
    if (outcome.ok) {
      const report = buildReport('opened', {
        kind: candidate.kind,
        command: candidate.command,
        args: candidate.args,
      });
      stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
      return 0;
    }
    lastReason = outcome.reason ?? lastReason;
  }

  const report = buildReport('headless_fallback', {
    kind: 'none',
    reason: lastReason ?? 'no GUI launcher available',
  });
  stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
  return 0;
}
