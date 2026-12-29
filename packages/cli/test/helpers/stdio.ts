import { runCtxCli, runCtxMain } from '../../src/ctx/index.ts';
import { cleanCtxTestEnv } from './clean-ctx-env.ts';

export async function runCtx(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwdOrOpts: string | { cwd?: string; stdin?: string } = process.cwd(),
): Promise<{ code: number; exitCode: number; stdout: string; stderr: string }> {
  const opts = typeof cwdOrOpts === 'string' ? { cwd: cwdOrOpts } : cwdOrOpts;
  const res = await runCtxMain(args, {
    cwd: opts.cwd ?? process.cwd(),
    env: cleanCtxTestEnv(env),
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  return { code: res.exitCode, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

export async function captureStdio(
  fn: () => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

export async function captureCtx(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const res = await captureStdio(() => runCtxCli(argv, env, cwd));
  return { code: res.code, out: res.stdout, err: res.stderr };
}

export function captureIo() {
  let stdout = '';
  let stderr = '';
  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    stdoutFn: (chunk: string) => {
      stdout += chunk;
    },
    stderrFn: (chunk: string) => {
      stderr += chunk;
    },
  };
}
