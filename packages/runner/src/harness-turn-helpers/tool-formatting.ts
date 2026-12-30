import {
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  type NormalizedToolInput,
  type NormalizedToolOutput,
} from '../../../harness/src/index.ts';
import { asObj } from '../runner-primitives.ts';

export const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const NON_CMD_TOOLS = new Set([
  'read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item', 'cat',
  'grep', 'grep_search', 'search', 'find_by_name', 'glob', 'ripgrep', 'rg',
  'edit_file', 'write_file', 'write', 'edit', 'patch', 'apply_patch',
  'replace_file_content', 'multi_replace_file_content', 'create_file', 'write_to_file',
]);
export const USER_POST_CMD_RE = /\bctx(?:\.(?:exe|cmd|bat|ps1))?["']?\s+post\b(?:[^\n;&|]|`\r?\n)*?--to(?:\s+|=)["']?(?:[^"'\s;&|]*,)?user\b/i;
export const TOOL_DETAIL_MAX_BYTES = 8 * 1024;

export function isUserPostToolCommand(toolName: string | undefined, ...texts: Array<string | undefined>): boolean {
  const raw = toolName?.trim() ?? '';
  const key = raw.slice(raw.lastIndexOf(':') + 1).trim().toLowerCase();
  return !NON_CMD_TOOLS.has(key) && texts.some((t) => Boolean(t && USER_POST_CMD_RE.test(t)));
}

function extractRawCommandText(input: unknown): string | undefined {
  if (typeof input === 'string') return input.trim() ? input : undefined;
  const rec = asObj(input);
  if (!rec) return undefined;
  for (const key of ['CommandLine', 'command', 'command_line', 'commandLine', 'cmd']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

export function resolveAgyToolInputSummary(toolName: string, input: NormalizedToolInput | undefined): string | undefined {
  const rawCmd = input?.command?.trim() ? input.command : extractRawCommandText(input?.raw);
  if (isUserPostToolCommand(toolName, rawCmd, input?.summary)) return 'ctx post --to user';
  return nonEmpty(input?.summary) ?? summarizeAgyToolInput(toolName, input?.raw) ?? undefined;
}

export function summarizeAgyToolInput(toolName: string, input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  const clip = (s: string) => {
    const clean = s.replace(/\s+/g, ' ').trim();
    return !clean ? undefined : clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
  };
  const fileSummary = summarizeUnifiedFileEdit(input);
  if (fileSummary) return fileSummary;
  if (typeof input === 'string') {
    return isUserPostToolCommand(toolName, input) ? 'ctx post --to user' : clip(input);
  }
  const rec = asObj(input);
  if (!rec) return undefined;
  if (isUserPostToolCommand(toolName, extractRawCommandText(rec))) return 'ctx post --to user';
  for (const key of ['toolSummary', 'tool_summary', 'CommandLine', 'command', 'cmd', 'Path', 'file_path', 'path', 'TargetFile', 'Query', 'query', 'Pattern', 'pattern', 'SearchPath', 'Url', 'url', 'Prompt', 'prompt']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) {
      return clip(v);
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && v.trim()) return clip(`${k}=${v}`);
  }
  return undefined;
}

export function summarizeAgyToolOutput(output: unknown): string | undefined {
  if (output === null || output === undefined) return undefined;
  const rec = asObj(output);
  const text = typeof output === 'string' ? output
    : typeof rec?.output === 'string' ? rec.output
    : typeof rec?.stdout === 'string' ? rec.stdout
    : typeof rec?.text === 'string' ? rec.text
    : typeof rec?.content === 'string' ? rec.content : '';
  const trimmed = text.trim();
  return !trimmed ? undefined : trimmed.length > 320 ? `${trimmed.slice(0, 319)}…` : trimmed;
}

const FILE_EDIT_TYPES = new Set(['file_change', 'filechange', 'file_edit', 'edit_file', 'write_file', 'patch', 'apply_patch', 'multi_edit', 'multi_replace_file_content']);
const FILE_PATH_KEYS = ['path', 'filePath', 'file_path', 'filename', 'file', 'target', 'Target', 'TargetFile', 'AbsolutePath'];
const textFrom = (rec: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const key of keys) if (typeof rec[key] === 'string' && (rec[key] as string).trim()) return rec[key] as string;
  return undefined;
};
const pathFrom = (rec: Record<string, unknown>): string | undefined => textFrom(rec, FILE_PATH_KEYS);
const unifiedEdit = (rec: Record<string, unknown>, fallbackPath?: string): string | undefined => {
  const explicitPath = textFrom(rec, ['path', 'filePath', 'file_path', 'filename', 'file', 'TargetFile', 'AbsolutePath']);
  const targetIsPath = !explicitPath && typeof rec.Target === 'string' && typeof rec.Replacement === 'string';
  const filePath = explicitPath ?? (targetIsPath ? rec.Target as string : pathFrom(rec)) ?? fallbackPath;
  const rawDiff = textFrom(rec, ['diff', 'patch', 'unified_diff', 'unifiedDiff']);
  if (rawDiff) {
    const diff = rawDiff.trim();
    if (/^diff --git |^---\s|^@@\s/m.test(diff)) return filePath && !/^---\s/m.test(diff) ? `--- a/${filePath}\n+++ b/${filePath}\n${diff}` : diff;
    return filePath ? `--- a/${filePath}\n+++ b/${filePath}\n${diff}` : diff;
  }
  const oldText = textFrom(rec, ['old_string', 'oldString', 'old_str', 'before', 'original', ...(targetIsPath ? [] : ['Target'])]);
  const newText = textFrom(rec, ['new_string', 'newString', 'new_str', 'after', 'replacement', 'Replacement', 'content', 'contents']);
  if (!filePath || (oldText === undefined && newText === undefined)) {
    const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
    if (filePath && (kind === 'delete' || kind === 'deleted' || kind === 'remove')) return `--- a/${filePath}\n+++ /dev/null\n@@ -1 +0,0 @@`;
    if (filePath && (kind === 'create' || kind === 'created' || kind === 'add' || kind === 'added')) return `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,0 @@`;
    return undefined;
  }
  const before = oldText ?? '', after = newText ?? '';
  const lines = (text: string) => Math.max(1, text.split(/\r?\n/).length);
  return [`--- a/${filePath}`, `+++ b/${filePath}`, `@@ -1,${lines(before)} +1,${lines(after)} @@`, ...before ? before.split(/\r?\n/).map((line) => `-${line}`) : [], ...after ? after.split(/\r?\n/).map((line) => `+${line}`) : []].join('\n');
};

/** Converts Codex file_change and common multi-edit payloads to bounded unified diff text. */
export function formatUnifiedFileEditPayload(input: unknown): string | undefined {
  const rec = asObj(input);
  if (!rec) {
    if (typeof input !== 'string') return undefined;
    if (/^(?:diff --git |---\s|@@\s)/m.test(input)) return input.trim();
    try { return formatUnifiedFileEditPayload(JSON.parse(input)); } catch { return undefined; }
  }
  const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
  const list = Array.isArray(rec.changes) ? rec.changes : Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
  if (list) {
    const rendered = list.map((item) => asObj(item) ? unifiedEdit(asObj(item)!) : undefined).filter((item): item is string => Boolean(item));
    if (rendered.length) return rendered.join('\n');
  }
  const rendered = unifiedEdit(rec);
  return rendered && (FILE_EDIT_TYPES.has(type) || (pathFrom(rec) !== undefined && (rec.content !== undefined || rec.patch !== undefined || rec.diff !== undefined || rec.Target !== undefined || rec.Replacement !== undefined))) ? rendered : undefined;
}

export function summarizeUnifiedFileEdit(input: unknown): string | undefined {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  const rec = asObj(value);
  if (!rec) return undefined;
  const list = Array.isArray(rec.changes) ? rec.changes : Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
  const records = list?.map((item) => asObj(item)).filter((item): item is Record<string, unknown> => Boolean(item));
  const entries = records && records.length ? records : [rec];
  const paths = entries.map(pathFrom).filter((item): item is string => Boolean(item));
  if (!paths.length) return undefined;
  if (paths.length > 1) return `更新 ${paths[0]} 等 ${paths.length} 个文件`;
  const kind = typeof entries[0]!.kind === 'string' ? entries[0]!.kind.toLowerCase() : '';
  const verb = kind === 'create' || kind === 'created' || kind === 'add' || kind === 'added' ? '新建' : kind === 'delete' || kind === 'deleted' || kind === 'remove' ? '删除' : '更新';
  return `${verb} ${paths[0]}`;
}

export function formatAgyToolInputDetail(toolName: string, input: NormalizedToolInput | undefined, rawFallback?: unknown): string | undefined {
  const cap = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return undefined;
    const capped = capAgyToolOutputText(trimmed, TOOL_DETAIL_MAX_BYTES);
    if (isUserPostToolCommand(toolName, trimmed) && !USER_POST_CMD_RE.test(capped)) return 'ctx post --to user';
    return capped;
  };
  if (input?.command?.trim()) return cap(input.command);
  if (input?.filePath?.trim()) {
    if (input.oldString !== undefined || input.newString !== undefined) {
      return cap(unifiedEdit({ path: input.filePath.trim(), oldString: input.oldString, newString: input.newString }) ?? input.filePath.trim());
    }
    const rawRec = asObj(input.raw);
    const rawEdit = formatUnifiedFileEditPayload(input.raw);
    if (rawEdit) return cap(rawEdit);
    if (rawRec && Object.keys(rawRec).length > 1) {
      try { return cap(JSON.stringify(rawRec, null, 2)); } catch { /* fallback below */ }
    }
    return cap(input.filePath);
  }
  const raw = input?.raw !== undefined ? input.raw : rawFallback;
  if (typeof raw === 'string' && raw.trim()) return cap(formatUnifiedFileEditPayload(raw) ?? raw);
  const rec = asObj(raw);
  if (rec) {
    const edit = formatUnifiedFileEditPayload(rec);
    if (edit) return cap(edit);
    for (const key of ['CommandLine', 'command', 'command_line', 'commandLine', 'cmd']) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim()) return cap(v);
    }
    try { return cap(JSON.stringify(rec, null, 2)); } catch { /* fallback */ }
  }
  return input?.summary?.trim() || summarizeAgyToolInput(toolName, raw);
}

export function formatAgyToolOutputDetail(output: NormalizedToolOutput | undefined, rawFallback?: unknown): string | undefined {
  const cap = (s: string) => {
    const trimmed = s.trimEnd();
    return trimmed.trim() ? capAgyToolOutputText(trimmed, AGY_TOOL_OUTPUT_MAX_BYTES) : undefined;
  };
  if (output) {
    const out = output.stdout?.trim() ? output.stdout.trimEnd() : '';
    const err = output.stderr?.trim() ? output.stderr.trimEnd() : '';
    if (out && err) return cap(`${out}\n[stderr]\n${err}`);
    if (out) return cap(out);
    if (err) return cap(err);
  }
  const raw = output?.raw !== undefined ? output.raw : rawFallback;
  if (typeof raw === 'string' && raw.trim()) return cap(raw);
  if (Array.isArray(raw)) {
    const joined = raw.map((item) => {
      const b = asObj(item);
      return b && typeof b.text === 'string' ? b.text : '';
    }).filter(Boolean).join('\n');
    if (joined.trim()) return cap(joined);
  }
  const rec = asObj(raw);
  if (rec) {
    const out = typeof rec.stdout === 'string' && rec.stdout.trim() ? rec.stdout.trimEnd()
      : typeof rec.combinedOutput === 'string' && rec.combinedOutput.trim() ? rec.combinedOutput.trimEnd()
      : typeof rec.combined_output === 'string' && rec.combined_output.trim() ? rec.combined_output.trimEnd()
      : typeof rec.output === 'string' && rec.output.trim() ? rec.output.trimEnd()
      : typeof rec.text === 'string' && rec.text.trim() ? rec.text.trimEnd()
      : typeof rec.content === 'string' && rec.content.trim() ? rec.content.trimEnd() : '';
    const err = typeof rec.stderr === 'string' && rec.stderr.trim() ? rec.stderr.trimEnd() : '';
    if (out && err) return cap(`${out}\n[stderr]\n${err}`);
    if (out) return cap(out);
    if (err) return cap(err);
  }
  return output?.summary?.trim() || summarizeAgyToolOutput(raw);
}
