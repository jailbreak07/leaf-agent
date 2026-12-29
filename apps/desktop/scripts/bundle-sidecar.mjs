#!/usr/bin/env node
/**
 * Bundles `apps/desktop/src/ipc-transport.ts` and all its workspace TypeScript dependencies
 * into a single self-contained Node 24 ESM bundle at:
 *   `apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs`
 *
 * Packaged Tauri v2 installers (.AppImage, .deb, .app, .dmg, .msi, .exe) ship this file under
 * `bundle.resources` (`resources/sidecar/*`) so the desktop host can spawn the sidecar anywhere
 * without a monorepo checkout or relative `../../../packages/...` imports.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
export const SIDECAR_ENTRY_TS = path.join(DESKTOP_ROOT, 'src', 'ipc-transport.ts');
export const SIDECAR_OUT_DIR = path.join(DESKTOP_ROOT, 'src-tauri', 'resources', 'sidecar');
export const SIDECAR_BUNDLE_OUT = path.join(SIDECAR_OUT_DIR, 'ipc-transport.mjs');
export const PRESERVED_SIDECAR_FILES = new Set(['.gitkeep']);
export const SIDECAR_CLI_REMOTE_SPECIFIER = '@leaf/cli-remote-runtime';
const CLI_REMOTE_ENTRY_TS = path.resolve(REPO_ROOT, 'packages', 'cli', 'src', 'index.ts');
export const SIDECAR_EXTERNAL_RUNTIME_DEPS = Object.freeze([
  '@botiverse/oar',
  '@earendil-works/pi-ai',
  '@imagemagick/magick-wasm',
  '@jsquash/webp',
  '@silvia-odwyer/photon-node',
  'undici',
]);

export async function resolveEsbuild() {
  const explicit = process.env.LEAF_ESBUILD_MODULE_PATH?.trim() || process.env.LEAF_ESBUILD_PATH?.trim();
  if (explicit) return import(pathToFileURL(explicit).href);
  return import('esbuild').catch((error) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  });
}

function isDedicatedSidecarResourcesDir(outDir) {
  const resolved = path.resolve(outDir);
  if (resolved === path.resolve(SIDECAR_OUT_DIR)) return true;
  return resolved.replaceAll('\\', '/').endsWith('/resources/sidecar');
}

function isStaleSidecarArtifactName(name, entryBase, entryExt) {
  const lower = name.toLowerCase();
  if (name === `${entryBase}${entryExt}` || name === `${entryBase}${entryExt}.map`) return true;
  if (name.startsWith('._') || lower === '.ds_store') return true;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.endsWith('.mjs') || lower.endsWith('.map')) return true;
  if (/^chunk-/.test(name)) return true;
  return false;
}

/**
 * Cleans stale bundle artifacts and stray debug/sensitive files from the sidecar output directory
 * prior to bundling so `tauri.conf.json` (`bundle.resources: ["resources/sidecar/*"]`) never ships
 * leftover `.env`, `.map`, `state.db`, `_chunks/`, or cross-branch chunks.
 */
export function cleanSidecarOutDir(outDir, opts = {}) {
  const resolvedDir = path.resolve(outDir);
  if (!fs.existsSync(resolvedDir)) return [];
  const entryExt = opts.entryExt || '.mjs';
  const entryBase = opts.entryBase || 'ipc-transport';
  const cleanAll = opts.cleanAll ?? isDedicatedSidecarResourcesDir(resolvedDir);
  const preserve = opts.preserve ?? PRESERVED_SIDECAR_FILES;
  const removed = [];

  for (const ent of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
    if (preserve.has(ent.name)) continue;
    const full = path.join(resolvedDir, ent.name);
    if (cleanAll) {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(ent.name);
      continue;
    }
    if (ent.isDirectory()) {
      if (ent.name === '_chunks') {
        fs.rmSync(full, { recursive: true, force: true });
        removed.push(ent.name);
      }
      continue;
    }
    if (isStaleSidecarArtifactName(ent.name, entryBase, entryExt)) {
      fs.rmSync(full, { force: true });
      removed.push(ent.name);
    }
  }
  return removed;
}

export async function bundleDesktopSidecar(outFile = SIDECAR_BUNDLE_OUT, opts = {}) {
  const esbuild = await resolveEsbuild();
  if (!esbuild) {
    throw new Error(
      'Unable to locate esbuild (run `npm ci` at the repository root or set LEAF_ESBUILD_MODULE_PATH).',
    );
  }

  const outDir = path.dirname(outFile);
  const entryPoint = opts.entryPoint ? path.resolve(opts.entryPoint) : SIDECAR_ENTRY_TS;
  const entryExt = path.extname(outFile) || '.mjs';
  const entryBase = path.basename(outFile, entryExt);
  fs.mkdirSync(outDir, { recursive: true });
  const cleanedEntries = cleanSidecarOutDir(outDir, {
    entryBase,
    entryExt,
    ...(opts.cleanAll !== undefined ? { cleanAll: opts.cleanAll } : {}),
  });
  const t0 = performance.now();
  await esbuild.build({
    entryPoints: { [entryBase]: entryPoint },
    outdir: outDir,
    bundle: true,
    splitting: true,
    preserveSymlinks: true,
    conditions: ['@leaf/source'],
    minifyWhitespace: true,
    minifySyntax: true,
    chunkNames: 'chunk-[name]-[hash]',
    outExtension: { '.js': entryExt },
    // All imported ESM modules share the entry URL in a single-file bundle.
    // Only ipc-transport may run its standalone entry point here.
    define: { __LEAF_SIDECAR_BUNDLE__: 'true' },
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['node:*', SIDECAR_CLI_REMOTE_SPECIFIER, ...SIDECAR_EXTERNAL_RUNTIME_DEPS],
    plugins: [
      {
        name: 'externalize-cli-remote-runtime',
        setup(build) {
          build.onResolve({ filter: /packages\/cli\/src\/index\.ts$/ }, (args) => {
            if (path.resolve(args.resolveDir, args.path) === CLI_REMOTE_ENTRY_TS) {
              return { path: SIDECAR_CLI_REMOTE_SPECIFIER, external: true };
            }
            return null;
          });
        },
      },
    ],
    banner: {
      js: [
        "import __leafFs from 'node:fs';",
        "import { createRequire as __leafCreateRequire, registerHooks as __leafRegisterHooks } from 'node:module';",
        "import __leafPath from 'node:path';",
        "import { fileURLToPath as __leafFileURLToPath, pathToFileURL as __leafPathToFileURL } from 'node:url';",
        'const require = __leafCreateRequire(import.meta.url);',
        'if (!globalThis.__leafSidecarRuntimeHooksRegistered && typeof __leafRegisterHooks === "function") {',
        '  globalThis.__leafSidecarRuntimeHooksRegistered = true;',
        '  const __leafDefaultSelfDir = __leafPath.dirname(__leafFileURLToPath(import.meta.url));',
        `  const __leafCliRemoteSpec = ${JSON.stringify(SIDECAR_CLI_REMOTE_SPECIFIER)};`,
        `  const __leafRuntimeDeps = ${JSON.stringify(SIDECAR_EXTERNAL_RUNTIME_DEPS)};`,
        '  const __leafRuntimeRoots = (context) => {',
        '    const callerDir = typeof context?.parentURL === "string" && context.parentURL.startsWith("file:")',
        '      ? __leafPath.dirname(__leafFileURLToPath(context.parentURL))',
        '      : __leafDefaultSelfDir;',
        '    return [process.env.LEAF_RUNTIME_ROOT?.trim(), __leafPath.resolve(callerDir, "..", "runtime"), __leafPath.resolve(__leafDefaultSelfDir, "..", "runtime")].filter(Boolean);',
        '  };',
        '  __leafRegisterHooks({',
        '    resolve(specifier, context, nextResolve) {',
        '      if (specifier === __leafCliRemoteSpec) {',
        '        for (const root of __leafRuntimeRoots(context)) {',
        '          const candidate = __leafPath.join(__leafPath.resolve(root), "packages", "cli", "dist", "index.js");',
        '          if (__leafFs.existsSync(candidate)) return { url: __leafPathToFileURL(candidate).href, shortCircuit: true };',
        '        }',
        '        for (const rel of [["packages", "cli", "dist", "index.js"], ["packages", "cli", "src", "index.ts"]]) {',
        '          const candidate = __leafPath.join(process.cwd(), ...rel);',
        '          if (__leafFs.existsSync(candidate)) return { url: __leafPathToFileURL(candidate).href, shortCircuit: true };',
        '        }',
        '        return nextResolve(specifier, context);',
        '      }',
        '      if (__leafRuntimeDeps.some((d) => specifier === d || specifier.startsWith(`${d}/`))) {',
        '        let hadStagedNm = false;',
        '        for (const root of __leafRuntimeRoots(context)) {',
        '          const resolvedRoot = __leafPath.resolve(root);',
        '          if (!__leafFs.existsSync(__leafPath.join(resolvedRoot, "node_modules"))) continue;',
        '          hadStagedNm = true;',
        '          try {',
        '            return nextResolve(specifier, { ...context, parentURL: __leafPathToFileURL(__leafPath.join(resolvedRoot, "__leaf_runtime__.mjs")).href });',
        '          } catch {}',
        '        }',
        '        try {',
        '          return nextResolve(specifier, context);',
        '        } catch (err) {',
        '          if (!hadStagedNm) {',
        '            try {',
        '              return nextResolve(specifier, { ...context, parentURL: __leafPathToFileURL(__leafPath.join(process.cwd(), "__leaf_cwd__.mjs")).href });',
        '            } catch {}',
        '          }',
        '          throw err;',
        '        }',
        '      }',
        '      return nextResolve(specifier, context);',
        '    },',
        '  });',
        '}',
      ].join('\n'),
    },
    logLevel: 'silent',
  });

  const bytes = fs.statSync(outFile).size;
  const elapsedMs = Math.round(performance.now() - t0);
  return { outFile, bytes, elapsedMs, cleanedEntries };
}

function isMainEntry(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return fileURLToPath(metaUrl) === path.resolve(process.argv[1]);
  }
}

if (isMainEntry(import.meta.url)) {
  const res = await bundleDesktopSidecar();
  process.stdout.write(
    `build:sidecar: bundled ${path.relative(REPO_ROOT, res.outFile)} (${(res.bytes / 1024).toFixed(1)} KB) in ${res.elapsedMs}ms\n`,
  );
}
