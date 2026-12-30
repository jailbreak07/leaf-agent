import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import { sendError } from '../../auth.ts';
import { inferFileFormat, resolveSafeWorkFilePath } from '../../deliverables/paths.ts';
import { safeDecodeURIComponent, type RouteRequest } from '../context.ts';
import {
  admitDeliverableReadOrSignInGate,
  DELIVERABLE_CACHE_CONTROL,
  isBlockedCrossSiteSiblingProbe,
  type DeliverableWorkFileOpts,
} from './policy.ts';

const DELIVERABLE_ROOT_PREFIX_RE = /^([A-Za-z0-9._-]{2,}:~\/|~\/|[A-Za-z0-9._-]{2,}:\/|[A-Za-z]:\/|\/)(.*)$/;

export function looksLikeDeliverableCapToken(seg: string): boolean {
  return seg.startsWith('v2.') || /^cap[_-]/i.test(seg) || /^[0-9a-f]{32,64}$/i.test(seg);
}

export function resolveRelativeSiblingDeliverable(
  decodedParentPath: string,
  upLevels: number,
  rawTail: string,
  workFileOpts: Parameters<typeof resolveSafeWorkFilePath>[1],
): string | null {
  if (!rawTail || rawTail.endsWith('/') || inferFileFormat(decodedParentPath).format !== 'html') return null;
  const relSegs: string[] = [];
  for (const rawSeg of rawTail.split('/')) {
    if (!rawSeg) return null;
    let seg: string;
    try { seg = decodeURIComponent(rawSeg); } catch { return null; }
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    relSegs.push(seg);
  }
  if (relSegs.length === 0) return null;

  const parentRes = resolveSafeWorkFilePath(decodedParentPath, workFileOpts);
  if (!parentRes.ok) return null;
  let pStat: fs.Stats;
  try { pStat = fs.lstatSync(parentRes.candidatePath ?? parentRes.realPath); } catch { return null; }
  if (pStat.isSymbolicLink() || !pStat.isFile() || pStat.nlink !== 1) return null;

  const pNorm = decodedParentPath.replace(/\\/g, '/');
  const pm = DELIVERABLE_ROOT_PREFIX_RE.exec(pNorm);
  const rootPrefix = pm ? pm[1]! : '';
  const rest = pm ? pm[2]! : pNorm;
  const clean = rest.split('/').filter(Boolean);
  if (
    clean.some((c) => c === '.' || c === '..') ||
    (!rootPrefix && clean.length < 2) ||
    (rootPrefix && clean.length < 1)
  ) {
    return null;
  }
  const dirSegs = clean.slice(0, -1);
  let dIdx = -1;
  for (let i = 0; i < dirSegs.length; i++) {
    const low = dirSegs[i]!.toLowerCase();
    if (low === 'deliverables' || low === 'deliver') dIdx = i;
  }
  const minKeep = dIdx >= 0 ? dIdx + 1 : !rootPrefix ? 1 : Math.min(1, dirSegs.length);
  if (upLevels > dirSegs.length - minKeep) return null;

  const siblingAskedPath = `${rootPrefix}${[...dirSegs.slice(0, dirSegs.length - upLevels), ...relSegs].join('/')}`;
  const targetRes = resolveSafeWorkFilePath(siblingAskedPath, workFileOpts);
  if (!targetRes.ok || targetRes.root !== parentRes.root) return null;
  let tStat: fs.Stats;
  try { tStat = fs.lstatSync(targetRes.candidatePath ?? targetRes.realPath); } catch { return null; }
  if (tStat.isSymbolicLink() || !tStat.isFile() || tStat.nlink !== 1) return null;
  return siblingAskedPath;
}

export function sendRelativeDeliverableRedirect(res: ServerResponse, siblingAskedPath: string, search: string): void {
  const sub = inferFileFormat(siblingAskedPath).format === 'html' ? 'page' : 'raw';
  res.writeHead(302, {
    Location: `/api/deliverables/${encodeURIComponent(siblingAskedPath)}/1/${sub}${search}`,
    'Cache-Control': DELIVERABLE_CACHE_CONTROL,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

export function tryHandleRelativeSiblingRedirect(
  r: RouteRequest,
  getWorkFileOpts: () => DeliverableWorkFileOpts,
): boolean {
  const { req, res, url, pathname } = r;
  const up1SingleMatch = /^\/api\/deliverables\/([^/]+)\/(\d+)\/page\/([^/]+)$/.exec(pathname);
  const up2Match = !up1SingleMatch ? /^\/api\/deliverables\/([^/]+)\/(\d+)\/([^/]+(?:\/[^/]+)*)$/.exec(pathname) : null;
  const up3Match = !up1SingleMatch && !up2Match ? /^\/api\/deliverables\/([^/]+)\/([^/]+)\/([^/]+(?:\/[^/]+)*)$/.exec(pathname) : null;
  let encParent: string | null = null;
  let upLevels = 0;
  let rawTail = '';
  if (up1SingleMatch) {
    const seg3 = safeDecodeURIComponent(up1SingleMatch[3]);
    if (seg3 !== 'reply' && seg3 !== 'state' && !looksLikeDeliverableCapToken(seg3)) {
      encParent = up1SingleMatch[1]!;
      upLevels = 1;
      rawTail = up1SingleMatch[3]!;
    }
  } else if (up2Match) {
    const firstSeg = safeDecodeURIComponent(up2Match[3]!.split('/')[0]!);
    if (firstSeg !== 'page' && firstSeg !== 'raw') {
      encParent = up2Match[1]!;
      upLevels = 2;
      rawTail = up2Match[3]!;
    }
  } else if (up3Match && !/^\d+$/.test(safeDecodeURIComponent(up3Match[2]))) {
    encParent = up3Match[1]!;
    upLevels = 3;
    rawTail = `${up3Match[2]}/${up3Match[3]}`;
  }
  if (!encParent) return false;
  if (!admitDeliverableReadOrSignInGate(r)) return true;
  if (isBlockedCrossSiteSiblingProbe(req)) {
    sendError(res, 403, 'FORBIDDEN', 'Cross-origin capability request denied');
    return true;
  }
  const sibling = resolveRelativeSiblingDeliverable(
    safeDecodeURIComponent(encParent),
    upLevels,
    rawTail,
    getWorkFileOpts(),
  );
  if (sibling) {
    sendRelativeDeliverableRedirect(res, sibling, url.search);
    return true;
  }
  return false;
}
