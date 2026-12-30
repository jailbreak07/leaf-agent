// Remote Execution Node pairing exchange client (`POST /api/nodes/pair/exchange`).

import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import {
  assertNotProdResourceInTest,
  checkResolvedDnsForSsrf,
  createPinnedFetch,
  findBlockedPairingAddressReason,
  normalizeGatewayConnectUrl,
  redactSecrets,
  shouldProxyUrl,
  type DnsPin,
} from '../../../platform/src/index.ts';
import {
  SAFE_LEAF_NODE_ID_RE,
  generateNodeEd25519Keypair,
} from '../leaf-sig.ts';
import {
  DEFAULT_PAIRING_TIMEOUT_MS,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  sanitizeDeviceLabel,
  type PairRemoteNodeOptions,
  type PairRemoteNodeResult,
  type PersistedRemoteNodeIdentity,
} from './contracts.ts';
import {
  describeFetchFailure,
  isLocalOrPrivatePairingHost,
  isWildcardBaseUrl,
  normalizeControlPlaneEndpoints,
  normalizeRemoteCandidateNodeId,
  scrubCodeAndSecrets,
} from './endpoints.ts';
import {
  assertTargetRegularOrMissing,
  canonicalizeExistingParentDir,
  persistRemoteIdentityAtomically,
  resolveRemoteNodeIdentityPath,
} from './identity-store.ts';

const CONFLICT_BASE_MAX_LEN = 57; // 57 + '-' + 6 hex chars = 64
const MAX_CONFLICT_RETRIES = 3;
const CODE_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;

/**
 * Pairs a remote Execution Node via `POST ${baseUrl}/api/nodes/pair/exchange` and atomically
 * persists a `0600` Ed25519 identity file (`remote-node-identity.json`).
 */
export async function pairRemoteNode(opts: PairRemoteNodeOptions): Promise<PairRemoteNodeResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));

  const rawEndpoints = normalizeControlPlaneEndpoints(opts.url);
  const endpoints = isWildcardBaseUrl(rawEndpoints.baseUrl)
    ? normalizeControlPlaneEndpoints(normalizeGatewayConnectUrl(rawEndpoints.baseUrl))
    : rawEndpoints;

  const code = typeof opts.code === 'string' ? opts.code.trim() : '';
  if (!code || CODE_FORBIDDEN_CHAR_RE.test(code)) {
    throw new Error('Invalid pairing code: must be non-empty and contain no whitespace or control characters');
  }

  let initialNodeId: string;
  if (opts.explicitNodeId === true) {
    const trimmedId = typeof opts.nodeId === 'string' ? opts.nodeId.trim() : '';
    if (!SAFE_LEAF_NODE_ID_RE.test(trimmedId)) {
      throw new Error(
        `Invalid nodeId "${redactSecrets(trimmedId)}" (expected 1..64 chars matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)`,
      );
    }
    initialNodeId = trimmedId;
  } else {
    initialNodeId = normalizeRemoteCandidateNodeId(opts.nodeId);
  }

  const deviceLabel = sanitizeDeviceLabel(opts.deviceLabel);

  // Pre-validate persistence target BEFORE consuming the single-use pairing code!
  const rawIdentityPath = resolveRemoteNodeIdentityPath({
    dataDir: opts.dataDir,
    identityPath: opts.identityPath,
    homeDir: opts.homeDir,
    platform: opts.platform,
    env,
  });
  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);
  const preParent = canonicalizeExistingParentDir(path.dirname(rawIdentityPath));
  const preCheckPath = path.join(preParent.canonicalDir, path.basename(rawIdentityPath));
  assertNotProdResourceInTest(preCheckPath, 'data_dir', env);
  if (preParent.exists) {
    assertTargetRegularOrMissing(preCheckPath);
  }

  // A LAN name can also resolve to a metadata address. Reuse the checked
  // addresses across node ID retries and never forward the code on redirect.
  let pin: DnsPin | undefined;
  const parsedBase = new URL(endpoints.baseUrl);
  const host = parsedBase.hostname;
  const rawHost = host.replace(/^\[|\]$/g, '');
  const isCleartextEndpoint = parsedBase.protocol === 'http:';
  const isLocalOrPrivateEndpoint = isLocalOrPrivatePairingHost(rawHost);
  const wouldProxy = shouldProxyUrl(endpoints.baseUrl, env, opts.platform);
  if (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch) {
    if (!wouldProxy || isCleartextEndpoint || isLocalOrPrivateEndpoint) {
      const dns = await checkResolvedDnsForSsrf(
        host,
        Date.now() + timeoutMs,
        undefined,
        findBlockedPairingAddressReason,
      );
      if (dns.status === 'blocked') {
        throw new Error(`Invalid control plane URL (SSRF protection): ${dns.reason}`);
      }
      if (wouldProxy) {
        const targetKind = isCleartextEndpoint ? 'cleartext' : 'local/private';
        throw new Error(
          `Invalid control plane URL: refusing to forward single-use pairing code to ${targetKind} endpoint "${endpoints.baseUrl}" through an HTTP(S) proxy (use https:// for remote gateways or add "${rawHost}" to NO_PROXY)`,
        );
      }
      if (dns.status !== 'ok') {
        throw new Error(`Remote node pairing DNS lookup failed: ${dns.status}`);
      }
      const ipFamily = net.isIP(rawHost);
      pin =
        dns.pin ??
        (ipFamily === 4 || ipFamily === 6
          ? { host: rawHost, addresses: [{ address: rawHost, family: ipFamily }] }
          : undefined);
    }
  }
  await using transport = await createPinnedFetch(pin, opts.fetchImpl, {
    env: wouldProxy ? env : {},
    platform: opts.platform,
  });
  const keypair = generateNodeEd25519Keypair();
  const exchangeUrl = `${endpoints.baseUrl}/api/nodes/pair/exchange`;
  const nodeOs = opts.os?.trim() || process.platform;
  const nodeArch = opts.arch?.trim() || process.arch;

  let attemptNodeId = initialNodeId;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    let res: Response;
    try {
      res = await transport.fetchFn(exchangeUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          code,
          publicKeyPem: keypair.publicKeyPem,
          os: nodeOs,
          arch: nodeArch,
          ...(deviceLabel ? { deviceLabel } : {}),
          nodeId: attemptNodeId,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: unknown) {
      const msg = scrubCodeAndSecrets(describeFetchFailure(err, timeoutMs), code);
      throw new Error(`Remote node pairing request to "${endpoints.baseUrl}" failed: ${msg}`);
    }

    const rawBody = await res.text().catch(() => '');
    let parsedBody: Record<string, unknown> | null = null;
    if (rawBody.trim()) {
      try {
        const json = JSON.parse(rawBody);
        if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
          parsedBody = json as Record<string, unknown>;
        }
      } catch {
        // non-JSON response body
      }
    }

    if (res.status === 409) {
      const errCode = typeof parsedBody?.code === 'string' ? parsedBody.code : 'NODE_ID_CONFLICT';
      if (errCode === 'NODE_ID_CONFLICT' || !parsedBody?.code) {
        if (opts.explicitNodeId === true) {
          throw new Error(
            `Remote node pairing conflict (409 NODE_ID_CONFLICT): nodeId "${attemptNodeId}" is already registered`,
          );
        }
        if (attempt < MAX_CONFLICT_RETRIES) {
          const base = initialNodeId.slice(0, CONFLICT_BASE_MAX_LEN).replace(/[-._]+$/, '') || 'node';
          attemptNodeId = `${base}-${crypto.randomBytes(3).toString('hex')}`;
          continue;
        }
        throw new Error(
          `Remote node pairing failed after ${MAX_CONFLICT_RETRIES + 1} attempts due to repeated nodeId conflicts (409 NODE_ID_CONFLICT)`,
        );
      }
    }

    if (!res.ok) {
      const rawServerCode = typeof parsedBody?.code === 'string' ? parsedBody.code : '';
      const serverCode = rawServerCode ? scrubCodeAndSecrets(rawServerCode, code).slice(0, 64) : '';
      const rawDetail =
        typeof parsedBody?.error === 'string' && parsedBody.error.length > 0
          ? parsedBody.error
          : rawBody.length > 0
            ? rawBody
            : res.statusText || 'request rejected';
      const safeDetail = scrubCodeAndSecrets(rawDetail, code).slice(0, 200);
      if (res.status === 401) {
        throw new Error(`Remote node pairing rejected (401 ${serverCode || 'UNAUTHORIZED'}): ${safeDetail}`);
      }
      if (res.status === 429) {
        const rawRetryAfter = res.headers.get('retry-after')?.trim();
        const safeRetryAfter = rawRetryAfter ? scrubCodeAndSecrets(rawRetryAfter, code).slice(0, 64) : '';
        const formattedRetryAfter = /^\d+$/.test(safeRetryAfter) ? `${safeRetryAfter}s` : safeRetryAfter;
        const suffix = formattedRetryAfter ? ` (retry after ${formattedRetryAfter})` : '';
        throw new Error(`Remote node pairing rate-limited (429): ${safeDetail}${suffix}`);
      }
      throw new Error(
        `Remote node pairing failed (${res.status}${serverCode ? ` ${serverCode}` : ''}): ${safeDetail}`,
      );
    }

    const assignedNodeId = typeof parsedBody?.nodeId === 'string' ? parsedBody.nodeId.trim() : '';
    const credentialId = typeof parsedBody?.credentialId === 'string' ? parsedBody.credentialId.trim() : '';
    const keyAlg = typeof parsedBody?.keyAlg === 'string' ? parsedBody.keyAlg.trim() : 'ed25519';
    if (
      !parsedBody ||
      parsedBody.ok !== true ||
      !SAFE_LEAF_NODE_ID_RE.test(assignedNodeId) ||
      !credentialId ||
      keyAlg !== 'ed25519'
    ) {
      throw new Error('Remote node pairing returned an invalid credential payload');
    }

    const pairedAt =
      typeof parsedBody.createdAt === 'number' && Number.isFinite(parsedBody.createdAt) && parsedBody.createdAt > 0
        ? Math.trunc(parsedBody.createdAt)
        : now();

    const identity: PersistedRemoteNodeIdentity = {
      schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
      nodeId: assignedNodeId,
      credentialId,
      keyAlg: 'ed25519',
      publicKeyPem: keypair.publicKeyPem,
      privateKeyPem: keypair.privateKeyPem,
      baseUrl: endpoints.baseUrl,
      wsUrl: endpoints.wsUrl,
      pairedAt,
      ...(deviceLabel ? { deviceLabel } : {}),
    };

    const identityPath = persistRemoteIdentityAtomically(rawIdentityPath, identity, env);
    return { identity, identityPath };
  }

  throw new Error('Remote node pairing failed unexpectedly');
}
