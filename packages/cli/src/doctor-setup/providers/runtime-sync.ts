import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KernelClient,
  RELEASE_CANARY_ACTOR_ID,
  isWithinLeafOwnRuntimeInstall,
  nonEmpty,
  readEnvVar,
  resolveSafeWorkspaceDir,
  resolveSettingsRuntimeMode,
  safeRealpath,
} from '../shared.ts';
import type { ActorRecord } from '../../../../kernel/src/index.ts';

export async function syncRunningRoots(
  options: {
    socketPath: string;
    timeoutMs: number;
    callerActorId?: string;
    authToken?: string | null;
    settings: Record<string, unknown>;
    rootRuntime: string;
    model: string | null;
    workspace: string | null;
  },
): Promise<boolean> {
  const { socketPath, timeoutMs, callerActorId, authToken, settings, rootRuntime, model, workspace } = options;
  const client = new KernelClient(socketPath, { authToken: authToken ?? null });
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const apply = async () => {
    await client.connect();
    if (expired) {
      await client.close();
      return false;
    }
    const { actors } = await client.request<{ actors: Array<ActorRecord & { holdReason?: string | null }> }>({
      // Include held roots so setup can wake a root quarantined while no
      // runtime was configured. Terminal actors are still excluded by the
      // Kernel's activeOnly=false semantics.
      op: 'actor.list', callerActorId, filter: { kind: 'root', activeOnly: false },
    });
    const roots = actors.filter(a => a.kind === 'root' && a.id !== RELEASE_CANARY_ACTOR_ID);
    if (!roots.length) return false;
    let complete = true;
    for (const root of roots) {
      if (expired) return false;
      const overridden = resolveSettingsRuntimeMode(root, settings) !== rootRuntime;
      const patch = {
        ...(!overridden ? { model } : {}),
        ...(workspace ? { workDir: workspace } : {}),
      };
      if (overridden) complete = false;
      if (overridden && !workspace) continue;
      const { actor } = await client.request<{ actor: ActorRecord }>({
        op: 'actor.patch', callerActorId, actorId: root.id, patch,
      });
      if (actor.id !== root.id || actor.model !== model || (workspace && actor.workDir !== workspace)) {
        complete = false;
      }
      const holdReason = typeof root.holdReason === 'string' ? root.holdReason.trim().toLowerCase() : '';
      const setupHeld = root.status.trim().toLowerCase() === 'held' &&
        (holdReason === 'circuit_breaker' || /\bmodel_not_configured\b/i.test(root.statusLine ?? ''));
      if (setupHeld) {
        const resumed = await client.request<{ actorId: string; status: string }>({
          op: 'actor.resume', callerActorId, actorId: root.id,
        });
        if (resumed.actorId !== root.id || !['idle', 'running'].includes(resumed.status)) {
          complete = false;
        }
      }
    }
    return complete;
  };
  try {
    return await Promise.race([
      apply(),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => { expired = true; resolve(false); }, timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

export const SETUP_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'Gemfile',
  'tsconfig.json',
  'deno.json',
  'deno.jsonc',
  'flake.nix',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'requirements.txt',
] as const;

export function normalizeSetupPathKey(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

export function isExistingSetupProjectDir(canonicalDir: string, homeDir: string, platform: NodeJS.Platform): boolean {
  const stopDirs = new Set<string>();
  for (const rawStop of [homeDir, os.homedir(), os.tmpdir()]) {
    if (!rawStop?.trim()) continue;
    stopDirs.add(normalizeSetupPathKey(rawStop, platform));
    const realStop = safeRealpath(rawStop);
    if (realStop) stopDirs.add(normalizeSetupPathKey(realStop, platform));
  }
  let current = path.resolve(canonicalDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeSetupPathKey(current, platform))) break;
    try {
      const st = fs.lstatSync(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const marker of SETUP_PROJECT_MARKERS) {
    try {
      if (fs.lstatSync(path.join(canonicalDir, marker)).isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

export function detectImplicitSetupProjectWorkspaceDir(opts: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  effectiveHomeDir: string;
  dataDir: string;
  settingsPath: string;
  policyPath: string;
  providerKeysPath: string;
}): string | null {
  if (readEnvVar(opts.env, 'LEAF_ISOLATED_INSTANCE', opts.platform)?.trim() === '1') return null;
  let rawCandidate = nonEmpty(readEnvVar(opts.env, 'LEAF_LAUNCH_CWD', opts.platform));
  if (!rawCandidate) {
    try {
      rawCandidate = nonEmpty(process.cwd());
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;
  const canonical = resolveSafeWorkspaceDir(
    path.isAbsolute(rawCandidate) ? rawCandidate : path.resolve(rawCandidate),
    {
      home: opts.effectiveHomeDir,
      protectedDirs: [
        ...new Set([
          opts.dataDir,
          path.dirname(opts.settingsPath),
          path.dirname(opts.policyPath),
          path.dirname(opts.providerKeysPath),
        ]),
      ],
      exemptSubdirs: [path.join(opts.dataDir, 'workspace')],
    },
    { ensureExists: false, resolveCanonical: true },
  );
  if (!canonical) return null;
  if (isWithinLeafOwnRuntimeInstall(canonical, import.meta.url, opts.env, opts.platform)) return null;
  return isExistingSetupProjectDir(canonical, opts.effectiveHomeDir, opts.platform) ? canonical : null;
}
