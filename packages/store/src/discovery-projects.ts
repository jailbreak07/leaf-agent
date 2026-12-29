import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { checkForbiddenWorkspacePath, parseActorWorkspaceBindingJson, validateExistingWritableMountDirSync, isSubpath } from '../../platform/src/index.ts';
import { safeParseJson } from './db.ts';

export const DISCOVERY_PROJECTS_KEY = 'discoveryProjects';
export const DISCOVERY_WINDOW_MS = 300_000;

export interface DiscoveryProjects {
  actorId: string;
  workspace: string;
  id: string;
  seq: number;
  roots: string[];
  selected?: string;
  issues?: Record<string, string>;
  // A scoped claim overrides main chat even when it has no writable project.
  turn?: { selected?: string; reads?: string[]; seq?: number };
}

// Only server-scanned projects inside checked repo sources. History paths,
// container names and model replies cannot add candidates. Recheck the actual
// filesystem on the execution host before mounting any candidate.
export function discoveryCandidates(value: unknown, now: number) {
  const { id, started, results, takeover } = (value ?? {}) as Record<string, unknown>;
  const projects = (takeover as { projects?: unknown })?.projects;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof started !== 'number' ||
      !(started <= now && now < started + DISCOVERY_WINDOW_MS) || !Array.isArray(results) ||
      !Array.isArray(projects)) return null;
  const canonical = (dir: unknown): dir is string =>
    typeof dir === 'string' && dir.trim() === dir && !/[\x00-\x1f\x7f]/.test(dir) &&
    path.isAbsolute(dir) && path.resolve(dir) === dir && path.parse(dir).root !== dir;
  const selected = results.filter(r => r?.kind === 'repo' && canonical(r.dir));
  const roots = new Set<string>();
  for (const project of projects) {
    const dir = project?.path;
    if (!canonical(dir) || !Array.isArray(project.sources) || !project.sources.includes('root')) continue;
    if (selected.some(r => isSubpath(r.dir, dir, { caseInsensitive: false }))) roots.add(dir);
  }
  return { id, started, roots: [...roots] };
}

export function readDiscoveryProjects(db: DatabaseSync, actorId: string): DiscoveryProjects | null {
  const row = db.prepare('SELECT val FROM kernel_meta WHERE key = ?').get(DISCOVERY_PROJECTS_KEY);
  return parseDiscoveryProjects(row?.val, actorId);
}

function parseDiscoveryProjects(raw: unknown, actorId: string) {
  const data = safeParseJson<DiscoveryProjects>(raw as string);
  return data?.actorId === actorId && Array.isArray(data.roots) && data.roots.every(r => typeof r === 'string')
    && (!data.selected || data.roots.includes(data.selected)) ? data : null;
}

export function currentDiscoverySelection(state: DiscoveryProjects) {
  const dir = state.turn ? state.turn.selected : state.selected;
  return dir && state.roots.includes(dir) ? dir : undefined;
}

// Only a claimed selection on the current root workspace grants access. Recheck
// the directory on this host on every lookup, including after a project switch.
export function activeDiscoveryProject(db: DatabaseSync, env = process.env) {
  try {
    const row = db.prepare(`SELECT id, work_dir, workspace_json, val FROM kernel_meta
      JOIN actors ON actors.id = json_extract(val, '$.actorId')
      WHERE key = ? AND kind = 'root' AND status NOT IN ('closed','killed','exited','held')`).get(DISCOVERY_PROJECTS_KEY);
    if (!row || typeof row.id !== 'string') return;
    const binding = parseActorWorkspaceBindingJson(row.workspace_json as string | null);
    if (binding?.kind === 'worktree' || (binding?.kind === 'dir' && binding.writeScope !== undefined)) return;
    const state = parseDiscoveryProjects(row.val, row.id);
    if (!state || !state.workspace || state.workspace !== row.work_dir) return;
    const dir = currentDiscoverySelection(state);
    if (!dir) return;
    const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
    const location = db.location();
    const protectedDirs = [...(location ? [path.dirname(location)] : []), ...(env.LEAF_DATA_DIR ? [env.LEAF_DATA_DIR] : [])];
    if (validateExistingWritableMountDirSync(dir, { hostHomeDir: home }) !== dir ||
        checkForbiddenWorkspacePath(dir, { home, protectedDirs })) return;
    return { actorId: row.id, workspace: state.workspace, selected: dir };
  } catch {
    // Older stores and partial search databases may lack discovery metadata.
    return;
  }
}
