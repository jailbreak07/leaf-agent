import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTmpDir(prefix = 'leaf-runner-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function withTmpDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = makeTmpDir(prefix);
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function withTmpDirSync<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = makeTmpDir(prefix);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function makeTestHarnessEnv(tmpDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: tmpDir,
    LEAF_HOME: tmpDir,
    LEAF_COMPACT_AT_TOKENS: '100000',
    LEAF_COMPACT_INTERRUPT_STEP_GRACE_MS: '5000',
    LEAF_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS: '1500',
    ...extra,
  };
}

export function makeIsolatedEnv(
  dir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    LEAF_DATA_DIR: dir,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export async function withEnvOverrides<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
