export const DEFAULT_MAX_INLINE_TOOL_BYTES = 16 * 1024;

// Keep just the two edges in memory even for multi-megabyte logs.
export function truncateUtf8Middle(
  text: string,
  maxBytes: number,
  marker: string,
  headFraction = 0.5,
): string {
  if (maxBytes <= 0) return '';
  if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) return text;
  const available = Math.floor(maxBytes) - Buffer.byteLength(marker);
  const head = available > 0 ? Math.floor(available * headFraction) : Math.floor(maxBytes);
  const tail = available - head;
  const left = Buffer.from((available > 0 ? text : marker).slice(0, head));
  let end = head;
  while (end > 0 && (left[end]! & 0xc0) === 0x80) end--;
  const prefix = left.toString('utf8', 0, end);
  if (tail <= 0) return prefix;
  const right = Buffer.from(text.slice(-tail));
  let start = right.length - tail;
  while ((right[start]! & 0xc0) === 0x80) start++;
  return prefix + marker + right.toString('utf8', start);
}

type Row = Record<string, unknown>;

const ID = /^(?:id|uuid)$|(?:Id|ID|_id|-id)$/;
const STATUS = /^(?:status|state|ok|success|exit_?code|code|count|total|failed|is_?error)$/i;
const ERROR = /^(?:errors?|exception|reason|message|detail)$/i;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Budget the serialized representation, including escaping, punctuation and field names.
// Each child gets its own allowance so one large payload cannot starve later rows.
function preview(value: unknown, budget: number, depth: number, arrayItem = false): string | undefined {
  if (budget < 1) return;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') {
      // Quotes, newlines and control characters can expand on encoding.
      for (let size = budget - 2; size >= 3; size = Math.floor(size / 2)) {
        const encoded = JSON.stringify(truncateUtf8Middle(value, size, '…'));
        if (Buffer.byteLength(encoded) <= budget) return encoded;
      }
      if (value.length > 2) return;
    }
    const encoded = JSON.stringify(value);
    return Buffer.byteLength(encoded) <= budget ? encoded : undefined;
  }
  if (depth >= 10 || budget < 2) return;
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const share = Math.floor((budget - 1) / value.length) - 1;
    const rows: string[] = [];
    for (const item of value) {
      const row = preview(item, share, depth + 1, true);
      if (row === undefined) return summarizeArray(value, budget, depth);
      rows.push(row);
    }
    return '[' + rows.join(',') + ']';
  }

  const row = value as Row;
  const keys = Object.keys(row);
  if (!keys.length) return '{}';
  const ids: string[] = [];
  const status: string[] = [];
  const errors: string[] = [];
  const nested: string[] = [];
  const rest: string[] = [];
  for (const key of keys) {
    if (ID.test(key)) ids.push(key);
    else if (STATUS.test(key)) status.push(key);
    else if (ERROR.test(key)) errors.push(key);
    else if (typeof row[key] === 'object' && row[key] !== null) nested.push(key);
    else rest.push(key);
  }
  const fields: string[] = [];
  let remaining = budget - 2;
  for (const group of [ids, status, errors, nested, rest]) {
    let kept = 0;
    for (const [i, key] of group.entries()) {
      if (key.length + 4 > remaining) continue;
      const label = JSON.stringify(key) + ':';
      const space = remaining - Buffer.byteLength(label);
      const child = row[key];
      let part: string | undefined;
      if (group === ids && typeof child === 'string') {
        // Never manufacture an identifier by shortening it.
        if (child.length > space) continue;
        part = JSON.stringify(child);
        if (Buffer.byteLength(part) > space) continue;
      } else {
        const peers = group.length - i + (group === errors && nested.length ? 1 : 0);
        const allowance = Math.min(space, Math.max(64, Math.floor(space / peers)));
        part = preview(child, allowance, depth + 1);
        if (part === undefined) continue;
      }
      fields.push(label + part);
      kept++;
      remaining = space - Buffer.byteLength(part) - 1;
      if (remaining < 4) break;
    }
    // Switch to the column summary if the row layout would hide IDs or failures.
    if (arrayItem && kept < group.length) {
      if (group === ids || ((group === status || group === errors) && failed(row))) return;
    }
  }
  return fields.length ? '{' + fields.join(',') + '}' : undefined;
}

function failed(row: Row): boolean {
  const code = row.exitCode ?? row.exit_code;
  const state = row.status ?? row.state;
  return row.ok === false || row.success === false || row.failed === true ||
    row.isError === true || row.is_error === true ||
    !!row.error || (Array.isArray(row.errors) && row.errors.length > 0) ||
    ((typeof code === 'number' || typeof code === 'string') && Number(code) !== 0) ||
    (typeof state === 'string' && /^(?:failed|failure|error|timeout|cancelled)$/i.test(state));
}

// If even row skeletons do not fit, collect failure indexes and compact the ID column.
// Keep indexes relative to the original list, including for failures in the middle.
function summarizeArray(items: unknown[], budget: number, depth: number): string | undefined {
  const total = items.length;
  const failures: number[] = [];
  for (const [index, item] of items.entries()) {
    if (isRow(item) && failed(item)) failures.push(index);
    if (failures.length === 8) break;
  }
  const count = `"items":${total}`;
  const fields = [count];
  let remaining = budget - count.length - 2;
  if (remaining < 0) return;
  const add = (field: string) => {
    const bytes = Buffer.byteLength(field) + 1;
    if (bytes <= remaining) {
      fields.push(field);
      remaining -= bytes;
    }
  };
  if (failures.length) add(`"failureIndexes":${JSON.stringify(failures)}`);
  const first = items[0];
  const key = isRow(first) && Object.keys(first).find(k => ID.test(k));
  if (key && key.length < remaining) {
    const label = JSON.stringify(key + 's') + ':';
    const ids: string[] = [];
    let space = remaining - Buffer.byteLength(label) - 3;
    for (const item of items) {
      if (!isRow(item)) break;
      const id = item[key];
      if (typeof id !== 'number' && (typeof id !== 'string' || id.length > space)) break;
      const encoded = JSON.stringify(id);
      space -= Buffer.byteLength(encoded) + (ids.length ? 1 : 0);
      if (space < 0) break;
      ids.push(encoded);
    }
    if (ids.length === total) {
      add(label + '[' + ids.join(',') + ']');
    } else if (ids.length > 1) {
      // Reserve room for indexed failure and edge samples.
      add(label + '[' + ids.slice(0, Math.floor(ids.length / 2)).join(',') + ']');
    }
  }
  const indexes = [...new Set([...failures, 0, total - 1])];
  for (const [i, index] of indexes.entries()) {
    const label = `"${index}":`;
    const part = preview(items[index], Math.floor(remaining / (indexes.length - i)) - label.length - 1, depth + 1);
    if (part !== undefined) add(label + part);
  }
  return '{' + fields.join(',') + '}';
}

function jsonPreview(text: string, limit: number, notice: string, toolId: string, originalBytes: number): string | undefined {
  if (!/^\s*[\[{]/.test(text)) return;
  let root: unknown;
  try {
    // Node 24 provides the original number spelling. Preserve long integer IDs
    // as strings instead of rounding them to a different identifier.
    root = /[:,\[]\s*-?\d{16}/.test(text)
      ? JSON.parse(text, (_key, value, context?: { source?: string }) =>
          typeof value === 'number' && !Number.isSafeInteger(value) && context?.source &&
          /^-?\d+$/.test(context.source) ? context.source : value)
      : JSON.parse(text);
  } catch {
    return;
  }
  if (!Array.isArray(root) && !isRow(root)) return;
  const count = Array.isArray(root) ? { items: root.length } : { keys: Object.keys(root).length };
  // Leave room for data when a caller uses a small custom inline limit.
  const full = JSON.stringify({ notice, originalBytes, ...count });
  const header = Buffer.byteLength(full) + 64 <= limit
    ? full
    : JSON.stringify({ truncated: toolId, ...count });
  const prefix = header.slice(0, -1) + ',"preview":';
  const part = preview(root, limit - Buffer.byteLength(prefix) - 1, 0);
  if (part !== undefined) return prefix + part + '}';
  if (Buffer.byteLength(header) <= limit) return header;
  const minimal = JSON.stringify({ truncated: toolId });
  if (Buffer.byteLength(minimal) <= limit) return minimal;
  return limit >= 2 ? '{}' : '';
}

export function capToolOutput(
  text: string,
  toolId: string,
  maxBytes?: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(text);
  if (maxBytes === undefined || originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes };
  }
  const limit = Math.max(0, Math.floor(maxBytes) || 0);
  const notice = `[output truncated to ${limit} bytes; full output in ${toolId}]`;
  const json = jsonPreview(text, limit, notice, toolId, originalBytes);
  if (json !== undefined) return { text: json, truncated: true, originalBytes };

  let lines = text.endsWith('\n') ? 0 : 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  let marker = `\n${notice}\n`;
  const details = `[${originalBytes} bytes, ${lines} lines total]\n`;
  if (lines > 1 && Buffer.byteLength(marker + details) + 16 <= limit) marker += details;
  if (Buffer.byteLength(marker) + 8 > limit) marker = `\n[truncated: ${toolId}]\n`;
  if (Buffer.byteLength(marker) > limit) marker = limit >= 11 ? '[truncated]' : '...';
  // Single-line diagnostics often start with a long path before the error type.
  const clipped = truncateUtf8Middle(text, limit, marker, lines === 1 ? 0.75 : 0.5);
  return { text: clipped, truncated: true, originalBytes };
}
