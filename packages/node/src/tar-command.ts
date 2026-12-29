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
