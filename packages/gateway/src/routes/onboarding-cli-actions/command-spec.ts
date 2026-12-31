import fs from 'node:fs';
import path from 'node:path';
import {
  cliCatalogIdToShortId,
  lookupBinaryOnPath,
  resolveCodingCliBinaryPath,
  resolvePlatformScanEnv,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import {
  readEnvVar,
  readPathEnv,
  resolveWindowsDirectLaunch,
} from '../../../../platform/src/index.ts';
import {
  cliLoginCommand,
  listCliDescriptors,
} from '@leaf/platform/provider-descriptors';
import {
  ensureDirectoriesBestEffort,
  prependDirToPath,
  sanitizeOnboardingActionEnv,
  withConfiguredNpmPrefixBinOnPath,
} from './env.ts';
import { resolveNpmGlobalInstallPrefixPlan } from './npm-prefix.ts';
import {
  CLI_INSTALL_ACTION_TIMEOUT_MS,
  CLI_LOGIN_ACTION_TIMEOUT_MS,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionKind,
  type CliReauthMode,
  type ClientLocality,
} from './types.ts';

const CLI_DISPLAY_NAMES: Readonly<Record<CanonicalCliCatalogId, string>> = {
  'cli-claude-code': 'Claude Code',
  'cli-codex': 'Codex CLI',
  'cli-antigravity': 'Antigravity CLI',
  'cli-opencode': 'OpenCode',
  'cli-devin': 'Devin CLI',
  'cli-kimi': 'Kimi Code',
  'cli-pi': 'Pi CLI',
};

const OFFICIAL_POSIX_INSTALL_URLS: Partial<Readonly<Record<CanonicalCliCatalogId, string>>> = {
  'cli-antigravity': 'https://antigravity.google/cli/install.sh',
  'cli-claude-code': 'https://claude.ai/install.sh',
  'cli-opencode': 'https://opencode.ai/install',
  'cli-kimi': 'https://code.kimi.com/kimi-code/install.sh',
};

const OFFICIAL_WIN_INSTALL_URLS: Partial<Readonly<Record<CanonicalCliCatalogId, string>>> = {
  'cli-antigravity': 'https://antigravity.google/cli/install.ps1',
  'cli-claude-code': 'https://claude.ai/install.ps1',
  'cli-kimi': 'https://code.kimi.com/kimi-code/install.ps1',
};

/**
 * Builds a fail-fast POSIX install script that never masks `curl` download failures
 * behind a `| bash` pipeline exiting 0 on empty stdin.
 */
export function buildPosixInstallScript(installUrl: string, useBashPipefail = true): string {
  const header = useBashPipefail ? 'set -euo pipefail' : 'set -eu';
  return [
    header,
    'tmp_script="$(mktemp "${TMPDIR:-/tmp}/leaf-cli-install.XXXXXX")"',
    'trap \'rm -f "$tmp_script"\' EXIT',
    `curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 '${installUrl}' -o "$tmp_script"`,
    'if [ ! -s "$tmp_script" ]; then',
    '  echo "安装脚本下载失败或内容为空，已中止安装。" >&2',
    '  exit 1',
    'fi',
    'if command -v bash >/dev/null 2>&1; then',
    '  bash "$tmp_script"',
    'else',
    '  sh "$tmp_script"',
    'fi',
  ].join('\n');
}

function buildWindowsInstallScript(installUrl: string): string {
  return `$ErrorActionPreference = 'Stop'; $s = irm -TimeoutSec 120 '${installUrl}'; if ([string]::IsNullOrWhiteSpace($s)) { Write-Error '安装脚本下载失败或内容为空'; exit 1 }; iex $s`;
}

function indexCliByCatalogId<V>(
  project: (descriptor: ReturnType<typeof listCliDescriptors<'scan'>>[number]) => V,
): Readonly<Record<CanonicalCliCatalogId, V>> {
  const out = {} as Record<CanonicalCliCatalogId, V>;
  for (const descriptor of listCliDescriptors('scan')) {
    out[descriptor.catalogId] = project(descriptor);
  }
  return Object.freeze(out);
}

const OFFICIAL_LOGIN_ARGS: Readonly<Record<CanonicalCliCatalogId, readonly string[]>> =
  indexCliByCatalogId((descriptor) => descriptor.loginArgs);

const OFFICIAL_LOGIN_DISPLAY: Readonly<Record<CanonicalCliCatalogId, string>> =
  indexCliByCatalogId((descriptor) => cliLoginCommand(descriptor));

export function shouldUseCodexDeviceAuth(opts: {
  readonly deviceAuth?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
} = {}): boolean {
  if (typeof opts.deviceAuth === 'boolean') return opts.deviceAuth;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const env = opts.env ?? process.env;
  const hasDisplay = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
  return !hasDisplay;
}

export function getCliOnboardingFallbackCommand(
  cliId: CanonicalCliCatalogId,
  action: CliOnboardingActionKind,
  platform: NodeJS.Platform = process.platform,
  opts: {
    readonly deviceAuth?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): string {
  if (action === 'login') {
    if (
      cliId === 'cli-codex' &&
      shouldUseCodexDeviceAuth({ deviceAuth: opts.deviceAuth, platform, env: opts.env })
    ) {
      return 'codex login --device-auth';
    }
    return OFFICIAL_LOGIN_DISPLAY[cliId];
  }
  const isWin = platform === 'win32';
  switch (cliId) {
    case 'cli-antigravity':
      return isWin
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    case 'cli-claude-code':
      return isWin
        ? 'irm https://claude.ai/install.ps1 | iex'
        : 'curl -fsSL https://claude.ai/install.sh | bash';
    case 'cli-codex':
      return 'npm install -g @openai/codex';
    case 'cli-opencode':
      return isWin
        ? 'npm install -g opencode-ai'
        : 'curl -fsSL https://opencode.ai/install | bash';
    case 'cli-devin':
      return 'npm install -g devin';
    case 'cli-kimi':
      return isWin
        ? 'irm https://code.kimi.com/kimi-code/install.ps1 | iex'
        : 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash';
    case 'cli-pi':
      return 'npm install -g @earendil-works/pi-coding-agent';
  }
}

function resolvePosixShellBinary(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (fs.existsSync('/bin/bash')) return '/bin/bash';
  return lookupBinaryOnPath('bash', env, platform) || '/bin/sh';
}

function resolveWindowsPowerShellBinary(env: NodeJS.ProcessEnv): string | null {
  return (
    lookupBinaryOnPath('powershell.exe', env, 'win32') ||
    lookupBinaryOnPath('pwsh.exe', env, 'win32') ||
    null
  );
}

export function resolveCliOnboardingActionSpec(
  cliId: CanonicalCliCatalogId,
  action: CliOnboardingActionKind,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly includeSystemDirs?: boolean;
    readonly deviceAuth?: boolean;
    readonly clientLocality?: ClientLocality;
    readonly envAdditions?: Readonly<Record<string, string>>;
    readonly envUnset?: readonly string[];
  } = {},
):
  | { readonly ok: true; readonly spec: CliOnboardingActionCommandSpec }
  | {
      readonly ok: false;
      readonly error: string;
      readonly fallbackCommand: string;
      readonly reauthMode?: CliReauthMode;
    } {
  const platform = opts.platform ?? process.platform;
  const rawEnv = opts.env ?? process.env;
  const baseScanEnv =
    opts.includeSystemDirs === false
      ? platform === 'win32'
        ? withConfiguredNpmPrefixBinOnPath(rawEnv, 'win32', { includeUserWindowsNpm: true })
        : resolvePlatformScanEnv(rawEnv, undefined, platform, { includeSystemDirs: false })
      : resolvePlatformScanEnv(rawEnv, undefined, platform);
  const scanEnv = withConfiguredNpmPrefixBinOnPath(baseScanEnv, platform);
  const displayName = CLI_DISPLAY_NAMES[cliId];
  const useCodexDeviceAuth =
    action === 'login' &&
    cliId === 'cli-codex' &&
    (typeof opts.deviceAuth === 'boolean'
      ? opts.deviceAuth
      : opts.clientLocality === 'remote' || shouldUseCodexDeviceAuth({ platform, env: rawEnv }));
  const fallbackCommand = getCliOnboardingFallbackCommand(cliId, action, platform, {
    deviceAuth: useCodexDeviceAuth,
    env: rawEnv,
  });

  if (action === 'install') {
    const isWin = platform === 'win32';
    const npmPkg =
      cliId === 'cli-codex'
        ? '@openai/codex'
        : cliId === 'cli-devin'
          ? 'devin'
          : cliId === 'cli-pi'
            ? '@earendil-works/pi-coding-agent'
            : cliId === 'cli-opencode' && isWin
              ? 'opencode-ai'
              : null;

    if (npmPkg) {
      const npmBin = lookupBinaryOnPath('npm', scanEnv, platform);
      if (!npmBin) {
        const brewBin = !isWin ? lookupBinaryOnPath('brew', scanEnv, platform) : null;
        const missingNpmFallback =
          platform === 'win32'
            ? 'winget install OpenJS.NodeJS.LTS'
            : brewBin
              ? 'brew install node'
              : platform === 'darwin'
                ? 'open https://nodejs.org/'
                : 'xdg-open https://nodejs.org/';
        return {
          ok: false,
          error:
            cliId === 'cli-codex'
              ? `未在本机检测到全局 npm（Leaf 内置 Node 运行时不含 npm），无法在应用内安装 ${displayName}。可先从 https://nodejs.org/ 安装官方 Node.js LTS（附带 npm）后点击「重试」（Leaf 会自动安装到当前用户目录，无需 sudo），或直接改用无需 npm 的「一键安装 Claude Code」/「Antigravity CLI」/「自定义 API」。`
              : `未在本机检测到全局 npm（Leaf 内置 Node 运行时不含 npm），无法在应用内安装 ${displayName}。请先从 https://nodejs.org/ 安装官方 Node.js LTS（附带 npm）后点击「重试」（自动安装到当前用户目录，无需 sudo），或改用无需 npm 的 Claude Code / 自定义 API。`,
          fallbackCommand: missingNpmFallback,
        };
      }
      const effectivePrefixEnv: NodeJS.ProcessEnv = opts.envAdditions
        ? { ...scanEnv, ...opts.envAdditions }
        : scanEnv;
      const prefixPlan = resolveNpmGlobalInstallPrefixPlan({
        npmBin,
        npmPkg,
        cliId,
        env: effectivePrefixEnv,
        platform,
        includeSystemDirs: opts.includeSystemDirs,
      });
      const posixHomeForEnsure = !isWin ? (readEnvVar(effectivePrefixEnv, 'HOME', platform)?.trim() || '') : '';
      if (
        prefixPlan.ensureDirs.length > 0 &&
        (platform === process.platform || (posixHomeForEnsure !== '' && fs.existsSync(posixHomeForEnsure)))
      ) {
        ensureDirectoriesBestEffort(prefixPlan.ensureDirs);
      }

      const currentScanPath = isWin
        ? readPathEnv(scanEnv, 'win32')
        : (readEnvVar(scanEnv, 'PATH', platform) ?? '');
      const npmEnvAdditions: Record<string, string> = {
        CODEX_NON_INTERACTIVE: '1',
        npm_config_yes: 'true',
        ...(opts.envAdditions ?? {}),
        ...(prefixPlan.npmConfigPrefix ? { npm_config_prefix: prefixPlan.npmConfigPrefix } : {}),
        ...(prefixPlan.npmConfigCache ? { npm_config_cache: prefixPlan.npmConfigCache } : {}),
        ...(prefixPlan.binDir
          ? { PATH: prependDirToPath(currentScanPath, prefixPlan.binDir, platform) }
          : {}),
      };

      const launch =
        platform === 'win32'
          ? resolveWindowsDirectLaunch(npmBin, ['install', '-g', npmPkg], {
              platform,
              env: scanEnv,
              allowPs1Fallback: true,
            })
          : { bin: npmBin, args: ['install', '-g', npmPkg] };
      return {
        ok: true,
        spec: {
          cliId,
          action,
          displayName,
          command: launch.bin,
          args: launch.args,
          fallbackCommand,
          envAdditions: npmEnvAdditions,
          ...('windowsVerbatimArguments' in launch && launch.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: launch.windowsVerbatimArguments }
            : {}),
          timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
        },
      };
    }

    if (isWin) {
      const psBin = resolveWindowsPowerShellBinary(scanEnv);
      if (!psBin) {
        return {
          ok: false,
          error: `未检测到 PowerShell，无法在应用内安装 ${displayName}，请手动打开终端执行安装命令。`,
          fallbackCommand,
        };
      }
      const winInstallUrl = OFFICIAL_WIN_INSTALL_URLS[cliId];
      const winCommand = winInstallUrl ? buildWindowsInstallScript(winInstallUrl) : fallbackCommand;
      return {
        ok: true,
        spec: {
          cliId,
          action,
          displayName,
          command: psBin,
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', winCommand],
          fallbackCommand,
          envAdditions: {
            AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          },
          timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
        },
      };
    }

    const shellBin = resolvePosixShellBinary(scanEnv, platform);
    const posixInstallUrl = OFFICIAL_POSIX_INSTALL_URLS[cliId];
    const isBash = path.basename(shellBin).toLowerCase() === 'bash';
    const posixCommand = posixInstallUrl
      ? buildPosixInstallScript(posixInstallUrl, isBash)
      : isBash
        ? `set -euo pipefail\n${fallbackCommand}`
        : `set -eu\n${fallbackCommand}`;
    return {
      ok: true,
      spec: {
        cliId,
        action,
        displayName,
        command: shellBin,
        args: ['-c', posixCommand],
        fallbackCommand,
        envAdditions: {
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        },
        timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
      },
    };
  }

  // action === 'login': strictly official CLI login subcommand
  const shortId = cliCatalogIdToShortId(cliId);
  const binaryPath = resolveCodingCliBinaryPath(shortId, scanEnv, platform);
  if (!binaryPath) {
    return {
      ok: false,
      error: `未在本机找到 ${displayName} 可执行文件，请先点击「一键安装」或在终端安装后再登录。`,
      fallbackCommand,
    };
  }

  // OpenCode `opencode auth login` launches an interactive full-screen TUI provider selector
  // that cannot operate in a non-TTY background subprocess and would otherwise hang until the
  // 180s timeout. Fail fast with explicit interactive terminal guidance.
  if (cliId === 'cli-opencode') {
    return {
      ok: false,
      error:
        'OpenCode 登录（opencode auth login）需要交互式终端选择模型服务商并输入凭据，暂不支持在后台无终端模式下直接运行。请复制下方命令在本机终端中完成登录，完成后返回点击「重新扫描」。',
      fallbackCommand,
      reauthMode: 'terminal_command',
    };
  }

  // Pi CLI refuses plain non-PTY pipes and requires an explicit `<provider>` argument
  // (`pi auth login <provider>` such as `openai-codex`, `anthropic`, `google-ai-ultra`,
  // `kimi-coding`, or interactive `pi` `/login` / provider API keys). Fail fast with
  // explicit terminal guidance.
  if (cliId === 'cli-pi') {
    return {
      ok: false,
      error:
        'Pi CLI 登录需要交互式终端（PTY）并指定模型服务商（非终端管道会被 Pi 拒绝），暂不支持在后台无终端模式下直接运行。请在本机终端运行 `pi auth login <provider>`（如 `openai-codex`、`anthropic`、`google-ai-ultra`、`kimi-coding` 等，或启动 `pi` 后执行 `/login` / 配置对应服务商 API Key），完成后返回点击「重新扫描」。',
      fallbackCommand,
      reauthMode: 'terminal_command',
    };
  }

  const loginArgs = useCodexDeviceAuth ? ['login', '--device-auth'] : [...OFFICIAL_LOGIN_ARGS[cliId]];
  if (cliId === 'cli-antigravity') {
    const loginEnv = sanitizeOnboardingActionEnv(scanEnv, { action, envUnset: opts.envUnset, envAdditions: opts.envAdditions });
    const geminiDir = readEnvVar(loginEnv, 'GEMINI_HOME', platform);
    if (geminiDir) loginArgs.push('--gemini-dir', geminiDir);
  }
  let launchBin = binaryPath;
  let launchArgs = loginArgs;
  let windowsVerbatimArguments: boolean | undefined;
  if (platform === 'win32') {
    try {
      const resolved = resolveWindowsDirectLaunch(binaryPath, loginArgs, {
        platform,
        env: scanEnv,
        allowPs1Fallback: true,
      });
      launchBin = resolved.bin;
      launchArgs = resolved.args;
      windowsVerbatimArguments = resolved.windowsVerbatimArguments;
    } catch {
      return {
        ok: false,
        error: `无法直接拉起 ${displayName} 登录命令，请复制下方命令在终端运行。`,
        fallbackCommand,
      };
    }
  }

  const mergedEnvAdditions: Record<string, string> = {
    ...(cliId === 'cli-antigravity' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    ...(opts.clientLocality === 'remote' ? { BROWSER: 'true' } : {}),
    ...(opts.envAdditions ?? {}),
  };
  // Enable piped stdin for CLIs that may prompt for an authorization code / callback URL
  // on stdin (especially in headless Linux or browser-mode onboarding).
  const acceptsStdinInput =
    cliId === 'cli-antigravity' || cliId === 'cli-claude-code' || cliId === 'cli-devin';

  return {
    ok: true,
    spec: {
      cliId,
      action,
      displayName,
      command: launchBin,
      args: launchArgs,
      fallbackCommand,
      ...(Object.keys(mergedEnvAdditions).length > 0 ? { envAdditions: mergedEnvAdditions } : {}),
      ...(opts.envUnset && opts.envUnset.length > 0 ? { envUnset: [...opts.envUnset] } : {}),
      ...(acceptsStdinInput ? { acceptsStdinInput: true } : {}),
      ...(windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments }
        : {}),
      timeoutMs: CLI_LOGIN_ACTION_TIMEOUT_MS,
    },
  };
}
