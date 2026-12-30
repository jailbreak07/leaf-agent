// Prefix-tree (Trie) bottom-up collapsing of truncated worktree subdirectories into bounded
// non-protected ancestors while preserving protected source roots and ancestor chains.

import path from 'node:path';
import {
  SYSTEM_PROTECTED_ROOTS,
  isNormalizedPosixSubpath,
  normalizeAbsPosix,
} from './fs-helpers.ts';

const DEFAULT_MAX_TRUNCATED_DIR_MOUNTS = 32;

/**
 * Top-level source roots directly under `scanRootReal` that `collapseTruncatedDirs` must NEVER
 * widen onto when collapsing deeper truncated subtrees (a direct input already equal to one of
 * these paths is still preserved fail-closed, never dropped).
 */
const PROTECTED_TOP_LEVEL_SOURCE_DIRS: ReadonlySet<string> = new Set([
  'src',
  'packages',
  'apps',
  'lib',
  'libs',
  'pkg',
  'cmd',
  'internal',
  'crates',
  'services',
  'modules',
  'test',
  'tests',
]);

interface CollapseTrieNode {
  readonly path: string;
  readonly segment: string;
  readonly depth: number;
  readonly parent: CollapseTrieNode | null;
  readonly children: Map<string, CollapseTrieNode>;
  isTerminal: boolean;
  leafCount: number;
  collapsible: boolean;
}

/**
 * Safely collapses an excessive number of truncated subdirectories bottom-up into common
 * non-protected ancestors using a prefix tree (Trie) in O(N * d log N) time.
 */
export function collapseTruncatedDirs(
  truncatedRealDirs: readonly string[],
  scanRootReal: string,
  protectAncestorsOf: readonly string[],
  maxMounts = DEFAULT_MAX_TRUNCATED_DIR_MOUNTS,
): string[] {
  if (truncatedRealDirs.length === 0) return [];

  const effectiveMaxMounts = Math.max(1, Math.floor(maxMounts));
  const normScanRoot = normalizeAbsPosix(scanRootReal);

  const forbiddenCollapseTargets = new Set<string>([normScanRoot]);
  for (const rawKeep of protectAncestorsOf) {
    if (!rawKeep) continue;
    let cur = normalizeAbsPosix(rawKeep);
    while (!forbiddenCollapseTargets.has(cur)) {
      forbiddenCollapseTargets.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const canCollapseTo = (candidate: string, parentPath: string, segment: string): boolean => {
    if (forbiddenCollapseTargets.has(candidate)) return false;
    if (SYSTEM_PROTECTED_ROOTS.has(candidate)) return false;
    if (!isNormalizedPosixSubpath(normScanRoot, candidate)) return false;
    if (parentPath === normScanRoot && PROTECTED_TOP_LEVEL_SOURCE_DIRS.has(segment)) return false;
    return true;
  };

  const root: CollapseTrieNode = {
    path: '/',
    segment: '',
    depth: 0,
    parent: null,
    children: new Map(),
    isTerminal: false,
    leafCount: 0,
    collapsible: false,
  };

  for (const rawDir of truncatedRealDirs) {
    if (!rawDir) continue;
    const normDir = normalizeAbsPosix(rawDir);
    if (normDir === '/') {
      root.isTerminal = true;
      root.children.clear();
      continue;
    }
    const segments = normDir.slice(1).split('/');
    let node = root;
    let covered = node.isTerminal;
    for (let i = 0; i < segments.length && !covered; i += 1) {
      const seg = segments[i]!;
      let child = node.children.get(seg);
      if (!child) {
        const childPath = node.depth === 0 ? `/${seg}` : `${node.path}/${seg}`;
        child = {
          path: childPath,
          segment: seg,
          depth: node.depth + 1,
          parent: node,
          children: new Map(),
          isTerminal: false,
          leafCount: 0,
          collapsible: canCollapseTo(childPath, node.path, seg),
        };
        node.children.set(seg, child);
      }
      node = child;
      if (node.isTerminal) {
        covered = true;
      }
    }
    if (!covered) {
      node.isTerminal = true;
      node.children.clear();
    }
  }

  const nodesByDepth = new Map<number, CollapseTrieNode[]>();
  let maxInternalDepth = 0;
  const stack: Array<{ node: CollapseTrieNode; expanded: boolean }> = [{ node: root, expanded: false }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    const { node } = top;
    if (node.isTerminal) {
      node.leafCount = 1;
      continue;
    }
    if (!top.expanded) {
      stack.push({ node, expanded: true });
      for (const child of node.children.values()) {
        stack.push({ node: child, expanded: false });
      }
      continue;
    }
    let sum = 0;
    for (const child of node.children.values()) {
      sum += child.leafCount;
    }
    node.leafCount = sum;
    if (node.collapsible && sum >= 2) {
      let bucket = nodesByDepth.get(node.depth);
      if (!bucket) {
        bucket = [];
        nodesByDepth.set(node.depth, bucket);
      }
      bucket.push(node);
      if (node.depth > maxInternalDepth) maxInternalDepth = node.depth;
    }
  }

  let activeCount = root.leafCount;
  for (let depth = maxInternalDepth; depth >= 1 && activeCount > effectiveMaxMounts; depth -= 1) {
    const bucket = nodesByDepth.get(depth);
    if (!bucket || bucket.length === 0) continue;
    const eligible = bucket.filter((n) => !n.isTerminal && n.leafCount >= 2);
    if (eligible.length === 0) continue;
    eligible.sort((a, b) => b.leafCount - a.leafCount || a.path.localeCompare(b.path));

    for (const node of eligible) {
      if (activeCount <= effectiveMaxMounts) break;
      if (node.leafCount < 2) continue;
      const delta = node.leafCount - 1;
      activeCount -= delta;
      node.isTerminal = true;
      node.children.clear();
      node.leafCount = 1;
      let anc = node.parent;
      while (anc) {
        anc.leafCount -= delta;
        anc = anc.parent;
      }
    }
  }

  const collapsed: string[] = [];
  const collectStack: CollapseTrieNode[] = [root];
  while (collectStack.length > 0) {
    const node = collectStack.pop()!;
    if (node.isTerminal) {
      collapsed.push(node.path);
      continue;
    }
    for (const child of node.children.values()) {
      collectStack.push(child);
    }
  }
  collapsed.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return collapsed;
}
