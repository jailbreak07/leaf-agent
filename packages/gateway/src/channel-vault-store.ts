// Channel-agnostic private credential vault stored at `<dataDir>/vault/channels.json` (`0o600` in `0o700` dir).
// Keeps IM channel secrets strictly isolated from `settings.json`, SQLite, and agent-readable workspace roots.

import fs from 'node:fs';
import path from 'node:path';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../../platform/src/index.ts';

export const CHANNEL_VAULT_VERSION = 1;
export const CHANNEL_VAULT_MAX_BYTES = 256 * 1024;
const VALID_CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface ChannelVaultEntry {
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
  readonly updatedAt: number;
}

export interface ChannelVaultDocument {
  readonly version: 1;
  readonly channels: Record<string, ChannelVaultEntry>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) out[k] = v.map((item) => (isPlainRecord(item) ? cloneJsonRecord(item) : item));
    else if (isPlainRecord(v)) out[k] = cloneJsonRecord(v);
    else out[k] = v;
  }
  return out;
}

export function isValidChannelId(channelId: string): boolean {
  return VALID_CHANNEL_ID_RE.test(channelId);
}

function normalizeVaultEntry(raw: unknown): ChannelVaultEntry | null {
  if (!isPlainRecord(raw)) return null;
  const enabled = raw.enabled !== false;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? Math.floor(raw.updatedAt)
      : 0;
  if (isPlainRecord(raw.config)) {
    return {
      enabled,
      config: cloneJsonRecord(raw.config),
      updatedAt,
    };
  }
  // Gracefully tolerate flat per-channel objects `{ enabled, ...fields }`.
  const flatConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'enabled' || k === 'updatedAt' || v === undefined) continue;
    flatConfig[k] = v;
  }
  return {
    enabled,
    config: cloneJsonRecord(flatConfig),
    updatedAt,
  };
}

function ensurePrivateVaultDirSync(vaultDir: string): void {
  const isWin = process.platform === 'win32';
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(vaultDir);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw new PrivateFileError('PARENT_INVALID', vaultDir, `Unable to inspect channel vault directory: ${vaultDir}`, {
        errnoCode: code,
        cause: err,
      });
    }
  }
  if (!stat) {
    fs.mkdirSync(vaultDir, isWin ? { recursive: true } : { recursive: true, mode: 0o700 });
    stat = fs.lstatSync(vaultDir);
    if (!isWin) {
      fs.chmodSync(vaultDir, 0o700);
      stat = fs.lstatSync(vaultDir);
    }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PrivateFileError('PARENT_INVALID', vaultDir, `Channel vault directory must be a non-symlink directory: ${vaultDir}`);
  }
  if (!isWin && (stat.mode & 0o077) !== 0) {
    throw new PrivateFileError(
      'INSECURE_MODE',
      vaultDir,
      `Channel vault directory has insecure permissions (mode 0${(stat.mode & 0o777).toString(8)}): ${vaultDir}`,
      { mode: stat.mode & 0o777 },
    );
  }
}

export class ChannelVaultStore {
  readonly filePath: string;
  readonly vaultDir: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.vaultDir = path.dirname(this.filePath);
  }

  exists(): boolean {
    try {
      fs.lstatSync(this.filePath);
      return true;
    } catch {
      return false;
    }
  }

  read(): ChannelVaultDocument {
    let raw: string;
    try {
      raw = readRegularFileStrictSync(this.filePath, {
        maxBytes: CHANNEL_VAULT_MAX_BYTES,
        forbiddenModeMask: 0o077,
        forbidHardlinks: true,
      });
    } catch (err: unknown) {
      if (err instanceof PrivateFileError && err.code === 'ENOENT') {
        return { version: CHANNEL_VAULT_VERSION, channels: {} };
      }
      throw err;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      return { version: CHANNEL_VAULT_VERSION, channels: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err: unknown) {
      throw new Error(`Channel vault contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainRecord(parsed)) {
      throw new Error('Channel vault root must be a JSON object');
    }
    const rawChannels = isPlainRecord(parsed.channels) ? parsed.channels : {};
    const channels: Record<string, ChannelVaultEntry> = {};
    for (const [id, entry] of Object.entries(rawChannels)) {
      if (!isValidChannelId(id)) continue;
      const normalized = normalizeVaultEntry(entry);
      if (normalized) channels[id] = normalized;
    }
    return { version: CHANNEL_VAULT_VERSION, channels };
  }

  getChannel(channelId: string): ChannelVaultEntry | null {
    if (!isValidChannelId(channelId)) return null;
    return this.read().channels[channelId] ?? null;
  }

  writeDocument(doc: ChannelVaultDocument): void {
    ensurePrivateVaultDirSync(this.vaultDir);
    const sanitized: Record<string, ChannelVaultEntry> = {};
    for (const [id, entry] of Object.entries(doc.channels)) {
      if (!isValidChannelId(id)) continue;
      sanitized[id] = {
        enabled: entry.enabled !== false,
        config: cloneJsonRecord(entry.config),
        updatedAt: entry.updatedAt,
      };
    }
    const payload: ChannelVaultDocument = {
      version: CHANNEL_VAULT_VERSION,
      channels: sanitized,
    };
    writeAtomicPrivateFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: false,
      verifyParentStrict: true,
    });
  }

  upsertChannel(
    channelId: string,
    config: Record<string, unknown>,
    opts: { enabled?: boolean; nowMs?: number } = {},
  ): ChannelVaultEntry {
    if (!isValidChannelId(channelId)) {
      throw new Error(`Invalid channel id: ${channelId}`);
    }
    const current = this.read();
    const entry: ChannelVaultEntry = {
      enabled: opts.enabled !== false,
      config: cloneJsonRecord(config),
      updatedAt: opts.nowMs ?? Date.now(),
    };
    this.writeDocument({
      version: CHANNEL_VAULT_VERSION,
      channels: {
        ...current.channels,
        [channelId]: entry,
      },
    });
    return entry;
  }

  setChannelDisabled(channelId: string, nowMs: number = Date.now()): ChannelVaultEntry {
    return this.upsertChannel(channelId, {}, { enabled: false, nowMs });
  }

  deleteChannel(channelId: string): boolean {
    if (!isValidChannelId(channelId)) return false;
    if (!this.exists()) return false;
    const current = this.read();
    if (!Object.prototype.hasOwnProperty.call(current.channels, channelId)) {
      return false;
    }
    const nextChannels: Record<string, ChannelVaultEntry> = {};
    for (const [id, entry] of Object.entries(current.channels)) {
      if (id !== channelId) nextChannels[id] = entry;
    }
    this.writeDocument({
      version: CHANNEL_VAULT_VERSION,
      channels: nextChannels,
    });
    return true;
  }
}
