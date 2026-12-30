// Active release SHA resolution from environment overrides, install roots, module URL, and cwd.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLeafRuntimeRoot } from '../paths.ts';
import { nonEmpty } from './model-specs.ts';

const RELEASE_DIR_CURRENT_RE = /\/releases\/([^/]+)$/;
const RELEASE_DIR_ANCESTOR_RE = /\/releases\/([^/]+)(?:\/|$)/;

const THIS_MODULE_FILE = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return '';
  }
})();

function matchReleaseDirSha(targetPath: string, pattern: RegExp): string | null {
  if (!targetPath) return null;
  try {
    const resolved = fs.realpathSync(targetPath).replaceAll('\\', '/');
    const m = pattern.exec(resolved);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function resolveInstallRootSha(installRoot: string | null): string | null {
  if (!installRoot) return null;
  return (
    matchReleaseDirSha(installRoot, RELEASE_DIR_ANCESTOR_RE) ??
    matchReleaseDirSha(path.join(installRoot, 'current'), RELEASE_DIR_CURRENT_RE)
  );
}

/**
 * Resolves the active release SHA:
 * 1. `env.LEAF_RELEASE_SHA` if non-empty;
 * 2. If explicit `cwd` is provided: `fs.realpathSync(cwd)` matching `/releases/<sha>(/|$)` else `'dev'`
 *    (never misattributing a staged candidate or dev checkout to another install root);
 * 3. Explicit `env.LEAF_INSTALL_ROOT` (or `<LEAF_INSTALL_ROOT>/current` symlink) matching `/releases/<sha>`;
 * 4. Module path (`import.meta.url`) and dynamically derived runtime/repository root matching `/releases/<sha>(/|$)`
 *    (pins in-flight turns to the exact release loaded in V8 even during symlink cutover);
 * 5. `fs.realpathSync(process.cwd())` matching `/releases/<sha>(/|$)`;
 * 6. `'dev'`.
 */
export function resolveCurrentReleaseSha(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string {
  const envSha = nonEmpty(env?.LEAF_RELEASE_SHA);
  if (envSha) return envSha;
  if (cwd !== undefined) {
    return matchReleaseDirSha(cwd, RELEASE_DIR_ANCESTOR_RE) ?? 'dev';
  }
  const installRootSha = resolveInstallRootSha(nonEmpty(env?.LEAF_INSTALL_ROOT));
  if (installRootSha) return installRootSha;
  const moduleSha = matchReleaseDirSha(THIS_MODULE_FILE, RELEASE_DIR_ANCESTOR_RE);
  if (moduleSha) return moduleSha;
  const runtimeRootSha = resolveInstallRootSha(resolveLeafRuntimeRoot(import.meta.url, '../../../..', env));
  if (runtimeRootSha) return runtimeRootSha;
  const procCwdSha = matchReleaseDirSha(process.cwd(), RELEASE_DIR_ANCESTOR_RE);
  if (procCwdSha) return procCwdSha;
  return 'dev';
}
