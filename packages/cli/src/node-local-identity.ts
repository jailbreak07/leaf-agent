// Zero-config local Execution Node LeafSig Ed25519 credential bootstrap over Kernel IPC.
// Connects to `socketPath` (POSIX UDS or Windows Named Pipe via `net.createConnection`),
// reuses `<dataDir>/local-node-identity.json` when active & matching in Kernel, or mints
// a single-use local pairing credential and persists `0600` atomically.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from './cli-output.ts';
import {
  LazyKernelUdsRpcClient,
  SAFE_LEAF_NODE_ID_RE,
  generateNodeEd25519Keypair,
  sanitizeNodeIdCandidate,
  verifyMatchingEd25519Keypair,
} from '../../node/src/index.ts';
import {
  PrivateFileError,
  assertNotProdResourceInTest,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  readRegularFileStrictSync,
  redactSecrets,
  writeAtomicPrivateFileSync,
  type PrivateFileErrorCode,
} from '../../platform/src/index.ts';

export const LOCAL_NODE_IDENTITY_FILENAME = 'local-node-identity.json';
const MAX_IDENTITY_FILE_BYTES = 16_384;
const MAX_DEVICE_LABEL_LEN = 128;
const MAX_LEAF_NODE_ID_LEN = 64;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

export interface PersistedLocalNodeIdentity {
  nodeId: string; requestedNodeId?: string; privateKeyPem: string; publicKeyPem: string; updatedAt: number;
}
export interface BootstrapLocalNodeIdentityOptions {
  nodeId: string; dataDir: string; socketPath: string; timeoutMs?: number;
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
  emit?: (event: Record<string, unknown>) => void;
}
export interface BootstrappedLocalNodeIdentity {
  nodeId: string; privateKeyPem: string; publicKeyPem: string;
  reused: boolean; persisted: boolean; identityFilePath: string;
}

type WarnFn = (event: string, reason: string, detail?: string) => void;

export function normalizeCandidateNodeId(rawNodeId: string): string {
  return sanitizeNodeIdCandidate(rawNodeId, { fallback: 'local-node' });
}

function sanitizeDeviceLabel(requestedId: string, fallbackId: string): string {
  const clean = requestedId.replace(CONTROL_CHARS_RE, ' ').trim();
  return `local-node:${clean || fallbackId}`.slice(0, MAX_DEVICE_LABEL_LEN);
}

const READ_WARNING_REASONS: Partial<Record<PrivateFileErrorCode, string>> = {
  SYMLINK: 'symlink_rejected',
  NON_REGULAR: 'non_regular_file',
  HARDLINK: 'hardlink_rejected',
  INSECURE_MODE: 'insecure_permissions',
  CONCURRENT_SWAP: 'concurrent_file_swap',
  EMPTY: 'size_out_of_bounds',
  TOO_LARGE: 'size_out_of_bounds',
};

function readSavedIdentityStrict(filePath: string, warn: WarnFn): PersistedLocalNodeIdentity | null {
  let raw: string;
  try {
    raw = readRegularFileStrictSync(filePath, {
      maxBytes: MAX_IDENTITY_FILE_BYTES,
      minBytes: 1,
      forbiddenModeMask: 0o077,
      forbidHardlinks: true,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      if (err.code === 'ENOENT') return null;
      const reason = READ_WARNING_REASONS[err.code];
      if (reason) warn('node.identity.read_warning', reason);
      else warn('node.identity.read_warning', 'open_or_read_failed', err.message);
      return null;
    }
    warn('node.identity.read_warning', 'open_or_read_failed', errorMessage(err));
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const nodeId = typeof parsed.nodeId === 'string' ? parsed.nodeId.trim() : '';
    const requestedNodeId = typeof parsed.requestedNodeId === 'string' && parsed.requestedNodeId.trim() ? parsed.requestedNodeId.trim() : undefined;
    const privateKeyPem = typeof parsed.privateKeyPem === 'string' ? parsed.privateKeyPem.trim() : '';
    const publicKeyPem = typeof parsed.publicKeyPem === 'string' ? parsed.publicKeyPem.trim() : '';
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    const verified = verifyMatchingEd25519Keypair(privateKeyPem, publicKeyPem);
    if (!SAFE_LEAF_NODE_ID_RE.test(nodeId) || !verified) {
      warn('node.identity.read_warning', 'invalid_identity_payload');
      return null;
    }
    return {
      nodeId,
      ...(requestedNodeId !== undefined ? { requestedNodeId } : {}),
      privateKeyPem: verified.privateKeyPem,
      publicKeyPem: verified.publicKeyPem,
      updatedAt,
    };
  } catch {
    warn('node.identity.read_warning', 'invalid_json');
    return null;
  }
}

function persistIdentityAtomically(
  identityFilePath: string,
  payload: PersistedLocalNodeIdentity,
  warn: WarnFn,
): boolean {
  try {
    writeAtomicPrivateFileSync(identityFilePath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      ensureDir: false,
      verifyParentStrict: true,
      fsyncParentDir: true,
    });
    return true;
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      if (err.code === 'PARENT_INVALID') {
        warn('node.identity.persist_warning', 'data_dir_not_regular_directory', err.message);
        return false;
      }
      if (err.code === 'SYMLINK' || err.code === 'NON_REGULAR') {
        warn('node.identity.persist_warning', 'target_symlink_or_non_regular');
        return false;
      }
    }
    warn('node.identity.persist_warning', 'write_failed', errorMessage(err));
    return false;
  }
}

export async function bootstrapLocalNodeIdentity(
  opts: BootstrapLocalNodeIdentityOptions,
): Promise<BootstrappedLocalNodeIdentity> {
  const requestedId = opts.nodeId.trim();
  if (!requestedId) throw new Error('bootstrapLocalNodeIdentity requires a non-empty nodeId');
  const rawSock = opts.socketPath.trim();
  if (!rawSock) throw new Error('bootstrapLocalNodeIdentity requires a non-empty socketPath');
  const endpoint = isWindowsNamedPipe(rawSock) ? normalizeWindowsNamedPipe(rawSock) : rawSock;
  const resolvedInputDir = path.resolve(opts.dataDir);
  let canonicalDataDir = resolvedInputDir;
  let dataDirIsDirectory = false;
  try {
    canonicalDataDir = fs.realpathSync(resolvedInputDir);
    dataDirIsDirectory = fs.statSync(canonicalDataDir).isDirectory();
  } catch {
    dataDirIsDirectory = false;
  }
  assertNotProdResourceInTest(endpoint, 'socket');
  assertNotProdResourceInTest(canonicalDataDir, 'data_dir');

  const identityFilePath = path.join(canonicalDataDir, LOCAL_NODE_IDENTITY_FILENAME);
  const warn: WarnFn = (event, reason, detail) => {
    const rec: Record<string, unknown> = { event, ts: Date.now(), nodeId: requestedId, reason, ...(detail ? { message: redactSecrets(detail) } : {}) };
    if (opts.emit) opts.emit(rec);
    else process.stderr.write(`${JSON.stringify(rec)}\n`);
  };

  const saved = dataDirIsDirectory ? readSavedIdentityStrict(identityFilePath, warn) : null;
  const rpc = new LazyKernelUdsRpcClient(endpoint, opts.timeoutMs ?? 5_000, undefined, {
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  try {
    if (saved && (saved.requestedNodeId ?? saved.nodeId) === requestedId) {
      const credRes = await rpc.request<{ credential?: { status?: string; publicKeyPem?: string } | null }>({
        op: 'node_credential.get',
        nodeId: saved.nodeId,
      });
      if (credRes?.credential?.status === 'active' && typeof credRes.credential.publicKeyPem === 'string' && credRes.credential.publicKeyPem.trim() === saved.publicKeyPem.trim()) {
        return { nodeId: saved.nodeId, privateKeyPem: saved.privateKeyPem, publicKeyPem: saved.publicKeyPem, reused: true, persisted: true, identityFilePath };
      }
    }

    const kp = generateNodeEd25519Keypair();
    const candidateNodeId = normalizeCandidateNodeId(requestedId);
    const deviceLabel = sanitizeDeviceLabel(requestedId, candidateNodeId);
    const pairRes = await rpc.request<{ code?: string }>({ op: 'node_pair.create', deviceLabel, createdBy: 'local-kernel-ipc', ttlMs: 30_000 });
    if (!pairRes || typeof pairRes.code !== 'string' || !pairRes.code.trim()) throw new Error('node_pair.create returned no pairing code');

    type ExchangeWire = { ok?: boolean; reason?: string; nodeId?: string; credential?: { nodeId?: string } };
    let exchRes = await rpc.request<ExchangeWire>({
      op: 'node_pair.exchange', code: pairRes.code, publicKeyPem: kp.publicKeyPem,
      nodeId: candidateNodeId, os: process.platform, arch: process.arch, deviceLabel,
    });
    if (exchRes?.ok === false && exchRes.reason === 'node_id_conflict') {
      const suffix = `-${crypto.randomBytes(4).toString('hex')}`;
      const base = candidateNodeId.slice(0, MAX_LEAF_NODE_ID_LEN - suffix.length).replace(/[-._]+$/, '') || 'local-node';
      exchRes = await rpc.request<ExchangeWire>({
        op: 'node_pair.exchange', code: pairRes.code, publicKeyPem: kp.publicKeyPem,
        nodeId: `${base}${suffix}`, os: process.platform, arch: process.arch, deviceLabel,
      });
    }
    const assignedNodeId = exchRes?.credential?.nodeId?.trim() || exchRes?.nodeId?.trim() || '';
    if (!exchRes || exchRes.ok === false || !assignedNodeId) throw new Error(`node_pair.exchange rejected (${exchRes?.reason ?? 'invalid_response'})`);

    const payload: PersistedLocalNodeIdentity = {
      nodeId: assignedNodeId, ...(assignedNodeId !== requestedId ? { requestedNodeId: requestedId } : {}),
      privateKeyPem: kp.privateKeyPem, publicKeyPem: kp.publicKeyPem, updatedAt: Date.now(),
    };
    const persisted = persistIdentityAtomically(identityFilePath, payload, warn);
    return { nodeId: assignedNodeId, privateKeyPem: kp.privateKeyPem, publicKeyPem: kp.publicKeyPem, reused: false, persisted, identityFilePath };
  } catch (err: unknown) {
    const msg = redactSecrets(errorMessage(err));
    throw new Error(`Failed to bootstrap local LeafSig identity for node "${requestedId}" via Kernel IPC (${endpoint}): ${msg}`);
  } finally {
    await rpc.close().catch(() => {});
  }
}
