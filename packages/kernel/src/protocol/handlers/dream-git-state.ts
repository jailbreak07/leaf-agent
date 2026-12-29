// Read-only codebase resolution and git HEAD evolution tracking for Dream loop guard.
// Guarantees: 0 repo mutations, strictly bounded timeouts, graceful fallback on non-git dirs.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const GIT_CHECK_TIMEOUT_MS = 1_000;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const VALID_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function normalizeWorkDir(dir: string | null | undefined): string | null {
  const trimmed = dir?.replace(/[\r\n]+/g, '').trim();
  return trimmed || null;
}

function workDirFingerprint(workDir: string): string {
  return crypto.createHash('sha256').update(path.resolve(workDir)).digest('hex').slice(0, 12);
}

export function isGitWorkDirOnDisk(dir: string | null | undefined): dir is string {
  const normalized = normalizeWorkDir(dir);
  if (!normalized) return false;
  try {
    if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) return false;
    return fs.existsSync(path.join(normalized, '.git'));
  } catch {
    return false;
  }
}

export function isCodebaseWorkDirOnDisk(dir: string | null | undefined): dir is string {
  const normalized = normalizeWorkDir(dir);
  if (!normalized) return false;
  try {
    if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) return false;
    return (
      fs.existsSync(path.join(normalized, '.git')) ||
      fs.existsSync(path.join(normalized, 'packages'))
    );
  } catch {
    return false;
  }
}

export function resolveDreamCodebaseWorkDir(
  actor: { id: string; kind: string; work_dir: string | null },
): string | null {
  const ownWorkDir = normalizeWorkDir(actor.work_dir);
  if (ownWorkDir && isGitWorkDirOnDisk(ownWorkDir)) {
    return ownWorkDir;
  }

  if (ownWorkDir && isCodebaseWorkDirOnDisk(ownWorkDir)) {
    return ownWorkDir;
  }

  return actor.work_dir;
}

export function dreamLastHeadMetaKey(actorId: string, workDir?: string | null): string {
  const normalized = normalizeWorkDir(workDir);
  return normalized
    ? `dream_last_head:${actorId}:${workDirFingerprint(normalized)}`
    : `dream_last_head:${actorId}`;
}

export function dreamLastAttemptHeadMetaKey(actorId: string, workDir?: string | null): string {
  const normalized = normalizeWorkDir(workDir);
  return normalized
    ? `dream_last_attempt_head:${actorId}:${workDirFingerprint(normalized)}`
    : `dream_last_attempt_head:${actorId}`;
}

function parseStoredHeadVal(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (VALID_GIT_SHA_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { sha?: unknown };
      const sha = typeof parsed?.sha === 'string' ? parsed.sha.trim() : '';
      return VALID_GIT_SHA_RE.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }
  return null;
}

function readMetaHead(
  db: DatabaseSync,
  scopedKey: string,
  legacyKey: string,
): string | null {
  try {
    const stmt = db.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`);
    const row = stmt.get(scopedKey) as { val?: string } | undefined;
    const sha = parseStoredHeadVal(row?.val);
    if (sha) return sha;
    if (scopedKey !== legacyKey) {
      const legacyRow = stmt.get(legacyKey) as { val?: string } | undefined;
      return parseStoredHeadVal(legacyRow?.val);
    }
    return null;
  } catch {
    return null;
  }
}

function writeMetaHead(
  db: DatabaseSync,
  key: string,
  headSha: string,
  now: number,
  workDir?: string | null,
): void {
  const trimmed = headSha.trim();
  if (!VALID_GIT_SHA_RE.test(trimmed)) return;
  const normalized = normalizeWorkDir(workDir);
  const val = normalized ? JSON.stringify({ workDir: path.resolve(normalized), sha: trimmed }) : trimmed;
  try {
    db.prepare(
      `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    ).run(key, val, now);
  } catch {
    // Minimal test DB without kernel_meta table: skip silently.
  }
}

export function readDreamLastHeadSha(
  db: DatabaseSync,
  actorId: string,
  workDir?: string | null,
): string | null {
  return readMetaHead(db, dreamLastHeadMetaKey(actorId, workDir), dreamLastHeadMetaKey(actorId));
}

export function writeDreamLastHeadSha(
  db: DatabaseSync,
  actorId: string,
  headSha: string,
  now: number,
  workDir?: string | null,
): void {
  writeMetaHead(db, dreamLastHeadMetaKey(actorId, workDir), headSha, now, workDir);
}

export function readDreamLastAttemptHeadSha(
  db: DatabaseSync,
  actorId: string,
  workDir?: string | null,
): string | null {
  return readMetaHead(
    db,
    dreamLastAttemptHeadMetaKey(actorId, workDir),
    dreamLastAttemptHeadMetaKey(actorId),
  );
}

export function writeDreamLastAttemptHeadSha(
  db: DatabaseSync,
  actorId: string,
  headSha: string,
  now: number,
  workDir?: string | null,
): void {
  writeMetaHead(db, dreamLastAttemptHeadMetaKey(actorId, workDir), headSha, now, workDir);
}

export interface GitCmdResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  timedOut: boolean;
}

function execGitReadOnly(workDir: string, args: string[], timeoutMs: number): GitCmdResult {
  if (timeoutMs <= 20) {
    return { ok: false, status: null, stdout: '', timedOut: true };
  }
  const res = spawnSync('git', ['-C', workDir, ...args], {
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || (res.error === undefined && res.signal === 'SIGTERM');
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    timedOut,
  };
}

export interface GitHeadInfo {
  sha: string;
  commitEpochSec: number | null;
}

export function readGitHeadInfo(
  workDir: string | null | undefined,
  timeoutMs: number = GIT_CHECK_TIMEOUT_MS,
): GitHeadInfo | null {
  const normalized = normalizeWorkDir(workDir);
  if (!normalized || !isGitWorkDirOnDisk(normalized)) return null;
  const res = execGitReadOnly(normalized, ['log', '-n', '1', '--format=%H%x1f%ct', 'HEAD'], timeoutMs);
  if (!res.ok) return null;
  const trimmed = res.stdout.trim();
  const sep = trimmed.indexOf('\x1f');
  if (sep <= 0) return null;
  const sha = trimmed.slice(0, sep).trim();
  if (!VALID_GIT_SHA_RE.test(sha)) return null;
  const parsedCt = Number.parseInt(trimmed.slice(sep + 1).trim(), 10);
  return { sha, commitEpochSec: Number.isFinite(parsedCt) ? parsedCt : null };
}

export function hasGitEvolutionSinceLastDream(
  db: DatabaseSync,
  actorId: string,
  codebaseWorkDir: string | null | undefined,
  lastDreamAt: number,
  precomputedHead?: GitHeadInfo | null,
  preloaded?: { lastReviewedHead?: string | null; lastAttemptHead?: string | null },
): boolean {
  const normalized = normalizeWorkDir(codebaseWorkDir);
  if (!normalized) return false;

  const headInfo =
    precomputedHead !== undefined
      ? precomputedHead
      : isGitWorkDirOnDisk(normalized)
        ? readGitHeadInfo(normalized, GIT_CHECK_TIMEOUT_MS)
        : null;
  if (!headInfo) return false;

  const lastAttemptHead =
    preloaded && 'lastAttemptHead' in preloaded
      ? preloaded.lastAttemptHead
      : readDreamLastAttemptHeadSha(db, actorId, normalized);
  const lastReviewedHead =
    preloaded && 'lastReviewedHead' in preloaded
      ? preloaded.lastReviewedHead
      : readDreamLastHeadSha(db, actorId, normalized);
  const throttleBaseline = lastAttemptHead ?? lastReviewedHead;
  if (throttleBaseline) {
    return headInfo.sha !== throttleBaseline;
  }

  if (headInfo.commitEpochSec === null) return false;
  return headInfo.commitEpochSec > Math.floor(lastDreamAt / 1000);
}
