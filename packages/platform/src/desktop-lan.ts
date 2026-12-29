import path from 'node:path';
import { readRegularFileStrictSync } from './fs-atomic-private.ts';

export const DESKTOP_LAN_BIND_FILENAME = 'desktop-lan-bind.json';
export const DESKTOP_LAN_PASSPHRASE_FILENAME = 'desktop-lan-auth-passphrase';
export const MIN_LAN_PASSPHRASE_LENGTH = 16;

export function readDesktopLanEnabled(dataDir: string): boolean {
  try {
    const raw = readRegularFileStrictSync(path.join(dataDir, DESKTOP_LAN_BIND_FILENAME), {
      maxBytes: 8192, forbiddenModeMask: 0o077,
    });
    return JSON.parse(raw.trim())?.enabled === true;
  } catch {
    return false;
  }
}

export function readDesktopLanPassphrase(dataDir: string): string | undefined {
  try {
    const pass = readRegularFileStrictSync(path.join(dataDir, DESKTOP_LAN_PASSPHRASE_FILENAME), {
      maxBytes: 4096, forbiddenModeMask: 0o077,
    }).trim();
    return pass.length >= MIN_LAN_PASSPHRASE_LENGTH && !/[\r\n\0]/.test(pass) ? pass : undefined;
  } catch {
    return undefined;
  }
}
