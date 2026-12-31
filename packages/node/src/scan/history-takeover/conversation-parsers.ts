import fs from 'node:fs';
import path from 'node:path';
import { readOpenCodeSqliteHistory } from '../../../../store/src/index.ts';
import { joinPathForHost, resolvePlatformUserDirs, stripUtf8Bom } from '../platform-paths.ts';
import {
  isPathContained,
  readBoundedJsonlLines,
  resolveSafeFileWithinRoot,
  walkAllowedFiles,
} from './fs-scan.ts';
import {
  asNonEmptyString,
  cleanHumanUserText,
  extractTextFromContent,
  parseTimestampMs,
  pushWarning,
  truncateUnicodeSafe,
} from './redaction.ts';
import {
  MAX_JSON_FILE_BYTES,
  resolveTakeoverSessionDir,
  type RawUserMessage,
  type TakeoverSourceStats,
} from './types.ts';

export async function scanConversationHistory(
  historySource: 'agy' | 'agy-ide' | 'gemini',
  includeBrain: boolean,
  includeConversations: boolean,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const brainDir = resolveTakeoverSessionDir(
    historySource === 'agy' ? 'agy-brain' : 'agy-ide-brain',
    homeDir,
    env,
    platform,
  );
  const convDir = resolveTakeoverSessionDir(historySource, homeDir, env, platform);
  const empty = { files: [], skipped: 0 };
  const brainWalk = !includeBrain
    ? empty
    : await walkAllowedFiles(brainDir, {
        homeDir,
        platform,
        cutoffMs,
        signal,
        // Prefer compact `transcript.jsonl` under brain/<id>/.system_generated/logs/
        acceptFile: (relPosix, base) =>
          base === 'transcript.jsonl' && relPosix.includes('/.system_generated/logs/'),
        warnings,
      });

  const convWalk = !includeConversations
    ? empty
    : await walkAllowedFiles(convDir, {
        homeDir,
        platform,
        cutoffMs,
        signal,
        // Strictly skip binary sqlite `.db`/`.db-wal`/`.pb` files
        acceptFile: (rel, base) => {
          if (historySource === 'gemini') return /(?:^|\/)chats\/session-.*\.jsonl?$/i.test(rel);
          const lower = base.toLowerCase();
          if (lower.endsWith('.pb')) pushWarning(warnings, `${historySource} 含无法提取用户提问的二进制会话`);
          return lower.endsWith('.json') || lower.endsWith('.jsonl');
        },
        warnings,
      });

  const messages: RawUserMessage[] = [];
  let scannedFiles = 0;
  let skippedFiles = brainWalk.skipped + convWalk.skipped;

  const parseAgyRecord = (
    rec: Record<string, unknown>,
    fallbackMs: number,
    sessionId: string,
    sessionCwd: { value: string | null },
  ): void => {
    const cwd =
      asNonEmptyString(rec.cwd) ??
      asNonEmptyString(rec.workspace) ??
      asNonEmptyString(rec.workspacePath) ??
      asNonEmptyString(rec.workspaceDir);
    if (cwd) sessionCwd.value = cwd;

    const recType = typeof rec.type === 'string' ? rec.type.toUpperCase() : '';
    const source = typeof rec.source === 'string' ? rec.source.toUpperCase() : '';
    const role = typeof rec.role === 'string' ? rec.role.toLowerCase() : '';

    const isUserStep =
      (historySource === 'gemini' && recType === 'USER' && !role) ||
      (recType === 'USER_INPUT' && !source.startsWith('SYSTEM') && !source.startsWith('TOOL')) ||
      (role === 'user' && recType !== 'PLANNER_RESPONSE' && recType !== 'GENERIC');
    if (!isUserStep) return;

    const text = extractTextFromContent(rec.content ?? rec.text ?? rec.message);
    if (!text) return;

    const ts = parseTimestampMs(rec.created_at ?? rec.timestamp ?? rec.createdAt, fallbackMs);
    if (ts < cutoffMs) return;

    messages.push({
      source: historySource,
      timestampMs: ts,
      text,
      cwd: cwd ?? sessionCwd.value,
      sessionId,
    });
  };

  for (const file of brainWalk.files) {
    signal?.throwIfAborted();
    scannedFiles += 1;
    const relFromBrain = path.relative(brainDir, file.filePath).replace(/\\/g, '/');
    const sessionId = truncateUnicodeSafe(relFromBrain.split('/')[0] || 'agy', 32, '');
    const sessionCwd = { value: null as string | null };
    let badLines = 0;

    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          parseAgyRecord(parsed as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
        } catch {
          badLines += 1;
        }
      },
      warnings,
      signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s) in agy transcript`);
    }
  }

  for (const file of convWalk.files) {
    signal?.throwIfAborted();
    scannedFiles += 1;
    const lower = file.filePath.toLowerCase();
    const sessionId = truncateUnicodeSafe(path.basename(file.filePath, path.extname(file.filePath)), 32, '');
    const sessionCwd = { value: null as string | null };

    if (lower.endsWith('.jsonl')) {
      let badLines = 0;
      const res = await readBoundedJsonlLines(
        file.realPath,
        file.size,
        (line) => {
          try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            parseAgyRecord(parsed as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          } catch {
            badLines += 1;
          }
        },
        warnings,
        signal,
      );
      if (res.binarySkipped) skippedFiles += 1;
      if (badLines > 0) {
        pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
      }
      continue;
    }

    // Structured JSON conversation file (capped size)
    if (file.size > MAX_JSON_FILE_BYTES) {
      pushWarning(warnings, `Skipped oversized agy conversation JSON`);
      skippedFiles += 1;
      continue;
    }
    try {
      const rawBuf = await fs.promises.readFile(file.realPath);
      if (rawBuf.subarray(0, Math.min(rawBuf.length, 4096)).includes(0)) {
        skippedFiles += 1;
        continue;
      }
      const parsed = JSON.parse(stripUtf8Bom(rawBuf.toString('utf8')));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            parseAgyRecord(item as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const topCwd =
          asNonEmptyString(obj.cwd) ??
          asNonEmptyString(obj.workspace) ??
          asNonEmptyString(obj.workspacePath);
        if (topCwd) sessionCwd.value = topCwd;
        const list = Array.isArray(obj.messages)
          ? obj.messages
          : Array.isArray(obj.steps)
            ? obj.steps
            : Array.isArray(obj.turns)
              ? obj.turns
              : [obj];
        for (const item of list) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            parseAgyRecord(item as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          }
        }
      }
    } catch {
      pushWarning(warnings, `Skipped unreadable agy conversation JSON`);
      skippedFiles += 1;
    }
  }

  return {
    messages,
    stats: {
      source: historySource,
      scannedFiles,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

export async function scanOpenCodeHistory(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const { xdgData } = resolvePlatformUserDirs(homeDir, env, platform);
  const opencodeRoot = joinPathForHost(xdgData, 'opencode');
  const opencodeDbPath = joinPathForHost(opencodeRoot, 'opencode.db');
  const storageDir = joinPathForHost(opencodeRoot, 'storage');
  const sessionDir = joinPathForHost(storageDir, 'session');
  const messageDir = joinPathForHost(storageDir, 'message');
  const partDir = joinPathForHost(storageDir, 'part');

  const messages: RawUserMessage[] = [];
  const seenMessageIds = new Set<string>();
  let sqliteScannedFiles = 0;
  let sqliteSkippedFiles = 0;

  let realOpenCodeRoot: string | null = null;
  try {
    if (fs.lstatSync(opencodeRoot).isDirectory()) {
      realOpenCodeRoot = fs.realpathSync(opencodeRoot);
    }
  } catch {
    realOpenCodeRoot = null;
  }

  if (realOpenCodeRoot) {
    signal?.throwIfAborted();
    const safeDb = resolveSafeFileWithinRoot(opencodeDbPath, realOpenCodeRoot, homeDir, platform, warnings);
    if (safeDb) {
      sqliteScannedFiles += 1;
      const sqliteResult = readOpenCodeSqliteHistory(safeDb.realPath, {
        cutoffMs,
        fallbackTimestampMs: safeDb.stat.mtimeMs,
      });
      for (const warning of sqliteResult.warnings) {
        pushWarning(warnings, warning);
      }
      if (sqliteResult.warnings.some((w) => w.includes('unreadable OpenCode SQLite database'))) {
        sqliteSkippedFiles += 1;
      }
      for (const row of sqliteResult.messages) {
        const cleanedBlocks: string[] = [];
        for (const block of row.textBlocks) {
          const cleaned = cleanHumanUserText(block);
          if (cleaned) cleanedBlocks.push(cleaned);
        }
        if (cleanedBlocks.length === 0) continue;
        seenMessageIds.add(row.id);
        messages.push({
          source: 'opencode',
          timestampMs: row.timestampMs,
          text: cleanedBlocks.join('\n'),
          cwd: row.cwd,
          sessionId: row.sessionId ? truncateUnicodeSafe(row.sessionId, 32, '') : undefined,
        });
      }
    }
  }

  let realPartRoot: string | null = null;
  try {
    if (fs.lstatSync(partDir).isDirectory()) {
      realPartRoot = fs.realpathSync(partDir);
    }
  } catch {
    realPartRoot = null;
  }

  const readOpenCodeUserParts = async (messageId: string): Promise<string | null> => {
    if (!realPartRoot || !messageId || messageId.includes('/') || messageId.includes('\\') || messageId.includes('..')) {
      return null;
    }
    const msgPartDir = path.join(partDir, messageId);
    let entries: fs.Dirent[];
    try {
      if (!fs.lstatSync(msgPartDir).isDirectory()) return null;
      const realMsgPartDir = fs.realpathSync(msgPartDir);
      if (!isPathContained(realMsgPartDir, realPartRoot, platform)) {
        pushWarning(warnings, `Skipped symlinked OpenCode part directory: ${messageId}`);
        return null;
      }
      entries = fs.readdirSync(msgPartDir, { withFileTypes: true });
    } catch {
      return null;
    }

    const partNames = entries
      .filter((e) => e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
      .sort();

    const texts: string[] = [];
    for (const partName of partNames) {
      const safe = resolveSafeFileWithinRoot(
        path.join(msgPartDir, partName),
        realPartRoot,
        homeDir,
        platform,
        warnings,
      );
      if (!safe || safe.stat.size > MAX_JSON_FILE_BYTES) continue;
      try {
        const part = JSON.parse(stripUtf8Bom(await fs.promises.readFile(safe.realPath, 'utf8'))) as Record<string, unknown>;
        if (part.synthetic === true || part.ignored === true) continue;
        const pType = typeof part.type === 'string' ? part.type.toLowerCase() : '';
        if (pType !== 'text' && pType !== 'input_text') continue;
        const cleaned = typeof part.text === 'string' ? cleanHumanUserText(part.text) : null;
        if (cleaned) texts.push(cleaned);
      } catch {
        // ignore malformed part json
      }
    }
    return texts.length > 0 ? texts.join('\n') : null;
  };

  const sessionWalk = await walkAllowedFiles(sessionDir, {
    homeDir,
    platform,
    cutoffMs: 0,
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.json'),
    warnings,
  });
  const msgWalk = await walkAllowedFiles(messageDir, {
    homeDir,
    platform,
    cutoffMs,
    signal,
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.json'),
    warnings,
  });

  const sessionCwdById = new Map<string, string>();
  for (const sf of sessionWalk.files) {
    if (sf.size > MAX_JSON_FILE_BYTES) continue;
    try {
      const parsed = JSON.parse(stripUtf8Bom(await fs.promises.readFile(sf.realPath, 'utf8'))) as Record<string, unknown>;
      const sid = asNonEmptyString(parsed.id) ?? path.basename(sf.filePath, '.json');
      const dir = asNonEmptyString(parsed.directory) ?? asNonEmptyString(parsed.cwd);
      if (sid && dir) sessionCwdById.set(sid, dir);
    } catch {
      // ignore invalid session json
    }
  }

  let skippedFiles = sqliteSkippedFiles + sessionWalk.skipped + msgWalk.skipped;

  for (const mf of msgWalk.files) {
    if (mf.size > MAX_JSON_FILE_BYTES) {
      skippedFiles += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(stripUtf8Bom(await fs.promises.readFile(mf.realPath, 'utf8'))) as Record<string, unknown>;
      const role = typeof parsed.role === 'string' ? parsed.role.toLowerCase() : '';
      if (role !== 'user') continue;
      const mid = asNonEmptyString(parsed.id) ?? path.basename(mf.filePath, '.json');
      if (seenMessageIds.has(mid)) continue;
      // Read real human text parts from storage/part/<mid>/*.json; never fall back to LLM-generated summary.title.
      const partText = await readOpenCodeUserParts(mid);
      const text = partText ?? extractTextFromContent(parsed.content ?? parsed.text);
      if (!text) continue;
      const timeObj =
        parsed.time && typeof parsed.time === 'object' ? (parsed.time as Record<string, unknown>) : null;
      const ts = parseTimestampMs(timeObj?.created ?? parsed.timestamp, mf.mtimeMs);
      if (ts < cutoffMs) continue;
      const sid = asNonEmptyString(parsed.sessionID) ?? asNonEmptyString(parsed.sessionId) ?? undefined;
      const cwd =
        asNonEmptyString(parsed.cwd) ??
        (sid ? sessionCwdById.get(sid) ?? null : null);
      seenMessageIds.add(mid);
      messages.push({
        source: 'opencode',
        timestampMs: ts,
        text,
        cwd,
        sessionId: sid ? truncateUnicodeSafe(sid, 32, '') : undefined,
      });
    } catch {
      skippedFiles += 1;
    }
  }

  return {
    messages,
    stats: {
      source: 'opencode',
      scannedFiles: sqliteScannedFiles + msgWalk.files.length,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}
