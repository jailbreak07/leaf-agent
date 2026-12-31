// Passive L0 non-secret local CLI default model reader (<5ms, zero subprocesses, zero secret reading)
// + L2 curated fallback model catalog for the 5 primary OAR Coding CLIs.

import fs from 'node:fs';
import path from 'node:path';
import {
  CURATED_CLI_MODELS,
  redactSecrets,
  type CanonicalCliCatalogId,
} from '../../../platform/src/index.ts';
import {
  getEnvVar,
  joinPathForHost,
  resolveHomeDir,
  resolvePlatformUserDirs,
  stripUtf8Bom,
  type PlatformUserDirs,
} from './platform-paths.ts';
import type { CodingCliDiscovery, NodeScanOptions } from './types.ts';

export type SupportedCliShortId = CodingCliDiscovery['id'];

export type { CanonicalCliCatalogId };

export interface PassiveCliModelOption {
  id: string;
  label?: string;
  isDefault?: boolean;
  source: 'live' | 'local_config' | 'curated';
  effortLevels?: readonly string[];
  disabledReason?: string;
}

export interface PassiveCliModelCatalog {
  cliId: CanonicalCliCatalogId;
  shortId: SupportedCliShortId;
  configuredModel: string | null;
  configuredEffort: string | null;
  suggestedModels: PassiveCliModelOption[];
}

export interface CliProbeProfile {
  readonly cliId: CanonicalCliCatalogId;
  readonly shortId: SupportedCliShortId;
  readonly defaultTimeoutMs: number;
  readonly installationSubTimeoutMs: number;
  readonly slowUnpackHintAfterMs: number;
  readonly networkDiagnosticHintAfterMs: number;
  readonly isSlowStart: boolean;
}

export interface CliProbeTimeoutDiagnostics {
  readonly note: string;
  readonly diagnosticHints: readonly string[];
}

export const CLI_PROBE_DEFAULT_TIMEOUT_MS = 10_000;
export const CLI_PROBE_SLOW_CLI_TIMEOUT_MS = 90_000;
export const CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS = 10_000;
export const CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS = 60_000;
export const CLI_PROBE_UNPACK_HINT_MS = 15_000;
export const CLI_PROBE_NETWORK_HINT_MS = 30_000;

const MAX_CONFIG_FILE_BYTES = 128 * 1024;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/;
const SAFE_EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SECRET_PREFIX_RE = /^(?:sk-|sk_|pk_|aiza|ghp_|gho_|ghu_|github_pat_|xox[bpas]-|akia|ya29\.|glpat-|npm_)/i;

const SHORT_TO_CANONICAL: Readonly<Record<SupportedCliShortId, CanonicalCliCatalogId>> = {
  claude: 'cli-claude-code',
  codex: 'cli-codex',
  agy: 'cli-antigravity',
  opencode: 'cli-opencode',
  devin: 'cli-devin',
  kimi: 'cli-kimi',
  pi: 'cli-pi',
};

const CANONICAL_TO_SHORT: Readonly<Record<CanonicalCliCatalogId, SupportedCliShortId>> = {
  'cli-claude-code': 'claude',
  'cli-codex': 'codex',
  'cli-antigravity': 'agy',
  'cli-opencode': 'opencode',
  'cli-devin': 'devin',
  'cli-kimi': 'kimi',
  'cli-pi': 'pi',
};

const CLI_ID_ALIASES: Readonly<Record<string, CanonicalCliCatalogId>> = {
  claude: 'cli-claude-code',
  'claude-cli': 'cli-claude-code',
  'claude-code': 'cli-claude-code',
  'cli-claude': 'cli-claude-code',
  'cli-claude-code': 'cli-claude-code',
  codex: 'cli-codex',
  'codex-cli': 'cli-codex',
  'cli-codex': 'cli-codex',
  agy: 'cli-antigravity',
  'agy-cli': 'cli-antigravity',
  antigravity: 'cli-antigravity',
  'cli-agy': 'cli-antigravity',
  'cli-antigravity': 'cli-antigravity',
  opencode: 'cli-opencode',
  'opencode-acp': 'cli-opencode',
  'cli-opencode': 'cli-opencode',
  devin: 'cli-devin',
  'devin-cli': 'cli-devin',
  'devin-acp': 'cli-devin',
  'cli-devin': 'cli-devin',
  kimi: 'cli-kimi',
  'kimi-cli': 'cli-kimi',
  'kimi-acp': 'cli-kimi',
  'kimi-code': 'cli-kimi',
  'oar-kimi': 'cli-kimi',
  'cli-kimi': 'cli-kimi',
  pi: 'cli-pi',
  'pi-cli': 'cli-pi',
  'pi-rpc': 'cli-pi',
  'oar-pi': 'cli-pi',
  'cli-pi': 'cli-pi',
};

export function normalizeCliCatalogId(raw: string | null | undefined): CanonicalCliCatalogId | null {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(CLI_ID_ALIASES, key) ? CLI_ID_ALIASES[key]! : null;
}

export function cliCatalogIdToShortId(cliId: CanonicalCliCatalogId): SupportedCliShortId {
  return CANONICAL_TO_SHORT[cliId];
}

export function shortIdToCliCatalogId(shortId: SupportedCliShortId): CanonicalCliCatalogId {
  return SHORT_TO_CANONICAL[shortId];
}

/**
 * Validates and sanitizes a model selector string.
 * Rejects control chars, whitespace, secret-looking tokens, or anything redactSecrets alters.
 */
export function sanitizeCliModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return null;
  if (!SAFE_MODEL_ID_RE.test(trimmed)) return null;
  if (SECRET_PREFIX_RE.test(trimmed)) return null;
  if (redactSecrets(trimmed) !== trimmed) return null;
  return trimmed;
}

function sanitizeEffort(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !SAFE_EFFORT_RE.test(trimmed)) return null;
  return trimmed;
}

function readSmallTextFilePassive(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CONFIG_FILE_BYTES) {
      return null;
    }
    return stripUtf8Bom(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseTomlQuotedOrBareScalar(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)$/.exec(trimmed);
    if (!match) return null;
    return match[1]!.replace(/\\(["\\])/g, '$1');
  }
  if (trimmed.startsWith("'")) {
    const match = /^'([^']*)'(?:\s*(?:#.*)?)$/.exec(trimmed);
    if (!match) return null;
    return match[1]!;
  }
  const withoutComment = trimmed.replace(/\s+#.*$/, '').trim();
  return withoutComment || null;
}

/**
 * Strictly parses ONLY top-level `model` and `model_reasoning_effort` from a Codex `config.toml`.
 * Stops at the first `[table]` header and ignores every other key (never reads secrets/env/MCP).
 */
export function parseCodexPassiveModelToml(content: string): {
  model: string | null;
  effort: string | null;
} {
  let model: string | null = null;
  let effort: string | null = null;
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) break;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1);
    if (key === 'model') {
      const parsed = parseTomlQuotedOrBareScalar(val);
      model = sanitizeCliModelId(parsed);
    } else if (key === 'model_reasoning_effort') {
      const parsed = parseTomlQuotedOrBareScalar(val);
      effort = sanitizeEffort(parsed);
    }
  }
  return { model, effort };
}

function readJsonTopLevelModelPassive(
  filePath: string,
  opts?: { readonly combineDefaultProvider?: boolean },
): string | null {
  const text = readSmallTextFilePassive(filePath);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const rawModel = sanitizeCliModelId(rec.model ?? rec.defaultModel);
    if (!rawModel) return null;
    if (opts?.combineDefaultProvider && !rawModel.includes('/')) {
      const provider = sanitizeCliModelId(rec.defaultProvider);
      if (provider && !provider.includes('/')) {
        return sanitizeCliModelId(`${provider}/${rawModel}`) ?? rawModel;
      }
    }
    return rawModel;
  } catch {
    return null;
  }
}

function getConfigCandidatesForCli(
  shortId: SupportedCliShortId,
  homeDir: string,
  dirs: PlatformUserDirs,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (shortId === 'codex') {
    const codexHome = getEnvVar(env, 'CODEX_HOME', platform)?.trim();
    if (codexHome) return [joinPathForHost(codexHome, 'config.toml')];
    return [
      joinPathForHost(homeDir, '.codex', 'config.toml'),
      ...(platform === 'win32' ? [joinPathForHost(dirs.appData, 'codex', 'config.toml')] : []),
    ];
  }
  if (shortId === 'claude') {
    const claudeConfigDir = getEnvVar(env, 'CLAUDE_CONFIG_DIR', platform)?.trim();
    if (claudeConfigDir) return [joinPathForHost(claudeConfigDir, 'settings.json')];
    return [
      joinPathForHost(homeDir, '.claude', 'settings.json'),
      ...(platform === 'win32' ? [joinPathForHost(dirs.appData, 'Claude', 'settings.json')] : []),
    ];
  }
  if (shortId === 'opencode') {
    const openCodeConfigDir = getEnvVar(env, 'OPENCODE_CONFIG_DIR', platform)?.trim();
    return [
      ...(openCodeConfigDir ? [joinPathForHost(openCodeConfigDir, 'opencode.json')] : []),
      joinPathForHost(dirs.xdgConfig, 'opencode', 'opencode.json'),
      joinPathForHost(homeDir, '.config', 'opencode', 'opencode.json'),
      joinPathForHost(homeDir, '.opencode', 'opencode.json'),
      ...(platform === 'darwin'
        ? [joinPathForHost(homeDir, 'Library', 'Application Support', 'opencode', 'opencode.json')]
        : []),
      ...(platform === 'win32'
        ? [joinPathForHost(dirs.appData, 'opencode', 'opencode.json')]
        : []),
    ];
  }
  if (shortId === 'kimi') {
    const kimiHome = getEnvVar(env, 'KIMI_CODE_HOME', platform)?.trim();
    return [
      ...(kimiHome ? [joinPathForHost(kimiHome, 'config.toml')] : []),
      joinPathForHost(homeDir, '.kimi-code', 'config.toml'),
    ];
  }
  if (shortId === 'agy') {
    const agyHome = getEnvVar(env, 'AGY_HOME', platform)?.trim();
    const geminiHome = getEnvVar(env, 'GEMINI_HOME', platform)?.trim();
    const geminiCliHome = getEnvVar(env, 'GEMINI_CLI_HOME', platform)?.trim();
    const customCandidates: string[] = [];
    if (agyHome) {
      customCandidates.push(joinPathForHost(agyHome, 'config.json'));
    }
    const gHome = geminiHome || geminiCliHome;
    if (gHome) {
      customCandidates.push(
        joinPathForHost(gHome, 'antigravity-cli', 'config.json'),
        joinPathForHost(gHome, 'antigravity', 'config.json'),
      );
    }
    if (customCandidates.length) return customCandidates;
    return [
      joinPathForHost(homeDir, '.antigravity', 'config.json'),
      joinPathForHost(dirs.xdgConfig, 'antigravity', 'config.json'),
      joinPathForHost(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
      joinPathForHost(homeDir, '.gemini', 'antigravity', 'config.json'),
      ...(platform === 'darwin'
        ? [joinPathForHost(homeDir, 'Library', 'Application Support', 'antigravity', 'config.json')]
        : []),
      ...(platform === 'win32'
        ? [
            joinPathForHost(dirs.appData, 'Antigravity', 'config.json'),
            joinPathForHost(dirs.localAppData, 'agy', 'config.json'),
          ]
        : []),
    ];
  }
  if (shortId === 'devin') {
    return [
      joinPathForHost(dirs.xdgConfig, 'devin', 'config.json'),
      joinPathForHost(homeDir, '.config', 'devin', 'config.json'),
      joinPathForHost(homeDir, '.devin', 'config.json'),
      ...(platform === 'darwin'
        ? [joinPathForHost(homeDir, 'Library', 'Application Support', 'devin', 'config.json')]
        : []),
      ...(platform === 'win32'
        ? [
            joinPathForHost(dirs.appData, 'devin', 'config.json'),
            joinPathForHost(dirs.localAppData, 'devin', 'config.json'),
          ]
        : []),
    ];
  }
  if (shortId === 'pi') {
    const piAgentDir =
      getEnvVar(env, 'OAR_PI_AGENT_DIR', platform)?.trim() ||
      getEnvVar(env, 'PI_CODING_AGENT_DIR', platform)?.trim();
    return [
      ...(piAgentDir ? [joinPathForHost(piAgentDir, 'settings.json')] : []),
      joinPathForHost(homeDir, '.pi', 'agent', 'settings.json'),
    ];
  }
  return [];
}

// Inventory may defer model lookup for a pristine profile. Only check the
// directories used for non-secret CLI settings, never individual auth files.
export function hasCliProfileDirectory(
  id: SupportedCliShortId, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
): boolean {
  const dirs = resolvePlatformUserDirs(home, env, platform);
  const paths = getConfigCandidatesForCli(id, home, dirs, platform, env).map(file => path.dirname(file));
  if (id === 'opencode') paths.push(joinPathForHost(dirs.xdgData, 'opencode'));
  if (id === 'agy') paths.push(joinPathForHost(home, '.gemini'));
  if (id === 'kimi') paths.push(joinPathForHost(home, '.kimi'));
  return !paths.length || paths.some(dir => {
    try { return !!fs.statSync(dir, { throwIfNoEntry: false }); }
    catch { return true; } // Inaccessible profiles still need the official CLI check.
  });
}

function parseKimiPassiveModelToml(content: string): string | null {
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) break;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (key === 'default_model' || key === 'model') {
      const parsed = parseTomlQuotedOrBareScalar(line.slice(eqIdx + 1));
      const clean = sanitizeCliModelId(parsed);
      if (clean) return clean;
    }
  }
  return null;
}

/**
 * L0 passive read (<5ms, zero subprocesses, zero secret reading).
 */
export function readPassiveCliDefaultModel(
  cliIdOrShort: string,
  opts: Pick<NodeScanOptions, 'homeDir' | 'env' | 'platform'> = {},
): { model: string | null; effort: string | null } {
  const canonical = normalizeCliCatalogId(cliIdOrShort);
  if (!canonical) return { model: null, effort: null };
  const shortId = CANONICAL_TO_SHORT[canonical];
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = resolveHomeDir({ homeDir: opts.homeDir, env, platform });
  const dirs = resolvePlatformUserDirs(homeDir, env, platform);
  const candidates = getConfigCandidatesForCli(shortId, homeDir, dirs, platform, env);

  if (shortId === 'codex') {
    for (const filePath of candidates) {
      const content = readSmallTextFilePassive(filePath);
      if (!content) continue;
      const parsed = parseCodexPassiveModelToml(content);
      if (parsed.model || parsed.effort) return parsed;
    }
    return { model: null, effort: null };
  }

  if (shortId === 'kimi') {
    for (const filePath of candidates) {
      const content = readSmallTextFilePassive(filePath);
      if (!content) continue;
      const model = parseKimiPassiveModelToml(content);
      if (model) return { model, effort: null };
    }
    return { model: null, effort: null };
  }

  if (
    shortId === 'claude' ||
    shortId === 'opencode' ||
    shortId === 'pi' ||
    shortId === 'agy' ||
    shortId === 'devin'
  ) {
    for (const filePath of candidates) {
      const model = readJsonTopLevelModelPassive(filePath, {
        combineDefaultProvider: shortId === 'pi',
      });
      if (model) return { model, effort: null };
    }
    return { model: null, effort: null };
  }

  return { model: null, effort: null };
}

export function getCuratedCliModels(cliIdOrShort: string): PassiveCliModelOption[] {
  const canonical = normalizeCliCatalogId(cliIdOrShort);
  if (!canonical) return [];
  return CURATED_CLI_MODELS[canonical].map((item) => ({ ...item }));
}

/**
 * Builds the immediate L0 + L2 model catalog for a CLI.
 * If L0 finds a locally configured default model, it is placed first with `isDefault: true`.
 */
export function getPassiveCliModelCatalog(
  cliIdOrShort: string,
  opts: Pick<NodeScanOptions, 'homeDir' | 'env' | 'platform'> = {},
): PassiveCliModelCatalog | null {
  const canonical = normalizeCliCatalogId(cliIdOrShort);
  if (!canonical) return null;
  const shortId = CANONICAL_TO_SHORT[canonical];
  const { model: configuredModel, effort: configuredEffort } = readPassiveCliDefaultModel(canonical, opts);
  const curated = getCuratedCliModels(canonical);

  const suggestedModels: PassiveCliModelOption[] = [];
  const seen = new Set<string>();

  if (configuredModel) {
    const matchedCurated = curated.find((item) => item.id.toLowerCase() === configuredModel.toLowerCase());
    suggestedModels.push({
      id: configuredModel,
      ...(matchedCurated?.label ? { label: matchedCurated.label } : {}),
      isDefault: true,
      source: 'local_config',
    });
    seen.add(configuredModel.toLowerCase());
  }

  for (const item of curated) {
    const key = item.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    suggestedModels.push(item);
  }

  return {
    cliId: canonical,
    shortId,
    configuredModel,
    configuredEffort,
    suggestedModels,
  };
}

/**
 * Returns per-CLI probe timeout & phased diagnostic profile.
 * `cli-antigravity` (`agy`) single-file runtime unpacks ~1 GB on first run (30–60s on Windows),
 * so it receives a 90s total ceiling and 60s installation sub-timeout.
 */
export function getCliProbeProfile(cliIdOrShort: string): CliProbeProfile | null {
  const canonical = normalizeCliCatalogId(cliIdOrShort);
  if (!canonical) return null;
  const shortId = CANONICAL_TO_SHORT[canonical];
  if (canonical === 'cli-antigravity') {
    return {
      cliId: canonical,
      shortId,
      defaultTimeoutMs: CLI_PROBE_SLOW_CLI_TIMEOUT_MS,
      installationSubTimeoutMs: CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS,
      slowUnpackHintAfterMs: CLI_PROBE_UNPACK_HINT_MS,
      networkDiagnosticHintAfterMs: CLI_PROBE_NETWORK_HINT_MS,
      isSlowStart: true,
    };
  }
  return {
    cliId: canonical,
    shortId,
    defaultTimeoutMs: CLI_PROBE_DEFAULT_TIMEOUT_MS,
    installationSubTimeoutMs: CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS,
    slowUnpackHintAfterMs: CLI_PROBE_UNPACK_HINT_MS,
    networkDiagnosticHintAfterMs: CLI_PROBE_NETWORK_HINT_MS,
    isSlowStart: false,
  };
}

/**
 * Returns clear, recoverable plain-Chinese diagnostics when a CLI probe times out.
 */
export function buildCliProbeTimeoutDiagnostics(
  cliIdOrShort: string,
  elapsedMs?: number,
  opts?: { hasFallbackModels?: boolean },
): CliProbeTimeoutDiagnostics {
  const canonical = normalizeCliCatalogId(cliIdOrShort);
  const secLabel =
    typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 1000
      ? `（已等待约 ${Math.round(elapsedMs / 1000)} 秒）`
      : '';
  if (canonical === 'cli-antigravity') {
    return {
      note: `Antigravity（agy）探测超时${secLabel}：首次运行正在解压约 1 GB 运行时组件（Windows 可达 30–60 秒），或因异常 IPv6 导致 Google 连接卡死。请稍候点击「重新检测」，或排查本机 IPv6 / 网络代理后重试。`,
      diagnosticHints: [
        '首次运行 agy 会自动解压约 1 GB 运行时组件，Windows 下可能耗时 30–60 秒；解压完成后再次点击「重新检测」通常会立即响应。',
        '若等待 30 秒以上仍无响应，请排查异常 IPv6 网络导致 Google 连接卡死（可临时关闭/修复 IPv6 或切换网络后重试）。',
        '也可直接点击「一键登录」或在终端运行 agy acp --login 确认登录状态后再重新检测。',
      ],
    };
  }
  const hasFallbackModels =
    opts?.hasFallbackModels ?? (canonical ? CURATED_CLI_MODELS[canonical].length > 0 : false);
  return {
    note: hasFallbackModels
      ? `实时模型探测超时${secLabel}，当前展示常用模型预设；可点击「重新检测」重试`
      : `实时模型探测超时${secLabel}，暂无可用模型预设；请确认登录后点击「重新检测」重试`,
    diagnosticHints: [
      '请确认该 CLI 在本地终端可正常响应且网络畅通，然后点击「重新检测」。',
      '若尚未登录，可直接点击「一键登录」完成认证后自动刷新模型列表。',
    ],
  };
}
