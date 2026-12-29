#!/usr/bin/env node
/**
 * Release gate for Leaf Desktop version parity.
 *
 * Enforces:
 *   1. `apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/Cargo.toml` (`[package].version`),
 *      and `apps/desktop/package.json` all declare the exact same valid SemVer.
 *   2. Whenever a Git release tag is active (`--tag vX.Y.Z`, `LEAF_RELEASE_TAG`, `GITHUB_REF=refs/tags/v*`,
 *      or `GITHUB_REF_TYPE=tag` + `GITHUB_REF_NAME`), the tag must be `v<semver>` and its version without `v`
 *      must strictly equal `tauri.conf.json` and `Cargo.toml` so tagged releases can never ship stale binaries
 *      that trigger infinite update prompt loops.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;

function stripTomlLineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function extractCargoPackageVersion(cargoTomlText) {
  if (typeof cargoTomlText !== 'string') return null;
  let currentSection = null;
  for (const rawLine of cargoTomlText.split(/\r?\n/)) {
    const line = stripTomlLineComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      continue;
    }
    if (currentSection !== 'package') continue;
    const versionMatch = /^version\s*=\s*(?:"([^"]*)"|'([^']*)')\s*$/.exec(line);
    if (versionMatch) {
      const value = (versionMatch[1] ?? versionMatch[2] ?? '').trim();
      return value || null;
    }
  }
  return null;
}

function readJsonVersion(absPath, label) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`Missing required desktop manifest: ${label} (${absPath})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  if (!version) {
    throw new Error(`Missing string "version" field in ${label}`);
  }
  if (!STRICT_SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer "${version}" in ${label} (expected X.Y.Z or X.Y.Z-prerelease)`);
  }
  return version;
}

export function resolveReleaseTag(opts = {}) {
  const env = opts.env ?? process.env;
  const normalizeRef = (raw) => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('refs/tags/') ? trimmed.slice('refs/tags/'.length) : trimmed;
  };

  if (opts.tag !== undefined && opts.tag !== null) {
    return normalizeRef(String(opts.tag));
  }
  const explicitTag = normalizeRef(env?.LEAF_RELEASE_TAG);
  if (explicitTag) return explicitTag;

  const githubRef = typeof env?.GITHUB_REF === 'string' ? env.GITHUB_REF.trim() : '';
  if (githubRef.startsWith('refs/tags/')) {
    const tag = githubRef.slice('refs/tags/'.length).trim();
    return tag || null;
  }

  const refType = typeof env?.GITHUB_REF_TYPE === 'string' ? env.GITHUB_REF_TYPE.trim().toLowerCase() : '';
  const refName = typeof env?.GITHUB_REF_NAME === 'string' ? env.GITHUB_REF_NAME.trim() : '';
  if (refType === 'tag' && refName) {
    return normalizeRef(refName);
  }

  return null;
}

export function parseReleaseTagVersion(tag) {
  if (typeof tag !== 'string' || !tag.trim()) {
    throw new Error('Release tag must be a non-empty string starting with "v" (e.g. v0.1.4).');
  }
  const trimmed = tag.trim();
  if (!trimmed.startsWith('v')) {
    throw new Error(
      `Invalid release tag "${trimmed}": desktop release tags must use lowercase "v" prefix (e.g. v0.1.4).`,
    );
  }
  const version = trimmed.slice(1);
  if (!STRICT_SEMVER_RE.test(version)) {
    throw new Error(
      `Invalid SemVer in release tag "${trimmed}": expected vX.Y.Z or vX.Y.Z-prerelease without +build metadata.`,
    );
  }
  return version;
}

export function verifyDesktopVersionParity(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const desktopRoot = path.resolve(opts.desktopRoot ?? path.join(repoRoot, 'apps', 'desktop'));
  const requireAllManifests = opts.requireAllManifests === true;
  const requireTag = opts.requireTag === true;

  const tauriConfPath = path.join(desktopRoot, 'src-tauri', 'tauri.conf.json');
  const cargoTomlPath = path.join(desktopRoot, 'src-tauri', 'Cargo.toml');
  const desktopPkgPath = path.join(desktopRoot, 'package.json');

  const tauriVersion = readJsonVersion(tauriConfPath, 'apps/desktop/src-tauri/tauri.conf.json');

  if (!fs.existsSync(cargoTomlPath)) {
    throw new Error(
      `Missing required desktop manifest: apps/desktop/src-tauri/Cargo.toml (${cargoTomlPath})`,
    );
  }
  const cargoVersion = extractCargoPackageVersion(fs.readFileSync(cargoTomlPath, 'utf8'));
  if (!cargoVersion) {
    throw new Error('Missing [package].version in apps/desktop/src-tauri/Cargo.toml');
  }
  if (!STRICT_SEMVER_RE.test(cargoVersion)) {
    throw new Error(
      `Invalid SemVer "${cargoVersion}" in apps/desktop/src-tauri/Cargo.toml (expected X.Y.Z or X.Y.Z-prerelease)`,
    );
  }

  /** @type {Record<string, string>} */
  const versions = {
    'apps/desktop/src-tauri/tauri.conf.json': tauriVersion,
    'apps/desktop/src-tauri/Cargo.toml': cargoVersion,
  };

  if (requireAllManifests || fs.existsSync(desktopPkgPath)) {
    versions['apps/desktop/package.json'] = readJsonVersion(
      desktopPkgPath,
      'apps/desktop/package.json',
    );
  }

  const distinct = [...new Set(Object.values(versions))];
  if (distinct.length > 1) {
    const summary = Object.entries(versions)
      .map(([file, ver]) => `${file}="${ver}"`)
      .join(', ');
    throw new Error(`Desktop manifest version mismatch (${summary}). All desktop manifests must match.`);
  }

  const tag = resolveReleaseTag(opts);
  if (requireTag && !tag) {
    throw new Error(
      'Missing required Git release tag (expected vX.Y.Z via --tag, LEAF_RELEASE_TAG, or GITHUB_REF=refs/tags/vX.Y.Z).',
    );
  }

  let tagVersion = null;
  if (tag !== null) {
    tagVersion = parseReleaseTagVersion(tag);
    if (tagVersion !== tauriVersion) {
      const summary = Object.entries(versions)
        .map(([file, ver]) => `${file}="${ver}"`)
        .join(', ');
      throw new Error(
        `Release tag version mismatch: Git tag "${tag}" expects "${tagVersion}", but desktop manifests declare ${summary}.`,
      );
    }
  }

  return {
    ok: true,
    version: tauriVersion,
    tag,
    tagVersion,
    versions,
  };
}

export function parseVerifyVersionCliArgs(argv = process.argv.slice(2)) {
  let tag;
  let requireTag = false;
  let repoRoot = REPO_ROOT;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require-tag') {
      requireTag = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--tag' && i + 1 < argv.length) {
      tag = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else if (arg === '--repo-root' && i + 1 < argv.length) {
      repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--repo-root=')) {
      repoRoot = path.resolve(arg.slice('--repo-root='.length));
    } else {
      throw new Error(`Unknown argument "${arg}" passed to verify-desktop-version.mjs`);
    }
  }

  return { tag, requireTag, repoRoot, json };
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
  try {
    const cli = parseVerifyVersionCliArgs(process.argv.slice(2));
    const result = verifyDesktopVersionParity({
      repoRoot: cli.repoRoot,
      ...(cli.tag !== undefined ? { tag: cli.tag } : {}),
      requireTag: cli.requireTag,
      requireAllManifests: true,
      env: process.env,
    });
    if (cli.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const tagNote = result.tag ? ` (matched Git tag ${result.tag})` : '';
      process.stdout.write(
        `verify-desktop-version: verified v${result.version}${tagNote} across ${Object.keys(result.versions).length} desktop manifests\n`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `verify-desktop-version: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
