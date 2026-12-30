// Pure glob-to-POSIX-ERE compilation, deny-filter formatting, and outbound TCP target resolution
// for macOS Seatbelt (.sb / SBPL version 1) profiles.

import path from 'node:path';
import {
  OTHER_USER_TILDE_RE,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_ASCII_CONTROL_RE,
  SeatbeltProfileError,
  assertSafeAbsolutePosixPath,
  escapeSeatbeltString,
  expandAndValidateSeatbeltPath,
  formatSeatbeltRegexLiteral,
  hasSeatbeltTraversalSegment,
  normalizeDarwinAliasPath,
} from './primitives.ts';

const POSIX_ERE_SPECIAL_RE = /[.+^${}()|\\[\]]/;
const POSIX_ERE_LITERAL_SPECIAL_RE = /[.+*?^${}()|\\[\]]/;
const ASCII_LETTER_RE = /^[A-Za-z]$/;
const SEATBELT_TCP_PORT_RE = /^[1-9][0-9]{0,4}$/;

function charToCaseInsensitivePosixEre(ch: string, escapeWildcards: boolean): string {
  if (ASCII_LETTER_RE.test(ch)) {
    return `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
  }
  const specialRe = escapeWildcards ? POSIX_ERE_LITERAL_SPECIAL_RE : POSIX_ERE_SPECIAL_RE;
  return specialRe.test(ch) ? `\\${ch}` : ch;
}

function literalToSeatbeltPosixEre(literal: string): string {
  let out = '';
  for (let i = 0; i < literal.length; i += 1) {
    out += charToCaseInsensitivePosixEre(literal[i]!, true);
  }
  return out;
}

function globBodyToSeatbeltPosixEre(pattern: string, startIndex = 0): string {
  let i = startIndex;
  const n = pattern.length;
  let out = '';
  while (i < n) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (i < n && pattern[i] === '*') i += 1;
        if (pattern[i] === '/') {
          out += '(.*/)?';
          i += 1;
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += charToCaseInsensitivePosixEre(ch, false);
    i += 1;
  }
  return out;
}

function globToSeatbeltPosixEre(pattern: string): string {
  if (SCHEME_FORBIDDEN_PATH_RE.test(pattern)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt deny pattern contains forbidden characters: ${JSON.stringify(pattern)}`,
    );
  }
  if (hasSeatbeltTraversalSegment(pattern)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not contain '..' traversal: ${JSON.stringify(pattern)}`,
    );
  }

  const normalizedPattern = pattern.startsWith('/') ? normalizeDarwinAliasPath(pattern) : pattern;
  let startIndex = 0;
  let prefix = '(^|/)';
  if (normalizedPattern.startsWith('/')) {
    prefix = '^';
  } else if (normalizedPattern.startsWith('**/')) {
    startIndex = 3;
  }

  return `${prefix}${globBodyToSeatbeltPosixEre(normalizedPattern, startIndex)}$`;
}

function parseLoopbackSeatbeltTarget(hostEntry: string): string | null {
  if (typeof hostEntry !== 'string' || SEATBELT_ASCII_CONTROL_RE.test(hostEntry)) {
    return null;
  }
  const trimmed = hostEntry.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  let port: string | null = null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    host = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx !== -1) {
      host = trimmed.slice(0, colonIdx);
      port = trimmed.slice(colonIdx + 1);
    }
  }
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') {
    return null;
  }
  if (port !== null) {
    if (!SEATBELT_TCP_PORT_RE.test(port)) return null;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return `localhost:${portNum}`;
  }
  return 'localhost:*';
}

export function resolveSeatbeltOutboundTcpTargets(
  allowedHosts: readonly string[],
  egressProxyPort?: number,
): { allowed: boolean; targets: string[] } {
  if (egressProxyPort !== undefined) {
    if (!Number.isInteger(egressProxyPort) || egressProxyPort < 1 || egressProxyPort > 65535) {
      throw new SeatbeltProfileError(
        'INVALID_POLICY',
        `egressProxyPort must be an integer between 1 and 65535 (got ${String(egressProxyPort)})`,
      );
    }
  }

  const loopbackTargets = new Set<string>();
  let hasNonLoopbackHosts = false;
  for (const host of allowedHosts) {
    const loopback = parseLoopbackSeatbeltTarget(host);
    if (loopback !== null) {
      loopbackTargets.add(loopback);
    } else {
      hasNonLoopbackHosts = true;
    }
  }

  if (hasNonLoopbackHosts) {
    if (egressProxyPort === undefined) {
      return { allowed: false, targets: [] };
    }
    loopbackTargets.add(`localhost:${egressProxyPort}`);
  } else if (egressProxyPort !== undefined) {
    loopbackTargets.add(`localhost:${egressProxyPort}`);
  }

  const targets = [...loopbackTargets].sort();
  return { allowed: targets.length > 0, targets };
}

export function compileSeatbeltDenyEntry(
  homeDir: string,
  rawEntry: string,
): { subpath?: string; regex?: string } {
  const entry = rawEntry.trim();
  if (!entry) return {};
  if (SCHEME_FORBIDDEN_PATH_RE.test(entry)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt deny pattern contains forbidden characters: ${JSON.stringify(entry)}`,
    );
  }
  if (OTHER_USER_TILDE_RE.test(entry)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not reference other-user tilde path: ${JSON.stringify(entry)}`,
    );
  }
  if (hasSeatbeltTraversalSegment(entry)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not contain '..' traversal: ${JSON.stringify(entry)}`,
    );
  }

  if (entry === '~') {
    return { subpath: homeDir };
  }
  if (entry.startsWith('~/')) {
    const suffix = entry.slice(2).replace(/\/+$/, '');
    if (!suffix) {
      return { subpath: homeDir };
    }
    if (/[*?]/.test(suffix)) {
      return { regex: `^${literalToSeatbeltPosixEre(homeDir)}/${globBodyToSeatbeltPosixEre(suffix)}$` };
    }
    return { subpath: normalizeDarwinAliasPath(expandAndValidateSeatbeltPath(entry, homeDir, 'denyReadPaths entry')) };
  }
  if (entry.startsWith('/')) {
    if (/[*?]/.test(entry)) {
      return { regex: globToSeatbeltPosixEre(entry) };
    }
    return { subpath: normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(entry, 'denyReadPaths entry')) };
  }

  const normalizedRel = path.posix.normalize(entry).replace(/\/+$/, '');
  if (!normalizedRel || normalizedRel === '.') {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt relative deny pattern must not resolve to '.': ${JSON.stringify(entry)}`,
    );
  }
  if (/[*?]/.test(normalizedRel)) {
    return { regex: globToSeatbeltPosixEre(normalizedRel) };
  }
  return { regex: `(^|/)${literalToSeatbeltPosixEre(normalizedRel)}(/.*)?$` };
}

export function collectDenyEntryFilters(
  homeDir: string,
  entries: readonly string[],
): { subpaths: string[]; regexes: string[] } {
  const subpathSet = new Set<string>();
  const regexSet = new Set<string>();

  for (const rawEntry of entries) {
    const compiled = compileSeatbeltDenyEntry(homeDir, rawEntry);
    if (compiled.subpath !== undefined) {
      subpathSet.add(compiled.subpath);
    }
    if (compiled.regex !== undefined) {
      regexSet.add(compiled.regex);
    }
  }

  return {
    subpaths: [...subpathSet].sort(),
    regexes: [...regexSet].sort(),
  };
}

export function formatDenyFilterLines(
  rules: { subpaths: readonly string[]; regexes: readonly string[] },
  opts?: { readonly subpathExemptions?: ReadonlyMap<string, readonly string[]> },
): string[] {
  const exemptions = opts?.subpathExemptions;
  return [
    ...rules.subpaths.map((p) => {
      const exempt = exemptions?.get(p);
      if (exempt && exempt.length > 0) {
        const notClauses = exempt
          .map((ex) => `(require-not (subpath "${escapeSeatbeltString(ex)}"))`)
          .join(' ');
        return `  (require-all (subpath "${escapeSeatbeltString(p)}") ${notClauses})`;
      }
      return `  (subpath "${escapeSeatbeltString(p)}")`;
    }),
    ...rules.regexes.map((r) => `  (regex ${formatSeatbeltRegexLiteral(r)})`),
  ];
}
