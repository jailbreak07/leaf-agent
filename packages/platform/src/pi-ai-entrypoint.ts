// Shared by the runner and offline diagnostics. Entrypoint resolution and availability checks must never execute the module.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveCandidateFileOrDir(rawPath: string, cwd: string): string | null {
  const resolved = path.resolve(cwd, rawPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (st.isFile()) return resolved;
  if (!st.isDirectory()) return null;

  const pkgJsonPath = path.join(resolved, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        main?: unknown;
        exports?: Record<string, unknown> | string;
      };
      const dotExport = typeof pkg.exports === 'string'
        ? pkg.exports
        : pkg.exports && typeof pkg.exports === 'object' && '.' in pkg.exports
          ? (typeof pkg.exports['.'] === 'string'
              ? pkg.exports['.']
              : pkg.exports['.'] && typeof pkg.exports['.'] === 'object'
                ? ((pkg.exports['.'] as { import?: unknown; default?: unknown }).import ??
                    (pkg.exports['.'] as { default?: unknown }).default)
                : undefined)
          : undefined;
      for (const rel of [dotExport, pkg.main]) {
        if (typeof rel === 'string' && rel.trim()) {
          const candidate = path.resolve(resolved, rel.trim());
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        }
      }
    } catch { /* fallback to dist/index.js */ }
  }
  for (const fallbackRel of [path.join('dist', 'index.js'), 'index.js', 'index.mjs']) {
    const candidate = path.join(resolved, fallbackRel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Resolves the portable entrypoint file path for `@earendil-works/pi-ai` without crashing startup:
 * 1. Explicit `env.LEAF_PI_AI_PATH` (file path or package directory)
 * 2. Local package `import.meta.resolve('@earendil-works/pi-ai')`
 * 3. Active working directory `node_modules/@earendil-works/pi-ai` via `createRequire`
 */
export function resolvePiAiEntrypoint(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  const explicit = env.LEAF_PI_AI_PATH?.trim();
  if (explicit) {
    const found = resolveCandidateFileOrDir(explicit, cwd);
    if (found) return found;
  }
  const pkg = '@earendil-works/pi-ai';
  try {
    const resolvedUrl = import.meta.resolve(pkg);
    if (resolvedUrl.startsWith('file:')) {
      const p = fileURLToPath(resolvedUrl);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* fallback to cwd require */ }
  try {
    const req = createRequire(path.join(path.resolve(cwd), '__leaf_pi_ai_probe__.cjs'));
    const p = req.resolve(pkg);
    if (p && fs.existsSync(p)) return p;
  } catch { /* not installed in cwd */ }
  return null;
}

/** Resolve OAR's bundled command without executing Pi or searching PATH.
 * import.meta.resolve can return a URL for a missing file in a partial install. */
export function resolveBundledPiEntrypoints(): { rpc: string; cli: string } | null {
  try {
    const rpc = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'));
    const cli = path.join(path.dirname(rpc), 'cli.js');
    return fs.statSync(rpc).isFile() && fs.statSync(cli).isFile() ? { rpc, cli } : null;
  } catch {
    return null;
  }
}

export function probePiAiAvailable(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): boolean {
  return resolvePiAiEntrypoint(env, cwd) !== null;
}

// Read the provider definition from the same SDK installation as the stream API.
// OpenAI Chat and Responses share one provider, including for unlisted model IDs.
export async function loadPiProviderBaseUrl(
  provider: 'openai' | 'anthropic' | 'google',
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const entry = resolvePiAiEntrypoint(env);
  const specifier = entry
    ? pathToFileURL(path.join(path.dirname(entry), 'providers', `${provider}.js`)).href
    : `@earendil-works/pi-ai/providers/${provider}`;
  const mod = await import(specifier);
  const baseUrl = mod[`${provider}Provider`]().baseUrl;
  if (typeof baseUrl !== 'string' || !baseUrl) throw new Error(`Missing pi-ai base URL for ${provider}`);
  return baseUrl;
}
