import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTmpDir(prefix = 'leaf-kernel-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createTempEnv(prefix = 'leaf-kernel-test-'): {
  dir: string;
  dbPath: string;
  tracesDir: string;
  sockPath: string;
} {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const sockPath = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  return { dir, dbPath, tracesDir, sockPath };
}
