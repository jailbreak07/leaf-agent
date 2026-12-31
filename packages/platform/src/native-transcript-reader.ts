// A CLI's event stream is a transport log, often bounded and replayed on
// resume. Take the native session's append-only prefix while its HOME is
// leased or read it up to a persisted owner turn's cutoff. Paths never come
// from provider records or client requests.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { redactSecretValue } from './secret-guard.ts';
import type {
  NativeTranscriptCursor, NativeTranscriptReader, NativeTranscriptReadOptions, NativeTranscriptSnapshot,
} from './native-transcript.ts';

type Source = NativeTranscriptCursor['source'];
type Candidate = { source: Source; file: string };
type Row = Record<string, unknown>;
type Locator = () => Promise<string | null>;

// Limit a single uncommitted delta, independent of total session length.
// Oversized or unverified files fall back to the measured Leaf requests.
const MAX_DELTA = 64 * 1024 * 1024;
const TAIL_SIZE = 4096;

function asRecord(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function timeOf(row: Row): number {
  const value = row.timestamp ?? row.created_at ?? row.createdAt;
  if (typeof value === 'string') return Date.parse(value);
  return typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : NaN;
}

function isPrompt(row: Row, prompt: string): boolean {
  const body = asRecord(row.payload ?? row.message ?? row);
  const type = String(row.type ?? '').toUpperCase();
  if (body.role !== 'user' && type !== 'USER_INPUT' && type !== 'USER') return false;
  const value = body.content ?? body.text ?? body.user_input ?? row.content;
  const text = Array.isArray(value)
    ? value.map(part => typeof part === 'string' ? part : asRecord(part).text).join('\n')
    : typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const normalized = text.replaceAll('\r\n', '\n');
  // Historical manifests have already gone through the secret guard.
  return normalized.includes(prompt) || redactSecretValue(normalized).includes(prompt);
}

function sessionMatches(row: Row, source: Source, id: string): boolean {
  if (source === 'codex' && row.type === 'session_meta') return asRecord(row.payload).id === id;
  if (source === 'pi' && row.type === 'session') return row.id === id;
  const key = source === 'claude' ? row.sessionId : row.conversation_id;
  return !key || key === id;
}

// Reject symlinked subdirectories, links outside the configured profile and
// special files. Compare the opened descriptor to the validated file before
// reading. No directory supplied by a transcript record is followed.
async function checkedPath(root: string, file: string): Promise<string | undefined> {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;
  const base = await realpath(root);
  if (base !== path.resolve(root)) return;
  const resolved = path.join(base, relative);
  if (await realpath(resolved) === resolved) return resolved;
}

async function readBytes(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, start + done);
    if (!bytesRead) throw new Error('Session changed during capture');
    done += bytesRead;
  }
  return bytes;
}

async function tailHash(file: FileHandle, end: number): Promise<string> {
  const length = Math.min(end, TAIL_SIZE);
  return createHash('sha256').update(await readBytes(file, end - length, length)).digest('hex');
}

async function readCandidate(
  root: string, candidate: Candidate, id: string, prompt: string, cutoff: number,
  cursor?: NativeTranscriptCursor, strictCutoff = false,
): Promise<NativeTranscriptSnapshot | undefined> {
  const { source } = candidate;
  const filename = await checkedPath(root, candidate.file);
  if (!filename) return;
  const expected = await lstat(filename);
  if (!expected.isFile() || expected.nlink !== 1 || expected.size === 0) return;
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.nlink !== 1) return;
    // Freeze the byte boundary first. A later append cannot change this turn.
    const size = Math.min(stat.size, expected.size);
    const start = cursor && cursor.source === source && cursor.sessionId === id &&
      Number.isSafeInteger(cursor.end) && cursor.end > 0 && cursor.end <= size &&
      cursor.tailHash === await tailHash(file, cursor.end) ? cursor.end : 0;
    if (size <= start || size - start > MAX_DELTA) return;
    const bytes = await readBytes(file, start, size - start);
    const records: Row[] = [];
    let matched = false;
    let sawTimedRecord = false;
    let offset = 0;
    while (offset < bytes.length) {
      const nl = bytes.indexOf(10, offset);
      const line = bytes.toString('utf8', offset, nl === -1 ? bytes.length : nl).trim();
      if (line) {
        let row: Row;
        try {
          row = asRecord(JSON.parse(line));
        } catch {
          // A process may still be writing its last record. Only sealed
          // lines count towards this cursor, never jump over a corrupt row.
          if (nl === -1) break;
          return;
        }
        const at = timeOf(row);
        if (Number.isFinite(at)) {
          sawTimedRecord = true;
          if (at > cutoff) break;
        } else if (strictCutoff && sawTimedRecord) {
          // Historical reads cannot safely cross an untimestamped record after
          // the first timed event. Stop before it rather than leaking a later
          // provider record into the selected Output's Input.
          break;
        }
        if (!sessionMatches(row, source, id)) return;
        matched ||= isPrompt(row, prompt);
        records.push(row);
      }
      offset = nl === -1 ? bytes.length : nl + 1;
    }
    // A replaced or truncated file invalidates the cursor and requires a
    // new prompt match. A caller-supplied cursor alone proves nothing.
    if ((!matched && !start) || !records.length || (strictCutoff && !sawTimedRecord)) return;
    const end = start + offset;
    return {
      source, sessionId: id, start, end, cutoff,
      tailHash: await tailHash(file, end),
      records: redactSecretValue(records),
    };
  } finally {
    await file.close();
  }
}

// Codex's UUIDv7 embeds the session start time. Only inspect the corresponding
// calendar folders (including either side of midnight), never scan all homes.
function codexDates(id: string, now: number): string[] {
  const time = /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id) ? parseInt(id.slice(0, 13).replace('-', ''), 16) : now;
  return [...new Set([time, time - 86_400_000, time + 86_400_000, now]
    .map(ts => new Date(ts).toISOString().slice(0, 10).replaceAll('-', path.sep)))];
}

async function candidates(
  source: Source, root: string, sid: string, cwd: string, cutoff: number, locate?: Locator,
): Promise<Candidate[]> {
  if (source === 'agy') {
    const log = path.join(root, 'brain', sid, '.system_generated', 'logs');
    return [{ source: 'agy-full', file: path.join(log, 'transcript_full.jsonl') }];
  }
  if (source === 'claude') {
    const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    return [{ source, file: path.join(root, 'projects', project, sid + '.jsonl') }];
  }
  const native = await locate?.().catch(() => null);
  const matches = (name: string) => source === 'codex'
    ? name.startsWith('rollout-') && name.endsWith('-' + sid + '.jsonl')
    : name.endsWith('_' + sid + '.jsonl') || name === sid + '.jsonl';
  const sessions = path.join(root, 'sessions');
  if (native && path.isAbsolute(native) && matches(path.basename(native)) &&
      path.normalize(native).startsWith(sessions + path.sep)) return [{ source, file: native }];
  const slug = '--' + cwd.replace(/^[/\\]/u, '').replaceAll(/[/\\:]/gu, '-') + '--';
  for (const bucket of source === 'codex' ? codexDates(sid, cutoff) : [slug]) {
    const dir = await checkedPath(root, path.join(sessions, bucket)).catch(() => undefined);
    if (!dir) continue;
    const names = (await readdir(dir)).filter(matches);
    if (names.length === 1) return [{ source, file: path.join(sessions, bucket, names[0]!) }];
    if (names.length > 1) return [];
  }
  return [];
}

export function nativeTranscriptReader(
  runtime: string, env: NodeJS.ProcessEnv, cwd: string, agyProfileDir?: string, locate?: Locator,
): NativeTranscriptReader | undefined {
  const home = env.HOME || env.USERPROFILE;
  const source = runtime === 'antigravity' ? 'agy' : runtime;
  if (source !== 'agy' && source !== 'codex' && source !== 'claude' && source !== 'pi') return;
  const gemini = agyProfileDir || env.GEMINI_HOME || (home && path.join(home, '.gemini'));
  const root = source === 'agy' ? (!agyProfileDir && env.AGY_HOME) || (gemini && path.join(gemini, 'antigravity-cli'))
    : source === 'codex' ? env.CODEX_HOME || (home && path.join(home, '.codex'))
    : source === 'claude' ? env.CLAUDE_CONFIG_DIR || (home && path.join(home, '.claude'))
    : env.OAR_PI_AGENT_DIR || env.PI_CODING_AGENT_DIR || (home && path.join(home, '.pi', 'agent'));
  if (!root || !path.isAbsolute(root)) return;
  return async (id, input, cursor, options?: NativeTranscriptReadOptions) => {
    const cutoff = options?.cutoff ?? Date.now();
    const prompt = input.trim().replaceAll('\r\n', '\n');
    if (!prompt || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id)) return;
    const paths = await candidates(source, root, id, path.resolve(cwd), cutoff, locate).catch(() => []);
    for (const candidate of paths) {
      const result = await readCandidate(root, candidate, id, prompt, cutoff, cursor, options?.cutoff !== undefined).catch(() => undefined);
      if (result) return result;
    }
    return;
  };
}
