import { hasWritableScope } from '../../../../platform/src/index.ts';
import type { ParsedCliArgs } from '../env.ts';

const MAX_BRACE_EXPANSIONS = 128;

function hasTraversalSegment(rawPath: string): boolean {
  const trimmed = rawPath.trimStart();
  const body = trimmed.startsWith('!') ? trimmed.slice(1).trimStart() : trimmed;
  return body.split(/[\\/]+/).some((seg) => seg === '..');
}

function validateExpandedScopeEntry(pattern: string, expanded: string): void {
  const trimmed = expanded.trim();
  if (trimmed.startsWith('!')) {
    const inner = trimmed.slice(1).trim();
    if (!inner) {
      throw new Error(`Invalid worktree writeScope "${pattern}": empty negation pattern is forbidden`);
    }
    if (inner.startsWith('!')) {
      throw new Error(`Invalid worktree writeScope "${pattern}": nested negation is forbidden`);
    }
  }
  if (hasTraversalSegment(trimmed)) {
    throw new Error(
      `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
    );
  }
}

/**
 * Expands balanced brace alternation groups (e.g. `packages/{execd,harness}/**` ->
 * `['packages/execd/**', 'packages/harness/**']`) so downstream path/glob evaluators
 * match every branch accurately.
 * Fails closed on empty/whitespace brace alternatives (which would collapse to a parent
 * directory or root) and on `..` path traversal segments.
 */
export function expandBraceGlob(pattern: string, maxExpansions = MAX_BRACE_EXPANSIONS): string[] {
  const results: string[] = [];
  const queue: string[] = [pattern];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let openIdx = -1;
    let closeIdx = -1;
    let hasTopLevelComma = false;

    for (let start = 0; start < current.length; start += 1) {
      if (current[start] !== '{') continue;
      let depth = 0;
      let commaFound = false;
      let matchedClose = -1;
      for (let i = start; i < current.length; i += 1) {
        const ch = current[i]!;
        if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            matchedClose = i;
            break;
          }
        } else if (ch === ',' && depth === 1) {
          commaFound = true;
        }
      }
      if (matchedClose !== -1 && commaFound) {
        openIdx = start;
        closeIdx = matchedClose;
        hasTopLevelComma = true;
        break;
      }
    }

    if (!hasTopLevelComma || openIdx === -1 || closeIdx === -1) {
      validateExpandedScopeEntry(pattern, current);
      results.push(current);
      continue;
    }

    const prefix = current.slice(0, openIdx);
    const body = current.slice(openIdx + 1, closeIdx);
    const suffix = current.slice(closeIdx + 1);

    const parts: string[] = [];
    let segStart = 0;
    let depth = 0;
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(body.slice(segStart, i));
        segStart = i + 1;
      }
    }
    parts.push(body.slice(segStart));

    if (results.length + queue.length + parts.length > maxExpansions) {
      throw new Error(
        `Invalid worktree writeScope "${pattern}": brace expansion exceeded maximum (${maxExpansions})`,
      );
    }
    for (const part of parts) {
      const trimmedPart = part.trim();
      if (trimmedPart.length === 0) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": empty brace alternation is forbidden`,
        );
      }
      if (hasTraversalSegment(trimmedPart)) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
        );
      }
      const candidate = `${prefix}${trimmedPart}${suffix}`;
      if (hasTraversalSegment(candidate)) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
        );
      }
      queue.push(candidate);
    }
  }

  return results;
}

/**
 * Brace-aware CSV splitter for worktree `--worktree` / `--write-scope` globs.
 * Does not split on commas inside `{...}` groups and expands `{a,b}` alternations cleanly.
 */
export function splitBraceAwareCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  const segments: string[] = [];
  let segStart = 0;
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const seg = raw.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    }
  }
  const tail = raw.slice(segStart).trim();
  if (tail.length > 0) segments.push(tail);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const seg of segments) {
    for (const expanded of expandBraceGlob(seg)) {
      const trimmed = expanded.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Merges and validates one or more `--worktree-glob` / `--write-scope` flag values
 * using brace-aware CSV splitting, rejecting any empty or comma-only occurrence.
 */
export function parseWorktreeScopeValues(
  rawFlag: string | readonly string[],
  flagDisplay: string,
): string[] {
  const rawList = typeof rawFlag === 'string' ? [rawFlag] : rawFlag;
  if (rawList.length === 0) {
    throw new Error(
      `Missing value for ${flagDisplay} <glob>. Example: ${flagDisplay} "packages/cli/**"`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const parts = splitBraceAwareCsv(item);
    if (parts.length === 0) {
      throw new Error(
        `Invalid ${flagDisplay} value ${JSON.stringify(item)}: expected at least one non-empty path/glob pattern. Example: ${flagDisplay} "packages/cli/**"`,
      );
    }
    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    }
  }
  if (!hasWritableScope(out)) {
    throw new Error(
      `Invalid ${flagDisplay} value: writeScope must include at least one positive include pattern`,
    );
  }
  return out;
}

export function readWorktreeScopeMultiFlag(
  parsed: ParsedCliArgs,
  scopeFlag: 'worktree-glob' | 'write-scope',
): string[] | undefined {
  if (!parsed.flags.has(scopeFlag)) return undefined;
  const raw = parsed.flags.get(scopeFlag);
  if (parsed.danglingFlags?.has(scopeFlag) || typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(
      `Missing value for --${scopeFlag} <glob>. Example: --${scopeFlag} "packages/cli/**"`,
    );
  }
  const rawList = parsed.multiFlags.get(scopeFlag) ?? [raw];
  parseWorktreeScopeValues(rawList, `--${scopeFlag}`);
  return rawList;
}

export function resolveProvisionWriteScope(input: {
  rawWorktreeFlag: string | boolean | undefined;
  worktreeGlobFlag?: string | readonly string[];
  writeScopeFlag?: string | readonly string[];
}): { writeScope: string[]; hasExplicitScope: boolean } {
  if (input.worktreeGlobFlag !== undefined && input.writeScopeFlag !== undefined) {
    throw new Error('Cannot combine --worktree-glob and --write-scope (specify only one).');
  }
  if (input.worktreeGlobFlag !== undefined) {
    return {
      writeScope: parseWorktreeScopeValues(input.worktreeGlobFlag, '--worktree-glob'),
      hasExplicitScope: true,
    };
  }
  if (input.writeScopeFlag !== undefined) {
    return {
      writeScope: parseWorktreeScopeValues(input.writeScopeFlag, '--write-scope'),
      hasExplicitScope: true,
    };
  }
  if (typeof input.rawWorktreeFlag === 'string' && input.rawWorktreeFlag !== 'true') {
    const writeScope = splitBraceAwareCsv(input.rawWorktreeFlag);
    if (writeScope.length === 0) {
      throw new Error(
        `Invalid --worktree scope value ${JSON.stringify(input.rawWorktreeFlag)}: expected at least one non-empty path/glob pattern.`,
      );
    }
    if (!hasWritableScope(writeScope)) {
      throw new Error(
        `Invalid --worktree scope value ${JSON.stringify(input.rawWorktreeFlag)}: writeScope must include at least one positive include pattern.`,
      );
    }
    return { writeScope, hasExplicitScope: true };
  }
  return { writeScope: ['.'], hasExplicitScope: false };
}
