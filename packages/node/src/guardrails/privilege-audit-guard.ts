// Guardrail 3: Tier 3/4 Touch ID / session TTL / Panic Stop + immutable 0600 JSONL audit log.

import fs from 'node:fs';
import path from 'node:path';
import {
  findSecretViolation,
  isWindowsPathLike,
  redactSecrets,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
} from '../../../platform/src/index.ts';
import type { CapabilityTier } from '../scan/types.ts';

const NODE_AUDIT_LOG_FILE_MODE = 0o600;

export interface NodeAuditRecord {
  ts: number;
  isoTs: string;
  event: string;
  tier: CapabilityTier;
  capability: string;
  decision: 'allow' | 'deny' | 'panic_stop' | 'degraded';
  reason: string;
  actorId?: string;
  sessionId?: string;
  turnId?: string;
  touchIdVerified?: boolean;
  skipTouchId?: boolean;
}

export interface PrivilegedAccessGateOptions {
  auditLogPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export function resolveNodeAuditLogPath(opts: {
  auditLogPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (opts.auditLogPath?.trim()) {
    return resolveConfiguredPath(opts.auditLogPath.trim(), platform);
  }
  const dataDir = resolveDefaultLocalDataDir({
    platform,
    env,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
  return isWindowsPathLike(dataDir) || (platform === 'win32' && (process.platform === 'win32' || dataDir.includes('\\')))
    ? path.win32.join(dataDir, 'node-audit.jsonl')
    : path.posix.join(dataDir, 'node-audit.jsonl');
}

function sanitizeAuditRecord(record: NodeAuditRecord): NodeAuditRecord {
  const cleaned: NodeAuditRecord = {
    ...record,
    event: redactSecrets(record.event),
    capability: redactSecrets(record.capability),
    reason: redactSecrets(record.reason),
    ...(record.actorId !== undefined ? { actorId: redactSecrets(record.actorId) } : {}),
    ...(record.sessionId !== undefined ? { sessionId: redactSecrets(record.sessionId) } : {}),
    ...(record.turnId !== undefined ? { turnId: redactSecrets(record.turnId) } : {}),
  };
  if (findSecretViolation(cleaned, 'auditRecord')) {
    return {
      ts: record.ts,
      isoTs: record.isoTs,
      event: '[REDACTED_EVENT]',
      tier: record.tier,
      capability: '[REDACTED_CAPABILITY]',
      decision: record.decision,
      reason: '[REDACTED_REASON]',
    };
  }
  return cleaned;
}

function assertRegularAuditFileOrMissing(auditLogPath: string): fs.Stats | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(auditLogPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlink or non-regular audit log file at ${auditLogPath}`);
  }
  return st;
}

/**
 * Appends a single immutable JSONL audit record to `<dataDir>/node-audit.jsonl` (0600, O_APPEND, O_NOFOLLOW).
 */
export function appendNodeAuditRecord(auditLogPath: string, record: NodeAuditRecord): NodeAuditRecord {
  const safe = sanitizeAuditRecord(record);
  assertRegularAuditFileOrMissing(auditLogPath);
  const dir = path.dirname(auditLogPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const buf = Buffer.from(`${JSON.stringify(safe)}\n`, 'utf8');
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(auditLogPath, openFlags, NODE_AUDIT_LOG_FILE_MODE);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Refusing non-regular audit log file at ${auditLogPath}`);
    }
    if (process.platform !== 'win32') {
      try {
        fs.fchmodSync(fd, NODE_AUDIT_LOG_FILE_MODE);
      } catch {
        // ignore fchmod failure on special filesystems
      }
    }
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
  } finally {
    fs.closeSync(fd);
  }
  return safe;
}

export class PrivilegedAccessGate {
  readonly auditLogPath: string;
  private readonly now: () => number;
  private panicStopped = false;
  private panicReason: string | undefined;

  constructor(opts: PrivilegedAccessGateOptions = {}) {
    this.auditLogPath = resolveNodeAuditLogPath({
      auditLogPath: opts.auditLogPath,
      homeDir: opts.homeDir,
      env: opts.env,
      platform: opts.platform,
    });
    this.now = opts.now ?? (() => Date.now());
  }

  isPanicStopped(): boolean {
    return this.panicStopped;
  }

  getPanicReason(): string | undefined {
    return this.panicReason;
  }

  triggerPanicStop(reason = 'operator_panic_stop', actorId?: string): NodeAuditRecord {
    this.panicStopped = true;
    this.panicReason = redactSecrets(reason);
    const ts = this.now();
    return appendNodeAuditRecord(this.auditLogPath, {
      ts,
      isoTs: new Date(ts).toISOString(),
      event: 'privilege.panic_stop',
      tier: 'tier4DesktopControl',
      capability: '*',
      decision: 'panic_stop',
      reason: this.panicReason,
      ...(actorId ? { actorId } : {}),
    });
  }

  resetPanicStop(actorId?: string): NodeAuditRecord {
    this.panicStopped = false;
    this.panicReason = undefined;
    const ts = this.now();
    return appendNodeAuditRecord(this.auditLogPath, {
      ts,
      isoTs: new Date(ts).toISOString(),
      event: 'privilege.panic_reset',
      tier: 'tier4DesktopControl',
      capability: '*',
      decision: 'allow',
      reason: 'panic_stop_cleared',
      ...(actorId ? { actorId } : {}),
    });
  }

}
