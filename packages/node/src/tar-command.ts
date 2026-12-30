import fs from 'node:fs';
import path from 'node:path';

export function buildTarCommand(
  mode: 'extract' | 'extract-gzip' | 'create-gzip',
  archivePath: string,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): { args: string[]; cwd?: string } {
  // GNU tar on PATH may interpret a drive letter in -f as host:path.
  // Only -f needs a relative name. Keep -C absolute even across drives.
  const windows = platform === 'win32';
  const location = windows ? { cwd: path.win32.dirname(archivePath) } : {};
  const file = windows ? './' + path.win32.basename(archivePath) : archivePath;
  const dir = windows ? path.win32.resolve(directory) : directory;
  if (mode === 'create-gzip') {
    return { ...location, args: ['-czf', file, '-C', dir, '.'] };
  }

  const gzip = mode === 'extract-gzip';
  const flags = windows || platform === 'darwin'
    ? [gzip ? '-xzof' : '-xof', file, '-C', dir]
    : [gzip ? '-xzf' : '-xf', file, '-C', dir, '--no-same-owner'];
  return { ...location, args: [...flags, '--no-same-permissions'] };
}

/**
 * Ensures owner read/write/execute permissions on directories (`u+rwx`) and owner
 * read/write permissions on regular files (`u+rw`, preserving existing execute bits)
 * across an extracted workspace tree without ever following symlinks (`lstatSync`).
 * Prevents read-only (`0555`/`0444`) or zero-permission (`0000`) archive entries
 * from wedging subsequent turns, workspace pruning, or recursive cleanup.
 */
export function normalizeExtractedTreePermissionsSync(rootDir: string): void {
  const stack: string[] = [path.resolve(rootDir)];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (process.platform !== 'win32') {
        const mode = st.mode & 0o777;
        if ((mode & 0o700) !== 0o700) {
          try {
            fs.chmodSync(current, mode | 0o700);
          } catch {
            /* best-effort; readdir below reflects effective access */
          }
        }
      }
      let entries: string[];
      try {
        entries = fs.readdirSync(current);
      } catch {
        continue;
      }
      for (const name of entries) {
        stack.push(path.join(current, name));
      }
    } else if (st.isFile()) {
      if (process.platform === 'win32') {
        if ((st.mode & 0o200) === 0) {
          try {
            fs.chmodSync(current, 0o666);
          } catch {
            /* best-effort */
          }
        }
      } else {
        const mode = st.mode & 0o777;
        if ((mode & 0o600) !== 0o600) {
          try {
            fs.chmodSync(current, mode | 0o600);
          } catch {
            /* best-effort */
          }
        }
      }
    }
  }
}
