import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildCleanGitEnv,
  normalizeGatewayConnectUrl,
  readInstanceRootTokenSecret,
  resolveSafeWorkspaceDir,
  safeRealpathOrResolve,
} from '../../../platform/src/index.ts';
import { mintRootToken } from '../../../kernel/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import { OpenUsageError, type OpenWorkspaceInfo } from './args.ts';

const execFileAsync = promisify(execFile);

const GIT_PROBE_TIMEOUT_MS = 2_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_DEEP_LINK_WORKSPACE_LEN = 512;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export async function resolveOpenWorkspace(
  rawDir: string | undefined,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; dataDir?: string } = {},
): Promise<OpenWorkspaceInfo> {
  const baseCwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const resolved = path.resolve(baseCwd, rawDir ?? '.');

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new OpenUsageError(`Directory does not exist: ${resolved}`);
    }
    throw new OpenUsageError(`Cannot access directory "${resolved}": ${code ?? errorMessage(err)}`);
  }
  if (!stat.isDirectory()) {
    throw new OpenUsageError(`Path is not a directory: ${resolved}`);
  }

  const validateWorkspace = (candidate: string): string => {
    if (!opts.dataDir) return candidate;
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || path.dirname(candidate);
    const safe = resolveSafeWorkspaceDir(candidate, {
      home,
      protectedDirs: [path.resolve(opts.dataDir)],
      forbiddenSubtreeDirs: [path.resolve(opts.dataDir)],
    }, { ensureExists: false, resolveCanonical: true });
    if (!safe) throw new OpenUsageError(`Workspace directory is not allowed: ${candidate}`);
    return safe;
  };
  // Validate the user-supplied path before realpath resolution as well as the Git root below.
  // This prevents a symlink located under Leaf's protected data directory from escaping into a
  // seemingly harmless external project.
  validateWorkspace(resolved);

  const canonicalCwd = fs.realpathSync(resolved);
  const gitEnv = buildCleanGitEnv(env, { stripLeafEnv: true });

  let repoRoot: string | null = null;
  let gitBranch: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalCwd,
      env: gitEnv,
      timeout: GIT_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    });
    const top = stdout.trim();
    if (top) {
      repoRoot = safeRealpathOrResolve(top);
    }
  } catch {
    repoRoot = null;
  }

  if (repoRoot) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        env: gitEnv,
        timeout: GIT_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      });
      const branch = stdout.trim();
      if (branch && branch !== 'HEAD') gitBranch = branch;
    } catch {
      // Detached or unborn HEAD: omit branch name.
    }
    const rel = path.relative(repoRoot, canonicalCwd).replaceAll('\\', '/');
    const relativeCwd = rel && rel !== '.' && !rel.startsWith('..') ? rel : undefined;
    return {
      workspaceDir: validateWorkspace(repoRoot),
      cwd: canonicalCwd,
      ...(relativeCwd ? { relativeCwd } : {}),
      isGitRepo: true,
      ...(gitBranch ? { gitBranch } : {}),
    };
  }

  return {
    workspaceDir: validateWorkspace(canonicalCwd),
    cwd: canonicalCwd,
    isGitRepo: false,
  };
}

export function buildConsoleOpenUrl(gatewayUrl: string, workspaceDir: string): string {
  const base = `${gatewayUrl.replace(/\/+$/, '')}/`;
  const url = new URL('/', base);
  url.searchParams.set('workspace', workspaceDir);
  return url.toString();
}

/**
 * Builds a `leaf://open?workspace=...` deep link matching the strict validator in
 * `apps/desktop/src-tauri/src/lib.rs` (`parse_and_validate_leaf_deep_link`).
 * Returns `null` when the workspace path cannot satisfy the deep-link safety bounds.
 */
export function buildDesktopOpenDeepLink(workspaceDir: string): string | null {
  if (!workspaceDir || workspaceDir.length > MAX_DEEP_LINK_WORKSPACE_LEN || CONTROL_CHAR_RE.test(workspaceDir)) {
    return null;
  }
  const lower = workspaceDir.trimStart().toLowerCase();
  if (
    lower.startsWith('//') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('blob:')
  ) {
    return null;
  }
  const url = new URL('leaf://open');
  url.searchParams.set('workspace', workspaceDir);
  const rendered = url.toString();
  return rendered.length <= 2048 ? rendered : null;
}

function isLoopbackGatewayUrl(raw: string): URL | null {
  try {
    const parsed = new URL(normalizeGatewayConnectUrl(raw));
    const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(host) || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Binds a local CLI-selected workspace before opening the Console. This is deliberately limited
 * to loopback HTTP and the same root capability used by `leaf settings`, so a copied URL cannot
 * make a remote Gateway switch its workspace.
 */
export async function bindWorkspaceViaGateway(
  gatewayUrl: string,
  workspaceDir: string,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const target = isLoopbackGatewayUrl(gatewayUrl);
  if (!target) return;
  const explicitToken = env.LEAF_ROOT_TOKEN?.trim();
  const secret = explicitToken
    ? null
    : env.LEAF_ROOT_TOKEN_SECRET?.trim() || readInstanceRootTokenSecret(dataDir);
  const token = explicitToken || (secret ? mintRootToken('root', secret, { actorKind: 'root', ttlMs: 60_000 }) : null);
  const body = JSON.stringify({ settings: { workspaceDir } });
  await new Promise<void>((resolve, reject) => {
    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      path: '/api/settings',
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(token ? { 'x-leaf-root-token': token } : {}),
      },
      signal: AbortSignal.timeout(5_000),
      agent: false,
    }, (res) => {
      let response = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { response += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve();
          return;
        }
        const err = new Error(`Gateway returned HTTP ${res.statusCode ?? 0} while binding workspace`);
        (err as Error & { statusCode?: number }).statusCode = res.statusCode;
        (err as Error & { detail?: string }).detail = response.slice(0, 240);
        reject(err);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
