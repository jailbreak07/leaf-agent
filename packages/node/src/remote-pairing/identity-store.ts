// Atomic `0600` persistence and strict symlink/permission/TOCTOU loading for `remote-node-identity.json`.

import fs from 'node:fs';
import path from 'node:path';
import {
  PrivateFileError,
  assertNotProdResourceInTest,
  isWindowsPathLike,
  readEnvVar,
  readRegularFileStrictSync,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  SAFE_LEAF_NODE_ID_RE,
  verifyMatchingEd25519Keypair,
} from '../leaf-sig.ts';
import {
  MAX_REMOTE_IDENTITY_FILE_BYTES,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  sanitizeDeviceLabel,
  type LoadRemoteNodeIdentityOptions,
  type PersistedRemoteNodeIdentity,
} from './contracts.ts';
import { normalizeControlPlaneEndpoints } from './endpoints.ts';

export function resolveRemoteNodeIdentityPath(opts: LoadRemoteNodeIdentityOptions = {}): string {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (opts.identityPath?.trim()) {
    return resolveConfiguredPath(opts.identityPath.trim(), platform);
  }
  const rawDataDir =
    opts.dataDir?.trim() ||
    readEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim() ||
    resolveDefaultLocalDataDir({ env, homeDir: opts.homeDir, platform });
  const resolvedDir = resolveConfiguredPath(rawDataDir, platform);
  return platform === 'win32' || isWindowsPathLike(resolvedDir)
    ? path.win32.join(resolvedDir, REMOTE_NODE_IDENTITY_FILENAME)
    : path.join(resolvedDir, REMOTE_NODE_IDENTITY_FILENAME);
}

export function canonicalizeExistingParentDir(dirPath: string): { exists: boolean; canonicalDir: string } {
  try {
    const real = fs.realpathSync(dirPath);
    const st = fs.statSync(real);
    if (!st.isDirectory()) {
      throw new Error(`Remote node identity directory "${dirPath}" is not a directory`);
    }
    return { exists: true, canonicalDir: real };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, canonicalDir: path.resolve(dirPath) };
    }
    throw err;
  }
}

export function assertTargetRegularOrMissing(targetPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `Refusing to access remote node identity at "${targetPath}": ${st.isSymbolicLink() ? 'symlinks are forbidden' : 'target must be a regular file'}`,
    );
  }
}

export function persistRemoteIdentityAtomically(
  rawIdentityPath: string,
  identity: PersistedRemoteNodeIdentity,
  env: NodeJS.ProcessEnv,
): string {
  const isWin = process.platform === 'win32';
  const rawParentDir = path.dirname(rawIdentityPath);
  const fileName = path.basename(rawIdentityPath);

  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);
  fs.mkdirSync(rawParentDir, isWin ? { recursive: true } : { recursive: true, mode: 0o700 });

  const canonicalParentDir = fs.realpathSync(rawParentDir);
  if (!fs.statSync(canonicalParentDir).isDirectory()) {
    throw new Error(`Remote node identity directory "${rawParentDir}" is not a directory`);
  }

  const finalPath = path.join(canonicalParentDir, fileName);
  assertNotProdResourceInTest(finalPath, 'data_dir', env);

  try {
    writeAtomicPrivateFileSync(finalPath, `${JSON.stringify(identity, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: false,
      fsyncParentDir: false,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      throw new Error(
        `Refusing to access remote node identity at "${finalPath}": ${err.code === 'SYMLINK' ? 'symlinks are forbidden' : 'target must be a regular file'}`,
      );
    }
    throw err instanceof PrivateFileError && err.cause !== undefined ? err.cause : err;
  }
  return finalPath;
}

/**
 * Loads and strictly validates a persisted `0600` `remote-node-identity.json` file.
 * Returns `null` when the file (or its parent directory) does not exist (`ENOENT`).
 */
export function loadRemoteNodeIdentity(
  opts: LoadRemoteNodeIdentityOptions = {},
): PersistedRemoteNodeIdentity | null {
  const env = opts.env ?? process.env;
  const rawIdentityPath = resolveRemoteNodeIdentityPath(opts);
  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);

  const parent = canonicalizeExistingParentDir(path.dirname(rawIdentityPath));
  if (!parent.exists) return null;

  const targetPath = path.join(parent.canonicalDir, path.basename(rawIdentityPath));
  assertNotProdResourceInTest(targetPath, 'data_dir', env);

  let raw: string;
  try {
    raw = readRegularFileStrictSync(targetPath, {
      maxBytes: MAX_REMOTE_IDENTITY_FILE_BYTES,
      minBytes: 1,
      forbiddenModeMask: 0o077,
      forbidHardlinks: true,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      switch (err.code) {
        case 'ENOENT':
          return null;
        case 'SYMLINK':
          throw new Error(`Invalid remote node identity "${targetPath}": symlinks are forbidden`);
        case 'NON_REGULAR':
          throw new Error(`Invalid remote node identity "${targetPath}": must be a regular file`);
        case 'HARDLINK':
          throw new Error(`Invalid remote node identity "${targetPath}": hardlinks are forbidden (nlink=${err.nlink})`);
        case 'INSECURE_MODE':
          throw new Error(
            `Insecure remote node identity "${targetPath}": group/world permissions forbidden (mode 0${(err.mode ?? 0).toString(8)}; use chmod 600)`,
          );
        case 'EMPTY':
          throw new Error(
            `Invalid remote node identity "${targetPath}": size must be between 1 and ${MAX_REMOTE_IDENTITY_FILE_BYTES} bytes`,
          );
        case 'TOO_LARGE':
          throw new Error(
            `Invalid remote node identity "${targetPath}": exceeds maximum size (${MAX_REMOTE_IDENTITY_FILE_BYTES} bytes)`,
          );
        case 'CONCURRENT_SWAP':
          throw new Error(
            `Invalid remote node identity "${targetPath}": symlink or concurrent replacement detected`,
          );
        default:
          throw err.cause !== undefined ? err.cause : err;
      }
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid remote node identity "${targetPath}": malformed JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid remote node identity "${targetPath}": expected JSON object`);
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.schemaVersion !== REMOTE_NODE_IDENTITY_SCHEMA_VERSION) {
    throw new Error(`Invalid remote node identity "${targetPath}": unsupported schemaVersion`);
  }
  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  if (!SAFE_LEAF_NODE_ID_RE.test(nodeId)) {
    throw new Error(`Invalid remote node identity "${targetPath}": invalid nodeId`);
  }
  const credentialId = typeof obj.credentialId === 'string' ? obj.credentialId.trim() : '';
  if (!credentialId) {
    throw new Error(`Invalid remote node identity "${targetPath}": missing credentialId`);
  }
  if (obj.keyAlg !== 'ed25519') {
    throw new Error(`Invalid remote node identity "${targetPath}": unsupported keyAlg`);
  }
  if (typeof obj.baseUrl !== 'string' || typeof obj.wsUrl !== 'string') {
    throw new Error(`Invalid remote node identity "${targetPath}": missing baseUrl or wsUrl`);
  }
  const fromBase = normalizeControlPlaneEndpoints(obj.baseUrl);
  const fromWs = normalizeControlPlaneEndpoints(obj.wsUrl);
  if (fromBase.baseUrl !== fromWs.baseUrl || fromBase.wsUrl !== fromWs.wsUrl) {
    throw new Error(`Invalid remote node identity "${targetPath}": mismatched baseUrl and wsUrl`);
  }
  if (typeof obj.pairedAt !== 'number' || !Number.isFinite(obj.pairedAt) || obj.pairedAt <= 0) {
    throw new Error(`Invalid remote node identity "${targetPath}": invalid pairedAt timestamp`);
  }
  if (typeof obj.privateKeyPem !== 'string' || typeof obj.publicKeyPem !== 'string') {
    throw new Error(`Invalid remote node identity "${targetPath}": missing Ed25519 keypair`);
  }
  const verifiedKeys = verifyMatchingEd25519Keypair(obj.privateKeyPem, obj.publicKeyPem);
  if (!verifiedKeys) {
    throw new Error(
      `Invalid remote node identity "${targetPath}": privateKeyPem is not a valid Ed25519 key matching publicKeyPem`,
    );
  }

  const deviceLabel =
    obj.deviceLabel !== undefined
      ? typeof obj.deviceLabel === 'string'
        ? sanitizeDeviceLabel(obj.deviceLabel)
        : (() => {
            throw new Error(`Invalid remote node identity "${targetPath}": deviceLabel must be a string`);
          })()
      : undefined;

  return {
    schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
    nodeId,
    credentialId,
    keyAlg: 'ed25519',
    publicKeyPem: verifiedKeys.publicKeyPem,
    privateKeyPem: verifiedKeys.privateKeyPem,
    baseUrl: fromBase.baseUrl,
    wsUrl: fromBase.wsUrl,
    pairedAt: Math.trunc(obj.pairedAt),
    ...(deviceLabel ? { deviceLabel } : {}),
  };
}
