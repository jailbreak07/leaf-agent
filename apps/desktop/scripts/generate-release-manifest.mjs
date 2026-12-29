#!/usr/bin/env node
/**
 * Collects built Tauri v2 desktop bundle artifacts for a target platform and generates
 * `manifest.json` (reusing `packNativeArtifactsArchive` + `extractPlatformArtifactsAndManifest`)
 * together with `SHA256SUMS.txt` so CI artifact uploads carry verifiable integrity metadata
 * consumed by `apps/desktop/scripts/prepare-github-release.mjs`.
 *
 * Usage:
 *   node apps/desktop/scripts/generate-release-manifest.mjs \
 *     --platform <linux|macos|windows> \
 *     --target-dir <apps/desktop/src-tauri/target/<triple>> \
 *     --out-dir <leaf-trial-run/desktop-artifacts/<platform>> \
 *     [--version <semver>] [--sha <shortSha>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  SUPPORTED_PLATFORMS,
  extractPlatformArtifactsAndManifest,
  resolveDesktopBuildSha,
  resolveDesktopVersion,
  runAsyncCommand,
} from '../../../scripts/ci-desktop-remote.mjs';
import { desktopBuildTime } from './desktop-build-time.mjs';
import { packNativeArtifactsArchive } from '../../../scripts/lib/desktop-local-runner.mjs';

export function formatSha256Sums(artifacts) {
  if (!Array.isArray(artifacts)) {
    throw new Error('Expected manifest artifacts array when generating SHA256SUMS.txt');
  }
  const fileEntries = artifacts
    .filter((entry) => entry && entry.kind === 'file')
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  if (fileEntries.length === 0) {
    throw new Error('Cannot generate SHA256SUMS.txt: no regular installer file artifacts found');
  }
  const lines = [];
  for (const entry of fileEntries) {
    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new Error('Invalid artifact name in release manifest');
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new Error(`Invalid SHA-256 digest for ${entry.name} in release manifest`);
    }
    lines.push(`${entry.sha256.toLowerCase()}  ${entry.name}`);
  }
  return `${lines.join('\n')}\n`;
}

function toTarSafePath(absPath, repoRoot) {
  const cwd = path.resolve(process.cwd());
  const root = path.resolve(repoRoot);
  if (cwd === root) {
    const rel = path.relative(root, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replaceAll('\\', '/');
    }
  }
  return absPath;
}

export async function generatePlatformReleaseManifest(opts = {}) {
  const platform = String(opts.platform ?? '').trim().toLowerCase();
  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    throw new Error(
      `Invalid --platform "${platform}": expected one of ${SUPPORTED_PLATFORMS.join('|')}`,
    );
  }
  const targetDirRaw = String(opts.targetDir ?? '').trim();
  const outDirRaw = String(opts.outDir ?? '').trim();
  if (!targetDirRaw) {
    throw new Error('generatePlatformReleaseManifest requires --target-dir <dir>');
  }
  if (!outDirRaw) {
    throw new Error('generatePlatformReleaseManifest requires --out-dir <dir>');
  }

  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const targetDir = path.resolve(targetDirRaw);
  const outDir = path.resolve(outDirRaw);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetDir}`);
  }

  const version = String(opts.version ?? resolveDesktopVersion(repoRoot)).trim();
  const buildSha = String(opts.buildSha ?? resolveDesktopBuildSha(repoRoot)).trim().toLowerCase();
  const builtAt = process.env.LEAF_DESKTOP_BUILT_AT;
  const buildSeq = process.env.LEAF_DESKTOP_BUILD_SEQ;
  const buildDate = builtAt ? new Date(builtAt) : undefined;
  if (buildSeq && (!buildDate || desktopBuildTime(buildDate).env.LEAF_DESKTOP_BUILD_SEQ !== buildSeq)) {
    throw new Error('LEAF_DESKTOP_BUILD_SEQ does not match LEAF_DESKTOP_BUILT_AT');
  }
  const parentDir = path.dirname(outDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const archiveAbsPath = path.join(parentDir, `desktop-artifacts-${platform}.tar.gz`);

  try {
    const packRes = await packNativeArtifactsArchive(platform, targetDir, archiveAbsPath, {
      runAsyncCommand,
    });
    if (!packRes.ok) {
      throw new Error(
        `Failed to pack ${platform} bundle artifacts from ${targetDir}: ${packRes.error || 'unknown error'}`,
      );
    }

    const archiveArg = toTarSafePath(archiveAbsPath, repoRoot);
    const outDirArg = toTarSafePath(outDir, repoRoot);
    const extracted = await extractPlatformArtifactsAndManifest(archiveArg, outDirArg, platform, {
      version,
      buildSha,
      buildDate,
      removeArchiveAfterExtract: true,
    });
    if (!extracted.ok || !extracted.manifest || !extracted.manifestPath) {
      throw new Error(
        `Failed to generate manifest.json for ${platform}: ${extracted.error || 'unknown error'}`,
      );
    }

    const sha256SumsContent = formatSha256Sums(extracted.manifest.artifacts);
    const sha256SumsPath = path.join(outDir, 'SHA256SUMS.txt');
    fs.writeFileSync(sha256SumsPath, sha256SumsContent, 'utf8');

    return {
      ok: true,
      platform,
      version: extracted.manifest.version,
      buildSha: extracted.manifest.buildSha,
      outDir,
      manifestPath: path.resolve(extracted.manifestPath),
      sha256SumsPath,
      sha256SumsContent,
      artifactCount: extracted.manifest.artifactCount,
      manifest: extracted.manifest,
    };
  } finally {
    if (fs.existsSync(archiveAbsPath)) {
      fs.rmSync(archiveAbsPath, { force: true });
    }
  }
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
  const argv = process.argv.slice(2);
  const opts = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === '--target-dir' && argv[i + 1]) opts.targetDir = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (arg === '--sha' && argv[i + 1]) opts.buildSha = argv[++i];
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  const result = await generatePlatformReleaseManifest(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `generate-release-manifest: ${result.platform} v${result.version}+${result.buildSha} (${result.artifactCount} artifact(s)) -> ${result.outDir}\n`,
    );
  }
}
