import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  hasProcessEnvelopeId,
  isZombieState,
  parseForegroundGroupMarkerName,
  readHostBootId,
  readPosixProcessGroup,
  readProcessIdentity,
  readRegularFileStrictSync,
  registerForegroundGroup,
  verifyProcessIdentity,
  type ForegroundGroupMarker,
} from '../../../platform/src/index.ts';
import type { KernelDb } from '../store/db.ts';

// Like the Kernel writer lock, scope these host-local markers to the physical
// database. A copy/restore of SQLite alone must never target the source's PIDs.
export function localCommandGroupDir(db: KernelDb): string | undefined {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  const location = db.raw.location();
  return location ? fs.realpathSync(location) + '-command-groups' : undefined;
}

function checkDirectory(dir: string): boolean {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isDirectory() || st.uid !== process.geteuid!() || (st.mode & 0o077)) {
    throw new Error(`Unsafe local command marker directory: ${dir}`);
  }
  return true;
}

export function registerLocalCommand(dir: string, pid: number, envelopeId: string): () => void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);
  return registerForegroundGroup(dir, pid, { envelopeId });
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

async function drainGroup(marker: ForegroundGroupMarker, envelopeId: string): Promise<void> {
  const { pid, startTime } = marker;
  if (marker.platform !== process.platform || pid === process.pid) return;
  const bootId = readHostBootId();
  if (!bootId) throw new Error('Cannot verify host boot for local command recovery');
  if (marker.bootId !== bootId) return;

  // Signal a verified leader immediately. Once the shell exits the PGID
  // alone is insufficient: require a live member with this launch's tag.
  const validTag = /^[a-f0-9-]{36}$/.test(envelopeId);
  const deadline = performance.now() + 1_000;
  do {
    const leader = readProcessIdentity(pid);
    if (leader && (leader.startTime !== startTime || leader.pgid !== pid)) return;
    let verified = validTag && leader !== null && !isZombieState(leader.state);
    if (!verified) {
      if (!groupExists(pid)) return;
      const group = readPosixProcessGroup(pid);
      if (group.length && group.every(member => isZombieState(member.state))) return;
      verified = validTag && group.some(member => {
        if (isZombieState(member.state) || !hasProcessEnvelopeId(member.pid, envelopeId)) return false;
        const current = readProcessIdentity(member.pid);
        return current?.pgid === pid && verifyProcessIdentity(member, current);
      });
    }
    if (verified) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
        throw err;
      }
    }
    await delay(20);
  } while (performance.now() < deadline);
  throw new Error(`Cannot confirm exit of local command group ${pid}; refusing to replay commands`);
}

// Only after exclusive IPC bind, before the startup transaction and timers.
// Keep the marker on error so a subsequent start can retry safely.
export async function recoverLocalCommandGroups(db: KernelDb): Promise<void> {
  const dir = localCommandGroupDir(db);
  if (!dir || !checkDirectory(dir)) return;
  const results = await Promise.allSettled(fs.readdirSync(dir).map(async name => {
    const marker = parseForegroundGroupMarkerName(name);
    if (!marker) return;
    const file = path.join(dir, name);
    let envelopeId: string;
    try {
      envelopeId = readRegularFileStrictSync(file, { maxBytes: 64, forbiddenModeMask: 0o077 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    await drainGroup(marker, envelopeId);
    fs.rmSync(file, { force: true });
  }));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
