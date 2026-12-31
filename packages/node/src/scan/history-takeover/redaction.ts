import { isSensitiveFilePath, redactSecrets } from '../../../../platform/src/index.ts';
import { normalizePathKey } from '../platform-paths.ts';
import {
  MAX_ASSISTANT_SUMMARY_CHARS,
  MAX_TOUCHED_FILE_CHARS,
  MAX_TOUCHED_FILES_PER_SEGMENT,
  MAX_WARNINGS,
  type RawUserMessage,
  type TakeoverUserMessage,
} from './types.ts';

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:hf|npm|gsk)_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:glpat|xai)-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
];

const HIGH_ENTROPY_CANDIDATE_RE = /(?<![A-Za-z0-9+/_=-])([A-Za-z0-9+/_=-]{36,160})(?![A-Za-z0-9+/_=-])/g;

const SYSTEM_BLOCK_PATTERNS: readonly RegExp[] = [
  /<leaf-system-context(?:\s[^>]*)?>[\s\S]*?(?:<\/leaf-system-context>|$)/gi,
  /<workspace-truncation(?:\s[^>]*)?>[\s\S]*?(?:<\/workspace-truncation>|$)/gi,
  /<task-notification(?:\s[^>]*)?>[\s\S]*?(?:<\/task-notification>|$)/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<bash-stdout>[\s\S]*?<\/bash-stdout>/gi,
  /<bash-stderr>[\s\S]*?<\/bash-stderr>/gi,
  /<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
];

const BOILERPLATE_ONLY_MESSAGES = new Set([
  '/clear', '/compact', '/exit', '/quit', '/help', '/status', '/model', '/init', 'exit', 'quit',
]);

const EDIT_FILE_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'create_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
]);

export function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of input) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksLikeHighEntropySecret(token: string): boolean {
  if (token.length < 36 || token.includes('://') || token.startsWith('/')) return false;
  // Avoid false positives on hex SHAs, UUIDs, pure paths, or snake/kebab identifiers.
  if (/^[0-9a-f]+$/i.test(token)) return false;
  if (/^[A-Za-z0-9_]+$/.test(token) && token.includes('_') && /^[A-Z_]+$/.test(token)) return false;
  if (token.split('/').length > 3) return false;
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  const hasDigit = /\d/.test(token);
  if (!(hasUpper && hasLower && hasDigit)) return false;
  return shannonEntropy(token) >= 4.5;
}

/**
 * Deterministically redacts known API keys, tokens, PEM keys, credential assignments,
 * and high-entropy secret-like tokens from free-form user messages and project snippets.
 */
export function redactTakeoverText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = redactSecrets(text);
  for (const re of EXTRA_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  out = out.replace(HIGH_ENTROPY_CANDIDATE_RE, (match) =>
    looksLikeHighEntropySecret(match) ? '[REDACTED]' : match,
  );
  return out;
}

/**
 * Truncates a string to at most `maxChars` UTF-16 code units without splitting surrogate pairs
 * or leaving lone surrogates, preserving valid well-formed Unicode for JSON serialization.
 */
export function truncateUnicodeSafe(text: string, maxChars: number, ellipsis = '…'): string {
  const wellFormed = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  if (maxChars <= 0) return '';
  if (wellFormed.length <= maxChars) return wellFormed;
  const useEllipsis = ellipsis.length > 0 && maxChars > ellipsis.length;
  let cut = useEllipsis ? maxChars - ellipsis.length : maxChars;
  if (cut > 0 && cut < wellFormed.length) {
    const prevCode = wellFormed.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  const prefix = wellFormed.slice(0, cut).trimEnd();
  const out = useEllipsis ? `${prefix}${ellipsis}` : prefix;
  return typeof out.toWellFormed === 'function' ? out.toWellFormed() : out;
}

export function normalizeTextSnippet(raw: string, maxChars: number): string {
  const redacted = redactTakeoverText(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncateUnicodeSafe(redacted, maxChars, maxChars <= 3 ? '' : '…');
}

export function pushWarning(warnings: string[], msg: string): void {
  if (warnings.length >= MAX_WARNINGS) return;
  const clean = normalizeTextSnippet(msg, 200);
  if (clean && !warnings.includes(clean)) {
    warnings.push(clean);
  }
}

export function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

export function cleanHumanUserText(raw: string): string | null {
  let cleaned = raw;
  for (const re of SYSTEM_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(re, ' ');
  }
  cleaned = cleaned.replace(/<\/?(?:USER_REQUEST|bash-input)>/gi, ' ').trim();
  if (!cleaned) return null;
  if (/^#\s*AGENTS\.md instructions\b/i.test(cleaned)) return null;
  if (/^\[Request interrupted by user\b/i.test(cleaned)) return null;
  if (/^This session is being continued from a previous conversation\b/i.test(cleaned)) return null;

  const compact = cleaned.replace(/\s+/g, ' ').trim();
  if (compact.length < 2) return null;
  if (BOILERPLATE_ONLY_MESSAGES.has(compact.toLowerCase())) return null;
  return cleaned;
}

export function extractTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return cleanHumanUserText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        const cleaned = cleanHumanUserText(block);
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const obj = block as Record<string, unknown>;
      const blockType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
      // Strictly skip tool results, tool uses, thinking, and binary media blocks.
      if (
        blockType === 'tool_result' ||
        blockType === 'tool_use' ||
        blockType === 'thinking' ||
        blockType === 'image' ||
        blockType === 'image_url' ||
        blockType === 'input_image' ||
        blockType === 'function_call' ||
        blockType === 'function_call_output'
      ) {
        continue;
      }
      if (blockType === '' || blockType === 'text' || blockType === 'input_text') {
        const txt =
          typeof obj.text === 'string'
            ? obj.text
            : typeof obj.content === 'string'
              ? obj.content
              : blockType !== '' && typeof obj.value === 'string'
                ? obj.value
                : null;
        if (txt) {
          const cleaned = cleanHumanUserText(txt);
          if (cleaned) parts.push(cleaned);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return cleanHumanUserText(obj.text);
    if (typeof obj.message === 'string') return cleanHumanUserText(obj.message);
  }
  return null;
}

function cleanAssistantText(raw: string): string | null {
  let cleaned = raw;
  for (const re of SYSTEM_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(re, ' ');
  }
  cleaned = cleaned.replace(/<\/?(?:USER_REQUEST|bash-input)>/gi, ' ').trim();
  if (!cleaned) return null;
  const compact = cleaned.replace(/\s+/g, ' ').trim();
  if (compact.length < 2) return null;
  return cleaned;
}

export function extractAssistantTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return cleanAssistantText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        const cleaned = cleanAssistantText(block);
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const obj = block as Record<string, unknown>;
      const blockType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
      if (
        blockType === 'tool_result' ||
        blockType === 'tool_use' ||
        blockType === 'thinking' ||
        blockType === 'image' ||
        blockType === 'image_url' ||
        blockType === 'input_image' ||
        blockType === 'function_call' ||
        blockType === 'function_call_output'
      ) {
        continue;
      }
      if (blockType === '' || blockType === 'text' || blockType === 'output_text') {
        const txt = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
        if (txt) {
          const cleaned = cleanAssistantText(txt);
          if (cleaned) parts.push(cleaned);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return cleanAssistantText(obj.text);
    if (typeof obj.message === 'string') return cleanAssistantText(obj.message);
  }
  return null;
}

function sanitizeTouchedFilePath(
  rawPath: string,
  sessionCwd: string | null,
  homeDir: string,
  platform: NodeJS.Platform,
): string | null {
  const trimmed = rawPath.trim().replace(/^["'`]|["'`]$/g, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\n')) return null;
  if (isSensitiveFilePath(trimmed, { homeDir }).blocked) return null;
  let display = trimmed;
  if (sessionCwd) {
    const normCwd = normalizePathKey(sessionCwd, platform).replace(/[\\/]+$/, '');
    const normTarget = normalizePathKey(trimmed, platform);
    const sep = platform === 'win32' ? '\\' : '/';
    if (normTarget.startsWith(`${normCwd}${sep}`)) {
      display = trimmed.slice(sessionCwd.replace(/[\\/]+$/, '').length + 1);
    }
  }
  display = display.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!display || display.startsWith('..')) return null;
  return normalizeTextSnippet(display, MAX_TOUCHED_FILE_CHARS) || null;
}

export function addTouchedFile(
  target: RawUserMessage,
  rawPath: string,
  sessionCwd: string | null,
  homeDir: string,
  platform: NodeJS.Platform,
): void {
  const cleaned = sanitizeTouchedFilePath(rawPath, sessionCwd, homeDir, platform);
  if (!cleaned) return;
  if (!target.touchedFiles) target.touchedFiles = [];
  if (target.touchedFiles.length >= MAX_TOUCHED_FILES_PER_SEGMENT) return;
  if (!target.touchedFiles.includes(cleaned)) target.touchedFiles.push(cleaned);
}

function extractPatchFilePaths(patchText: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patchText)) !== null) {
    const candidate = match[1]?.trim();
    if (candidate) out.push(candidate);
  }
  return out;
}

export function extractTouchedFilesFromToolInput(toolName: string, input: unknown): string[] {
  const normalizedName = toolName.trim().toLowerCase();
  if (!EDIT_FILE_TOOL_NAMES.has(normalizedName)) return [];
  if (typeof input === 'string') {
    if (normalizedName === 'apply_patch') {
      const fromPatch = extractPatchFilePaths(input);
      if (fromPatch.length > 0) return fromPatch;
    }
    try {
      const parsed = JSON.parse(input);
      return extractTouchedFilesFromToolInput(toolName, parsed);
    } catch {
      return [];
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const obj = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
  }
  if (typeof obj.patch === 'string') out.push(...extractPatchFilePaths(obj.patch));
  if (typeof obj.input === 'string' && normalizedName === 'apply_patch') {
    out.push(...extractPatchFilePaths(obj.input));
  }
  return out;
}

export function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function dedupeAndFormatMessages(
  rawMessages: readonly RawUserMessage[],
  maxMessages: number,
  maxChars: number,
): { items: TakeoverUserMessage[]; truncated: boolean } {
  const sorted = [...rawMessages].sort((a, b) => b.timestampMs - a.timestampMs);
  const seen = new Set<string>();
  const out: TakeoverUserMessage[] = [];
  let truncated = false;

  for (const m of sorted) {
    const text = normalizeTextSnippet(m.text, maxChars);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= maxMessages) {
      truncated = true;
      break;
    }
    if (m.text.trim().length > maxChars) truncated = true;
    const assistantSummary = m.assistantSummary
      ? normalizeTextSnippet(m.assistantSummary, Math.min(MAX_ASSISTANT_SUMMARY_CHARS, maxChars))
      : undefined;
    const touchedFiles = m.touchedFiles?.length
      ? m.touchedFiles.slice(0, MAX_TOUCHED_FILES_PER_SEGMENT)
      : undefined;
    out.push({
      source: m.source,
      timestamp: new Date(m.timestampMs).toISOString(),
      text,
      ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      ...(assistantSummary ? { assistantSummary } : {}),
      ...(touchedFiles?.length ? { touchedFiles } : {}),
    });
  }
  return { items: out, truncated };
}
