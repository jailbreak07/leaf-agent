import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { CanonicalCliCatalogId } from '../../../../node/src/index.ts';
import { resolveWorktreeFallbackOarEntry } from '../../../../platform/src/index.ts';
import type { OarModelEntryLike } from './env-and-normalize.ts';

const OAR_SPECIFIER = '@botiverse/oar';

export const CANONICAL_TO_OAR_RUNTIME_ID: Readonly<Record<CanonicalCliCatalogId, string>> = {
  'cli-claude-code': 'claude',
  'cli-codex': 'codex',
  'cli-antigravity': 'antigravity',
  'cli-opencode': 'opencode',
  'cli-devin': 'devin',
  'cli-kimi': 'kimi',
  'cli-pi': 'pi',
};

export interface OarListModelsResultLike {
  readonly kind?: unknown;
  readonly models?: readonly OarModelEntryLike[];
  readonly detail?: unknown;
  readonly reason?: unknown;
}

export interface OarInstallationLike {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly reason?: unknown;
  readonly via?: unknown;
  readonly command?: unknown;
  readonly version?: unknown;
  readonly installedVersion?: unknown;
  readonly requiredVersion?: unknown;
}

export interface OarRuntimeLike {
  readonly id?: string;
  readonly installation?: (opts?: {
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }) => Promise<OarInstallationLike>;
  readonly accountUsage?: (
    installation: Record<string, unknown>,
    opts: { env: Record<string, string | null>; timeoutMs: number; limitResetDetails: false },
  ) => Promise<{ kind: string; plan?: unknown; reason?: string }>;
  readonly listModels?: (
    installation: Record<string, unknown>,
    opts?: {
      readonly env?: Readonly<Record<string, string | null>>;
      readonly cwd?: string;
      readonly timeoutMs?: number;
    },
  ) => Promise<OarListModelsResultLike>;
}

export interface OarModuleLike {
  readonly defaultRuntimes?: {
    get(id: string): OarRuntimeLike | undefined;
  };
}

let cachedOarModulePromise: Promise<OarModuleLike | null> | null = null;

export async function loadOarModule(): Promise<OarModuleLike | null> {
  if (cachedOarModulePromise) return cachedOarModulePromise;
  cachedOarModulePromise = (async () => {
    try {
      const mod = (await import(OAR_SPECIFIER)) as OarModuleLike;
      if (mod?.defaultRuntimes) return mod;
    } catch {
      // fall through to worktree lookup
    }
    try {
      const fallbackPath = resolveWorktreeFallbackOarEntry(import.meta.url);
      if (fallbackPath) {
        const mod = (await import(pathToFileURL(fallbackPath).href)) as OarModuleLike;
        if (mod?.defaultRuntimes) return mod;
      }
    } catch {
      // OAR not installed in this environment
    }
    return null;
  })();
  return cachedOarModulePromise;
}

// On Linux without a keyring, OAR also tries to look up an email in agy's
// OAuth token file. Let only the official CLI access credentials. OAR needs
// its dependencies, the musl loader check and the non-secret ACP method id.
export const linuxAgyUsage = async (
  installation: Record<string, unknown>,
  { env, timeoutMs, signal }: { env: Readonly<Record<string, string | null>>; timeoutMs: number; limitResetDetails?: boolean; signal?: AbortSignal },
): Promise<{ kind: string; plan?: unknown; reason?: string; rateLimited?: unknown; windows?: unknown; credits?: unknown }> => {
  const home = env.HOME;
  const entry = resolveWorktreeFallbackOarEntry(import.meta.url);
  if (!home || !entry || signal?.aborted) return { kind: 'unsupported' };
  const realEntry = fs.realpathSync(entry);
  const modules = path.resolve(realEntry, '../../../..');
  const state = path.join(home, '.gemini', 'antigravity-cli');
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    realHome = home;
  }
  const realState = path.join(realHome, '.gemini', 'antigravity-cli');
  const acpAuthPath = path.join(state, 'cache', 'acp-auth-state.json');
  const realAcpAuthPath = path.join(realState, 'cache', 'acp-auth-state.json');
  const acpAllowArgs = [
    '--allow-fs-read=' + acpAuthPath,
    ...(realAcpAuthPath !== acpAuthPath ? ['--allow-fs-read=' + realAcpAuthPath] : []),
  ];
  let effectiveInstallation = installation;
  if (typeof installation.command === 'string' && installation.command.trim()) {
    try {
      const realCmd = fs.realpathSync(installation.command);
      if (realCmd !== installation.command) {
        effectiveInstallation = { ...installation, command: realCmd };
      }
    } catch {
      // Keep original command path if realpath is unavailable.
    }
  }
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--permission', '--allow-child-process', '--allow-fs-read=/lib',
    '--allow-fs-read=' + modules, ...acpAllowArgs,
    '--input-type=module', '-e', `
      const [entry, token, realToken, installation, deadline] = process.argv.slice(1);
      if (process.permission.has('fs.read', token) || process.permission.has('fs.read', realToken)) process.exit(1);
      const { defaultRuntimes } = await import(entry);
      const timeoutMs = Number(deadline) - Date.now();
      if (timeoutMs < 100) process.exit(1);
      const { kind, reason, plan, rateLimited, windows, credits } =
        await defaultRuntimes.get('antigravity').accountUsage(JSON.parse(installation), { timeoutMs });
      console.log(JSON.stringify({ kind, reason, plan, rateLimited, windows, credits }));
    `, pathToFileURL(realEntry).href, path.join(state, 'antigravity-oauth-token'), path.join(realState, 'antigravity-oauth-token'), JSON.stringify(effectiveInstallation), String(Date.now() + timeoutMs - 150),
  ], {
    env: Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== null)),
    timeout: timeoutMs, maxBuffer: 256 * 1024, signal,
  });
  return JSON.parse(stdout);
};
