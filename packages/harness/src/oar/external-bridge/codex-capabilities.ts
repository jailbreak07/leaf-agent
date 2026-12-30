import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWindowsDirectLaunch } from '../../../../platform/src/index.ts';

const CODEX_MULTI_AGENT_V2_MIN_VERSION: readonly [number, number, number] = [0, 179, 0];
const CODEX_CAPABILITY_PROBE_TIMEOUT_MS = 3_000;
const CODEX_CAPABILITY_PROBE_MAX_BYTES = 64 * 1024;
const MAX_CODEX_CAPABILITY_CACHE_ENTRIES = 64;
const CODEX_FEATURE_ROW_RE = /^\s*([a-z][a-z0-9_]*)\s+\S.*\s+(?:true|false)\s*$/gim;
const CODEX_UNKNOWN_FEATURES_CMD_RE = /(?:unrecognized subcommand|unknown (?:sub)?command|unexpected argument)\s+['"`]?features['"`]?/i;
const CODEX_VERSION_RE = /\bcodex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)\b/i;
const CODEX_ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const codexMultiAgentV2Cache = new Map<string, boolean>();

export function clearCodexCapabilityProbeCacheForTests(): void {
  codexMultiAgentV2Cache.clear();
}

function parseSemverTriple(raw: string | undefined): readonly [number, number, number] | null {
  if (!raw) return null;
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseCodexVersionTriple(raw: string): readonly [number, number, number] | null {
  const match = CODEX_VERSION_RE.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverTriple(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function parseCodexFeatureNames(stdout: string): Set<string> {
  const names = new Set<string>();
  CODEX_FEATURE_ROW_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODEX_FEATURE_ROW_RE.exec(stdout)) !== null) {
    if (match[1]) names.add(match[1].toLowerCase());
  }
  return names;
}

function buildCodexProbeEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env };
  const codexHomeKey = Object.keys(out).find((k) => k.toUpperCase() === 'CODEX_HOME');
  if (codexHomeKey) {
    const val = out[codexHomeKey]?.trim();
    if (!val || !fs.existsSync(val)) {
      delete out[codexHomeKey];
    }
  }
  return out;
}

function runCodexProbeCommand(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ exitCode: number | null; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    let launchBin = bin;
    let launchArgs = [...args];
    let windowsVerbatimArguments = false;
    if (platform === 'win32') {
      try {
        const direct = resolveWindowsDirectLaunch(bin, args, { platform, env, allowPs1Fallback: true });
        launchBin = direct.bin;
        launchArgs = [...direct.args];
        windowsVerbatimArguments = Boolean(direct.windowsVerbatimArguments);
      } catch {
        resolve(null);
        return;
      }
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launchBin, launchArgs, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res: { exitCode: number | null; stdout: string; stderr: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, CODEX_CAPABILITY_PROBE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < CODEX_CAPABILITY_PROBE_MAX_BYTES) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < CODEX_CAPABILITY_PROBE_MAX_BYTES) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish({ exitCode: code, stdout, stderr }));
  });
}

/**
 * Probes whether the installed Codex CLI supports the `multi_agent_v2` feature flag,
 * caching the result per binary fingerprint so repeated turns incur zero subprocess overhead.
 */
export async function probeCodexMultiAgentV2Support(opts: {
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly version?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  const bin = opts.bin?.trim() || undefined;
  const baseArgs = opts.baseArgs ?? [];
  const version = opts.version?.trim() || undefined;

  let fingerprint = '';
  if (bin) {
    try {
      const st = fs.statSync(bin);
      fingerprint = `${st.mtimeMs}:${st.size}`;
    } catch {
      fingerprint = 'missing';
    }
  }
  if (baseArgs.length > 0 && baseArgs[0]) {
    try {
      const stArg = fs.statSync(baseArgs[0]);
      fingerprint += `|${stArg.mtimeMs}:${stArg.size}`;
    } catch {
      // baseArgs[0] is not a local file path
    }
  }
  const cacheKey = `${platform}|${bin ?? ''}|${baseArgs.join('\0')}|${fingerprint}|${version ?? ''}`;
  const cached = codexMultiAgentV2Cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const store = (supported: boolean): boolean => {
    if (codexMultiAgentV2Cache.size >= MAX_CODEX_CAPABILITY_CACHE_ENTRIES) {
      const oldest = codexMultiAgentV2Cache.keys().next().value;
      if (oldest !== undefined) codexMultiAgentV2Cache.delete(oldest);
    }
    codexMultiAgentV2Cache.set(cacheKey, supported);
    return supported;
  };

  const isBareNode = Boolean(
    bin &&
      baseArgs.length === 0 &&
      (bin === process.execPath || /^node(?:\.exe)?$/i.test(path.basename(bin))),
  );

  if (bin && !isBareNode && !fingerprint.startsWith('missing')) {
    const probeEnv = buildCodexProbeEnv(opts.env);
    const featuresRes = await runCodexProbeCommand(bin, [...baseArgs, 'features', 'list'], probeEnv, platform);
    if (featuresRes) {
      const cleanOut = featuresRes.stdout.replace(CODEX_ANSI_ESCAPE_RE, '');
      const cleanErr = featuresRes.stderr.replace(CODEX_ANSI_ESCAPE_RE, '');
      const features = parseCodexFeatureNames(cleanOut);
      if (featuresRes.exitCode === 0 && features.size > 0) {
        return store(features.has('multi_agent_v2'));
      }
      if (featuresRes.exitCode !== 0 && CODEX_UNKNOWN_FEATURES_CMD_RE.test(cleanErr)) {
        return store(false);
      }
    }

    const versionFromKnown = parseSemverTriple(version);
    if (versionFromKnown) {
      return store(compareSemverTriple(versionFromKnown, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
    }

    const versionRes = await runCodexProbeCommand(bin, [...baseArgs, '--version'], probeEnv, platform);
    if (versionRes) {
      const combined = `${versionRes.stdout}\n${versionRes.stderr}`.replace(CODEX_ANSI_ESCAPE_RE, '');
      const versionFromCli = parseCodexVersionTriple(combined);
      if (versionFromCli) {
        return store(compareSemverTriple(versionFromCli, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
      }
    }
    return store(true);
  }

  const knownTriple = parseSemverTriple(version);
  if (knownTriple) {
    return store(compareSemverTriple(knownTriple, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
  }
  return store(true);
}
