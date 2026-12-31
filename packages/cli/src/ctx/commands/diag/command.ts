import fs from 'node:fs';
import path from 'node:path';
import {
  checkSystemdUnitDrift,
  classifyGatewayHealthz,
  probeExecdDiagnostics,
  queryGatewayDiagnosticsHttp,
  queryKernelDiagnostics,
  writeAtomicPrivateFileSync,
  type ExecdDiagnosticsSnapshot,
  type SystemdDriftReport,
} from '../../../../../platform/src/index.ts';
import { errorMessage, stripUtf8Bom } from '../../../cli-output.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  parseCliArgs,
  requireOptionalStringFlag,
  writeOutput,
  type CtxEnv,
} from '../../env.ts';
import { HOST_OPS_HELP_HINT } from '../../oss-boundary.ts';
import { queryDiagPinnedMemoryBudget } from '../pinned-memory-budget.ts';
import { formatDiagHumanReport } from './formatters.ts';
import {
  probeGatewayHealthzFallback,
  querySystemDiagnosticsViaKernel,
  resolveDiagDataDir,
  resolveGatewayUrl,
  type DiagGatewaySnapshot,
} from './probes.ts';

const DIAG_HELP = `Usage: ctx status --diag [options] [--summary] [--json]
  Read-only runtime diagnostics across leaf-kernel, gateway, and execd.
  ${HOST_OPS_HELP_HINT}

Options:
  --gateway URL           Optional Gateway base URL to query /api/diagnostics
  --token TOKEN           Optional Bearer token for authenticated Gateway /api/diagnostics
  --execd SOCK            Optional execd Unix socket path (defaults to LEAF_EXECD_SOCK)
  --timeout MS            Per-probe timeout in milliseconds (default: 2000)
  --summary               Emit deterministic <=30-line zero-token Pull summary
  --baseline PATH         Optional prior diagnostics JSON snapshot for regression deltas
  --save-snapshot PATH    Write current diagnostics JSON atomically for future comparison
  --refresh               Bypass Kernel 15s selfAudit cache and recompute fresh
  --json                  Emit structured JSON output
`;

const DIAG_FLAGS = new Set([
  'help', 'json', 'summary', 'refresh', 'gateway', 'token', 'execd', 'timeout', 'baseline', 'save-snapshot',
]);

export async function cmdDiag(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['summary', 'refresh'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(DIAG_HELP);
    return 0;
  }
  assertAllowedFlags(parsed, DIAG_FLAGS, 'ctx status --diag', DIAG_HELP.trim());
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx status --diag".`);
  }

  const asJson = getBoolFlag(parsed, 'json');
  const asSummary = getBoolFlag(parsed, 'summary');
  const refresh = getBoolFlag(parsed, 'refresh');
  const rawBaseline = getStringFlag(parsed, 'baseline')?.trim();
  if (parsed.flags.has('baseline') && !rawBaseline) {
    process.stderr.write('ctx status --diag: --baseline requires a non-empty path value\n');
    return 1;
  }
  if (rawBaseline && !asSummary) {
    throw new Error(
      '--baseline requires --summary on "ctx status --diag" (regression deltas are only computed in --summary output).',
    );
  }
  const rawSaveSnapshot = getStringFlag(parsed, 'save-snapshot')?.trim();
  if (parsed.flags.has('save-snapshot') && !rawSaveSnapshot) {
    process.stderr.write('ctx status --diag: --save-snapshot requires a non-empty path value\n');
    return 1;
  }
  if (parsed.danglingFlags?.has('timeout') || parsed.flags.get('timeout') === true) {
    throw new Error('Missing value for --timeout on "ctx status --diag". Expected positive integer milliseconds.');
  }
  const rawTimeoutMs = getIntFlag(parsed, 'timeout');
  if (rawTimeoutMs !== undefined && rawTimeoutMs <= 0) {
    throw new Error(`Invalid --timeout value (${rawTimeoutMs}) on "ctx status --diag". Expected positive integer > 0.`);
  }
  const timeoutMs = rawTimeoutMs !== undefined ? Math.max(100, rawTimeoutMs) : 2000;
  const explicitGatewayFlag = requireOptionalStringFlag(parsed, ['gateway'], '--gateway')?.trim();
  const gatewayUrl = resolveGatewayUrl(explicitGatewayFlag, ctxEnv.rawEnv, {
    dataDir: resolveDiagDataDir(ctxEnv),
  });
  const token =
    requireOptionalStringFlag(parsed, ['token'], '--token') ??
    ctxEnv.rawEnv.LEAF_GATEWAY_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_CONSOLE_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_AUTH_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_AUTH_PASSPHRASE?.trim() ??
    ctxEnv.rawEnv.LEAF_EDITOR_TOKEN?.trim() ??
    undefined;
  const execdSock = requireOptionalStringFlag(parsed, ['execd'], '--execd');

  let baselineDiag: unknown;
  if (rawBaseline) {
    const baselinePath = path.resolve(ctxEnv.cwd, rawBaseline);
    try {
      baselineDiag = JSON.parse(stripUtf8Bom(fs.readFileSync(baselinePath, 'utf8')));
    } catch (err) {
      process.stderr.write(`ctx status --diag: failed to read --baseline ${baselinePath}: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  const [kernel, initialGateway, initialExecd] = await Promise.all([
    queryKernelDiagnostics(ctxEnv.socketPath, timeoutMs, {
      authToken: ctxEnv.hasCtxProxy ? null : (ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null),
    }),
    gatewayUrl
      ? queryGatewayDiagnosticsHttp(gatewayUrl, { token, timeoutMs })
      : Promise.resolve(null),
    probeExecdDiagnostics({
      ...(execdSock !== undefined ? { socketPath: execdSock } : {}),
      timeoutMs,
      env: ctxEnv.rawEnv,
    }),
  ]);

  let gateway: DiagGatewaySnapshot | null = initialGateway;
  let execd: ExecdDiagnosticsSnapshot = initialExecd;

  const needsGatewayFallback =
    gateway !== null &&
    !gateway.available &&
    (gateway.status === 401 || gateway.status === 403 || !token);
  const execdErr = execd.error ?? '';
  const isExecdAuthFailure = /auth|unauth|token/i.test(execdErr);
  const needsExecdFallback =
    !execd.available &&
    (isExecdAuthFailure ||
      (execd.configured && !ctxEnv.rawEnv.LEAF_EXECD_AUTH_TOKEN?.trim()) ||
      (!execd.configured && execdSock === undefined));

  let explicitGatewayOrigin: string | null = null;
  if (explicitGatewayFlag) {
    try {
      explicitGatewayOrigin = new URL(gatewayUrl).origin;
    } catch {
      explicitGatewayOrigin = null;
    }
  }

  const hasExplicitSystemdDirOverride = Boolean(
    ctxEnv.rawEnv.LEAF_SYSTEMD_RELEASE_DIR?.trim() || ctxEnv.rawEnv.LEAF_SYSTEMD_INSTALLED_DIR?.trim(),
  );

  let selfAudit: Record<string, unknown> | undefined;
  let hydratedSystemdDrift: SystemdDriftReport | undefined;
  if (kernel.available && ctxEnv.actorId) {
    // Never forward a caller-overridden --gateway origin to Kernel's privileged credential probe;
    // Kernel probes strictly its own canonical loopback gateway origin.
    const hydrated = await querySystemDiagnosticsViaKernel(
      ctxEnv.socketPath,
      ctxEnv.actorId,
      undefined,
      timeoutMs,
      {
        probeGateway: needsGatewayFallback,
        probeExecd: needsExecdFallback,
        probeSystemd: !hasExplicitSystemdDirOverride,
        ...(refresh ? { refresh: true } : {}),
        authToken: ctxEnv.hasCtxProxy ? null : (ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null),
      },
    );
    if (hydrated) {
      let hydratedGatewayMatchesExplicit = !explicitGatewayFlag;
      if (explicitGatewayFlag && explicitGatewayOrigin && hydrated.gateway?.url) {
        try {
          hydratedGatewayMatchesExplicit = new URL(hydrated.gateway.url).origin === explicitGatewayOrigin;
        } catch {
          hydratedGatewayMatchesExplicit = false;
        }
      }
      if (
        needsGatewayFallback &&
        hydratedGatewayMatchesExplicit &&
        hydrated.gateway &&
        !hydrated.gateway.skipped &&
        (hydrated.gateway.available || gateway?.status === 401 || gateway?.status === 403)
      ) {
        const priorAuthStatus =
          gateway?.status === 401 || gateway?.status === 403 ? gateway.status : undefined;
        const inferredAuthRequired = Boolean(
          hydrated.gateway.diagnosticsAuthRequired ||
            (hydrated.gateway.available &&
              !hydrated.gateway.data &&
              hydrated.gateway.fallback === 'healthz' &&
              priorAuthStatus !== undefined),
        );
        gateway = inferredAuthRequired
          ? {
              ...hydrated.gateway,
              diagnosticsAuthRequired: true,
              ...(hydrated.gateway.diagnosticsStatus !== undefined
                ? {}
                : priorAuthStatus !== undefined
                  ? { diagnosticsStatus: priorAuthStatus }
                  : {}),
            }
          : hydrated.gateway;
      }
      if (
        needsExecdFallback &&
        hydrated.execd &&
        !hydrated.execd.skipped &&
        (hydrated.execd.available || isExecdAuthFailure)
      ) {
        execd = hydrated.execd;
      }
      if (hydrated.selfAudit && typeof hydrated.selfAudit === 'object' && !Array.isArray(hydrated.selfAudit)) {
        selfAudit = hydrated.selfAudit;
      }
      if (
        !hasExplicitSystemdDirOverride &&
        hydrated.systemdDrift &&
        typeof hydrated.systemdDrift === 'object' &&
        !Array.isArray(hydrated.systemdDrift) &&
        typeof hydrated.systemdDrift.status === 'string'
      ) {
        hydratedSystemdDrift = hydrated.systemdDrift;
      }
    }
  }

  if (
    gateway &&
    !gateway.available &&
    (gateway.status === 401 || gateway.status === 403) &&
    gatewayUrl
  ) {
    gateway = await probeGatewayHealthzFallback(gatewayUrl, gateway, timeoutMs);
  }

  const gatewayHealth =
    gateway?.available && !gateway.data ? classifyGatewayHealthz(gateway.health) : null;
  if (gateway && gatewayHealth) {
    if (gatewayHealth.state === 'degraded') {
      gateway = { ...gateway, ok: false, degraded: true };
    } else if (gatewayHealth.state === 'unknown') {
      gateway = { ...gateway, ok: false, healthState: 'unknown' };
    } else {
      gateway = { ...gateway, ok: true };
    }
  }

  const systemdDrift = hydratedSystemdDrift ?? checkSystemdUnitDrift({ env: ctxEnv.rawEnv });
  const pinnedMemoryBudget = await queryDiagPinnedMemoryBudget(ctxEnv, {
    kernelAvailable: kernel.available,
  });

  const gatewayHealthy = Boolean(
    gateway?.available && (gateway.data || gatewayHealth?.state === 'ok'),
  );
  const report = {
    ok: Boolean((kernel.available || gatewayHealthy) && gatewayHealth?.state !== 'degraded'),
    ...(gatewayHealth?.state === 'degraded' ? { degraded: true } : {}),
    ts: Date.now(),
    kernel,
    gateway,
    execd,
    systemdDrift,
    ...(selfAudit ? { selfAudit } : {}),
    ...(pinnedMemoryBudget ? { pinnedMemoryBudget } : {}),
  };

  if (rawSaveSnapshot) {
    const snapshotPath = path.resolve(ctxEnv.cwd, rawSaveSnapshot);
    try {
      writeAtomicPrivateFileSync(snapshotPath, `${JSON.stringify(report, null, 2)}\n`, {
        mode: 0o600,
        ensureDir: true,
      });
    } catch (err) {
      process.stderr.write(`ctx status --diag: failed to write --save-snapshot ${snapshotPath}: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  const humanText = formatDiagHumanReport({
    report,
    asSummary,
    baselineDiag,
    gateway,
    gatewayHealth,
    kernel,
    selfAudit,
    pinnedMemoryBudget,
  });
  writeOutput(report, asJson, humanText);
  return report.ok ? 0 : 1;
}
