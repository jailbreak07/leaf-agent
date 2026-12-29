import path from 'node:path';
import {
  findBalancedBracketCloses,
  findDetailedProtectedSpans,
  findFencedCodeLines,
  findInlineCodeSpans,
} from '../../platform/src/index.ts';

const ISSUE_REF_OPEN_Y = /(!)?\[\[(I\d+)(\||\]\])/y;
const DELIVERABLE_REF_OPEN_Y = /(!)?\[\[(deliverables\/[^|\]]+?)(\||\]\])/y;

function normalizeSafeRelativeDeliverablePath(rawPath: string): string | null {
  const clean = rawPath.split(/[?#]/)[0]?.trim() ?? '';
  if (!clean.startsWith('deliverables/') || clean.length <= 'deliverables/'.length || clean.length > 512) {
    return null;
  }
  if (/[\x00-\x1f\x7f\\]/.test(clean)) return null;
  const segs = clean.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
}

function buildConsoleDeliverableUrl(cleanBase: string, relDelivPath: string): string {
  const encoded = encodeURIComponent(relDelivPath);
  const seg1 = relDelivPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relDelivPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relDelivPath)) {
    const targetQuery = /^I\d+$/.test(seg1)
      ? `&issue=${encodeURIComponent(seg1)}`
      : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

function hasPositionInRange(sortedPositions: readonly number[], start: number, end: number): boolean {
  let lo = 0, hi = sortedPositions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedPositions[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < sortedPositions.length && sortedPositions[lo]! < end;
}

function formatIssueRefLabel(issueId: string, rawAlias?: string): string {
  const alias = rawAlias?.trim() ?? '';
  if (!alias) return issueId;
  if (alias === issueId || (alias.startsWith(issueId) && /^[\s:：·\-—/]/.test(alias.slice(issueId.length)))) {
    return alias;
  }
  return `${issueId} ${alias}`;
}

function escapeMarkdownLinkLabel(label: string): string {
  const codeSpans = findInlineCodeSpans(label);
  if (codeSpans.length === 0) return label.replace(/([[\]])/g, '\\$1');
  let out = '', last = 0;
  for (const [start, end] of codeSpans) {
    if (start > last) out += label.slice(last, start).replace(/([[\]])/g, '\\$1');
    out += label.slice(start, end);
    last = end;
  }
  return last < label.length ? out + label.slice(last).replace(/([[\]])/g, '\\$1') : out;
}

function linkifyRelativeDeliverableLinksInLine(
  line: string,
  cleanBase: string,
  preserveLocalDeliverablesForAdapter = false,
): string {
  if (
    !line.includes('](/api/deliverables/') &&
    (preserveLocalDeliverablesForAdapter || !line.includes('](deliverables/'))
  ) {
    return line;
  }
  const spans = findDetailedProtectedSpans(line, true);
  let out = '';
  let last = 0;
  for (const s of spans) {
    if (s.kind !== 'link') continue;
    const spanText = line.slice(s.start, s.end);
    if (spanText.startsWith('![')) {
      if (!spanText.includes('](/api/deliverables/')) continue;
    }
    const closeBracket = spanText.lastIndexOf('](');
    if (closeBracket < 1 || !spanText.endsWith(')')) continue;
    const isBang = spanText.startsWith('![');
    const rawLabel = spanText.slice(isBang ? 2 : 1, closeBracket);
    const rawTarget = spanText.slice(closeBracket + 2, -1).trim();
    let fullUrl: string | null = null;
    if (rawTarget.startsWith('/api/deliverables/') && !/[\s\x00-\x1f\x7f]/.test(rawTarget)) {
      fullUrl = `${cleanBase}${rawTarget}`;
    } else if (!preserveLocalDeliverablesForAdapter && !isBang && rawTarget.startsWith('deliverables/')) {
      const safeRel = normalizeSafeRelativeDeliverablePath(rawTarget);
      if (safeRel) fullUrl = buildConsoleDeliverableUrl(cleanBase, safeRel);
    }
    if (!fullUrl) continue;
    out += line.slice(last, s.start);
    out += `[${rawLabel || '查看交付物'}](${fullUrl})`;
    last = s.end;
  }
  return last === 0 ? line : out + line.slice(last);
}

function linkifyIssueRefsInLine(
  line: string,
  cleanBase: string,
  preserveLocalDeliverablesForAdapter = false,
): string {
  const preLinked = linkifyRelativeDeliverableLinksInLine(line, cleanBase, preserveLocalDeliverablesForAdapter);
  const spans = findDetailedProtectedSpans(preLinked, true);
  const skipForBrackets: Array<[number, number]> = [];
  const linkStarts: number[] = [];
  for (const s of spans) {
    if (s.kind === 'code' || s.kind === 'link') skipForBrackets.push([s.start, s.end]);
    if (s.kind === 'link') linkStarts.push(s.start);
  }
  const { doubleClose } = findBalancedBracketCloses(preLinked, skipForBrackets);

  let out = '', pos = 0, spanIdx = 0;
  while (pos < preLinked.length) {
    while (spanIdx < spans.length && spans[spanIdx]!.end <= pos) spanIdx += 1;
    const curSpan = spanIdx < spans.length ? spans[spanIdx]! : null;
    if (curSpan && pos >= curSpan.start) {
      out += preLinked.slice(pos, curSpan.end);
      pos = curSpan.end;
      continue;
    }
    const ch = preLinked[pos];
    if (ch !== '!' && ch !== '[') {
      const limit = curSpan ? curSpan.start : preLinked.length;
      let next = pos + 1;
      while (next < limit && preLinked[next] !== '!' && preLinked[next] !== '[') next += 1;
      out += preLinked.slice(pos, next);
      pos = next;
      continue;
    }

    DELIVERABLE_REF_OPEN_Y.lastIndex = pos;
    const delivMatch = DELIVERABLE_REF_OPEN_Y.exec(preLinked);
    if (delivMatch) {
      const bang = Boolean(delivMatch[1]);
      const rawRel = delivMatch[2]!;
      const delim = delivMatch[3]!;
      const prefixEnd = pos + delivMatch[0].length;
      const safeRel = normalizeSafeRelativeDeliverablePath(rawRel);
      if (
        !preserveLocalDeliverablesForAdapter &&
        safeRel &&
        !(curSpan && prefixEnd > curSpan.start)
      ) {
        const targetUrl = buildConsoleDeliverableUrl(cleanBase, safeRel);
        const defaultLabel = path.posix.basename(safeRel);
        if (delim === ']]') {
          out += `[${escapeMarkdownLinkLabel(defaultLabel)}](${targetUrl})`;
          pos = prefixEnd;
          continue;
        }
        const openBracketPos = bang ? pos + 1 : pos;
        const closePos = doubleClose.get(openBracketPos);
        if (
          closePos !== undefined &&
          closePos >= prefixEnd &&
          (linkStarts.length === 0 || !hasPositionInRange(linkStarts, prefixEnd, closePos))
        ) {
          const alias = preLinked.slice(prefixEnd, closePos).trim();
          const label = escapeMarkdownLinkLabel(alias || defaultLabel);
          out += `[${label}](${targetUrl})`;
          const newPos = closePos + 2;
          pos = newPos;
          while (
            spanIdx < spans.length &&
            (spans[spanIdx]!.end <= newPos ||
              (spans[spanIdx]!.kind !== 'code' && spans[spanIdx]!.start < newPos))
          ) {
            spanIdx += 1;
          }
          continue;
        }
      }
    }

    ISSUE_REF_OPEN_Y.lastIndex = pos;
    const openMatch = ISSUE_REF_OPEN_Y.exec(preLinked);
    if (!openMatch) { out += ch; pos += 1; continue; }
    const bang = Boolean(openMatch[1]);
    const issueId = openMatch[2]!;
    const delim = openMatch[3]!;
    const prefixEnd = pos + openMatch[0].length;
    if (curSpan && prefixEnd > curSpan.start) { out += ch; pos += 1; continue; }
    if (delim === ']]') {
      out += `[${issueId}](${cleanBase}/issue/${encodeURIComponent(issueId)})`;
      pos = prefixEnd;
      continue;
    }
    const openBracketPos = bang ? pos + 1 : pos;
    const closePos = doubleClose.get(openBracketPos);
    if (
      closePos !== undefined &&
      closePos >= prefixEnd &&
      (linkStarts.length === 0 || !hasPositionInRange(linkStarts, prefixEnd, closePos))
    ) {
      const label = escapeMarkdownLinkLabel(formatIssueRefLabel(issueId, preLinked.slice(prefixEnd, closePos)));
      out += `[${label}](${cleanBase}/issue/${encodeURIComponent(issueId)})`;
      const newPos = closePos + 2;
      pos = newPos;
      while (
        spanIdx < spans.length &&
        (spans[spanIdx]!.end <= newPos ||
          (spans[spanIdx]!.kind !== 'code' && spans[spanIdx]!.start < newPos))
      ) {
        spanIdx += 1;
      }
    } else {
      out += openMatch[0];
      pos = prefixEnd;
    }
  }
  return out;
}

export function linkifyOutboundIssueRefs(
  text: string,
  consoleBaseUrl?: string | null,
  opts?: { preserveLocalDeliverablesForAdapter?: boolean },
): string {
  const cleanBase = consoleBaseUrl?.trim().replace(/\/+$/, '');
  const preserveLocal = Boolean(opts?.preserveLocalDeliverablesForAdapter);
  if (
    !cleanBase ||
    (!/\[\[I\d+/.test(text) &&
      !text.includes('](/api/deliverables/') &&
      (preserveLocal || (!text.includes('[[deliverables/') && !text.includes('](deliverables/'))))
  ) {
    return text;
  }
  const lines = text.split('\n');
  const fenced = findFencedCodeLines(lines);
  return lines.map((rawLine, i) => {
    if (fenced[i]) return rawLine;
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const linked = linkifyIssueRefsInLine(line, cleanBase, preserveLocal);
    return hasCr ? `${linked}\r` : linked;
  }).join('\n');
}
