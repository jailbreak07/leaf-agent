import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PrivateFileError, readRegularFileStrictSync } from '../../platform/src/fs-atomic-private.ts';
import { resolveDefaultLocalDataDir } from '../../platform/src/paths.ts';
import { timingSafeEqualStr } from '../../platform/src/timing-safe.ts';
import type { ResolvedFeishuConfig } from './types.ts';

export type PairingHandler = (openId: string, chatId: string, text: string) => string | null;

export function maskFeishuOwnerId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 10) return trimmed;
  return `${trimmed.slice(0, 6)}***${trimmed.slice(-4)}`;
}

function resolvePairingRoot(
  config: Pick<ResolvedFeishuConfig, 'dataDir'>,
  dbPath: string | undefined,
): string {
  return dbPath && dbPath !== ':memory:' ? path.dirname(dbPath) : config.dataDir ?? resolveDefaultLocalDataDir();
}

export function readFeishuPairingToken(
  config: Pick<ResolvedFeishuConfig, 'appId' | 'dataDir'>,
  dbPath: string | undefined,
): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(config.appId)) return null;
  const root = resolvePairingRoot(config, dbPath);
  let dir = root;
  for (const component of ['vault', 'feishu', config.appId]) {
    dir = path.join(dir, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
      return null;
    }
  }
  const tokenFile = path.join(dir, 'pairing.token');
  const raw = readPrivateFile(tokenFile);
  if (!raw || !/^[0-9a-f]{32}$/.test(raw)) return null;
  return raw;
}

function readPrivateFile(file: string): string | null {
  try {
    return readRegularFileStrictSync(file, { minBytes: 1, maxBytes: 4096, forbiddenModeMask: 0o077 }).trim();
  } catch (err) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') return null;
    throw err;
  }
}

// Only for WS installations without a configured Owner. Keep secrets out of
// event logs, attachments, plugin health, and the shared inbox.
export function prepareFeishuPairing(
  config: ResolvedFeishuConfig,
  dbPath: string | undefined,
  onBound: (chatId: string) => void,
): PairingHandler {
  if (!/^[a-zA-Z0-9_-]+$/.test(config.appId)) throw new Error('Invalid Feishu App ID');
  const root = resolvePairingRoot(config, dbPath);
  let dir = root;
  for (const component of ['vault', 'feishu', config.appId]) {
    dir = path.join(dir, component);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
      throw new Error('Unsafe Feishu pairing directory');
    }
  }
  const ownerFile = path.join(dir, 'owner.json');
  const tokenFile = path.join(dir, 'pairing.token');
  const exclusive = { flag: 'wx', mode: 0o600, flush: true };

  function restore(): boolean {
    const raw = readPrivateFile(ownerFile);
    if (raw === null) return false;
    const { ownerOpenId, chatId } = JSON.parse(raw);
    if (typeof ownerOpenId !== 'string' || !/^ou_\S+$/.test(ownerOpenId) ||
        typeof chatId !== 'string' || !/^oc_\S+$/.test(chatId)) {
      throw new Error('Invalid Feishu Owner binding');
    }
    fs.rmSync(tokenFile, { force: true });
    config.ownerOpenId = ownerOpenId;
    onBound(chatId);
    return true;
  }

  if (!restore()) {
    const existing = readPrivateFile(tokenFile);
    if (existing === null) {
      fs.writeFileSync(tokenFile, randomBytes(16).toString('hex') + '\n', exclusive);
    } else if (!/^[0-9a-f]{32}$/.test(existing)) {
      throw new Error('Invalid Feishu pairing code file');
    }
    if (config.log) config.log('info', 'feishu.pairing.required', { tokenFile });
    else process.stderr.write(`飞书私聊配对码文件 ${tokenFile}\n`);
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

  return (openId, chatId, text) => {
    const command = /^\/pair(?:\s|$)/i.test(text);
    const nowMs = config.now();
    if (config.ownerOpenId) {
      if (!command) return null;
      // Once Owner is bound, silently consume `/pair` from any non-Owner in the tenant
      // (`''` = consumed with zero outbound API calls) to prevent tenant-wide send amplification.
      if (!openId || !timingSafeEqualStr(openId, config.ownerOpenId)) {
        return '';
      }
      return allowRateLimitedReply(`bound:${openId}`, nowMs)
        ? '此机器人已绑定，无法重复配对。'
        : '';
    }
    const code = /^\/pair\s+([0-9a-f]{32})$/i.exec(text)?.[1];
    if (code && /^ou_\S+$/.test(openId) && /^oc_\S+$/.test(chatId)) {
      if (restore()) {
        return openId === config.ownerOpenId && allowRateLimitedReply(`bound:${openId}`, nowMs)
          ? '此机器人已绑定，无法重复配对。'
          : '';
      }
      const local = readPrivateFile(tokenFile);
      if (local && timingSafeEqualStr(code.toLowerCase(), local)) {
        // Exclusive creation prevents concurrent clients from replacing an Owner.
        fs.writeFileSync(ownerFile, JSON.stringify({ ownerOpenId: openId, chatId }), exclusive);
        if (!restore()) throw new Error('Failed to persist Feishu Owner');
        return '配对成功。现在可以直接发送消息了。';
      }
    }
    if (!allowRateLimitedReply(`unpaired:${openId || chatId}`, nowMs)) {
      return '';
    }
    return '尚未配对。请在 Leaf 控制台「设置 → 飞书」或数据目录 vault/feishu/<App ID>/pairing.token 中获取配对码，私聊发送 /pair 配对码。';
  };
}
