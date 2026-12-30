// Bounded fair-share interleaved BFS worktree scanner with direct-child sensitive probes
// for skipped build/output/vendor/cache directories.

import fs from 'node:fs';
import path from 'node:path';
import { isExemptEnvTemplateFileName } from './fs-helpers.ts';

const DEFAULT_MAX_WORKTREE_SCAN_ENTRIES = 25_000;
const DEFAULT_MAX_WORKTREE_SCAN_DEPTH = 16;
const SUBTREE_TURN_QUANTUM = 256;
const CURSOR_SLICE_LIMIT = 64;
const SHALLOW_SKIP_PROBE_LIMIT = 512;
const SHALLOW_SKIP_PROBE_MAX_EMIT = 64;

/**
 * Generic build/output/vendor/cache directory names in `SKIP_SCAN_DIRS` that may occasionally
 * hold directly placed sensitive files (e.g. `deploy/build/.env`, `apps/web/dist/.env.production`,
 * `.cache/credentials.json`, `vendor/service.pem`). We skip recursing into their huge artifact
 * trees but run a bounded direct-child sensitive-name probe without consuming scan budget.
 */
const AMBIGUOUS_SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([
  'build',
  'dist',
  'target',
  'vendor',
  '.cache',
  'coverage',
]);

const SENSITIVE_DIRECT_DIR_NAMES: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  'secrets',
  'secret',
  'vault',
  'browser-runs',
]);

const SENSITIVE_DIRECT_FILE_RE =
  /^(?:\.env(?:\..+)?|.*\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx|kdbx|token)|.*\.keychain.*|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|auth\.json|cookies\.(?:sqlite|json)|handover-.*\.json|\.(?:netrc|npmrc|pypirc|git-credentials|pgpass|my\.cnf|htpasswd)|(?:im-)?state\.db.*|policy\.json|[^.]*(?:secret|credential|token)[^.]*|.*(?:secret|credential|token).*\.(?:json|yaml|yml|toml|ini|cfg|conf|env|txt|xml|properties|plist|db|sqlite|sqlite3|csv|tsv|pem|key|crt|cer|der|p12|pfx|jks|keystore))$/i;

/**
 * Known high-cardinality build artifact, dependency, virtualenv, and tool cache directories
 * skipped during recursive worktree glob scanning.
 * SECURITY: NEVER add directories that legitimately store user credentials/secrets
 * (e.g. `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.config`, `secrets`, `vault`, `.env*`).
 */
export const SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([
  // VCS & JS/TS package stores
  '.git',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  // Rust / JVM / Go / PHP / Apple build & vendor outputs
  'target',
  '.gradle',
  'vendor',
  'Pods',
  'DerivedData',
  // Python virtualenvs & bytecode/tool caches
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  // Frontend / bundler / monorepo build outputs & caches
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.nx',
  '.cache',
  'dist',
  'build',
  'coverage',
]);

export interface WorktreeScanItem {
  readonly absPath: string;
  readonly relPosix: string;
  readonly baseName: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface WorktreeScanOptions {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

export interface WorktreeScanResult {
  readonly items: WorktreeScanItem[];
  readonly truncated: boolean;
  readonly truncatedDirs: readonly string[];
  readonly truncatedRoot: boolean;
  readonly totalEntries: number;
}

interface ScanDirCursor {
  readonly dir: string;
  readonly relPrefix: string;
  readonly depth: number;
  dirents: fs.Dirent[] | null;
  nextIndex: number;
}

interface ScanSubtreeState {
  readonly queue: ScanDirCursor[];
  head: number;
}

/**
 * Bounded, fair-share interleaved BFS walk of `realWorktreeRoot` to materialize glob-based
 * `denyRead` / `denyWrite` mount targets.
 */
export function scanWorktreeEntries(
  realWorktreeRoot: string,
  options?: WorktreeScanOptions,
): WorktreeScanResult {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_WORKTREE_SCAN_ENTRIES));
  const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_MAX_WORKTREE_SCAN_DEPTH));

  const results: WorktreeScanItem[] = [];
  const probedSensitiveItems: WorktreeScanItem[] = [];
  const truncatedDirSet = new Set<string>();
  let truncated = false;
  let truncatedRoot = false;

  let rootDirents: fs.Dirent[];
  try {
    rootDirents = fs.readdirSync(realWorktreeRoot, { withFileTypes: true });
  } catch {
    return {
      items: results,
      truncated: true,
      truncatedDirs: [],
      truncatedRoot: true,
      totalEntries: 0,
    };
  }

  const probeSkippedAmbiguousDir = (
    dirPath: string,
    relPrefix: string,
    depth: number,
    enqueueSensitiveDir: (childAbs: string, childRel: string, childDepth: number) => void,
  ): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const limit = Math.min(dirents.length, SHALLOW_SKIP_PROBE_LIMIT);
    let emitted = 0;
    for (let i = 0; i < limit && emitted < SHALLOW_SKIP_PROBE_MAX_EMIT; i += 1) {
      const ent = dirents[i]!;
      const name = ent.name;
      const isDir = ent.isDirectory();
      const isSym = ent.isSymbolicLink();
      if (isDir && !isSym) {
        if (!SENSITIVE_DIRECT_DIR_NAMES.has(name.toLowerCase())) continue;
        const absPath = path.join(dirPath, name);
        const relPosix = `${relPrefix}/${name}`;
        probedSensitiveItems.push({ absPath, relPosix, baseName: name, isDirectory: true, isSymbolicLink: false });
        emitted += 1;
        if (depth < maxDepth) {
          enqueueSensitiveDir(absPath, relPosix, depth + 1);
        } else {
          truncated = true;
          truncatedDirSet.add(absPath);
        }
        continue;
      }
      if (!SENSITIVE_DIRECT_FILE_RE.test(name)) continue;
      if (!isSym && isExemptEnvTemplateFileName(name)) continue;
      const absPath = path.join(dirPath, name);
      const relPosix = `${relPrefix}/${name}`;
      probedSensitiveItems.push({ absPath, relPosix, baseName: name, isDirectory: isDir, isSymbolicLink: isSym });
      emitted += 1;
    }
  };

  let activeSubtrees: ScanSubtreeState[] = [];
  for (let i = 0; i < rootDirents.length; i += 1) {
    if (results.length >= maxEntries) {
      truncated = true;
      truncatedRoot = true;
      break;
    }
    const ent = rootDirents[i]!;
    const absPath = path.join(realWorktreeRoot, ent.name);
    const relPosix = ent.name;
    const isDir = ent.isDirectory();
    const isSym = ent.isSymbolicLink();
    results.push({ absPath, relPosix, baseName: ent.name, isDirectory: isDir, isSymbolicLink: isSym });
    if (isDir && !isSym) {
      if (!SKIP_SCAN_DIRS.has(ent.name)) {
        if (maxDepth > 0) {
          activeSubtrees.push({
            queue: [{ dir: absPath, relPrefix: relPosix, depth: 1, dirents: null, nextIndex: 0 }],
            head: 0,
          });
        } else {
          truncated = true;
          truncatedDirSet.add(absPath);
        }
      } else if (AMBIGUOUS_SKIP_SCAN_DIRS.has(ent.name) && maxDepth > 0) {
        probeSkippedAmbiguousDir(absPath, relPosix, 1, (childAbs, childRel, childDepth) => {
          activeSubtrees.push({
            queue: [{ dir: childAbs, relPrefix: childRel, depth: childDepth, dirents: null, nextIndex: 0 }],
            head: 0,
          });
        });
      }
    }
  }

  while (!truncatedRoot && activeSubtrees.length > 0 && results.length < maxEntries) {
    const remainingGlobal = maxEntries - results.length;
    const turnQuantum = Math.max(
      1,
      Math.min(SUBTREE_TURN_QUANTUM, Math.floor(remainingGlobal / activeSubtrees.length)),
    );
    const nextActive: ScanSubtreeState[] = [];

    for (let sIdx = 0; sIdx < activeSubtrees.length; sIdx += 1) {
      const subtree = activeSubtrees[sIdx]!;
      if (results.length >= maxEntries) {
        if (subtree.head < subtree.queue.length) nextActive.push(subtree);
        continue;
      }
      let turnBudget = Math.min(turnQuantum, maxEntries - results.length);

      while (turnBudget > 0 && subtree.head < subtree.queue.length) {
        const cursor = subtree.queue[subtree.head]!;
        if (cursor.dirents === null) {
          try {
            cursor.dirents = fs.readdirSync(cursor.dir, { withFileTypes: true });
          } catch {
            truncated = true;
            truncatedDirSet.add(cursor.dir);
            subtree.head += 1;
            continue;
          }
        }

        const sliceBudget = Math.min(turnBudget, CURSOR_SLICE_LIMIT);
        let processed = 0;
        while (processed < sliceBudget && cursor.nextIndex < cursor.dirents.length) {
          const ent = cursor.dirents[cursor.nextIndex++]!;
          const absPath = path.join(cursor.dir, ent.name);
          const relPosix = cursor.relPrefix ? `${cursor.relPrefix}/${ent.name}` : ent.name;
          const isDir = ent.isDirectory();
          const isSym = ent.isSymbolicLink();
          results.push({ absPath, relPosix, baseName: ent.name, isDirectory: isDir, isSymbolicLink: isSym });
          processed += 1;
          if (isDir && !isSym) {
            if (!SKIP_SCAN_DIRS.has(ent.name)) {
              if (cursor.depth < maxDepth) {
                subtree.queue.push({ dir: absPath, relPrefix: relPosix, depth: cursor.depth + 1, dirents: null, nextIndex: 0 });
              } else {
                truncated = true;
                truncatedDirSet.add(absPath);
              }
            } else if (AMBIGUOUS_SKIP_SCAN_DIRS.has(ent.name) && cursor.depth < maxDepth) {
              probeSkippedAmbiguousDir(absPath, relPosix, cursor.depth + 1, (childAbs, childRel, childDepth) => {
                subtree.queue.push({ dir: childAbs, relPrefix: childRel, depth: childDepth, dirents: null, nextIndex: 0 });
              });
            }
          }
        }
        turnBudget -= processed;

        if (cursor.nextIndex >= cursor.dirents.length) {
          cursor.dirents = null;
          subtree.head += 1;
        } else {
          subtree.head += 1;
          subtree.queue.push(cursor);
        }
      }

      if (subtree.head < subtree.queue.length) {
        nextActive.push(subtree);
      }
    }

    activeSubtrees = nextActive;
  }

  for (const subtree of activeSubtrees) {
    while (subtree.head < subtree.queue.length) {
      const rem = subtree.queue[subtree.head++]!;
      rem.dirents = null;
      truncated = true;
      truncatedDirSet.add(rem.dir);
    }
  }

  const combinedItems = probedSensitiveItems.length > 0 ? [...results, ...probedSensitiveItems] : results;
  return {
    items: combinedItems,
    truncated,
    truncatedDirs: [...truncatedDirSet],
    truncatedRoot,
    totalEntries: results.length,
  };
}
