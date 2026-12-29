import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isZombieState, readProcessIdentity } from '../../src/index.ts';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === 'linux') {
    const ident = readProcessIdentity(pid, { platform: 'linux' });
    if (ident && isZombieState(ident.state)) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

export async function waitForFileText(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content.length > 0) return content;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

export async function waitForFileJson<T>(filePath: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
      await delay(15);
    }
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for JSON file: ${filePath}`);
}

export async function waitForAllDead(pids: readonly number[], timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((p) => !isPidAlive(p))) return;
    await delay(20);
  }
  const survivors = pids.filter((p) => isPidAlive(p));
  assert.deepEqual(
    survivors,
    [],
    `Expected all PIDs ${JSON.stringify(pids)} to exit, survivors: ${JSON.stringify(survivors)}`,
  );
}
