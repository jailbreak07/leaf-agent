import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PrivateFileError, readRegularFileStrictSync } from '../../../platform/src/index.ts';
import { MAX_TOKEN_FILE_BYTES, TOKEN_FORBIDDEN_CHAR_RE } from './contracts.ts';

function readSecretFileStrict(
  filePath: string,
  flagName: string,
  forbiddenModeMask: number,
  permDescription: string,
): string {
  const resolved = path.resolve(filePath);
  let canonicalTarget: string;
  try {
    const canonicalParent = fs.realpathSync(path.dirname(resolved));
    canonicalTarget = path.join(canonicalParent, path.basename(resolved));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
  }
  try {
    return readRegularFileStrictSync(canonicalTarget, {
      maxBytes: MAX_TOKEN_FILE_BYTES,
      forbiddenModeMask,
      forbidHardlinks: true,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      switch (err.code) {
        case 'SYMLINK':
          throw new Error(`Invalid ${flagName} "${filePath}": symlinks are forbidden`);
        case 'NON_REGULAR':
          throw new Error(`Invalid ${flagName} "${filePath}": must be a regular file`);
        case 'HARDLINK':
          throw new Error(`Invalid ${flagName} "${filePath}": hardlinks are forbidden (nlink=${err.nlink})`);
        case 'INSECURE_MODE':
          throw new Error(
            `Insecure ${flagName} "${filePath}": ${permDescription} forbidden (mode 0${(err.mode ?? 0).toString(8)}; use chmod 600)`,
          );
        case 'TOO_LARGE':
          throw new Error(`Invalid ${flagName} "${filePath}": exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`);
        case 'CONCURRENT_SWAP':
          throw new Error(`Invalid ${flagName} "${filePath}": symlink or concurrent replacement forbidden`);
        default: {
          const msg = err.cause instanceof Error ? err.cause.message : err.message;
          throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
        }
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
  }
}

export function readTokenFileStrict(filePath: string, flagName = '--token-file', forbidGroupPerms = false): string {
  const raw = readSecretFileStrict(
    filePath,
    flagName,
    forbidGroupPerms ? 0o077 : 0o007,
    forbidGroupPerms ? 'group/world permissions' : 'world permissions',
  );
  const token = raw.trim();
  if (!token) {
    throw new Error(`Empty value in ${flagName} "${filePath}"`);
  }
  if (TOKEN_FORBIDDEN_CHAR_RE.test(token)) {
    throw new Error(`Invalid value in ${flagName} "${filePath}": whitespace or control characters are forbidden`);
  }
  return token;
}

export function readPrivateKeyFileStrict(filePath: string): string {
  const raw = readSecretFileStrict(filePath, '--private-key-file', 0o077, 'group/world permissions');
  const pem = raw.trim();
  const header = '-----BEGIN ' + 'PRIVATE KEY-----';
  if (!pem) {
    throw new Error(`Empty private key in --private-key-file "${filePath}"`);
  }
  if (
    !pem.startsWith(header) ||
    !pem.endsWith('-----END PRIVATE KEY-----') ||
    pem.indexOf('-----BEGIN ', 10) !== -1
  ) {
    throw new Error(`Invalid --private-key-file "${filePath}": expected PKCS#8 PEM header ${header}`);
  }
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error(`Invalid --private-key-file "${filePath}": failed to parse private key PEM`);
  }
  if (keyObj.type !== 'private' || keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Invalid --private-key-file "${filePath}": expected Ed25519 private key`);
  }
  return keyObj.export({ type: 'pkcs8', format: 'pem' }).toString();
}
