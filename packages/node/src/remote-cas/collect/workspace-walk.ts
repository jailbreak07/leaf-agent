import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { sanitizeOutboundText } from '../../guardrails/index.ts';
import { ignoreWorkspaceEntry } from '../../protocol.ts';
import {
  classifyWorkspaceSymlink,
  extractPermissionDeniedCode,
  isExcludedBuildArtifactPath,
  isExplicitOutputAncestor,
  isExplicitOutputPath,
  MAX_ENTRIES,
  maybeYieldEventLoop,
  O_NOFOLLOW_SYNC,
  type WorkspaceSymlinkInfo,
} from '../package.ts';

export interface WalkWorkspaceFilesOptions {
  readonly rejectUnsafeSymlinks?: boolean;
  readonly explicitOutputPaths?: readonly string[];
  readonly onUnsafeEntry?: (name: string, reason: string) => void;
}

export interface WalkWorkspaceFilesAsyncOptions extends WalkWorkspaceFilesOptions {
  readonly signal?: AbortSignal;
}

export function openVerifiedRegularFileSync(
  target: string,
  stat: fs.Stats,
  label = target,
): { fd: number; mode: number } {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW_SYNC | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size) {
      const detail = !opened.isFile()
        ? 'not_regular_file'
        : opened.size !== stat.size
          ? `size ${stat.size} -> ${opened.size}`
          : opened.ino !== stat.ino || opened.dev !== stat.dev
            ? 'inode_replaced'
            : `nlink=${opened.nlink}`;
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (${detail})`);
    }
    return { fd, mode: opened.mode };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function readVerifiedRegularFileSync(
  target: string,
  stat: fs.Stats,
  label = target,
): { data: Buffer; mode: number } {
  const { fd, mode } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!count) {
        throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${offset}/${data.length} bytes)`);
      }
      offset += count;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== data.length) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${data.length} -> ${finalSize})`);
    }
    return { data, mode };
  } finally {
    fs.closeSync(fd);
  }
}

export function streamVerifiedRegularFileSync(
  target: string,
  stat: fs.Stats,
  chunkBytes: number,
  label: string,
  onFullChunk?: (chunk: Buffer) => void,
): { sha256: string; sizeBytes: number } {
  const { fd } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), chunkBytes));
    let totalRead = 0;
    while (totalRead < stat.size) {
      const toRead = Math.min(buf.length, stat.size - totalRead);
      let filled = 0;
      while (filled < toRead) {
        const count = fs.readSync(fd, buf, filled, toRead - filled, null);
        if (!count) {
          throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${totalRead + filled}/${stat.size} bytes)`);
        }
        filled += count;
        if (!onFullChunk) break;
      }
      const slice = filled === buf.length ? buf : buf.subarray(0, filled);
      hash.update(slice);
      onFullChunk?.(slice);
      totalRead += filled;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== totalRead) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${totalRead} -> ${finalSize})`);
    }
    return { sha256: hash.digest('hex'), sizeBytes: totalRead };
  } finally {
    fs.closeSync(fd);
  }
}

export function walkWorkspaceFiles(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => void,
  opts?: WalkWorkspaceFilesOptions,
): { skipped: Set<string>; symlinks: Map<string, WorkspaceSymlinkInfo> } {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = fs.lstatSync(dir);
      dirReal = fs.realpathSync.native(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        visitFile(name, target, stat);
      }
    } finally {
      handle.closeSync();
    }
  }
  return { skipped, symlinks };
}

export async function walkWorkspaceFilesAsync(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => Promise<void> | void,
  opts?: WalkWorkspaceFilesAsyncOptions,
): Promise<{ skipped: Set<string>; symlinks: Map<string, WorkspaceSymlinkInfo> }> {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  let lastYieldMs = performance.now();
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    opts?.signal?.throwIfAborted();
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = await fsp.lstat(dir);
      dirReal = await fsp.realpath(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = await fsp.opendir(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for await (const entry of handle) {
        opts?.signal?.throwIfAborted();
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = await fsp.realpath(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        await visitFile(name, target, stat);
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return { skipped, symlinks };
}
