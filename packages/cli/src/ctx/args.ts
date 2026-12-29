import { AsyncLocalStorage } from 'node:async_hooks';
import { normalizeCliTextInput } from '../cli-meta.ts';

export class CliUsageError extends Error {
  readonly code = 'CLI_USAGE' as const;
  readonly exitCode = 2 as const;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CliUsageError';
  }
}

export function resolveCliErrorExitCode(err: unknown): number {
  if (err instanceof CliUsageError) return 2;
  const code = (err as { exitCode?: unknown } | null)?.exitCode;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 1 && code <= 255) {
    return code;
  }
  return 1;
}

export interface CtxGlobalFlags {
  json: boolean;
  dataDir?: string;
}

const ctxGlobalFlagsStore = new AsyncLocalStorage<CtxGlobalFlags>();
const leafCliContextStore = new AsyncLocalStorage<boolean>();
let pendingTopLevelDataDir: string | undefined;

export function runWithLeafCliContext<T>(fn: () => T): T {
  return leafCliContextStore.run(true, fn);
}

export function isInLeafCliContext(): boolean {
  return leafCliContextStore.getStore() === true;
}

export function getActiveCtxGlobalFlags(): CtxGlobalFlags | undefined {
  return ctxGlobalFlagsStore.getStore();
}

export function clearPendingTopLevelDataDir(): void {
  pendingTopLevelDataDir = undefined;
}

export function runWithCtxGlobalFlags<T>(flags: CtxGlobalFlags, fn: () => T): T {
  const parent = ctxGlobalFlagsStore.getStore();
  const consumedDataDir = pendingTopLevelDataDir;
  pendingTopLevelDataDir = undefined;
  const effectiveDataDir = flags.dataDir ?? consumedDataDir ?? parent?.dataDir;
  return ctxGlobalFlagsStore.run(
    effectiveDataDir !== undefined ? { ...flags, dataDir: effectiveDataDir } : flags,
    fn,
  );
}

export function getCtxGlobalJson(): boolean {
  return ctxGlobalFlagsStore.getStore()?.json === true;
}

export interface ExtractedGlobalCtxFlags {
  argv: string[];
  json: boolean;
  dataDir?: string;
}

/**
 * Strips leading global `ctx` flags (`--json` / `--json=<bool>`) before the subcommand
 * and extracts `--data-dir <dir>` / `--data-dir=<dir>` anywhere prior to `--`,
 * without mutating arguments after `--`.
 */
export function extractGlobalCtxFlags(argv: readonly string[]): ExtractedGlobalCtxFlags {
  const inNestedDispatch = ctxGlobalFlagsStore.getStore() !== undefined;
  let json = false;
  let dataDir: string | undefined;
  let inLeadingPrefix = true;
  const out: string[] = [];

  const recordDataDir = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) {
      throw new CliUsageError('Missing value for --data-dir');
    }
    if (dataDir !== undefined) {
      throw new CliUsageError('Duplicate --data-dir flag (specify only one).');
    }
    dataDir = trimmed;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (inLeadingPrefix && tok === '--json') {
      json = true;
      continue;
    }
    if (inLeadingPrefix && tok.startsWith('--json=')) {
      json = parseStrictBoolFlagValue(tok.slice('--json='.length), 'json');
      continue;
    }
    if (!inNestedDispatch && tok === '--data-dir') {
      const next = argv[i + 1];
      if (next === undefined || looksLikeCliOptionToken(next) || next.trim() === '') {
        throw new CliUsageError('Missing value for --data-dir');
      }
      recordDataDir(next);
      i += 1;
      continue;
    }
    if (!inNestedDispatch && tok.startsWith('--data-dir=')) {
      recordDataDir(tok.slice('--data-dir='.length));
      continue;
    }
    inLeadingPrefix = false;
    out.push(tok);
  }

  if (!inNestedDispatch) {
    pendingTopLevelDataDir = dataDir;
    if (dataDir !== undefined) {
      const scheduled = dataDir;
      queueMicrotask(() => {
        if (pendingTopLevelDataDir === scheduled) {
          pendingTopLevelDataDir = undefined;
        }
      });
    }
  }

  return dataDir !== undefined ? { argv: out, json, dataDir } : { argv: out, json };
}

function looksLikeCliOptionToken(token: string): boolean {
  if (token === '--') return true;
  if (/^--[A-Za-z0-9_][A-Za-z0-9_.-]*(?:=[\s\S]*)?$/.test(token)) return true;
  if (/^-[A-Za-z]$/.test(token)) return true;
  return false;
}

const DEFAULT_SHORT_VALUE_FLAGS = new Set(['m', 'f', 't', 'p', 'l']);
const UNIVERSAL_BOOLEAN_LONG_FLAGS = new Set(['help', 'json']);

/**
 * Resolves effective `--json` mode for error formatting while honoring `--` terminators
 * and default short value flags (e.g. `-m value`, `-m=--json`).
 */
export function hasJsonFlagInArgs(argv: readonly string[], defaultJson = false): boolean {
  let result = defaultJson;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--') break;
    if (tok === '--json') {
      result = true;
      continue;
    }
    if (tok.startsWith('--json=')) {
      try {
        result = parseStrictBoolFlagValue(tok.slice('--json='.length), 'json');
      } catch {
        // Keep current error output mode if --json=<invalid> itself triggered the error.
      }
      continue;
    }
    if (tok.length === 2 && tok.startsWith('-') && DEFAULT_SHORT_VALUE_FLAGS.has(tok.slice(1))) {
      const next = argv[i + 1];
      if (next !== undefined && !looksLikeCliOptionToken(next)) {
        i += 1;
      }
      continue;
    }
  }
  return result;
}

export interface ParsedCliArgs {
  positionals: string[];
  /** Original argv indices corresponding 1:1 with `positionals`. */
  positionalIndices: number[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
  /** Non-boolean value flags that appeared without a value at least once. */
  danglingFlags?: Set<string>;
}

export interface ParseCliArgsOptions {
  /** Subcommand-local boolean long flags (merged with universal `--help` / `--json`). */
  booleanFlags?: Iterable<string>;
  /** Optional override for single-letter flags that consume the next argument. */
  shortValueFlags?: Iterable<string>;
}

export function parseCliArgs(argv: string[], opts?: ParseCliArgsOptions): ParsedCliArgs {
  const positionals: string[] = [];
  const positionalIndices: number[] = [];
  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();
  const danglingFlags = new Set<string>();
  const boolLongFlags = opts?.booleanFlags
    ? new Set([...UNIVERSAL_BOOLEAN_LONG_FLAGS, ...opts.booleanFlags])
    : UNIVERSAL_BOOLEAN_LONG_FLAGS;
  const shortValueFlags = opts?.shortValueFlags
    ? new Set(opts.shortValueFlags)
    : DEFAULT_SHORT_VALUE_FLAGS;

  const setVal = (key: string, val: string) => {
    flags.set(key, val);
    const arr = multiFlags.get(key) ?? [];
    arr.push(val);
    multiFlags.set(key, arr);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        positionals.push(argv[j]!);
        positionalIndices.push(j);
      }
      break;
    }
    if (/^--[A-Za-z0-9_][A-Za-z0-9_.-]*(?:=[\s\S]*)?$/.test(arg)) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        setVal(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        if (boolLongFlags.has(key)) {
          flags.set(key, true);
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !looksLikeCliOptionToken(next)) {
            setVal(key, next);
            i += 1;
          } else {
            flags.set(key, true);
            danglingFlags.add(key);
          }
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2 && /^[A-Za-z]$/.test(arg[1]!)) {
      const short = arg.slice(1);
      if (short === 'h') {
        flags.set('help', true);
      } else if (short === 'n') {
        flags.set('n', true);
      } else if (shortValueFlags.has(short)) {
        const next = argv[i + 1];
        if (next !== undefined && !looksLikeCliOptionToken(next)) {
          setVal(short, next);
          i += 1;
        } else {
          flags.set(short, true);
          danglingFlags.add(short);
        }
      } else {
        flags.set(short, true);
      }
    } else if (
      arg.startsWith('-') &&
      !arg.startsWith('--') &&
      arg.length > 2 &&
      /^[A-Za-z]$/.test(arg[1]!) &&
      arg[2] === '=' &&
      shortValueFlags.has(arg[1]!)
    ) {
      setVal(arg[1]!, arg.slice(3));
    } else if (/^-[A-Za-z][A-Za-z0-9_-]+(?:=.*)?$/.test(arg)) {
      const eqIdx = arg.indexOf('=');
      const rawFlag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      flags.set(rawFlag, true);
    } else {
      positionals.push(arg);
      positionalIndices.push(i);
    }
  }

  return { positionals, positionalIndices, flags, multiFlags, danglingFlags };
}

/**
 * Strips long boolean flags (`--name` and `--name=...`) prior to any `--` separator
 * before forwarding argv to a delegated subcommand handler.
 */
export function stripLongFlags(argv: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (names.some((name) => tok === `--${name}` || tok.startsWith(`--${name}=`))) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

export function formatCliFlag(key: string): string {
  if (key.startsWith('-')) return key;
  return key.length === 1 ? `-${key}` : `--${key}`;
}

export function assertAllowedFlags(
  parsed: ParsedCliArgs,
  allowed: ReadonlySet<string>,
  cmdLabel: string,
  usage?: string,
  opts?: { inline?: boolean },
): void {
  for (const key of parsed.flags.keys()) {
    if (!allowed.has(key)) {
      const sep = opts?.inline ? ' ' : '\n';
      const suffix = usage ? `${sep}${usage}` : '';
      const hint =
        key.startsWith('-') && !key.startsWith('--') && key.length > 2
          ? ` (did you mean -${key}?)`
          : '';
      throw new CliUsageError(`Unknown flag ${formatCliFlag(key)}${hint} for "${cmdLabel}".${suffix}`);
    }
  }
}

export function requireOptionalStringFlag(
  parsed: ParsedCliArgs,
  keys: readonly string[],
  displayFlag: string,
  opts?: { allowBlank?: boolean; missingMessage?: string },
): string | undefined {
  const presentKeys = keys.filter((k) => parsed.flags.has(k));
  if (presentKeys.length === 0) return undefined;
  if (presentKeys.length > 1) {
    throw new CliUsageError(
      `Conflicting flags: ${presentKeys.map(formatCliFlag).join(' and ')} (specify only one).`,
    );
  }
  const key = presentKeys[0]!;
  const raw = parsed.flags.get(key);
  if (
    parsed.danglingFlags?.has(key) ||
    raw === true ||
    typeof raw !== 'string' ||
    (!opts?.allowBlank && raw.trim() === '')
  ) {
    throw new CliUsageError(opts?.missingMessage ?? `Missing value for ${displayFlag}`);
  }
  if ((parsed.multiFlags.get(key)?.length ?? 0) > 1) {
    throw new CliUsageError(`Duplicate ${formatCliFlag(key)} flag (specify only one).`);
  }
  return raw;
}

export function requireCsvFlagValues(
  parsed: ParsedCliArgs,
  keys: readonly string[],
  displayFlag: string,
  opts?: {
    conflictAliases?: boolean;
    missingMessage?: string;
    emptyMessage?: (raw: string) => string;
  },
): string[] | undefined {
  const presentKeys = keys.filter((k) => parsed.flags.has(k));
  if (presentKeys.length === 0) return undefined;
  if (opts?.conflictAliases !== false && presentKeys.length > 1) {
    throw new CliUsageError(
      `Conflicting flags: ${presentKeys.map(formatCliFlag).join(' and ')} (specify only one).`,
    );
  }
  const missingMsg = opts?.missingMessage ?? `Missing value for ${displayFlag}`;
  for (const key of presentKeys) {
    if (parsed.danglingFlags?.has(key) || parsed.flags.get(key) === true) {
      throw new CliUsageError(missingMsg);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of presentKeys) {
    const rawList = parsed.multiFlags.get(key) ?? [];
    if (rawList.length === 0) {
      throw new CliUsageError(missingMsg);
    }
    for (const raw of rawList) {
      const parts = splitCsv(raw);
      if (parts.length === 0) {
        throw new CliUsageError(
          opts?.emptyMessage
            ? opts.emptyMessage(raw)
            : `Missing value for ${displayFlag} (${JSON.stringify(raw)} contains no non-empty items).`,
        );
      }
      for (const p of parts) {
        if (!seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
      }
    }
  }
  return out;
}

export function getStringFlag(parsed: ParsedCliArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = parsed.flags.get(key);
    if (typeof val === 'string') return val;
  }
  return undefined;
}

/**
 * Strictly parses a boolean CLI flag value.
 * Accepts boolean literals or case-insensitive `'true' | '1' | 'false' | '0'`,
 * failing fast on any other value (such as `'yes'`, `'no'`, or `''`).
 */
export function parseStrictBoolFlagValue(raw: string | boolean, flagKey: string): boolean {
  if (raw === true) return true;
  if (raw === false) return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new CliUsageError(
    `Invalid boolean value ${JSON.stringify(raw)} for ${formatCliFlag(flagKey)}. Expected true|false or 1|0.`,
  );
}

export function getBoolFlag(parsed: ParsedCliArgs, ...keys: string[]): boolean {
  let matched = false;
  let explicitJson = false;
  for (const key of keys) {
    const multi = parsed.multiFlags.get(key);
    if (multi) {
      for (const raw of multi) {
        parseStrictBoolFlagValue(raw, key);
      }
    }
    if (!parsed.flags.has(key)) continue;
    if (key === 'json') explicitJson = true;
    if (parseStrictBoolFlagValue(parsed.flags.get(key)!, key)) {
      matched = true;
    }
  }
  if (!matched && !explicitJson && keys.includes('json') && getCtxGlobalJson()) {
    return true;
  }
  return matched;
}

export function getIntFlag(parsed: ParsedCliArgs, ...keys: string[]): number | undefined {
  for (const key of keys) {
    if (parsed.danglingFlags?.has(key) || parsed.flags.get(key) === true) {
      throw new CliUsageError(`Missing integer value for ${formatCliFlag(key)}`);
    }
  }
  const raw = requireOptionalStringFlag(parsed, keys, formatCliFlag(keys[0]!), { allowBlank: true });
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliUsageError(`Invalid integer flag value: ${JSON.stringify(raw)}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new CliUsageError(`Invalid integer flag value: ${JSON.stringify(raw)}`);
  }
  return n;
}

export interface ParsePositiveLimitOptions {
  aliases?: readonly string[];
  defaultValue?: number;
  min?: number;
  max?: number;
  missingMessage?: string;
}

export function parsePositiveLimitFlag(
  flags: ReadonlyMap<string, string | boolean> | ParsedCliArgs,
  name: string,
  opts: ParsePositiveLimitOptions & { defaultValue: number },
): number;
export function parsePositiveLimitFlag(
  flags: ReadonlyMap<string, string | boolean> | ParsedCliArgs,
  name?: string,
  opts?: ParsePositiveLimitOptions,
): number | undefined;
export function parsePositiveLimitFlag(
  flags: ReadonlyMap<string, string | boolean> | ParsedCliArgs,
  name = 'limit',
  opts?: ParsePositiveLimitOptions,
): number | undefined {
  const isMap = flags instanceof Map;
  const map = isMap ? flags : (flags as ParsedCliArgs).flags;
  const danglingFlags = isMap ? undefined : (flags as ParsedCliArgs).danglingFlags;
  const keys = [name, ...(opts?.aliases ?? [])];
  const min = opts?.min ?? 1;
  const max = opts?.max;
  const displayFlag = name.length === 1 ? `-${name}` : `--${name}`;
  const rangeDesc =
    max !== undefined ? `integer between ${min} and ${max}` : `positive integer >= ${min}`;

  const missingMsg = opts?.missingMessage ?? `Missing value for ${displayFlag}. Expected ${rangeDesc}.`;

  let presentKey: string | undefined;
  for (const key of keys) {
    if (danglingFlags?.has(key)) {
      throw new CliUsageError(missingMsg);
    }
    if (map.has(key) && presentKey === undefined) {
      presentKey = key;
    }
  }
  if (presentKey === undefined) {
    return opts?.defaultValue;
  }

  const raw = map.get(presentKey);
  if (raw === true || (typeof raw === 'string' && raw.trim() === '')) {
    throw new CliUsageError(missingMsg);
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Invalid ${displayFlag} value ${JSON.stringify(raw)}. Expected ${rangeDesc}.`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    throw new CliUsageError(`Invalid ${displayFlag} value (${value}). Expected ${rangeDesc}.`);
  }
  return value;
}

export function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return normalizeCliTextInput(Buffer.concat(chunks).toString('utf8'));
}

export interface ParsedCatTarget {
  id: string;
  startLine: number | null;
  endLine: number | null;
}

export function parseCatTarget(raw: string): ParsedCatTarget {
  const hashIdx = raw.indexOf('#');
  if (hashIdx === -1) {
    return { id: raw, startLine: null, endLine: null };
  }
  const id = raw.slice(0, hashIdx);
  const range = raw.slice(hashIdx + 1);
  const m = range.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!m) {
    throw new CliUsageError(
      `Invalid line range in target ${JSON.stringify(raw)}. Example: ctx show ${id || 'tool42'}#L1-L40`,
    );
  }
  const startLine = Number.parseInt(m[1], 10);
  const endLine = m[2] ? Number.parseInt(m[2], 10) : startLine;
  if (startLine < 1 || endLine < startLine) {
    throw new CliUsageError(
      `Invalid line range bounds in ${JSON.stringify(raw)}. Example: ctx show ${id || 'tool42'}#L1-L40`,
    );
  }
  return { id, startLine, endLine };
}

export function writeOutput(data: unknown, asJson: boolean, formatted?: string): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data)}\n`);
  } else {
    const text = formatted !== undefined ? formatted : typeof data === 'string' ? data : JSON.stringify(data);
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  }
}
