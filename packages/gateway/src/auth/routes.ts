import type { ServerResponse } from 'node:http';
const ROOT_TOKEN_EXACT_ROUTES = new Set([
  'GET /api/settings', 'PUT /api/settings', 'GET /api/autopilot', 'POST /api/autopilot',
  'GET /api/nodes', 'POST /api/nodes/lan-config',
]);
function isSafeSingleRouteSegment(raw: string): boolean {
  if (!raw || raw.includes('/') || raw.includes('\\') || raw === '.' || raw === '..' || /[\x00-\x1f\x7f#]/.test(raw)) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return false; }
  return Boolean(decoded) && decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\') && !/[\x00-\x1f\x7f]/.test(decoded);
}
export function isRootTokenScopedRequest(method: string | undefined, rawUrl: string | undefined): boolean {
  if (!method || !rawUrl) return false;
  const upperMethod = method.toUpperCase();
  if (ROOT_TOKEN_EXACT_ROUTES.has(`${upperMethod} ${rawUrl}`)) return true;
  if (!rawUrl.startsWith('/api/traces/')) return false;
  const qIdx = rawUrl.indexOf('?');
  const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  if (rawPathname.includes('//') || rawPathname.includes('\\') || /[\x00-\x1f\x7f#]/.test(rawPathname)) return false;
  if (upperMethod === 'GET') {
    if (rawPathname === '/api/traces/overview' || rawPathname === '/api/traces/annotations' || rawPathname === '/api/traces/export') return true;
    const actorMatch = /^\/api\/traces\/actors\/([^/]+)$/.exec(rawPathname);
    if (actorMatch) return isSafeSingleRouteSegment(actorMatch[1]!);
    const turnMatch = /^\/api\/traces\/turns\/([^/]+)$/.exec(rawPathname);
    if (turnMatch) return isSafeSingleRouteSegment(turnMatch[1]!);
    return false;
  }
  if (upperMethod === 'POST') return rawPathname === '/api/traces/annotations';
  if (upperMethod === 'DELETE') {
    const annMatch = /^\/api\/traces\/annotations\/([^/]+)$/.exec(rawPathname);
    if (annMatch) return isSafeSingleRouteSegment(annMatch[1]!);
  }
  return false;
}
const responseErrorCodes = new WeakMap<ServerResponse, string>();

export function getRecordedErrorCode(res: ServerResponse): string | undefined {
  return responseErrorCodes.get(res);
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload)});
  res.end(payload);
}
export function sendError(res: ServerResponse, status: number, code: string, error: string, extra?: Record<string, unknown>): void {
  responseErrorCodes.set(res, code);
  sendJson(res, status, { ok: false, error, code, ...(extra ?? {}) });
}
