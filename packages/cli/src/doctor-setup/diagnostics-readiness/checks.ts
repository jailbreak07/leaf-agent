import {
  LOCAL_MODEL_LABELS_SLASH,
  MIN_NODE_VERSION,
  isCliProbeCrashNote,
  isCliVersionUnsupportedNote,
  type LeafDoctorCheck,
  type LeafDoctorCliInfo,
  type LeafDoctorReport,
} from '../shared.ts';
import type { FetchLike, LocalModelEndpointDiscovery } from '../../../../node/src/index.ts';
import { SUPPORTED_CLI_META } from '../../node-setup-sync.ts';
import { AUTH_RETRY_HINT } from '../diagnostics-tools.ts';
import { probeGatewayPerf } from '../gateway.ts';
import { localModelFix } from '../local-models.ts';

export interface LocalRuntimesEvaluation {
  readonly authenticatedClis: readonly LeafDoctorCliInfo[];
  readonly unauthenticatedClis: readonly LeafDoctorCliInfo[];
  readonly unknownClis: readonly LeafDoctorCliInfo[];
  readonly unconfirmedClis: readonly LeafDoctorCliInfo[];
  readonly unsupportedVersionClis: readonly LeafDoctorCliInfo[];
  readonly readyLocalModels: readonly LocalModelEndpointDiscovery[];
  readonly hasReadyCliOrLocalModel: boolean;
  readonly unconfirmed: string;
  readonly uniqueLocalFixHints: readonly string[];
  readonly check: LeafDoctorCheck;
}

export function evaluateLocalRuntimesCheck(
  clis: readonly LeafDoctorCliInfo[],
  localModels: readonly LocalModelEndpointDiscovery[],
): LocalRuntimesEvaluation {
  const foundClis = clis.filter((c) => c.found);
  const authenticatedClis = foundClis.filter((c) => c.authStatus === 'authenticated');
  const unauthenticatedClis = foundClis.filter((c) => c.authStatus === 'unauthenticated');
  const unknownClis = foundClis.filter((c) => c.authStatus === 'unknown');
  const unsupportedVersionClis = unknownClis.filter((c) => isCliVersionUnsupportedNote(c.detectionNote));
  const crashedClis = unknownClis.filter((c) => isCliProbeCrashNote(c.detectionNote));
  const unconfirmedClis = unknownClis.filter(
    (c) => !isCliProbeCrashNote(c.detectionNote) && !isCliVersionUnsupportedNote(c.detectionNote),
  );
  const unconfirmed = `CLI login unconfirmed (offline, timed out or probe unavailable): ${unconfirmedClis.map((c) => c.id).join(', ')}`;
  const ideOnlyClis = clis.filter((c) => !c.found && c.ideDetected);
  const reachableLocalModels = localModels.filter((m) => m.reachable);
  const readyLocalModels = reachableLocalModels.filter((m) => m.models.length > 0);
  const emptyLocalModels = reachableLocalModels.filter((m) => m.models.length === 0);
  const hasReadyCliOrLocalModel = authenticatedClis.length > 0 || readyLocalModels.length > 0;

  const cliSummaryParts: string[] = [];
  if (authenticatedClis.length > 0) {
    cliSummaryParts.push(`CLIs: ${authenticatedClis.map((c) => c.id).join(', ')}`);
  }
  if (unauthenticatedClis.length > 0) {
    cliSummaryParts.push(
      `Unauthenticated CLIs: ${unauthenticatedClis.map((c) => `${c.id} (not logged in)`).join(', ')}`,
    );
  }
  if (unsupportedVersionClis.length > 0) {
    cliSummaryParts.push(
      `Unsupported CLI version: ${unsupportedVersionClis.map((c) => `${c.id} (${c.detectionNote!.trim()})`).join('; ')}`,
    );
  }
  if (crashedClis.length > 0) {
    cliSummaryParts.push(
      `CLI probe crashed: ${crashedClis.map((c) => `${c.id} (${c.detectionNote!.trim()})`).join('; ')}`,
    );
  }
  if (unconfirmedClis.length > 0) cliSummaryParts.push(unconfirmed);
  if (ideOnlyClis.length > 0) {
    cliSummaryParts.push(
      `IDE detected without CLI: ${ideOnlyClis.map((c) => `${c.name} (${c.binaryName} CLI missing)`).join(', ')}`,
    );
  }
  for (const lm of readyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (${lm.models.length} models)`);
  }
  for (const lm of emptyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (0 models loaded)`);
  }

  const localFixHints: string[] = [];
  if (unauthenticatedClis.length > 0) {
    const loginCmds = unauthenticatedClis
      .map((c) => SUPPORTED_CLI_META.find((m) => m.id === c.id)?.loginHint ?? `${c.id} login`)
      .map((cmd) => `\`${cmd}\``)
      .join(' or ');
    localFixHints.push(`Log in to detected CLI (${loginCmds})`);
  }
  if (unsupportedVersionClis.length > 0) {
    localFixHints.push(
      `Upgrade unsupported CLI (${unsupportedVersionClis.map((c) => `\`${c.binaryName}\``).join(', ')}) to a supported version, then re-run \`leaf doctor\``,
    );
  }
  if (crashedClis.length > 0) {
    const hasNodePathCrash = crashedClis.some((c) => /Node\.js runtime error on PATH/i.test(c.detectionNote ?? ''));
    if (hasNodePathCrash) {
      localFixHints.push(
        `Ensure Node.js >= ${MIN_NODE_VERSION} precedes older Node versions on PATH (\`which -a node\` / \`node -v\`), then re-run \`leaf doctor\``,
      );
    } else {
      localFixHints.push(
        `Inspect crashed CLI binary (${crashedClis.map((c) => `\`${c.binaryName}\``).join(', ')}) and re-run \`leaf doctor\``,
      );
    }
  }
  if (unconfirmedClis.length > 0) localFixHints.push(AUTH_RETRY_HINT);
  localFixHints.push(...emptyLocalModels.map(localModelFix));
  if (!hasReadyCliOrLocalModel && ideOnlyClis.length > 0) {
    for (const ide of ideOnlyClis) {
      const meta = SUPPORTED_CLI_META.find((m) => m.id === ide.id);
      const loginHint = meta?.loginHint ?? `${ide.binaryName} login`;
      localFixHints.push(
        `${ide.name} IDE detected without standalone \`${ide.binaryName}\` CLI (IDE login is not shared); install \`${ide.binaryName}\` CLI and run \`${loginHint}\``,
      );
    }
  }

  const uniqueLocalFixHints = dedupeDoctorFixes(localFixHints);
  const check: LeafDoctorCheck = {
    id: 'local_runtimes',
    label: 'Local CLI & local model runtimes',
    status:
      unauthenticatedClis.length > 0 || unknownClis.length > 0 || emptyLocalModels.length > 0
        ? 'warn'
        : hasReadyCliOrLocalModel
          ? 'ok'
          : 'info',
    detail:
      cliSummaryParts.length > 0
        ? cliSummaryParts.join('; ')
        : `No supported coding CLI or local ${LOCAL_MODEL_LABELS_SLASH} server detected`,
    ...(uniqueLocalFixHints.length > 0 ? { fix: uniqueLocalFixHints.join('; ') } : {}),
  };

  return {
    authenticatedClis,
    unauthenticatedClis,
    unknownClis,
    unconfirmedClis,
    unsupportedVersionClis,
    readyLocalModels,
    hasReadyCliOrLocalModel,
    unconfirmed,
    uniqueLocalFixHints,
    check,
  };
}

export async function buildGatewayChecks(
  gateway: LeafDoctorReport['gateway'],
  gatewayTimeoutMs: number,
  fetchFn: FetchLike,
  env: NodeJS.ProcessEnv,
): Promise<{ gatewayWithPerf: LeafDoctorReport['gateway']; checks: LeafDoctorCheck[] }> {
  const gatewayPerf = gateway.running
    ? await probeGatewayPerf(gateway.url, gatewayTimeoutMs, fetchFn, env)
    : undefined;
  const gatewayWithPerf: LeafDoctorReport['gateway'] = gatewayPerf ? { ...gateway, perf: gatewayPerf } : gateway;
  const checks: LeafDoctorCheck[] = [
    {
      id: 'gateway',
      label: 'Local Gateway',
      status: gatewayWithPerf.running ? (gatewayWithPerf.degraded ? 'warn' : 'ok') : 'info',
      detail: gatewayWithPerf.detail,
      ...(!gatewayWithPerf.running
        ? { fix: 'Run `leaf up` to start the local Leaf Agent stack' }
        : gatewayWithPerf.degraded
          ? { fix: 'Inspect `leaf status` or runner logs; wait for cooldown auto-recovery or restart with `leaf stop && leaf up`' }
          : {}),
    },
  ];
  if (gatewayPerf && (gatewayPerf.global.count > 0 || gatewayPerf.ux)) {
    const parts: string[] = [];
    if (gatewayPerf.global.count > 0) {
      parts.push(`api(n=${gatewayPerf.global.count} p50=${gatewayPerf.global.p50}ms p95=${gatewayPerf.global.p95}ms p99=${gatewayPerf.global.p99}ms slow=${gatewayPerf.slowRequestCount})`);
    }
    if (gatewayPerf.ux?.artifactOpenMs && gatewayPerf.ux.artifactOpenMs.count > 0) {
      const a = gatewayPerf.ux.artifactOpenMs;
      parts.push(`artifact.open(n=${a.count} p50=${a.p50}ms p95=${a.p95}ms)`);
    }
    if (gatewayPerf.ux?.issueSwitchMs && gatewayPerf.ux.issueSwitchMs.count > 0) {
      const s = gatewayPerf.ux.issueSwitchMs;
      parts.push(`issue.switch(n=${s.count} p50=${s.p50}ms p95=${s.p95}ms)`);
    }
    if (gatewayPerf.ux?.bootstrapMs && gatewayPerf.ux.bootstrapMs.count > 0) {
      const b = gatewayPerf.ux.bootstrapMs;
      parts.push(`bootstrap(n=${b.count} p50=${b.p50}ms p95=${b.p95}ms)`);
    }
    if (parts.length > 0) {
      checks.push({
        id: 'gateway_perf',
        label: 'Local performance',
        status: 'info',
        detail: parts.join('; '),
      });
    }
  }
  return { gatewayWithPerf, checks };
}

export function dedupeDoctorFixes(rawFixes: readonly string[]): string[] {
  const seenLines = new Set<string>();
  const seenParts = new Set<string>();
  const out: string[] = [];
  for (const raw of rawFixes) {
    const trimmed = raw.trim();
    if (!trimmed || seenLines.has(trimmed)) continue;
    const parts = trimmed
      .split(/\s*;\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0 && parts.every((part) => seenParts.has(part))) {
      continue;
    }
    const remainingParts = parts.filter((part) => !seenParts.has(part));
    const useRebuilt =
      remainingParts.length > 0 &&
      remainingParts.length < parts.length &&
      !/^or\b/i.test(remainingParts[0]!);
    const finalLine = useRebuilt ? remainingParts.join('; ') : trimmed;
    if (!finalLine || seenLines.has(finalLine)) continue;
    seenLines.add(finalLine);
    for (const part of parts) seenParts.add(part);
    out.push(finalLine);
  }
  return out;
}

export function formatLeafDoctorHuman(report: LeafDoctorReport): string {
  const lines: string[] = [];
  lines.push(`Leaf Agent Doctor — ${report.ready ? 'READY' : 'NOT READY'}`);
  lines.push(`  Data dir: ${report.dataDir}`);
  lines.push('');
  for (const check of report.checks) {
    const tag =
      check.status === 'ok'
        ? '[OK]  '
        : check.status === 'warn'
          ? '[WARN]'
          : check.status === 'fail'
            ? '[FAIL]'
            : '[INFO]';
    lines.push(`  ${tag} ${check.label}: ${check.detail}`);
    if (check.id === 'local_runtimes') {
      for (const cli of report.runtimes.clis) {
        if (cli.detectionNote?.trim()) lines.push(`         ${cli.name}: ${cli.detectionNote.trim()}`);
      }
    }
  }
  const uniqueFixes = dedupeDoctorFixes(report.fixes);
  if (uniqueFixes.length > 0) {
    lines.push('');
    lines.push('Recommended actions:');
    uniqueFixes.forEach((fix, idx) => {
      lines.push(`  ${idx + 1}. ${fix}`);
    });
  } else if (!report.gateway.running) {
    lines.push('');
    lines.push('Next step: run `leaf up` to launch Leaf Agent.');
  }
  return `${lines.join('\n')}\n`;
}
