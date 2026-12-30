import type { Readable } from 'node:stream';
export const DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS = 5_000;
export const MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES = 1_024;
export interface ReadSidecarAuthTokenFromStdinOptions { readonly timeoutMs?: number; readonly maxBytes?: number; readonly keepFlowingForEof?: boolean; }
export function readSidecarAuthTokenFromStdin(stdin: Readable, opts: ReadSidecarAuthTokenFromStdinOptions = {}): Promise<string> {
  const timeoutMs = Math.max(50, Math.trunc(opts.timeoutMs ?? DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS));
  const maxBytes = Math.max(64, Math.trunc(opts.maxBytes ?? MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES)); const keepFlowingForEof = opts.keepFlowingForEof === true;
  return new Promise<string>((resolve, reject) => {
    if (stdin.destroyed || stdin.readableEnded) { reject(new Error('Sidecar auth stdin closed before bootstrap token frame')); return; }
    const chunks: Buffer[] = []; let totalBytes = 0; let settled = false;
    const cleanup = (keepFlowing: boolean): void => { clearTimeout(timer); stdin.off('data', onData); stdin.off('end', onEnd); stdin.off('close', onClose); stdin.off('error', onError); if (keepFlowing && !stdin.destroyed && !stdin.readableEnded) stdin.resume(); };
    const fail = (message: string): void => { if (settled) return; settled = true; cleanup(false); reject(new Error(message)); };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return; const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk; const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) { totalBytes += buf.length; if (totalBytes > maxBytes) fail(`Sidecar auth stdin token frame exceeded ${maxBytes} bytes`); else chunks.push(buf); return; }
      const slice = buf.subarray(0, nlIdx); if (totalBytes + slice.length > maxBytes) { fail(`Sidecar auth stdin token frame exceeded ${maxBytes} bytes`); return; }
      chunks.push(slice); const rawLine = Buffer.concat(chunks, totalBytes + slice.length).toString('utf8').replace(/\r$/, '').trim();
      if (!rawLine || /[\s\x00-\x1f\x7f]/.test(rawLine)) { fail('Sidecar auth stdin bootstrap token is empty or contains invalid characters'); return; }
      settled = true; cleanup(keepFlowingForEof); resolve(rawLine);
    };
    const onEnd = (): void => fail('Sidecar auth stdin reached EOF before bootstrap token newline'); const onClose = (): void => fail('Sidecar auth stdin closed before bootstrap token newline');
    const onError = (err: unknown): void => fail(`Sidecar auth stdin read error: ${err instanceof Error ? err.message : String(err)}`);
    const timer = setTimeout(() => fail(`Timed out after ${timeoutMs}ms waiting for sidecar auth token on stdin`), timeoutMs); timer.unref?.();
    stdin.on('data', onData); stdin.once('end', onEnd); stdin.once('close', onClose); stdin.once('error', onError); stdin.resume();
  });
}
