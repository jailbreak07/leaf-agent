import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  resolveDefaultLocalDataDir,
  timingSafeEqualStr,
} from '../../platform/src/index.ts';
import type { ResolvedDingTalkConfig } from './types.ts';

export type DingTalkPairingHandler = (
  staffId: string,
  conversationId: string,
  text: string,
) => string | null;

const SAFE_CLIENT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const SAFE_ID_RE = /^\S{1,128}$/;
const PAIRING_TOKEN_RE = /^[0-9a-f]{32}$/;

export function maskDingTalkOwnerId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 8) return trimmed;
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

function resolvePairingRoot(
  config: Pick<ResolvedDingTalkConfig, 'dataDir'>,
  dbPath: string | undefined,
): string {
  return dbPath && dbPath !== ':memory:'
    ? path.dirname(dbPath)
    : config.dataDir ?? resolveDefaultLocalDataDir();
}

function readPrivateFile(file: string): string | null {
  try {
    return readRegularFileStrictSync(file, {
      minBytes: 1,
      maxBytes: 4096,
      forbiddenModeMask: 0o077,
    }).trim();
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function readDingTalkPairingToken(
  config: Pick<ResolvedDingTalkConfig, 'clientId' | 'dataDir'>,
  dbPath: string | undefined,
): string | null {
  if (!SAFE_CLIENT_ID_RE.test(config.clientId)) return null;
  const root = resolvePairingRoot(config, dbPath);
  let dir = root;
  for (const component of ['vault', 'dingtalk', config.clientId]) {
    dir = path.join(dir, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      return null;
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))
    ) {
      return null;
    }
  }
  const raw = readPrivateFile(path.join(dir, 'pairing.token'));
  if (!raw || !PAIRING_TOKEN_RE.test(raw)) return null;
  return raw;
}

/**
 * Single-Owner DM pairing gate for DingTalk Stream installations without an explicit
 * `ownerStaffId`. DingTalk's QR bot registration returns `client_id` + `client_secret`
 * without a user identity, so `/pair <32-hex>` binds the authorized Owner safely.
 */
export function prepareDingTalkPairing(
  config: ResolvedDingTalkConfig,
  dbPath: string | undefined,
  onBound: (staffId: string, conversationId: string) => void,
): DingTalkPairingHandler {
  if (!SAFE_CLIENT_ID_RE.test(config.clientId)) {
    throw new Error('Invalid DingTalk Client ID');
  }
  const root = resolvePairingRoot(config, dbPath);
  let dir = root;
  for (const component of ['vault', 'dingtalk', config.clientId]) {
    dir = path.join(dir, component);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))
    ) {
      throw new Error('Unsafe DingTalk pairing directory');
    }
  }
  const ownerFile = path.join(dir, 'owner.json');
  const tokenFile = path.join(dir, 'pairing.token');
  const exclusive = { flag: 'wx', mode: 0o600, flush: true } as const;

  function restore(): boolean {
    const raw = readPrivateFile(ownerFile);
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as { ownerStaffId?: unknown; conversationId?: unknown };
    if (
      typeof parsed.ownerStaffId !== 'string' ||
      !SAFE_ID_RE.test(parsed.ownerStaffId) ||
      typeof parsed.conversationId !== 'string' ||
      !SAFE_ID_RE.test(parsed.conversationId)
    ) {
      throw new Error('Invalid DingTalk Owner binding');
    }
    fs.rmSync(tokenFile, { force: true });
    config.ownerStaffId = parsed.ownerStaffId;
    onBound(parsed.ownerStaffId, parsed.conversationId);
    return true;
  }

  if (!restore()) {
    const existing = readPrivateFile(tokenFile);
    if (existing === null) {
      fs.writeFileSync(tokenFile, `${randomBytes(16).toString('hex')}\n`, exclusive);
    } else if (!PAIRING_TOKEN_RE.test(existing)) {
      throw new Error('Invalid DingTalk pairing code file');
    }
    config.log?.('info', 'dingtalk.pairing.required', { tokenFile });
  }

  const PAIRING_REPLY_COOLDOWN_MS = 60_000;
  const MAX_PAIRING_RATE_ENTRIES = 256;
  const lastReplyAtBySender = new Map<string, number>();

  function allowRateLimitedReply(senderKey: string, nowMs: number): boolean {
    const key = senderKey || '_anon';
    const prev = lastReplyAtBySender.get(key);
    if (prev !== undefined && nowMs - prev < PAIRING_REPLY_COOLDOWN_MS) {
      return false;
    }
    if (lastReplyAtBySender.has(key)) {
      lastReplyAtBySender.delete(key);
    } else if (lastReplyAtBySender.size >= MAX_PAIRING_RATE_ENTRIES) {
      const oldest = lastReplyAtBySender.keys().next().value;
      if (oldest !== undefined) lastReplyAtBySender.delete(oldest);
    }
    lastReplyAtBySender.set(key, nowMs);
    return true;
  }

  return (staffId, conversationId, text) => {
    const command = /^\/pair(?:\s|$)/i.test(text);
    const nowMs = config.now();
    if (config.ownerStaffId) {
      if (!command) return null;
      if (!staffId || !timingSafeEqualStr(staffId, config.ownerStaffId)) {
        return '';
      }
      return allowRateLimitedReply(`bound:${staffId}`, nowMs)
        ? '此机器人已绑定，无法重复配对。'
        : '';
    }

    const code = /^\/pair\s+([0-9a-f]{32})$/i.exec(text)?.[1];
    if (code && SAFE_ID_RE.test(staffId) && SAFE_ID_RE.test(conversationId)) {
      if (restore()) {
        return staffId === config.ownerStaffId && allowRateLimitedReply(`bound:${staffId}`, nowMs)
          ? '此机器人已绑定，无法重复配对。'
          : '';
      }
      const local = readPrivateFile(tokenFile);
      if (local && timingSafeEqualStr(code.toLowerCase(), local)) {
        fs.writeFileSync(
          ownerFile,
          JSON.stringify({ ownerStaffId: staffId, conversationId }),
          exclusive,
        );
        if (!restore()) throw new Error('Failed to persist DingTalk Owner');
        return '配对成功。现在可以直接发送消息了。';
      }
    }

    if (!allowRateLimitedReply(`unpaired:${staffId || conversationId}`, nowMs)) {
      return '';
    }
    return '尚未配对。请在 Leaf 控制台「设置 → 外部消息通道 → 钉钉」获取配对码，并私聊发送 /pair 配对码。';
  };
}
