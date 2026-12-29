import fs from 'node:fs/promises';
import path from 'node:path';
import {
  mapScanBatch, scanLocalHistoryTakeover, TAKEOVER_SESSION_DIRS, type TakeoverHistorySource,
} from '../../../node/src/index.ts';
import { isMacosTccProtectedPath } from '../../../platform/src/index.ts';

export interface DiscoverySource {
  id: string;
  label: string;
  dir: string;
  kind: 'agent' | 'repo';
}

interface AgentSourceSpec {
  readonly id: string;
  readonly label: string;
  readonly sharedDir?: string;
  readonly members: readonly TakeoverHistorySource[];
  readonly platform?: NodeJS.Platform;
}

const excluded = /^(?:node_modules|vendor|dist|build|library|appdata|pictures|music|movies|photos|profiles?|default)$/i;
const privateName = /secret|private|credential|password|token|keychain|wallet|私密|隐私/i;
const common = /^(?:projects?|code|workspaces?|dev|development|repos?|repositories|src|source|work|git|github|gitlab)$/i;
const protectedName = /^(?:documents|desktop|downloads)$/i;
const safeName = (name: string) => !name.startsWith('.') && !excluded.test(name) && !privateName.test(name);
const agentSpecs: readonly AgentSourceSpec[] = [
  { id: 'claude', label: 'Claude Code', members: ['claude'] },
  { id: 'codex', label: 'Codex', members: ['codex'] },
  { id: 'cursor', label: 'Cursor', members: ['cursor'] },
  { id: 'kimi', label: 'Kimi Code', members: ['kimi-code', 'kimi'] },
  { id: 'pi', label: 'Pi', members: ['pi'] },
  { id: 'gemini', label: 'Gemini CLI', members: ['gemini'] },
  { id: 'agy', label: 'Antigravity CLI', sharedDir: '.gemini/antigravity-cli', members: ['agy', 'agy-brain'] },
  { id: 'agy-ide', label: 'Antigravity IDE', sharedDir: '.gemini/antigravity', members: ['agy-ide', 'agy-ide-brain'] },
  { id: 'cursor-mac', label: 'Cursor 工作区', sharedDir: 'Library/Application Support/Cursor/User/workspaceStorage', members: [], platform: 'darwin' },
  { id: 'opencode', label: 'OpenCode', members: ['opencode'] },
];
const agentSpecById = new Map(agentSpecs.map(spec => [spec.id, spec]));

function memberDir(home: string, id: TakeoverHistorySource): string {
  return path.join(home, id === 'opencode' ? '.local/share/opencode/storage' : TAKEOVER_SESSION_DIRS[id]);
}

function defaultAgentDir(home: string, spec: AgentSourceSpec): string {
  return spec.sharedDir ? path.join(home, spec.sharedDir) : memberDir(home, spec.members[0]!);
}

function allowedWorkspace(home: string, workspace: string) {
  if (!path.isAbsolute(workspace)) return false;
  const root = path.resolve(workspace).toLowerCase();
  const user = path.resolve(home).toLowerCase();
  if (root === user || user.startsWith(root + path.sep) || root === path.parse(root).root) return false;
  if (root === path.resolve(home, 'LeafAgent').toLowerCase()) return false;
  const rel = root.startsWith(user + path.sep)
    ? path.relative(home, path.resolve(workspace))
    : path.resolve(workspace).slice(path.parse(workspace).root.length);
  const parts = rel.split(path.sep);
  // /private is the canonical macOS prefix for temporary directories.
  return parts.every((p, i) => safeName(p) || (i === 0 && p === 'private'));
}

export function discoverySources(home: string, workspace: string, platform = process.platform): DiscoverySource[] {
  const sources: DiscoverySource[] = [];
  if (allowedWorkspace(home, workspace)) {
    sources.push({ id: 'workspace', label: '当前工作区', dir: path.resolve(workspace), kind: 'repo' });
  }
  for (const spec of agentSpecs) {
    if (spec.platform && spec.platform !== platform) continue;
    sources.push({ id: spec.id, label: spec.label, dir: defaultAgentDir(home, spec), kind: 'agent' });
  }
  return sources;
}

type DirCheck = 'dir' | 'missing' | 'invalid' | 'error';

// Stop at the first link. realpath() alone can already touch a denied target.
async function checkRealDir(dir: string): Promise<DirCheck> {
  let current = path.parse(dir).root;
  if (!current || dir === current) return 'invalid';
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory()) return 'invalid';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
    }
  }
  return 'dir';
}

async function isRealDir(dir: string): Promise<boolean> {
  return (await checkRealDir(dir)) === 'dir';
}

const MAX_PROBE_DEPTH = 6;
const MAX_PROBE_DIRS = 512;

function matchesSessionFile(member: TakeoverHistorySource | 'cursor-mac', relPosix: string, base: string): boolean {
  if (base.startsWith('.')) return false;
  const lower = base.toLowerCase();
  switch (member) {
    case 'agy':
    case 'agy-ide':
      return lower.endsWith('.json') || lower.endsWith('.jsonl');
    case 'agy-brain':
    case 'agy-ide-brain':
      return base === 'transcript.jsonl' && relPosix.includes('/.system_generated/logs/');
    case 'gemini':
      return /(?:^|\/)chats\/session-.*\.jsonl?$/i.test(relPosix);
    case 'cursor':
      if (/(?:^|\/)agent-transcripts\/.*\.txt$/i.test(relPosix)) return true;
      return lower.endsWith('.jsonl') && !relPosix.toLowerCase().split('/').includes('subagents');
    case 'codex':
      return lower.endsWith('.jsonl');
    case 'opencode':
      return relPosix.toLowerCase().startsWith('message/') && lower.endsWith('.json');
    case 'cursor-mac':
      return true;
    default:
      return lower.endsWith('.jsonl') && !relPosix.toLowerCase().split('/').includes('subagents');
  }
}

function shouldDescendAgentDir(member: TakeoverHistorySource | 'cursor-mac', depth: number, name: string): boolean {
  if (depth >= MAX_PROBE_DEPTH) return false;
  if (member === 'agy-brain' || member === 'agy-ide-brain') {
    if (depth === 0) return !name.startsWith('.');
    if (depth === 1) return name === '.system_generated';
    if (depth === 2) return name === 'logs';
    return false;
  }
  if (name.startsWith('.')) return false;
  if (member === 'opencode') return depth === 0 ? name === 'message' : depth < 3;
  if (member === 'cursor-mac') return depth < 2;
  if (member === 'claude' || member === 'cursor' || member === 'kimi' || member === 'kimi-code' || member === 'pi') {
    return name.toLowerCase() !== 'subagents';
  }
  return true;
}

async function hasAgentSessionFiles(
  rootDir: string,
  member: TakeoverHistorySource | 'cursor-mac',
): Promise<boolean> {
  if (!(await isRealDir(rootDir))) return false;
  const stack: { dir: string; rel: string; depth: number }[] = [{ dir: rootDir, rel: '', depth: 0 }];
  let visited = 0;
  while (stack.length && visited < MAX_PROBE_DIRS) {
    const current = stack.pop()!;
    visited++;
    let entries;
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirs: { dir: string; rel: string; depth: number }[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        if (matchesSessionFile(member, rel, entry.name)) return true;
      } else if (entry.isDirectory() && shouldDescendAgentDir(member, current.depth, entry.name)) {
        subdirs.push({ dir: path.join(current.dir, entry.name), rel, depth: current.depth + 1 });
      }
    }
    subdirs.sort((a, b) => a.rel.localeCompare(b.rel));
    for (const sub of subdirs) stack.push(sub);
  }
  return false;
}

async function gitMarker(dir: string) {
  try {
    const stat = await fs.lstat(path.join(dir, '.git'));
    if (stat.isSymbolicLink()) throw Error('Git 目录为符号链接');
    return stat.isFile() || stat.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function availableDiscoverySources(home: string, workspace: string, platform = process.platform) {
  const candidates = discoverySources(home, workspace, platform);
  const deferred = (dir: string) => protectedName.test(path.relative(home, dir).split(path.sep)[0]!) ||
    isMacosTccProtectedPath(dir, { homeDir: home, platform });
  // List names only. No stat, Git probe, or enumeration *inside* a protected
  // directory (including the configured workspace) until the owner selects it.
  const [resolved, names] = await Promise.all([
    mapScanBatch(candidates, 8, async source => {
      if (deferred(source.dir)) return source;
      if (source.kind === 'agent') {
        const spec = agentSpecById.get(source.id);
        if (spec && spec.members.length > 0) {
          for (const member of spec.members) {
            const dir = memberDir(home, member);
            if (await hasAgentSessionFiles(dir, member)) {
              return spec.sharedDir ? source : { ...source, dir };
            }
          }
          return undefined;
        }
        return (await hasAgentSessionFiles(source.dir, 'cursor-mac')) ? source : undefined;
      }
      return (await isRealDir(source.dir)) ? source : undefined;
    }),
    isRealDir(home).then(ok => ok ? fs.readdir(home) : []).catch(() => [] as string[]),
  ]);
  const existing = resolved.filter((s): s is DiscoverySource => Boolean(s));
  const hasCursor = existing.some(s => s.id === 'cursor');
  const agents = existing.filter(s => s.kind === 'agent' && (s.id !== 'cursor-mac' || !hasCursor));
  const repos = await mapScanBatch(names.filter(n => safeName(n) && n.toLowerCase() !== 'leafagent').sort(), 16, async name => {
    const dir = path.join(home, name);
    if (existing.some(s => s.dir === dir)) return;
    const id = 'repo:' + name.toLowerCase();
    if (deferred(dir)) return { id, label: '常用目录 · ' + name, dir, kind: 'repo' as const };
    try {
      if (!(await fs.lstat(dir)).isDirectory()) return;
      if (await gitMarker(dir)) return { id, label: 'Git 仓库 · ' + name, dir, kind: 'repo' as const };
      if (common.test(name)) return { id, label: '工作目录 · ' + name, dir, kind: 'repo' as const };
    } catch {
      if (common.test(name)) return { id, label: '工作目录 · ' + name, dir, kind: 'repo' as const };
    }
  });
  const result = existing.filter(s => s.kind === 'repo');
  for (const repo of repos) if (repo && !result.some(s => s.id === repo.id)) result.push(repo);
  return [...result, ...agents];
}

export async function snapshot(
  home: string, selected: DiscoverySource[], started: number, signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
) {
  const approvedProjects = new Set<string>();
  const sources: TakeoverHistorySource[] = [];
  const results = selected.map(source => ({ ...source, gaps: [] as string[], status: 'checked' }));
  const containers: { dir: string; depth: number; result: typeof results[number] }[] = [];
  const gap = (result: typeof results[number], dir: string, reason: string) => {
    result.status = 'partial';
    if (result.gaps.length < 8) result.gaps.push(reason + ' · ' + dir);
  };
  await mapScanBatch(results, 8, async result => {
    signal.throwIfAborted();
    if (result.kind === 'agent') {
      if (result.id === 'cursor-mac') {
        const state = await checkRealDir(result.dir);
        if (state === 'dir') return gap(result, result.dir, '不读取二进制工作区数据库，请选择 Cursor 对话记录');
        return gap(result, result.dir, state === 'invalid' ? '目录无效或为链接' : '目录不存在或无权访问');
      }
      const spec = agentSpecById.get(result.id);
      if (!spec) {
        const state = await checkRealDir(result.dir);
        if (state !== 'dir') return gap(result, result.dir, state === 'invalid' ? '目录无效或为链接' : '目录不存在或无权访问');
        sources.push(result.id as TakeoverHistorySource);
        return;
      }
      if (spec.sharedDir) {
        const rootState = await checkRealDir(result.dir);
        if (rootState !== 'dir') {
          return gap(result, result.dir, rootState === 'invalid' ? '目录无效或为链接' : '目录不存在或无权访问');
        }
      }
      let added = 0;
      for (const member of spec.members) {
        const dir = memberDir(home, member);
        const state = await checkRealDir(dir);
        if (state === 'dir') {
          sources.push(member);
          added++;
        } else if (state === 'invalid') {
          gap(result, dir, '目录无效或为链接');
        } else if (state === 'error') {
          gap(result, dir, '目录不存在或无权访问');
        }
      }
      if (!added && !result.gaps.length) {
        gap(result, result.dir, '目录不存在或无权访问');
      }
      return;
    }
    const state = await checkRealDir(result.dir);
    if (state !== 'dir') {
      return gap(result, result.dir, state === 'invalid' ? '目录无效或为链接' : '目录不存在或无权访问');
    }
    containers.push({ dir: result.dir, depth: 0, result });
  });

  // One bounded queue across all selected roots, including Desktop/GitHub/repo.
  // Never let history-derived paths expand the directory list.
  for (let level = containers; level.length;) {
    const next: typeof containers = [];
    await mapScanBatch(level, 16, async ({ dir, depth, result }) => {
      signal.throwIfAborted();
      try {
        const git = await gitMarker(dir);
        if (git) approvedProjects.add(dir);
        if (depth >= 2 || (git && !protectedName.test(path.basename(dir)))) return;
        const entries = await fs.readdir(dir, { withFileTypes: true });
        if (result.id === 'workspace' && !depth && entries.some(e => safeName(e.name) && !e.isSymbolicLink())) {
          approvedProjects.add(dir);
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || !safeName(entry.name)) continue;
          next.push({ dir: path.join(dir, entry.name), depth: depth + 1, result });
        }
      } catch { gap(result, dir, '无法检查仓库'); }
    });
    level = next;
  }
  const takeover = await scanLocalHistoryTakeover({
    homeDir: home, env: { ...env, XDG_DATA_HOME: path.join(home, '.local/share') },
    sources: [...new Set(sources)].sort(), approvedProjects: [...approvedProjects], signal,
    now: () => started, gitTimeoutMs: 1200,
  });
  for (const result of results) {
    if (result.kind !== 'agent' || result.status !== 'checked') continue;
    const spec = agentSpecById.get(result.id);
    const matchIds = spec
      ? new Set(spec.members.map(m => m.replace(/-brain$/, '')))
      : new Set([result.id.replace(/-brain$/, '')]);
    const stats = takeover.meta.sources.filter(s => matchIds.has(s.source));
    if (!stats.some(s => s.matchedMessages)) result.status = 'empty';
  }
  return { results, takeover };
}
