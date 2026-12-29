import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'node:test';

export function makeTempDirSync(prefix = 'leaf-store-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

export function useTempDirs(defaultPrefix = 'leaf-store-test-'): {
  makeTempDir: (prefix?: string) => string;
  makeStoreEnv: (prefix?: string) => { dir: string; dbPath: string; tracesDir: string };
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
  const makeTempDir = (prefix = defaultPrefix): string => {
    const dir = makeTempDirSync(prefix);
    dirs.push(dir);
    return dir;
  };
  return {
    makeTempDir,
    makeStoreEnv(prefix = defaultPrefix): { dir: string; dbPath: string; tracesDir: string } {
      const dir = makeTempDir(prefix);
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      return { dir, dbPath, tracesDir };
    },
    track(dir: string): string {
      dirs.push(dir);
      return dir;
    },
    cleanupAll,
  };
}
