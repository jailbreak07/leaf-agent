import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'node:test';

export function makeTempDirSync(prefix = 'leaf-platform-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempDir(dir: string): void {
  try {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dir, 0o755);
      } catch {
        // ignore chmod error
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

export function useTempDirs(defaultPrefix = 'leaf-platform-test-'): {
  makeTempDir: (prefix?: string) => string;
  track: (dir: string) => string;
  cleanupAll: () => void;
} {
  const dirs: string[] = [];
  const cleanupAll = () => {
    for (const dir of dirs.splice(0)) {
      cleanupTempDir(dir);
    }
  };
  afterEach(cleanupAll);
  return {
    makeTempDir(prefix = defaultPrefix): string {
      const dir = makeTempDirSync(prefix);
      dirs.push(dir);
      return dir;
    },
    track(dir: string): string {
      dirs.push(dir);
      return dir;
    },
    cleanupAll,
  };
}
