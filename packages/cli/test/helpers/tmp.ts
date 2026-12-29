import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTmpDir(prefix = 'leaf-cli-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmTmpDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function createTempDirTracker(defaultPrefix = 'leaf-cli-test-'): {
  dirs: string[];
  makeDir: (prefix?: string) => string;
  cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    dirs,
    makeDir(prefix = defaultPrefix): string {
      const dir = makeTmpDir(prefix);
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) {
        rmTmpDir(dir);
      }
    },
  };
}
