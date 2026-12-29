import fs from 'node:fs';
import path from 'node:path';
import { normalizeCliTextInput } from '../cli-output.ts';
import { readStdinText, type ParsedCliArgs } from './env.ts';

const DEFAULT_FILE_BODY_FLAGS = ['file', 'body-file', 'f'] as const;

export interface ResolveTextBodyOptions {
  parsed: ParsedCliArgs;
  cwd: string;
  /** Inline flag names accepted by this command (without leading dashes). */
  inlineFlags: readonly string[];
  /** File flag names accepted by this command (defaults to ['file', 'body-file', 'f']). */
  fileFlags?: readonly string[];
  /** Optional positional body text (only for commands that accept positional body text). */
  positionalText?: string;
  /** Whether a single positional '-' reads stdin (preserved for `ctx post`). */
  allowPositionalDashStdin?: boolean;
  /** Whether to fall back to implicit piped stdin for required bodies when !process.stdin.isTTY. */
  allowImplicitPipedStdin?: boolean;
  /**
   * Non-empty validation mode:
   * - 'always': text is required and cannot be empty/whitespace-only.
   * - 'when-file': text is optional when omitted, but explicit --file/--body-file/-f cannot yield empty/whitespace-only text.
   * - 'when-provided': text is optional when omitted, but any provided source cannot yield empty/whitespace-only text.
   */
  requireNonEmpty: 'always' | 'when-file' | 'when-provided';
  /** Custom error message used when text is missing/empty under requireNonEmpty='always'. */
  emptyErrorMessage?: string;
  /** Human-readable field label for error messages (default: 'body'). */
  fieldLabel?: string;
}

export interface ResolvedTextBody {
  text: string | undefined;
  source: 'file' | 'stdin' | 'inline' | 'positional' | 'none';
}

function fmtFlag(name: string): string {
  return name.length === 1 ? `-${name}` : `--${name}`;
}

/**
 * Unified UTF-8 body reader for ctx write-text commands.
 * Supports `--file <path|->`, `--body-file <path|->`, `-f <path|->`, inline flags,
 * optional positional text, and (when opted in) implicit piped stdin.
 *
 * Fails closed on:
 * - conflicting file + inline/positional inputs or multiple file flags
 * - missing/blank path argument for a file flag
 * - unreadable/missing file path
 * - empty/whitespace-only body per command semantics
 */
export async function resolveTextBodyInput(
  opts: ResolveTextBodyOptions,
): Promise<ResolvedTextBody> {
  const { parsed, cwd, inlineFlags } = opts;
  const fileFlags = opts.fileFlags ?? DEFAULT_FILE_BODY_FLAGS;
  const label = opts.fieldLabel ?? 'body';

  const presentFileFlags = fileFlags.filter((k) => parsed.flags.has(k));
  if (presentFileFlags.length > 1) {
    throw new Error(
      `Conflicting file flags: ${presentFileFlags.map(fmtFlag).join(' and ')} (specify only one).`,
    );
  }

  const fileKey = presentFileFlags[0];
  let filePath: string | undefined;
  if (fileKey !== undefined) {
    const multi = parsed.multiFlags.get(fileKey);
    if (multi && multi.length > 1) {
      throw new Error(`Duplicate file flag ${fmtFlag(fileKey)} specified multiple times.`);
    }
    const rawFile = parsed.flags.get(fileKey);
    if (parsed.danglingFlags?.has(fileKey) || typeof rawFile !== 'string' || rawFile.trim().length === 0) {
      throw new Error(`Missing path for ${fmtFlag(fileKey)} (pass a file path or "-" for stdin).`);
    }
    filePath = rawFile;
  }

  const presentInlineFlags = inlineFlags.filter((k) => parsed.flags.has(k));
  const rawPositional = opts.positionalText ?? '';
  const hasPositional = opts.positionalText !== undefined;

  if (presentInlineFlags.length > 1) {
    throw new Error(
      `Conflicting ${label} flags: ${presentInlineFlags.map(fmtFlag).join(' and ')} (specify only one).`,
    );
  }

  if (fileKey !== undefined) {
    if (presentInlineFlags.length > 0) {
      throw new Error(
        `Cannot combine ${fmtFlag(fileKey)} with ${presentInlineFlags.map(fmtFlag).join(', ')} (choose either file/stdin or inline text).`,
      );
    }
    if (hasPositional) {
      throw new Error(
        `Cannot combine ${fmtFlag(fileKey)} with positional text (choose either file/stdin or positional text).`,
      );
    }
  } else if (presentInlineFlags.length > 0) {
    const inlineKey = presentInlineFlags[0]!;
    if (parsed.danglingFlags?.has(inlineKey) || typeof parsed.flags.get(inlineKey) !== 'string') {
      throw new Error(`Missing value for ${fmtFlag(inlineKey)}.`);
    }
    if (hasPositional) {
      throw new Error(
        `Cannot combine ${fmtFlag(inlineKey)} with positional text (choose either inline flag or positional text).`,
      );
    }
  }

  let text: string | undefined;
  let source: ResolvedTextBody['source'] = 'none';

  if (fileKey !== undefined && filePath !== undefined) {
    if (filePath === '-') {
      text = await readStdinText();
      source = 'stdin';
    } else {
      const resolvedPath = path.resolve(cwd, filePath);
      try {
        text = normalizeCliTextInput(fs.readFileSync(resolvedPath, 'utf8'));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read ${fmtFlag(fileKey)} "${filePath}": ${msg}`);
      }
      source = 'file';
    }
  } else if (
    opts.allowPositionalDashStdin &&
    presentInlineFlags.length === 0 &&
    rawPositional.trim() === '-'
  ) {
    text = await readStdinText();
    source = 'stdin';
  } else if (presentInlineFlags.length > 0) {
    const inlineKey = presentInlineFlags[0];
    if ((parsed.multiFlags.get(inlineKey)?.length ?? 0) > 1) {
      throw new Error(`Duplicate ${label} flag ${fmtFlag(inlineKey)} specified multiple times.`);
    }
    const rawInline = parsed.flags.get(inlineKey);
    if (parsed.danglingFlags?.has(inlineKey) || typeof rawInline !== 'string') {
      throw new Error(`Missing value for ${fmtFlag(inlineKey)}.`);
    }
    text = normalizeCliTextInput(rawInline);
    source = 'inline';
  } else if (hasPositional) {
    text = normalizeCliTextInput(rawPositional);
    source = 'positional';
  } else if (opts.allowImplicitPipedStdin && !process.stdin.isTTY) {
    text = await readStdinText();
    source = 'stdin';
  }

  const isBlank = text === undefined || text.trim().length === 0;
  if (opts.requireNonEmpty === 'always' && isBlank) {
    throw new Error(opts.emptyErrorMessage ?? `Missing or empty ${label}.`);
  }
  if (opts.requireNonEmpty === 'when-file' && (source === 'file' || source === 'stdin') && isBlank) {
    const srcDesc = fileKey !== undefined ? `${fmtFlag(fileKey)} "${filePath}"` : 'stdin';
    throw new Error(`Empty ${label} from ${srcDesc}: provide non-empty text or omit ${fileKey ? fmtFlag(fileKey) : '--file'}.`);
  }
  if (opts.requireNonEmpty === 'when-provided' && source !== 'none' && isBlank) {
    throw new Error(opts.emptyErrorMessage ?? `Empty ${label}: provide non-empty text.`);
  }

  return { text, source };
}
