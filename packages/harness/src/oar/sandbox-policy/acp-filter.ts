// ACP JSON-RPC NDJSON stdio sandbox policy filters and UTF-8 safe line splitter.
// Zero process lifecycle state; zero top-level await.

import {
  createUtf8LineDecoder,
  type Utf8LineDecoderOptions,
} from '../../../../platform/src/index.ts';
import type { AcpSandboxFilterSpec } from './probes.ts';

/** Filters an outbound JSON-RPC line from OAR -> ACP agent. */
export function filterAcpOutboundLine(line: string, filter: AcpSandboxFilterSpec): string {
  // JSON can spell any method character with a Unicode escape.
  if (!filter.disableHostTerminal || (!line.includes('"initialize"') && !line.includes('\\u'))) return line;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.method === 'initialize' &&
      parsed.params &&
      typeof parsed.params === 'object' &&
      !Array.isArray(parsed.params)
    ) {
      const params = { ...(parsed.params as Record<string, unknown>) };
      const existingCaps =
        params.clientCapabilities &&
        typeof params.clientCapabilities === 'object' &&
        !Array.isArray(params.clientCapabilities)
          ? { ...(params.clientCapabilities as Record<string, unknown>) }
          : {};
      existingCaps.terminal = false;
      params.clientCapabilities = existingCaps;
      return JSON.stringify({ ...parsed, params });
    }
  } catch {
    // Non-JSON or malformed line — forward verbatim
  }
  return line;
}

/**
 * Inspects an inbound JSON-RPC line from ACP agent -> OAR.
 * Returns `{ interceptedReply }` when blocked by sandbox policy, or `{ forwardLine }` to pass to OAR.
 */
export function filterAcpInboundLine(
  line: string,
  filter: AcpSandboxFilterSpec,
): { readonly interceptedReply: string } | { readonly forwardLine: string } {
  // Keep escaped slashes and Unicode escapes on the full JSON policy path.
  const mayCreateTerminal = filter.disableHostTerminal &&
    (line.includes('"terminal/create"') || line.includes('"terminal\\/create"'));
  const mayRequestPermission = filter.cancelPermissions &&
    (line.includes('"session/request_permission"') || line.includes('"session\\/request_permission"'));
  if (!mayCreateTerminal && !mayRequestPermission && !line.includes('\\u')) return { forwardLine: line };
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.id !== undefined &&
      typeof parsed.method === 'string'
    ) {
      if (filter.disableHostTerminal && parsed.method === 'terminal/create') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32601, message: 'Host terminal disabled by sandbox policy' },
          }),
        };
      }
      if (filter.cancelPermissions && parsed.method === 'session/request_permission') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { outcome: { outcome: 'cancelled' } },
          }),
        };
      }
    }
  } catch {
    // Non-JSON line — forward verbatim
  }
  return { forwardLine: line };
}

/**
 * Match the standalone ESM launcher. Drop the entire oversized frame through
 * LF (or EOF), so no partial request can reach either ACP peer.
 */
export function wireLineSplitter(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onEnd: () => void,
  options: Utf8LineDecoderOptions = {},
): void {
  const decoder = createUtf8LineDecoder(onLine, options);
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    decoder.flush();
    onEnd();
  };
  stream.on('data', (chunk: Buffer | string) => {
    if (!ended) decoder.push(chunk);
  });
  stream.on('end', finish);
  stream.on('close', finish);
  stream.on('error', finish);
}
