import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isWindowsPathLike } from '../../../../platform/src/index.ts';
type EditorId = 'cursor' | 'zed' | 'windsurf' | 'vscode';

interface OpenEditorOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPaths?: readonly string[];
  execFileFn?: typeof execFile;
}

const EDITOR_ALIASES: Record<string, EditorId> = {
  code: 'vscode',
  'code-insiders': 'vscode',
  vscode: 'vscode',
  'visual-studio-code': 'vscode',
  cursor: 'cursor',
  zed: 'zed',
  windsurf: 'windsurf',
};

function editorIdFromValue(raw: string | undefined): EditorId | undefined {
  if (!raw) return undefined;
  const first = raw.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '');
  if (!first) return undefined;
  return EDITOR_ALIASES[path.basename(first.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase()];
}

function editorExecutableCandidates(id: EditorId, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, searchPaths: readonly string[]): string[] {
  const names: Record<EditorId, string[]> = {
    cursor: platform === 'win32' ? ['Cursor.exe', 'cursor.cmd'] : ['cursor'],
    zed: platform === 'win32' ? ['Zed.exe', 'zed.cmd'] : ['zed'],
    windsurf: platform === 'win32' ? ['Windsurf.exe', 'windsurf.cmd'] : ['windsurf'],
    vscode: platform === 'win32' ? ['Code.exe', 'code.cmd', 'code-insiders.exe', 'code-insiders.cmd'] : ['code', 'code-insiders'],
  };
  const joinEditorPath = (dir: string, ...parts: string[]) =>
    platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(dir))
      ? path.win32.join(dir, ...parts)
      : path.join(dir, ...parts);
  const candidates: string[] = [];
  for (const dir of searchPaths) for (const name of names[id]) candidates.push(joinEditorPath(dir, name));
  if (platform === 'darwin') {
    const appNames: Record<EditorId, string> = {
      cursor: 'Cursor', zed: 'Zed', windsurf: 'Windsurf', vscode: 'Visual Studio Code',
    };
    for (const root of ['/Applications', path.join(env.HOME ?? '', 'Applications')]) {
      candidates.push(path.join(root, `${appNames[id]}.app`, 'Contents', 'MacOS', appNames[id]));
    }
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    const programs = env.ProgramFiles;
    for (const root of [local && joinEditorPath(local, 'Programs'), programs].filter(Boolean) as string[]) {
      const appNames: Record<EditorId, string> = {
        cursor: 'Cursor', zed: 'Zed', windsurf: 'Windsurf', vscode: 'Microsoft VS Code',
      };
      candidates.push(joinEditorPath(root, appNames[id], `${appNames[id] === 'Microsoft VS Code' ? 'Code' : appNames[id]}.exe`));
    }
  }
  return [...new Set(candidates)];
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    return platform === 'win32' || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export async function openEditor(worktree: string, requested?: string, options: OpenEditorOptions = {}): Promise<boolean> {
  // No shell, repository executables, arbitrary user commands or inherited Gateway credentials.
  // An unavailable CLI falls back to the path response.
  const platform = options.platform ?? process.platform;
  const processEnv = options.env ?? process.env;
  const readEnv = (key: string): string | undefined => {
    if (Object.hasOwn(processEnv, key) && typeof processEnv[key] === 'string') return processEnv[key];
    if (platform !== 'win32') return undefined;
    const lower = key.toLowerCase();
    for (const k of Object.keys(processEnv)) {
      if (k.toLowerCase() === lower && typeof processEnv[k] === 'string') return processEnv[k];
    }
    return undefined;
  };
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'USER', 'USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'TEMP', 'TMP',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG']) {
    const val = readEnv(key);
    if (val) env[key] = val;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const isAbsEntry = (entry: string) =>
    platform === 'win32'
      ? isWindowsPathLike(entry) || (process.platform !== 'win32' && entry.startsWith('/') && !entry.startsWith('//'))
      : path.posix.isAbsolute(entry);
  const configuredSearchPaths =
    options.searchPaths ?? (platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin', '/snap/bin', '/opt/homebrew/bin']);
  // Keep the executable allowlist strict while honoring a developer's normal
  // PATH for package-manager installs under ~/.local/bin, nvm, Homebrew, etc.
  // Relative PATH entries are ignored so a repository cannot shadow an editor
  // binary through the Gateway's current working directory.
  const pathSearchPaths = (readEnv('PATH') ?? '')
    .split(delimiter)
    .map(entry => {
      const trimmed = entry.trim();
      return platform === 'win32' && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    })
    .filter(entry => entry && isAbsEntry(entry));
  const requestedToken = requested?.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '');
  const requestedDir = requestedToken && isAbsEntry(requestedToken)
    ? (platform === 'win32' && isWindowsPathLike(requestedToken) ? path.win32.dirname(requestedToken) : path.dirname(requestedToken))
    : undefined;
  const searchPaths = [...new Set([
    ...configuredSearchPaths,
    ...pathSearchPaths,
    ...(requestedDir ? [requestedDir] : []),
  ])];
  env.PATH = searchPaths.join(delimiter);
  const requestedId = editorIdFromValue(requested) ?? editorIdFromValue(processEnv.VISUAL) ?? editorIdFromValue(processEnv.EDITOR);
  const order: EditorId[] = requestedId ? [requestedId] : ['vscode', 'cursor', 'zed', 'windsurf'];
  const execFileFn = options.execFileFn ?? execFile;
  for (const id of order) {
    const file = editorExecutableCandidates(id, platform, env, searchPaths).find(candidate => isExecutableFile(candidate, platform));
    if (!file) continue;
    const opened = await new Promise<boolean>(resolve => {
      execFileFn(file, [worktree], { env, timeout: 5000, windowsHide: true }, err => resolve(!err));
    });
    if (opened) return true;
  }
  return false;
}
