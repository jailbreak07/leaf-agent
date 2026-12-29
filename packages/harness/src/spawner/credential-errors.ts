export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function extractFsErrnoCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as NodeJS.ErrnoException).code === 'string') {
    const code = (err as NodeJS.ErrnoException).code!.trim();
    if (code) return code;
  }
  return 'FS_ERROR';
}
