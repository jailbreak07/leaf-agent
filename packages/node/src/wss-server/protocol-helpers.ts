import { classifyAuthFailure, type AuthFailureHttpResponse, type AuthResult, type TransportConnection } from '../rfc6455.ts';
import { encodeFrame } from '../protocol.ts';
import type { ConnectionAuthScope } from './contracts.ts';

export function trimAllowedCapabilities(rawCaps: readonly string[], allowedCapabilities?: readonly string[]): string[] {
  const allowedSet = allowedCapabilities !== undefined ? new Set(allowedCapabilities) : null;
  const seen = new Set<string>();
  const trimmed: string[] = [];
  for (const cap of rawCaps) {
    if (seen.has(cap)) continue;
    if (allowedSet !== null && !allowedSet.has(cap)) continue;
    seen.add(cap);
    trimmed.push(cap);
  }
  return trimmed;
}

export function writeHttpErr(
  s: { destroyed: boolean; write: (d: string) => unknown; end?: (d?: string) => unknown; once?: (ev: string, fn: () => void) => unknown; destroy: () => void },
  status: string,
  extraHeaders?: Record<string, string>,
): void {
  if (!s.destroyed) {
    try {
      let headerBlock = '';
      for (const [k, v] of Object.entries(extraHeaders ?? {})) {
        if (/^[A-Za-z0-9-]+$/.test(k) && !/[\r\n]/.test(v)) headerBlock += `${k}: ${v}\r\n`;
      }
      const resp = `HTTP/1.1 ${status}\r\n${headerBlock}Connection: close\r\nContent-Length: 0\r\n\r\n`;
      if (typeof s.end === 'function') { s.once?.('finish', () => { if (!s.destroyed) s.destroy(); }); s.end(resp); return; }
      s.write(resp);
    } catch { /* ignore */ }
  }
  try { s.destroy(); } catch { /* ignore */ }
}

export function sendErr(c: TransportConnection, code: string, message: string, ts = Date.now()): void {
  try { c.send(encodeFrame({ type: 'protocol.error', code, message, ts })); }
  catch { c.close(1011, 'protocol_error_send_failed'); }
}

export function extractAuthScope(authRes: AuthResult | undefined):
  { ok: true; authScope?: ConnectionAuthScope } | { ok: false; failure: AuthFailureHttpResponse } {
  if (authRes === undefined) return { ok: true };
  if (!(typeof authRes === 'boolean' ? authRes : authRes.ok)) return { ok: false, failure: classifyAuthFailure(authRes) };
  if (typeof authRes !== 'object') return { ok: true };
  return { ok: true, authScope: {
    ...(authRes.authScheme !== undefined ? { authScheme: authRes.authScheme } : {}),
    ...(authRes.allowedNodeId !== undefined ? { allowedNodeId: authRes.allowedNodeId } : {}),
    ...(authRes.allowedPlacement !== undefined ? { allowedPlacement: authRes.allowedPlacement } : {}),
    ...(authRes.allowedCapabilities !== undefined ? { allowedCapabilities: [...authRes.allowedCapabilities] } : {}),
    ...(authRes.keyId !== undefined ? { keyId: authRes.keyId } : {}),
    ...(authRes.deviceLabel !== undefined ? { deviceLabel: authRes.deviceLabel } : {}),
  } };
}
