import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTmpDir(prefix = 'leaf-gw-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createTmpDirTracker(defaultPrefix = 'leaf-gw-test-'): {
  makeTmpDir: (prefix?: string) => string;
  cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    makeTmpDir: (prefix = defaultPrefix) => {
      const dir = makeTmpDir(prefix);
      dirs.push(dir);
      return dir;
    },
    cleanup: () => {
      while (dirs.length > 0) {
        fs.rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

export function makeTmpEnv(prefix = 'leaf-gw-test-'): {
  dir: string;
  dbPath: string;
  tracesDir: string;
} {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  return { dir, dbPath, tracesDir };
}

export function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function makeHomeEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: homeDir,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...extra,
  };
}
