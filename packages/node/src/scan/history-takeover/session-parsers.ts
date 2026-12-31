import path from 'node:path';
import { peekJsonlMatchesCwdFilter, readBoundedJsonlLines, walkAllowedFiles } from './fs-scan.ts';
import {
  addTouchedFile,
  asNonEmptyString,
  cleanHumanUserText,
  extractAssistantTextFromContent,
  extractTextFromContent,
  extractTouchedFilesFromToolInput,
  parseTimestampMs,
  pushWarning,
  truncateUnicodeSafe,
} from './redaction.ts';
import {
  MAX_FILES_PER_SOURCE,
  MAX_FILTERED_CANDIDATE_FILES_PER_SOURCE,
  MAX_LINE_BYTES,
  resolveTakeoverSessionDir,
  type ProjectCwdFilter,
  type RawUserMessage,
  type TakeoverSourceStats,
} from './types.ts';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractKimiWireCwd(rec: Record<string, unknown>): string | null {
  const profile = asRecord(rec.profile);
  const payload = asRecord(rec.payload);
  const data = asRecord(rec.data);
  const containers: Array<Record<string, unknown> | null> = [
    rec,
    asRecord(rec.environmentDisclosure),
    asRecord(rec.environment_disclosure),
    asRecord(rec.binding),
    profile,
    asRecord(profile?.environmentDisclosure),
    asRecord(profile?.environment_disclosure),
    payload,
    asRecord(payload?.environmentDisclosure),
    asRecord(payload?.environment_disclosure),
    asRecord(payload?.binding),
    data,
    asRecord(data?.environmentDisclosure),
    asRecord(data?.environment_disclosure),
    asRecord(data?.binding),
  ];
  for (const obj of containers) {
    if (!obj) continue;
    const candidate =
      asNonEmptyString(obj.cwd) ??
      asNonEmptyString(obj.workDir) ??
      asNonEmptyString(obj.workdir) ??
      asNonEmptyString(obj.workingDir) ??
      asNonEmptyString(obj.working_dir);
    if (candidate) return candidate;
  }
  return null;
}

function extractKimiWireSessionId(rec: Record<string, unknown>): string | null {
  const session = asRecord(rec.session);
  for (const obj of [rec, asRecord(rec.payload), asRecord(rec.data), session]) {
    if (!obj) continue;
    const sid =
      asNonEmptyString(obj.sessionId) ??
      asNonEmptyString(obj.session_id) ??
      (obj === session ? asNonEmptyString(obj.id) : null);
    if (sid) return sid;
  }
  return null;
}

function isNonHumanKimiOrigin(origin: Record<string, unknown> | null): boolean {
  const kind = typeof origin?.kind === 'string' ? origin.kind.trim().toLowerCase() : '';
  if (!kind) return false;
  return (
    kind === 'system' ||
    kind.startsWith('system') ||
    kind === 'tool' ||
    kind === 'internal' ||
    kind === 'hook' ||
    kind === 'subagent' ||
    kind === 'auto'
  );
}

export async function scanSessionHistory(
  source: 'claude' | 'cursor' | 'kimi' | 'kimi-code' | 'pi',
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
  includeAssistantSummary = false,
  cwdFilter?: ProjectCwdFilter,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const rootDir = resolveTakeoverSessionDir(source, homeDir, env, platform);
  const { files, skipped } = await walkAllowedFiles(rootDir, {
    homeDir,
    platform,
    cutoffMs,
    signal,
    ...(cwdFilter ? { maxFiles: MAX_FILTERED_CANDIDATE_FILES_PER_SOURCE } : {}),
    acceptFile: (relPosix, base) => {
      if (source === 'cursor' && /(?:^|\/)agent-transcripts\/.*\.txt$/i.test(relPosix)) return true;
      if (!base.toLowerCase().endsWith('.jsonl')) return false;
      const segs = relPosix.toLowerCase().split('/');
      return !segs.includes('subagents');
    },
    warnings,
  });

  const messages: RawUserMessage[] = [];
  let skippedFiles = skipped;
  let scannedFiles = 0;

  const isKimiSource = source === 'kimi-code' || source === 'kimi';

  for (const file of files) {
    signal?.throwIfAborted();
    const cursorText = source === 'cursor' && /\.txt$/i.test(file.filePath);
    if (cwdFilter && !cursorText) {
      const verdict = await peekJsonlMatchesCwdFilter(file.realPath, file.size, cwdFilter, {
        includePayloadCwd: isKimiSource,
        signal,
      });
      if (verdict === 'skip') continue;
      if (verdict === 'binary') {
        skippedFiles += 1;
        continue;
      }
      if (scannedFiles >= MAX_FILES_PER_SOURCE) {
        skippedFiles += 1;
        continue;
      }
    }
    scannedFiles += 1;
    let sessionCwd: string | null = null;
    let badLines = 0;
    let lastUserMsg: RawUserMessage | null = null;
    const baseName = path.basename(file.filePath, '.jsonl');
    const kimiWireSessionSeg =
      isKimiSource && baseName.toLowerCase() === 'wire'
        ? file.filePath.replace(/\\/g, '/').match(/\/(session_[^/]+)\//i)?.[1]
        : undefined;
    let defaultSid = truncateUnicodeSafe(kimiWireSessionSeg ?? baseName, 32, '');
    const seenInFile = isKimiSource ? new Set<string>() : null;

    const recordKimiUserMsg = (rawContent: unknown, tsRaw: unknown, fallbackCwd: string | null, explicitSid: string | null) => {
      const effectiveCwd = fallbackCwd ?? sessionCwd;
      if (cwdFilter && effectiveCwd && !cwdFilter(effectiveCwd)) {
        lastUserMsg = null;
        return;
      }
      const text = extractTextFromContent(rawContent);
      if (!text) return;
      const ts = parseTimestampMs(tsRaw, file.mtimeMs);
      if (ts < cutoffMs) return;
      const dedupeKey = `${Math.floor(ts / 5000)}:${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
      if (seenInFile?.has(dedupeKey)) return;
      seenInFile?.add(dedupeKey);
      const entry: RawUserMessage = {
        source,
        timestampMs: ts,
        text,
        cwd: effectiveCwd,
        sessionId: explicitSid ? truncateUnicodeSafe(explicitSid, 32, '') : defaultSid,
      };
      messages.push(entry);
      lastUserMsg = entry;
    };

    const recordKimiAssistantMsg = (innerMsg: Record<string, unknown>, fallbackCwd: string | null) => {
      if (!includeAssistantSummary || !lastUserMsg) return;
      if (fallbackCwd && lastUserMsg.cwd && fallbackCwd !== lastUserMsg.cwd) return;
      const content = innerMsg.content ?? innerMsg.parts ?? innerMsg.text;
      if (Array.isArray(content)) {
        for (const block of content) {
          const obj = asRecord(block);
          if (!obj) continue;
          if (typeof obj.type === 'string' && obj.type.toLowerCase() === 'tool_use' && typeof obj.name === 'string') {
            for (const filePath of extractTouchedFilesFromToolInput(obj.name, obj.input)) {
              addTouchedFile(lastUserMsg, filePath, fallbackCwd ?? sessionCwd, homeDir, platform);
            }
          }
        }
      }
      if (Array.isArray(innerMsg.tool_calls)) {
        for (const tc of innerMsg.tool_calls) {
          const obj = asRecord(tc);
          const fn = asRecord(obj?.function);
          const toolName = asNonEmptyString(fn?.name) ?? asNonEmptyString(obj?.name);
          if (toolName) {
            for (const filePath of extractTouchedFilesFromToolInput(toolName, fn?.arguments ?? obj?.arguments ?? obj?.input)) {
              addTouchedFile(lastUserMsg, filePath, fallbackCwd ?? sessionCwd, homeDir, platform);
            }
          }
        }
      }
      const assistantText = extractAssistantTextFromContent(content);
      if (assistantText) {
        lastUserMsg.assistantSummary = assistantText;
      }
    };

    let cursorUser = false;
    let query: string | null = null;
    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        if (cursorText) {
          if (/^(?:user|assistant|tool):/i.test(line)) {
            cursorUser = /^user:/i.test(line);
            query = null;
          }
          if (!cursorUser) return;
          const start = line.indexOf('<user_query>');
          if (start !== -1) query = line.slice(start + '<user_query>'.length);
          else if (query !== null) query += '\n' + line;
          if (query === null) return;
          const end = query.indexOf('</user_query>');
          if (end !== -1) {
            const text = cleanHumanUserText(query.slice(0, end));
            if (text) messages.push({ source, text, timestampMs: file.mtimeMs, cwd: null });
            query = null;
          } else if (query.length > MAX_LINE_BYTES) query = null;
          return;
        }
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          badLines += 1;
          return;
        }

        const recCwd = isKimiSource ? extractKimiWireCwd(rec) : asNonEmptyString(rec.cwd);
        if (recCwd) sessionCwd = recCwd;

        const recType = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
        if (isKimiSource) {
          const wireSid = extractKimiWireSessionId(rec);
          if (wireSid) defaultSid = truncateUnicodeSafe(wireSid, 32, '');

          if (recType === 'metadata' || recType === 'runtime.set_binding' || recType === 'profile.bind') {
            return;
          }
          if (recType === 'turn.prompt') {
            const body = asRecord(rec.payload) ?? asRecord(rec.data) ?? rec;
            const origin = asRecord(rec.origin) ?? asRecord(body.origin);
            if (isNonHumanKimiOrigin(origin)) return;
            const rawInput =
              rec.input ?? body.input ?? rec.prompt ?? body.prompt ?? rec.content ?? body.content ?? rec.text ?? body.text;
            recordKimiUserMsg(
              rawInput,
              rec.time ?? rec.timestamp ?? body.time ?? body.timestamp,
              recCwd,
              wireSid,
            );
            return;
          }
          if (recType === 'agent.message.appended') {
            const body = asRecord(rec.payload) ?? asRecord(rec.data) ?? rec;
            const outerMsg = asRecord(rec.message) ?? asRecord(body.message);
            const innerMsg = asRecord(outerMsg?.message) ?? outerMsg;
            const meta = asRecord(outerMsg?.meta) ?? asRecord(rec.meta) ?? asRecord(body.meta);
            if (!innerMsg) return;
            const innerRole = typeof innerMsg.role === 'string' ? innerMsg.role.toLowerCase() : '';
            if (innerRole === 'assistant') {
              recordKimiAssistantMsg(innerMsg, recCwd);
            } else if (innerRole === 'user') {
              if (meta?.isMeta === true || meta?.synthetic === true || meta?.ignored === true) return;
              if (isNonHumanKimiOrigin(asRecord(meta?.origin))) return;
              recordKimiUserMsg(
                innerMsg.content ?? innerMsg.parts ?? innerMsg.text,
                rec.time ?? rec.timestamp ?? meta?.time ?? meta?.timestamp ?? innerMsg.time ?? innerMsg.timestamp ?? body.time ?? body.timestamp,
                recCwd,
                wireSid,
              );
            }
            return;
          }
        }

        if (rec.isMeta === true || rec.isSidechain === true) return;
        if (recType && recType !== 'user' && recType !== 'assistant' && recType !== 'message') return;

        const msgObj =
          rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
            ? (rec.message as Record<string, unknown>)
            : null;
        const role = typeof msgObj?.role === 'string'
          ? msgObj.role.toLowerCase()
          : typeof rec.role === 'string'
            ? rec.role.toLowerCase()
            : recType === 'user'
              ? 'user'
              : recType === 'assistant'
                ? 'assistant'
                : '';

        if (role === 'assistant') {
          if (!includeAssistantSummary || source !== 'claude' || !lastUserMsg) return;
          const sid = asNonEmptyString(rec.sessionId)
            ? truncateUnicodeSafe(asNonEmptyString(rec.sessionId)!, 32, '')
            : defaultSid;
          if (lastUserMsg.sessionId && sid && lastUserMsg.sessionId !== sid) return;
          if (recCwd && lastUserMsg.cwd && recCwd !== lastUserMsg.cwd) return;
          const content = msgObj ? msgObj.content : rec.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!block || typeof block !== 'object') continue;
              const obj = block as Record<string, unknown>;
              if (typeof obj.type === 'string' && obj.type.toLowerCase() === 'tool_use' && typeof obj.name === 'string') {
                for (const filePath of extractTouchedFilesFromToolInput(obj.name, obj.input)) {
                  addTouchedFile(lastUserMsg, filePath, recCwd ?? sessionCwd, homeDir, platform);
                }
              }
            }
          }
          const assistantText = extractAssistantTextFromContent(content);
          if (assistantText) {
            lastUserMsg.assistantSummary = assistantText;
          }
          return;
        }
        if (role !== 'user') return;

        const content = msgObj ? msgObj.content : rec.content;
        const rawText = extractTextFromContent(content);
        const text = source === 'cursor' && rawText
          ? cleanHumanUserText(rawText.match(/<user_query>([\s\S]*?)<\/user_query>/i)?.[1] ?? rawText)
          : rawText;
        if (!text) return;

        const ts = parseTimestampMs(rec.timestamp ?? msgObj?.timestamp, file.mtimeMs);
        if (ts < cutoffMs) return;

        const effectiveCwd = recCwd ?? sessionCwd;
        if (cwdFilter && effectiveCwd && !cwdFilter(effectiveCwd)) {
          lastUserMsg = null;
          return;
        }
        const sid = asNonEmptyString(rec.sessionId)
          ? truncateUnicodeSafe(asNonEmptyString(rec.sessionId)!, 32, '')
          : defaultSid;
        const entry: RawUserMessage = {
          source,
          timestampMs: ts,
          text,
          cwd: effectiveCwd,
          sessionId: sid,
        };
        messages.push(entry);
        lastUserMsg = entry;
      },
      warnings,
      signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
    }
  }

  return {
    messages,
    stats: {
      source,
      scannedFiles,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

export async function scanCodexHistory(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
  includeAssistantSummary = false,
  cwdFilter?: ProjectCwdFilter,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const rootDir = resolveTakeoverSessionDir('codex', homeDir, env, platform);
  const { files, skipped } = await walkAllowedFiles(rootDir, {
    homeDir,
    platform,
    cutoffMs,
    signal,
    isCodex: true,
    ...(cwdFilter ? { maxFiles: MAX_FILTERED_CANDIDATE_FILES_PER_SOURCE } : {}),
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.jsonl'),
    warnings,
  });

  const messages: RawUserMessage[] = [];
  let skippedFiles = skipped;
  let scannedFiles = 0;
  let usage: TakeoverSourceStats['usage'];

  for (const file of files) {
    signal?.throwIfAborted();
    if (cwdFilter) {
      const verdict = await peekJsonlMatchesCwdFilter(file.realPath, file.size, cwdFilter, {
        includePayloadCwd: true,
        signal,
      });
      if (verdict === 'skip') continue;
      if (verdict === 'binary') {
        skippedFiles += 1;
        continue;
      }
      if (scannedFiles >= MAX_FILES_PER_SOURCE) {
        skippedFiles += 1;
        continue;
      }
    }
    scannedFiles += 1;
    let sessionCwd: string | null = null;
    let sessionId: string = truncateUnicodeSafe(path.basename(file.filePath, '.jsonl'), 32, '');
    let badLines = 0;
    let lastUserMsg: RawUserMessage | null = null;
    const seenInFile = new Set<string>();

    const recordCodexUserMsg = (rawContent: unknown, tsRaw: unknown, fallbackCwd: string | null) => {
      const effectiveCwd = fallbackCwd ?? sessionCwd;
      if (cwdFilter && effectiveCwd && !cwdFilter(effectiveCwd)) {
        lastUserMsg = null;
        return;
      }
      const text = extractTextFromContent(rawContent);
      if (!text) return;
      const ts = parseTimestampMs(tsRaw, file.mtimeMs);
      if (ts < cutoffMs) return;
      const dedupeKey = `${Math.floor(ts / 5000)}:${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
      if (seenInFile.has(dedupeKey)) return;
      seenInFile.add(dedupeKey);
      const entry: RawUserMessage = {
        source: 'codex',
        timestampMs: ts,
        text,
        cwd: effectiveCwd,
        sessionId,
      };
      messages.push(entry);
      lastUserMsg = entry;
    };

    const recordCodexAssistantMsg = (rawContent: unknown, fallbackCwd: string | null) => {
      if (!includeAssistantSummary || !lastUserMsg) return;
      if (fallbackCwd && lastUserMsg.cwd && fallbackCwd !== lastUserMsg.cwd) return;
      const assistantText = extractAssistantTextFromContent(rawContent);
      if (assistantText) {
        lastUserMsg.assistantSummary = assistantText;
      }
    };

    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          badLines += 1;
          return;
        }

        const topCwd = asNonEmptyString(rec.cwd);
        if (topCwd) sessionCwd = topCwd;

        const payload =
          rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
            ? (rec.payload as Record<string, unknown>)
            : null;
        const recType = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';

        if (recType === 'session_meta' || recType === 'turn_context') {
          const pCwd = asNonEmptyString(payload?.cwd);
          if (pCwd) sessionCwd = pCwd;
          const pId = asNonEmptyString(payload?.id);
          if (pId) sessionId = truncateUnicodeSafe(pId, 32, '');
          return;
        }

        if (recType === 'event_msg') {
          const pType = typeof payload?.type === 'string' ? payload.type.toLowerCase() : '';
          if (pType === 'token_count' && payload?.rate_limits && typeof payload.rate_limits === 'object') {
            const limits = payload.rate_limits as Record<string, unknown>;
            const time = parseTimestampMs(rec.timestamp, 0);
            if (time < cutoffMs || time > Date.now() || (usage && time <= Date.parse(usage.observedAt))) return;
            const windows: NonNullable<TakeoverSourceStats['usage']>['windows'] = [];
            for (const raw of [limits.primary, limits.secondary]) {
              if (!raw || typeof raw !== 'object') continue;
              const { used_percent: usedPercent, window_minutes: minutes } = raw as Record<string, unknown>;
              if (
                typeof usedPercent === 'number' &&
                usedPercent >= 0 &&
                usedPercent <= 100 &&
                typeof minutes === 'number' &&
                minutes > 0 &&
                Number.isSafeInteger(minutes)
              ) {
                windows.push({ usedPercent, minutes });
              }
            }
            const plan = typeof limits.plan_type === 'string' && /^[a-z][a-z0-9 -]{0,23}$/i.test(limits.plan_type)
              ? limits.plan_type
              : null;
            if (plan || windows.length) usage = { observedAt: new Date(time).toISOString(), plan, windows };
          }
          if (pType === 'user_message') {
            recordCodexUserMsg(payload?.message ?? payload?.text, rec.timestamp, topCwd);
          } else if (pType === 'agent_message') {
            recordCodexAssistantMsg(payload?.message ?? payload?.text, topCwd);
          }
          return;
        }

        if (recType === 'response_item') {
          const pType = typeof payload?.type === 'string' ? payload.type.toLowerCase() : '';
          const pRole = typeof payload?.role === 'string' ? payload.role.toLowerCase() : '';
          if (pType === 'message' && pRole === 'user') {
            recordCodexUserMsg(payload?.content, rec.timestamp, topCwd);
          } else if (pType === 'message' && pRole === 'assistant') {
            recordCodexAssistantMsg(payload?.content, topCwd);
          } else if (
            includeAssistantSummary &&
            lastUserMsg &&
            (pType === 'function_call' || pType === 'custom_tool_call') &&
            typeof payload?.name === 'string'
          ) {
            const effectiveCwd = topCwd ?? sessionCwd;
            if (!topCwd || !lastUserMsg.cwd || topCwd === lastUserMsg.cwd) {
              for (const filePath of extractTouchedFilesFromToolInput(
                payload.name,
                payload.arguments ?? payload.input,
              )) {
                addTouchedFile(lastUserMsg, filePath, effectiveCwd, homeDir, platform);
              }
            }
          }
          return;
        }

        // Legacy / flat Codex session JSONL records
        const flatRole = typeof rec.role === 'string' ? rec.role.toLowerCase() : '';
        if (flatRole === 'user' && (recType === '' || recType === 'message' || recType === 'user')) {
          recordCodexUserMsg(rec.content ?? rec.message, rec.timestamp, topCwd);
        } else if (flatRole === 'assistant' && (recType === '' || recType === 'message' || recType === 'assistant')) {
          recordCodexAssistantMsg(rec.content ?? rec.message, topCwd);
        }
      },
      warnings,
      signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
    }
  }

  return {
    messages,
    stats: {
      source: 'codex',
      ...(usage ? { usage } : {}),
      scannedFiles,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}
