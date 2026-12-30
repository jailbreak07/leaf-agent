import { execFile as execFileCb, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

let templateRootDir: string | null = null;
let templateCounter = 0;
const committedTemplates = new Map<string, string>();
const pendingCommittedTemplates = new Map<string, Promise<string>>();
let emptyMainTemplate: string | null = null;
let pendingEmptyMainTemplate: Promise<string> | null = null;

function getTemplateRootDir(): string {
  if (templateRootDir) return templateRootDir;
  templateRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-git-tpl-'));
  process.once('exit', () => {
    if (!templateRootDir) return;
    try {
      fs.rmSync(templateRootDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of per-process template repos.
    }
  });
  return templateRootDir;
}

function nextTemplateDir(tag: string): string {
  return path.join(getTemplateRootDir(), `${tag}-${++templateCounter}`);
}

function isDirNonEmpty(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

function isCacheableGitEnv(env?: NodeJS.ProcessEnv): boolean {
  if (!env) return true;
  if (env.PATH !== process.env.PATH) return false;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && env[key] !== undefined && env[key] !== '') return false;
  }
  return true;
}

function buildTemplateGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

async function getEmptyMainTemplateAsync(): Promise<string> {
  if (emptyMainTemplate) return emptyMainTemplate;
  if (!pendingEmptyMainTemplate) {
    pendingEmptyMainTemplate = (async () => {
      const dir = nextTemplateDir('empty');
      const envOpt = { env: buildTemplateGitEnv() };
      await fsp.mkdir(dir, { recursive: true });
      await execFile('git', ['init', '-q', '-b', 'main', dir], envOpt);
      await git(dir, ['config', 'user.email', 'test@leaf.local'], envOpt);
      await git(dir, ['config', 'user.name', 'Leaf Test'], envOpt);
      emptyMainTemplate = dir;
      return dir;
    })().finally(() => {
      pendingEmptyMainTemplate = null;
    });
  }
  return pendingEmptyMainTemplate;
}

function getEmptyMainTemplateSync(): string {
  if (emptyMainTemplate) return emptyMainTemplate;
  const dir = nextTemplateDir('empty');
  const env = buildTemplateGitEnv();
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore', env });
  execFileSync('git', ['config', 'user.email', 'test@leaf.local'], { cwd: dir, stdio: 'ignore', env });
  execFileSync('git', ['config', 'user.name', 'Leaf Test'], { cwd: dir, stdio: 'ignore', env });
  emptyMainTemplate = dir;
  return dir;
}

async function getCommittedTemplateAsync(
  files: Record<string, string>,
  commitMessage: string,
): Promise<string> {
  const sortedFiles = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([commitMessage, sortedFiles]);
  const existing = committedTemplates.get(key);
  if (existing) return existing;
  let pending = pendingCommittedTemplates.get(key);
  if (!pending) {
    pending = (async () => {
      const baseDir = await getEmptyMainTemplateAsync();
      const dir = nextTemplateDir('repo');
      const envOpt = { env: buildTemplateGitEnv() };
      await fsp.cp(baseDir, dir, { recursive: true, force: true });
      for (const [relPath, content] of sortedFiles) {
        const full = path.join(dir, relPath);
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, content, 'utf8');
      }
      await git(dir, ['add', '.'], envOpt);
      await git(dir, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', commitMessage], envOpt);
      committedTemplates.set(key, dir);
      return dir;
    })().finally(() => {
      pendingCommittedTemplates.delete(key);
    });
    pendingCommittedTemplates.set(key, pending);
  }
  return pending;
}

function getCommittedTemplateSync(
  files: Record<string, string>,
  commitMessage: string,
): string {
  const sortedFiles = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([commitMessage, sortedFiles]);
  const existing = committedTemplates.get(key);
  if (existing) return existing;
  const baseDir = getEmptyMainTemplateSync();
  const dir = nextTemplateDir('repo');
  const env = buildTemplateGitEnv();
  fs.cpSync(baseDir, dir, { recursive: true, force: true });
  for (const [relPath, content] of sortedFiles) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore', env });
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', commitMessage], { cwd: dir, stdio: 'ignore', env });
  committedTemplates.set(key, dir);
  return dir;
}

export async function git(
  cwd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; maxBuffer?: number },
): Promise<string> {
  const res = await execFile('git', ['-C', cwd, ...args], {
    maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return String(res.stdout ?? '').trim();
}

export async function initTempGitRepo(
  repoDir: string,
  opts?: {
    files?: Record<string, string>;
    commitMessage?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<void> {
  const files = opts?.files ?? { 'README.md': '# Test Repo\n' };
  const commitMessage = opts?.commitMessage ?? 'init';
  if (isCacheableGitEnv(opts?.env) && !isDirNonEmpty(repoDir)) {
    const tplDir = await getCommittedTemplateAsync(files, commitMessage);
    await fsp.mkdir(path.dirname(repoDir), { recursive: true });
    await fsp.cp(tplDir, repoDir, { recursive: true, force: true });
    return;
  }
  const envOpt = opts?.env ? { env: opts.env } : undefined;
  await fsp.mkdir(repoDir, { recursive: true });
  await execFile('git', ['init', '-q', '-b', 'main', repoDir], envOpt);
  await git(repoDir, ['config', 'user.email', 'test@leaf.local'], envOpt);
  await git(repoDir, ['config', 'user.name', 'Leaf Test'], envOpt);
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(repoDir, relPath);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
  await git(repoDir, ['add', '.'], envOpt);
  await git(repoDir, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', commitMessage], envOpt);
}

export function makeTempGitRepo(
  prefix: string,
  opts?: {
    dir?: string;
    files?: Record<string, string>;
    commitMessage?: string;
  },
): string {
  const dir = opts?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const files = opts?.files ?? { 'README.md': '# test repo\n' };
  const commitMessage = opts?.commitMessage ?? 'init';
  if (!isDirNonEmpty(dir)) {
    const tplDir = getCommittedTemplateSync(files, commitMessage);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(tplDir, dir, { recursive: true, force: true });
    return dir;
  }
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@leaf.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Leaf Test'], { cwd: dir, stdio: 'ignore' });
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', commitMessage], { cwd: dir, stdio: 'ignore' });
  return dir;
}

export async function backdateTree(rootDir: string, mtime: number | Date): Promise<void> {
  const sec = (mtime instanceof Date ? mtime.getTime() : mtime) / 1000;
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      }
      await fsp.utimes(full, sec, sec).catch(() => {});
    }
    await fsp.utimes(dir, sec, sec).catch(() => {});
  };
  await walk(rootDir);
  const dotGitPath = path.join(rootDir, '.git');
  try {
    const content = await fsp.readFile(dotGitPath, 'utf8');
    const match = content.match(/^gitdir:\s*(.+)$/m);
    if (match?.[1]) {
      const gitDir = path.resolve(rootDir, match[1].trim());
      for (const rel of ['HEAD', 'index']) {
        await fsp.utimes(path.join(gitDir, rel), sec, sec).catch(() => {});
      }
      await fsp.utimes(gitDir, sec, sec).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export async function createArchiveRef(
  repoDir: string,
  refName: string,
  expiresAtIso = '2026-02-01T00:00:00.000Z',
  createdAtIso = '2026-01-01T00:00:00.000Z',
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const envOpt = env ? { env } : undefined;
  const headTree = await git(repoDir, ['rev-parse', 'HEAD^{tree}'], envOpt);
  const msg = [
    `Leaf worktree soft-archive: ${refName}`,
    '',
    'Leaf-Archive-Version: 1',
    `Leaf-Archive-Worktree: ${refName}`,
    'Leaf-Archive-Path: /tmp/old',
    'Leaf-Archive-Reason: orphan_gc',
    `Leaf-Archive-Created-At: ${createdAtIso}`,
    `Leaf-Archive-Expires-At: ${expiresAtIso}`,
    '',
  ].join('\n');
  const commitSha = await git(repoDir, ['commit-tree', headTree, '-m', msg], envOpt);
  await git(repoDir, ['update-ref', refName, commitSha], envOpt);
  return commitSha;
}
