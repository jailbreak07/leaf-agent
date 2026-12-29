import fs from 'node:fs';
import path from 'node:path';
import {
  findSecretViolation as findPlatformSecretViolation,
  isSecretKeyName,
  withFileLockSync,
  withFsRetrySync,
} from '../../platform/src/index.ts';
import { atomicWriteFile } from './atomic-write-sync.ts';

export const MAX_SETTINGS_KEYS = 256;
export const MAX_SETTINGS_JSON_BYTES = 64 * 1024;
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const isPrototypePollutionKey = (key: string): boolean => PROTOTYPE_POLLUTION_KEYS.has(key);

export function findPrototypePollutionKey(value: unknown, keyPath = '', seen = new WeakSet<object>()): string | null {
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPrototypePollutionKey(value[i], `${keyPath}[${i}]`, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const k of Object.keys(value as Record<string, unknown>)) {
    const nextPath = keyPath ? `${keyPath}.${k}` : k;
    if (isPrototypePollutionKey(k)) return `Setting key "${nextPath}" is not allowed`;
    const hit = findPrototypePollutionKey((value as Record<string, unknown>)[k], nextPath, seen);
    if (hit) return hit;
  }
  return null;
}

const settingsError = (status: number, code: string, message: string, cause?: unknown) =>
  Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { status, code });

const getErrnoCode = (err: unknown): string =>
  err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';

export interface RuntimeSettingsFsOps {
  lstatSync: typeof fs.lstatSync;
  openSync: typeof fs.openSync;
  fstatSync: typeof fs.fstatSync;
  readFileSync: typeof fs.readFileSync;
  closeSync: typeof fs.closeSync;
}

export interface RuntimeSettingsStoreOptions {
  fsOps?: Partial<RuntimeSettingsFsOps>;
  retryAttempts?: number;
  retryBaseDelayMs?: number;
  /** Invoked when a disk read observes an external creation, update, or deletion of settings.json. */
  onExternalReload?: (data: Record<string, unknown>) => void;
}

const SETTINGS_FORBIDDEN_AUTH_KEY_RE =
  /(?:^|[_.\-/])(secret|token|auth[_-]?header|authorization|bearer|cookie|oauth|session[_-]?key|refresh[_-]?key)(?:$|[_.\-/])/i;

const SAFE_SETTINGS_KEYS = new Set([
  'session_id',
  'session_timeout_ms',
  'session_ttl_ms',
  'refresh_interval_ms',
  'refresh_ms',
]);

function normalizeSettingsKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
}

function isForbiddenSettingsKey(key: string): boolean {
  const normalized = normalizeSettingsKey(key);
  const lowerSnake = normalized.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (SAFE_SETTINGS_KEYS.has(lowerSnake)) return false;
  return isSecretKeyName(key) || SETTINGS_FORBIDDEN_AUTH_KEY_RE.test(normalized);
}

function findForbiddenSettingsKeyPath(
  value: unknown,
  keyPath: string,
  seen = new WeakSet<object>(),
): string | null {
  if (keyPath && isForbiddenSettingsKey(keyPath)) {
    return `Setting key "${keyPath}" looks like a secret; secrets must never be persisted in runtime settings`;
  }
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenSettingsKeyPath(value[i], `${keyPath}[${i}]`, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = keyPath ? `${keyPath}.${k}` : k;
    if (isForbiddenSettingsKey(k)) {
      return `Setting key "${nextPath}" looks like a secret; secrets must never be persisted in runtime settings`;
    }
    const hit = findForbiddenSettingsKeyPath(v, nextPath, seen);
    if (hit) return hit;
  }
  return null;
}

export function findSecretViolation(value: unknown, keyPath = ''): string | null {
  return (
    findForbiddenSettingsKeyPath(value, keyPath) ??
    findPlatformSecretViolation(value, keyPath || 'value')
  );
}

/**
 * Isolated, atomic, non-secret JSON store for runtime hot-config settings
 * (e.g. UI/model preferences, contextWindow, feature flags).
 * Reloads automatically on external mtime changes without restarting Gateway.
 */
export class RuntimeSettingsStore {
  readonly filePath: string;
  private readonly fsOps: RuntimeSettingsFsOps;
  private readonly retryOpts: { maxAttempts: number; baseDelayMs: number };
  private readonly onExternalReload?: (data: Record<string, unknown>) => void;
  private cachedMtimeMs = -1;
  private cachedCtimeMs = -1;
  private cachedSize = -1;
  private cachedIno = -1;
  private cachedRawText: string | null = null;
  private hasObservedDiskState = false;
  private lastObservedExisted = false;
  private _reloadEpoch = 0;
  private cachedData: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  private writeLockDepth = 0;

  constructor(filePath: string, opts: RuntimeSettingsStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.onExternalReload = opts.onExternalReload;
    this.fsOps = {
      lstatSync: opts.fsOps?.lstatSync ?? fs.lstatSync,
      openSync: opts.fsOps?.openSync ?? fs.openSync,
      fstatSync: opts.fsOps?.fstatSync ?? fs.fstatSync,
      readFileSync: opts.fsOps?.readFileSync ?? fs.readFileSync,
      closeSync: opts.fsOps?.closeSync ?? fs.closeSync,
    };
    this.retryOpts = {
      maxAttempts: Math.max(1, opts.retryAttempts ?? 4),
      baseDelayMs: Math.max(5, opts.retryBaseDelayMs ?? 15),
    };
  }

  /** Monotonically increments whenever a read observes an external disk change (never by our own setPatch). */
  get reloadEpoch(): number {
    return this._reloadEpoch;
  }

  private notifyExternalReload(data: Record<string, unknown>): void {
    this._reloadEpoch += 1;
    this.onExternalReload?.(data);
  }

  private resetCache(): void {
    this.cachedData = Object.create(null) as Record<string, unknown>;
    this.cachedMtimeMs = -1;
    this.cachedCtimeMs = -1;
    this.cachedSize = -1;
    this.cachedIno = -1;
    this.cachedRawText = null;
  }

  private handleMissingFile(): Record<string, unknown> {
    const externallyDeleted = this.hasObservedDiskState && this.lastObservedExisted;
    this.resetCache();
    this.hasObservedDiskState = true;
    this.lastObservedExisted = false;
    if (externallyDeleted) {
      this.notifyExternalReload({});
    }
    return {};
  }

  /**
   * Strict read: returns `{}` ONLY on `ENOENT`.
   * Retries transient I/O errors (`EBUSY`/`EPERM`/`EACCES`/concurrent rename inode changes),
   * and fails closed (throws structured HTTP error) on persistent I/O errors, symlinks,
   * non-regular files, or invalid/truncated/non-object JSON.
   */
  readAllStrict(opts: { bypassCache?: boolean } = {}): Record<string, unknown> {
    const bypassCache = opts.bypassCache === true;
    try {
      return withFsRetrySync(() => {
        let stat: fs.Stats;
        try {
          stat = this.fsOps.lstatSync(this.filePath);
        } catch (err) {
          if (getErrnoCode(err) === 'ENOENT') {
            return this.handleMissingFile();
          }
          throw err;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw settingsError(403, 'FORBIDDEN', 'Refusing to read symlink or non-regular settings file');
        }
        if (
          !bypassCache &&
          this.cachedMtimeMs >= 0 &&
          stat.mtimeMs === this.cachedMtimeMs &&
          stat.ctimeMs === this.cachedCtimeMs &&
          stat.size === this.cachedSize &&
          stat.ino === this.cachedIno
        ) {
          return { ...this.cachedData };
        }

        let fd: number;
        try {
          fd = this.fsOps.openSync(this.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        } catch (err) {
          const code = getErrnoCode(err);
          if (code === 'ENOENT') {
            return this.handleMissingFile();
          }
          if (code === 'ELOOP') {
            throw settingsError(403, 'FORBIDDEN', 'Refusing to read symlink settings file', err);
          }
          throw err;
        }

        let rawText: string;
        let fstat: fs.Stats;
        try {
          fstat = this.fsOps.fstatSync(fd);
          if (!fstat.isFile()) {
            throw settingsError(403, 'FORBIDDEN', 'Refusing to read non-regular settings file');
          }
          if (fstat.dev !== stat.dev || fstat.ino !== stat.ino) {
            // Concurrent atomic rename between lstat and open: mark retryable as EBUSY.
            throw Object.assign(new Error('Settings inode changed during read'), { code: 'EBUSY' });
          }
          rawText = this.fsOps.readFileSync(fd, 'utf8');
        } finally {
          try { this.fsOps.closeSync(fd); } catch { /* ignore */ }
        }

        let raw: unknown;
        try {
          raw = JSON.parse(rawText) as unknown;
        } catch (err) {
          throw settingsError(409, 'SETTINGS_CORRUPT', 'Existing settings file contains invalid JSON; refusing to overwrite', err);
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw settingsError(409, 'SETTINGS_CORRUPT', 'Existing settings file must be a JSON object; refusing to overwrite');
        }

        const clean = Object.create(null) as Record<string, unknown>;
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (!isPrototypePollutionKey(k)) clean[k] = v;
        }
        const prevObserved = this.hasObservedDiskState;
        const prevExisted = this.lastObservedExisted;
        const prevMtimeMs = this.cachedMtimeMs;
        const prevCtimeMs = this.cachedCtimeMs;
        const prevSize = this.cachedSize;
        const prevIno = this.cachedIno;
        const prevRawText = this.cachedRawText;

        this.cachedData = clean;
        this.cachedRawText = rawText;
        this.cachedMtimeMs = fstat.mtimeMs;
        this.cachedCtimeMs = fstat.ctimeMs;
        this.cachedSize = fstat.size;
        this.cachedIno = fstat.ino;
        this.hasObservedDiskState = true;
        this.lastObservedExisted = true;

        const statChanged =
          prevMtimeMs >= 0 &&
          (fstat.mtimeMs !== prevMtimeMs ||
            fstat.ctimeMs !== prevCtimeMs ||
            fstat.size !== prevSize ||
            fstat.ino !== prevIno);
        const contentChanged = prevRawText !== rawText;
        if (prevObserved && (!prevExisted || statChanged || contentChanged)) {
          this.notifyExternalReload({ ...this.cachedData });
        }
        return { ...this.cachedData };
      }, this.retryOpts);
    } catch (err) {
      if (err instanceof Error && 'status' in err && 'code' in err) {
        throw err;
      }
      const code = getErrnoCode(err) || 'IO_ERROR';
      const detail = err instanceof Error ? err.message : String(err);
      throw settingsError(503, 'SETTINGS_UNAVAILABLE', `Failed to read runtime settings (${code}): ${detail}`, err);
    }
  }

  readAll(): Record<string, unknown> {
    try {
      return this.readAllStrict();
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? (err as { status?: unknown }).status : undefined;
      if (status === 403) return {};
      return this.cachedMtimeMs >= 0 ? { ...this.cachedData } : {};
    }
  }

  private ensureSafeDirForLock(): void {
    const dir = path.dirname(this.filePath);
    let dirStat: fs.Stats | null = null;
    try {
      dirStat = fs.lstatSync(dir);
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') throw err;
      fs.mkdirSync(dir, { recursive: true });
      dirStat = fs.lstatSync(dir);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw settingsError(403, 'FORBIDDEN', 'Refusing symlink directory');
    }
    for (const target of [this.filePath, `${this.filePath}.lock`]) {
      try {
        const fileStat = fs.lstatSync(target);
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
          throw settingsError(403, 'FORBIDDEN', 'Refusing to overwrite symlink or non-regular file');
        }
      } catch (err) {
        if (err instanceof Error && 'status' in err && 'code' in err) throw err;
        // Ignore ENOENT or transient errors here; readAllStrict / atomicWriteFile handle them with retries.
      }
    }
  }

  /**
   * Serializes read-modify-write operations on `settings.json` across processes via `${filePath}.lock`.
   * Re-entrant within the same store instance so callers can wrap read + merge + `setPatch` atomically.
   */
  withWriteLock<T>(fn: () => T): T {
    if (this.writeLockDepth > 0) return fn();
    this.ensureSafeDirForLock();
    const lockPath = `${this.filePath}.lock`;
    return withFileLockSync(
      lockPath,
      () => {
        this.writeLockDepth += 1;
        try {
          return fn();
        } finally {
          this.writeLockDepth -= 1;
        }
      },
      {
        mode: 0o600,
        onTimeout: (resolvedLockPath, timeoutMs) =>
          settingsError(
            503,
            'SETTINGS_LOCK_TIMEOUT',
            `Timed out after ${timeoutMs}ms waiting for settings lock ${resolvedLockPath}`,
          ),
      },
    );
  }

  setPatch(patch: Record<string, unknown>, replace = false): Record<string, unknown> {
    for (const [k, v] of Object.entries(patch)) {
      if (isPrototypePollutionKey(k)) throw settingsError(400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
      const protoHit = findPrototypePollutionKey(v, k);
      if (protoHit) throw settingsError(400, 'BAD_REQUEST', protoHit);
      const violation = findSecretViolation(v, k);
      if (violation) throw settingsError(400, 'SECRET_NOT_ALLOWED', violation);
    }

    return this.withWriteLock(() => {
      const base = replace ? {} : this.readAllStrict({ bypassCache: true });
      const next = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(base)) if (!isPrototypePollutionKey(k)) next[k] = v;
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k];
        else next[k] = v;
      }
      if (Object.keys(next).length > MAX_SETTINGS_KEYS) {
        throw settingsError(413, 'PAYLOAD_TOO_LARGE', `Persisted settings exceed maximum key limit (${MAX_SETTINGS_KEYS})`);
      }
      const serialized = `${JSON.stringify(next, null, 2)}\n`;
      if (Buffer.byteLength(serialized, 'utf8') > MAX_SETTINGS_JSON_BYTES) {
        throw settingsError(413, 'PAYLOAD_TOO_LARGE', `Persisted settings exceed maximum size (${MAX_SETTINGS_JSON_BYTES} bytes)`);
      }

      atomicWriteFile(path.dirname(this.filePath), path.basename(this.filePath), serialized);
      this.cachedData = next;
      this.cachedRawText = serialized;
      this.hasObservedDiskState = true;
      this.lastObservedExisted = true;
      try {
        const writtenStat = withFsRetrySync(() => this.fsOps.lstatSync(this.filePath), this.retryOpts);
        this.cachedMtimeMs = writtenStat.mtimeMs;
        this.cachedCtimeMs = writtenStat.ctimeMs;
        this.cachedSize = writtenStat.size;
        this.cachedIno = writtenStat.ino;
      } catch {
        this.cachedMtimeMs = -1;
        this.cachedCtimeMs = -1;
        this.cachedSize = -1;
        this.cachedIno = -1;
      }
      return { ...next };
    });
  }
}
