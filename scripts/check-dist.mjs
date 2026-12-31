import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from 'node:url';
import { verifySourceDistFreshness, walkJsSorted, walkTsSorted } from './build-dist.mjs';

function readJsonFile(filePath, fallback = null) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch { return fallback; }
}

const REQUIRED_DIST_PACKAGES = [
  "cli",
  "execd",
  "gateway",
  "harness",
  "kernel",
  "node",
  "platform",
  "runner",
  "store",
];

const REQUIRED_DIST_ENTRYPOINT_EXPORTS = [
  ["packages/platform/dist/index.js", ["resolveTurnExecutionPlan"]],
  ["packages/store/dist/index.js", ["ReadOnlyLocalStore"]],
  ["packages/kernel/dist/index.js", ["startKernel", "openKernelDb"]],
  ["packages/execd/dist/index.js", ["createExecdToolExecutor"]],
  ["packages/execd/dist/daemon.js", ["ExecdDaemon"]],
  ["packages/gateway/dist/index.js", ["startGateway"]],
  ["packages/harness/dist/index.js", ["createHarnessSession"]],
  ["packages/runner/dist/index.js", ["resolveApiProviderConfigFromEnv"]],
  ["packages/node/dist/index.js", ["ActiveTurnBlobPins"]],
  ["packages/node/dist/remote-cas/prep-worker.js", []],
  ["packages/cli/dist/leaf.js", ["runCli"]],
  ["packages/cli/dist/local-inline-probe.js", []],
  ["packages/cli/dist/runner-daemon.js", ["runRunnerDaemon", "startRunnerLoop"]],
  ["packages/cli/dist/node-daemon.js", ["runNodeDaemon"]],
  ["packages/cli/dist/ctx/index.js", ["runCtxCli"]],
  ["packages/cli/dist/ctx-bundle/index.js", ["runCtxCli"]],
  ["packages/execd/dist/sandbox/seatbelt-oar-wrapper.js", ["resolveSeatbeltOarWrapperPath"]],
  ["packages/kernel/dist/protocol/handlers/system-diagnostics-worker.js", ["resolveDiagnosticsWorkerUrl"]],
  ["packages/kernel/dist/protocol/handlers/sql-read-worker.js", []],
  ["packages/harness/dist/oar/envelope-launcher.js", ["resolveEnvelopeLauncherPath"]],
  ["packages/harness/dist/oar/external-bridge.js", []],
  ["packages/platform/dist/screen-image-worker.js", ["resizeInWorker"]],
  ["packages/store/dist/export-worker.js", ["exportWorkspaceInWorker", "exportWorkspaceMarkdownInWorker", "prewarmWorkspaceExportWorker"]],
  ["packages/store/dist/gateway-search/search-worker.js", ["resolveSearchWorkerUrl"]],
  ["packages/runner/dist/pi-core/pi-ai-loader.js", []],
];

const UNREWRITTEN_REL_TS_SPEC_RE = /(?:from\s*|import\s*\(\s*)["'](\.\.?\/[^"']+\.ts)["']/;
const REBUILD_HINT = "Run `npm run build:dist` (or `npm run build`).";

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRel(root, fullPath) {
  return path.relative(root, fullPath).replaceAll(path.sep, "/");
}

function verifyCtxBundleArtifacts(ctxBundleEntry) {
  if (!fs.existsSync(ctxBundleEntry)) {
    throw new Error(
      `Missing packages/cli/dist/ctx-bundle/index.js (required by packages/cli/bin/ctx in immutable releases). Run \`LEAF_REQUIRE_CTX_BUNDLE=1 npm run build:dist\` (or \`npm run build\`).`,
    );
  }
  const bundleStat = fs.statSync(ctxBundleEntry);
  if (!bundleStat.isFile() || bundleStat.size === 0) {
    throw new Error(
      `Invalid or empty packages/cli/dist/ctx-bundle/index.js. Run \`LEAF_REQUIRE_CTX_BUNDLE=1 npm run build:dist\` (or \`npm run build\`).`,
    );
  }
  const bundleDir = path.dirname(ctxBundleEntry);
  const bundleSource = fs.readFileSync(ctxBundleEntry, "utf8");
  const missingChunks = [];
  const seenChunks = new Set();
  for (const m of bundleSource.matchAll(/["'](\.\/chunks\/[^"']+\.js)["']/g)) {
    const relChunk = m[1];
    if (!relChunk || seenChunks.has(relChunk)) continue;
    seenChunks.add(relChunk);
    const chunkAbs = path.resolve(bundleDir, relChunk);
    if (!fs.existsSync(chunkAbs) || !fs.statSync(chunkAbs).isFile() || fs.statSync(chunkAbs).size === 0) {
      missingChunks.push(relChunk);
    }
  }
  if (missingChunks.length > 0) {
    throw new Error(
      `Incomplete packages/cli/dist/ctx-bundle/: missing ${missingChunks.length} referenced chunk(s) (e.g. ${missingChunks.slice(0, 3).join(", ")}). ${REBUILD_HINT}`,
    );
  }
  return { bundleStat, bundleDir, ctxBundleBytes: bundleStat.size };
}

// React Compiler can propagate a lowercase binding through a JSX alias,
// emitting jsx("loadedTrace", ...) instead of a component reference.
const SVG_MIXED_CASE_TAGS = new Set([
  "altGlyph", "altGlyphDef", "altGlyphItem", "animateColor", "animateMotion", "animateTransform",
  "clipPath", "foreignObject", "glyphRef", "linearGradient", "patternTransform", "radialGradient", "textPath",
  "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix",
  "feDiffuseLighting", "feDisplacementMap", "feDistantLight", "feDropShadow", "feFlood",
  "feFuncA", "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feImage", "feMerge",
  "feMergeNode", "feMorphology", "feOffset", "fePointLight", "feSpecularLighting",
  "feSpotLight", "feTile", "feTurbulence",
]);

function verifyConsoleJsxTags(releaseDir) {
  const assets = path.join(releaseDir, "apps", "console", "dist", "assets");
  if (!fs.existsSync(assets)) return; // Package-only builds have no Console assets.
  for (const name of fs.readdirSync(assets)) {
    if (!name.endsWith(".js")) continue;
    const source = fs.readFileSync(path.join(assets, name), "utf8");
    for (const [, tag] of source.matchAll(/\b_?jsxs?\s*\(\s*["'](loaded\w*|[a-z][a-z0-9]*[A-Z]\w*)["']/g)) {
      if (!SVG_MIXED_CASE_TAGS.has(tag)) {
        throw new Error(`Unexpected JSX intrinsic <${tag}> in ${name}. Check for a component compiled as a DOM tag.`);
      }
    }
  }
}

function verifyPureDistConsoleBundle(releaseDir) {
  const htmlPath = path.join(releaseDir, "apps", "console", "dist", "index.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(
      `Missing Console dist bundle (${toPosixRel(releaseDir, htmlPath)}) in dist-only release. Run \`npm run build:console\` (or \`npm run build\`).`,
    );
  }
  const st = fs.statSync(htmlPath);
  if (!st.isFile() || st.size === 0) {
    throw new Error(`Empty Console dist bundle: ${toPosixRel(releaseDir, htmlPath)}.`);
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  if (!/<script\b/i.test(html)) {
    throw new Error(`Console dist bundle ${toPosixRel(releaseDir, htmlPath)} does not contain a <script> tag.`);
  }
  const consoleDistDir = path.dirname(htmlPath);
  for (const m of html.matchAll(/(?:src|href)=["'](\/assets\/[^"'?#]+)["']/gi)) {
    const assetRel = m[1].replace(/^\/+/, "");
    const assetAbs = path.join(consoleDistDir, assetRel);
    if (!fs.existsSync(assetAbs) || !fs.statSync(assetAbs).isFile() || fs.statSync(assetAbs).size === 0) {
      throw new Error(`Missing or empty Console static asset referenced by index.html: ${toPosixRel(releaseDir, assetAbs)}`);
    }
  }
}

function verifyDistEntrypointsLoadable(releaseDir, extraIndexRels = []) {
  const checks = [...REQUIRED_DIST_ENTRYPOINT_EXPORTS];
  const seen = new Set(checks.map(([rel]) => rel));
  for (const rel of extraIndexRels) {
    if (!seen.has(rel)) {
      seen.add(rel);
      checks.push([rel, []]);
    }
  }
  for (const [rel] of checks) {
    const abs = path.join(releaseDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile() || fs.statSync(abs).size === 0) {
      throw new Error(`Missing or empty required compiled entrypoint ${rel} in dist-only release. ${REBUILD_HINT}`);
    }
  }
  const loaderCode = [
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    "const [root, rawChecks] = process.argv.slice(1);",
    "const checks = JSON.parse(rawChecks);",
    "for (const [rel, expectedFns] of checks) {",
    "  let mod;",
    "  try {",
    "    mod = await import(pathToFileURL(path.join(root, rel)).href);",
    "  } catch (err) {",
    '    console.error(`Failed to load compiled entrypoint ${rel}: ${err instanceof Error ? err.message : String(err)}`);',
    "    process.exit(1);",
    "  }",
    "  if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {",
    '    console.error(`Invalid module namespace loaded from ${rel}`);',
    "    process.exit(1);",
    "  }",
    "  for (const fn of expectedFns) {",
    "    if (typeof mod[fn] !== 'function') {",
    '      console.error(`Compiled entrypoint ${rel} missing expected export "${fn}" (got ${typeof mod[fn]})`);',
    "      process.exit(1);",
    "    }",
    "  }",
    "}",
  ].join("\n");
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", loaderCode, releaseDir, JSON.stringify(checks)],
    {
      cwd: releaseDir,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: os.tmpdir(),
        TMPDIR: os.tmpdir(),
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  if (probe.error) {
    throw new Error(`Failed to execute dist entrypoint loader probe: ${probe.error.message}`);
  }
  if (probe.status !== 0) {
    const detail = (probe.stderr || probe.stdout || `exit ${String(probe.status)}`).trim();
    throw new Error(`Dist-only release entrypoint load check failed: ${detail}`);
  }
}

export function verifyReleaseDistFreshness(releaseDir) {
  if (!releaseDir || !fs.existsSync(releaseDir) || !fs.statSync(releaseDir).isDirectory()) {
    throw new Error(`Invalid release directory: ${String(releaseDir || "(empty)")}`);
  }
  const packagesDir = path.join(releaseDir, "packages");
  if (!fs.existsSync(packagesDir) || !fs.statSync(packagesDir).isDirectory()) {
    throw new Error(
      `Missing packages/ directory in release ${releaseDir}; refusing empty or unbuilt release directory. ${REBUILD_HINT}`,
    );
  }

  verifyConsoleJsxTags(releaseDir);
  const pkgEntries = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .sort((a, b) => compareAscii(a.name, b.name));
  if (pkgEntries.length === 0) {
    throw new Error(
      `Empty packages/ directory in release ${releaseDir}; refusing empty or unbuilt release directory. ${REBUILD_HINT}`,
    );
  }

  const ctxBundleExclude = new Set(["ctx-bundle"]);
  const ctxBundleEntry = path.join(packagesDir, "cli", "dist", "ctx-bundle", "index.js");

  const srcPackages = [];
  const distPackages = [];
  for (const entry of pkgEntries) {
    const srcDir = path.join(packagesDir, entry.name, "src");
    const distDir = path.join(packagesDir, entry.name, "dist");
    const tsFiles = walkTsSorted(srcDir);
    const jsFiles = walkJsSorted(distDir, ctxBundleExclude);
    if (tsFiles.length === 0 && jsFiles.length === 0) {
      throw new Error(
        `Package packages/${entry.name}/ has neither TypeScript sources (src/*.ts) nor compiled JS modules (dist/*.js). ${REBUILD_HINT}`,
      );
    }
    if (tsFiles.length > 0) {
      srcPackages.push({ pkg: entry.name, srcDir, distDir, tsFiles, jsFiles });
    }
    if (jsFiles.length > 0) {
      distPackages.push({ pkg: entry.name, distDir, jsFiles });
    }
  }

  // Pure dist-only release directory (e.g. unpacked `npm pack` release tarball without `packages/*/src/`).
  if (srcPackages.length === 0) {
    const rootPkgPath = path.join(releaseDir, "package.json");
    const rootPkg = readJsonFile(rootPkgPath, null);
    if (!rootPkg) {
      throw new Error(`Missing or invalid root package.json in dist-only release: ${rootPkgPath}`);
    }
    if (rootPkg.bin && typeof rootPkg.bin === "object" && !Array.isArray(rootPkg.bin)) {
      for (const [binName, binRel] of Object.entries(rootPkg.bin)) {
        if (typeof binRel !== "string" || !binRel.trim()) continue;
        const binAbs = path.resolve(releaseDir, binRel);
        if (!fs.existsSync(binAbs) || !fs.statSync(binAbs).isFile() || fs.statSync(binAbs).size === 0) {
          throw new Error(`Missing or empty CLI bin "${binName}" (${binRel}) in dist-only release.`);
        }
      }
    }

    const presentPkgSet = new Set(pkgEntries.map((e) => e.name));
    const missingPkgs = REQUIRED_DIST_PACKAGES.filter((p) => !presentPkgSet.has(p));
    if (missingPkgs.length > 0) {
      throw new Error(
        `Incomplete dist-only release: missing required runtime package(s) ${missingPkgs.join(", ")} under packages/. ${REBUILD_HINT}`,
      );
    }

    let checkedPackages = 0;
    let checkedFiles = 0;
    const extraIndexRels = [];

    for (const { pkg, jsFiles } of distPackages) {
      const pkgJsonPath = path.join(packagesDir, pkg, "package.json");
      const pkgJson = readJsonFile(pkgJsonPath, null);
      if (!pkgJson) {
        throw new Error(`Missing or invalid packages/${pkg}/package.json in dist-only release.`);
      }
      for (const jsFile of jsFiles) {
        const st = fs.statSync(jsFile);
        const rel = toPosixRel(releaseDir, jsFile);
        if (!st.isFile() || st.size === 0) {
          throw new Error(`Empty compiled JS module in dist-only release: ${rel}. ${REBUILD_HINT}`);
        }
        const srcText = fs.readFileSync(jsFile, "utf8");
        const tsMatch = UNREWRITTEN_REL_TS_SPEC_RE.exec(srcText);
        if (tsMatch) {
          throw new Error(
            `Compiled JS module ${rel} still imports unrewritten TypeScript path "${tsMatch[1]}". ${REBUILD_HINT}`,
          );
        }
      }
      if (pkgJson.exports !== undefined && pkgJson.exports !== null) {
        const exportsEntries =
          typeof pkgJson.exports === "string"
            ? [[".", pkgJson.exports]]
            : typeof pkgJson.exports === "object" && !Array.isArray(pkgJson.exports)
              ? Object.entries(pkgJson.exports)
              : null;
        if (!exportsEntries) {
          throw new Error(`Invalid "exports" field in packages/${pkg}/package.json.`);
        }
        const pkgDirAbs = path.join(packagesDir, pkg);
        const pkgDistPrefix = `${path.join(pkgDirAbs, "dist")}${path.sep}`;
        for (const [subpath, expVal] of exportsEntries) {
          let defaultTarget = null;
          if (typeof expVal === "string") {
            defaultTarget = expVal;
          } else if (expVal && typeof expVal === "object" && !Array.isArray(expVal)) {
            if (typeof expVal.default !== "string" || !expVal.default.trim()) {
              throw new Error(
                `Package export "${subpath}" in packages/${pkg}/package.json must declare a string "default" dist target.`,
              );
            }
            defaultTarget = expVal.default;
            if (typeof expVal["@leaf/source"] === "string") {
              const srcMatch = /^\.\/src\/(.+)\.ts$/.exec(expVal["@leaf/source"]);
              if (srcMatch && defaultTarget !== `./dist/${srcMatch[1]}.js`) {
                throw new Error(
                  `Package export "${subpath}" in packages/${pkg}/package.json has mismatched "default" target "${defaultTarget}" (expected "./dist/${srcMatch[1]}.js").`,
                );
              }
            }
          } else {
            throw new Error(`Invalid export entry "${subpath}" in packages/${pkg}/package.json.`);
          }
          const distMatch = /^\.\/dist\/(.+)\.js$/.exec(defaultTarget);
          if (!distMatch) {
            throw new Error(
              `Dist-only release export "${subpath}" in packages/${pkg}/package.json points to non-dist target "${defaultTarget}" (expected "./dist/*.js"). ${REBUILD_HINT}`,
            );
          }
          const distExportAbs = path.resolve(pkgDirAbs, defaultTarget);
          if (!distExportAbs.startsWith(pkgDistPrefix)) {
            throw new Error(
              `Package export "${subpath}" target "${defaultTarget}" escapes packages/${pkg}/dist/.`,
            );
          }
          if (!fs.existsSync(distExportAbs) || !fs.statSync(distExportAbs).isFile() || fs.statSync(distExportAbs).size === 0) {
            throw new Error(
              `Missing or empty compiled package export ${toPosixRel(releaseDir, distExportAbs)} (from packages/${pkg}/package.json "${subpath}"). ${REBUILD_HINT}`,
            );
          }
        }
      }
      const pluginManifestPath = path.join(packagesDir, pkg, "leaf-plugin.json");
      if (fs.existsSync(pluginManifestPath)) {
        const pluginManifest = readJsonFile(pluginManifestPath, null);
        if (!pluginManifest || typeof pluginManifest.entry !== "string" || !pluginManifest.entry.trim()) {
          throw new Error(`Invalid packages/${pkg}/leaf-plugin.json in dist-only release.`);
        }
        const pkgDirAbs = path.join(packagesDir, pkg);
        const pluginEntryAbs = path.resolve(pkgDirAbs, pluginManifest.entry);
        const relEntry = path.relative(pkgDirAbs, pluginEntryAbs);
        if (relEntry.startsWith("..") || path.isAbsolute(relEntry)) {
          throw new Error(`packages/${pkg}/leaf-plugin.json entry "${pluginManifest.entry}" escapes package directory.`);
        }
        if (!fs.existsSync(pluginEntryAbs) || !fs.statSync(pluginEntryAbs).isFile() || fs.statSync(pluginEntryAbs).size === 0) {
          throw new Error(
            `Missing or empty plugin entry ${toPosixRel(releaseDir, pluginEntryAbs)} referenced by packages/${pkg}/leaf-plugin.json. ${REBUILD_HINT}`,
          );
        }
      }
      const candidateIndexRel = `packages/${pkg}/dist/index.js`;
      if (fs.existsSync(path.join(releaseDir, candidateIndexRel))) {
        extraIndexRels.push(candidateIndexRel);
      }
      checkedPackages += 1;
      checkedFiles += jsFiles.length;
    }

    const { bundleDir, ctxBundleBytes } = verifyCtxBundleArtifacts(ctxBundleEntry);
    const metaPath = path.join(bundleDir, ".meta.json");
    if (fs.existsSync(metaPath)) {
      const meta = readJsonFile(metaPath, null);
      if (!meta || meta.version !== 1) {
        throw new Error(`Invalid packages/cli/dist/ctx-bundle/.meta.json in dist-only release. ${REBUILD_HINT}`);
      }
      if (meta.packagesManifest && typeof meta.packagesManifest === "object" && !Array.isArray(meta.packagesManifest)) {
        const distCountByPkg = new Map(distPackages.map((d) => [d.pkg, d.jsFiles.length]));
        for (const [pkg, expected] of Object.entries(meta.packagesManifest)) {
          const actualCount = distCountByPkg.get(pkg) ?? 0;
          const expectedCount =
            typeof expected?.distFileCount === "number" ? expected.distFileCount : expected?.fileCount;
          if (expected && typeof expectedCount === "number" && actualCount !== expectedCount) {
            throw new Error(
              `Incomplete packages/${pkg}/dist/ in dist-only release: expected ${expectedCount} compiled JS module(s), found ${actualCount}. ${REBUILD_HINT}`,
            );
          }
        }
      }
    }

    verifyPureDistConsoleBundle(releaseDir);
    verifyDistEntrypointsLoadable(releaseDir, extraIndexRels);

    return {
      checkedPackages,
      checkedFiles,
      ctxBundleChecked: true,
      ctxBundleBytes,
      detail: `dist-only release packages/*/dist (${checkedPackages} pkg, ${checkedFiles} modules), Console dist, and ctx-bundle (${ctxBundleBytes} bytes) verified & loadable`,
    };
  }

  // Source+dist release directory: enforce 1:1 .ts -> .js freshness, orphan checks,
  // per-package stamps, SHA-256 manifest, and ctx-bundle .meta.json (with fast stamp/check caching).
  return verifySourceDistFreshness(releaseDir, { srcPackages, distPackages });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(verifyReleaseDistFreshness(path.resolve(process.argv[2] ?? '.')).detail);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
