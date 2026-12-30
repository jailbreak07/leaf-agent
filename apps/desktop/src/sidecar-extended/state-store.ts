/** Persisted desktop sidecar state hydration, validation, corruption backup, and atomic writes. */
import fs from 'node:fs';
import path from 'node:path';
import {
  findSecretViolation,
  writeAtomicPrivateFileSync,
} from '../../../../packages/platform/src/index.ts';
import {
  HostBridgeError,
  type DesktopControlPolicy,
  type PanicSource,
  type ThemeMode,
} from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import { sanitizeFreeText } from '../redact.ts';

export interface PersistedWindowCraftPreference {
  fullscreen?: boolean;
  focused?: boolean;
  appearance?: ThemeMode;
  prefersReducedTransparency?: boolean;
  prefersReducedMotion?: boolean;
  hideOnClose?: boolean;
}

export interface PersistedDesktopSidecarState {
  schemaVersion: 1;
  paused?: boolean;
  panicEngaged?: boolean;
  panicEngagedAt?: string | null;
  panicSource?: PanicSource | null;
  quickDispatchHotkeyEnabled?: boolean;
  windowCraft?: PersistedWindowCraftPreference;
  updatedAt: string;
}

export const VALID_PERSISTED_PANIC_SOURCES = new Set<PanicSource>([
  'hotkey',
  'menubar',
  'panel',
  'remote',
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateCapabilityPatch(
  patch: unknown,
  currentDesktopControl: DesktopControlPolicy,
): {
  readonly desktopControl?: DesktopControlPolicy;
} {
  if (!isObj(patch) || patch.imports !== undefined || patch.switchToPrimaryCli !== undefined) {
    throw new HostBridgeError('fail_closed', '能力设置更新参数格式无效');
  }

  let desktopControl: DesktopControlPolicy | undefined;
  if (patch.desktopControl !== undefined) {
    if (!isObj(patch.desktopControl)) throw new HostBridgeError('fail_closed', '桌面控制策略格式无效');
    let next = { ...currentDesktopControl };
    const { panicHotkey, quickDispatchHotkeyEnabled } = patch.desktopControl;
    if (panicHotkey !== undefined) {
      if (typeof panicHotkey !== 'string' || !panicHotkey.trim()) {
        throw new HostBridgeError('fail_closed', '急停快捷键不能为空');
      }
      next = { ...next, panicHotkey: sanitizeFreeText(panicHotkey.trim()) };
    }
    if (quickDispatchHotkeyEnabled !== undefined) {
      if (typeof quickDispatchHotkeyEnabled !== 'boolean') {
        throw new HostBridgeError('fail_closed', '全局快速派发热键参数无效');
      }
      next = { ...next, quickDispatchHotkeyEnabled };
    }
    desktopControl = next;
  }

  return { desktopControl };
}

function defaultSidecarState(nowIso: string): PersistedDesktopSidecarState {
  return {
    schemaVersion: 1,
    paused: false,
    updatedAt: nowIso,
  };
}

export function backupCorruptJsonFile(
  filePath: string,
  nowMs: number,
  platform: NodeJS.Platform,
  maxBackups = 3,
): { backupPath: string; rawText: string } | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;

  let rawText = '';
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const cap = Math.min(st.size, 512 * 1024);
      if (cap > 0) {
        const buf = Buffer.alloc(cap);
        const bytesRead = fs.readSync(fd, buf, 0, cap, 0);
        rawText = buf.subarray(0, bytesRead).toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Best-effort inspect before moving corrupt file aside
  }

  const ts = Math.max(0, Math.trunc(Number.isFinite(nowMs) ? nowMs : Date.now()));
  let backupPath = `${filePath}.corrupt.${ts}.bak`;
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = `${filePath}.corrupt.${ts}-${suffix}.bak`;
    suffix += 1;
  }

  try {
    fs.renameSync(filePath, backupPath);
  } catch {
    try {
      fs.copyFileSync(filePath, backupPath);
      fs.unlinkSync(filePath);
    } catch {
      return null;
    }
  }

  if (platform !== 'win32') {
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // Ignore chmod errors on restricted filesystems
    }
  }

  try {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.corrupt.`;
    const backups = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.startsWith(prefix) && ent.name.endsWith('.bak'))
      .map((ent) => {
        const full = path.join(dir, ent.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name: ent.name, full, mtimeMs };
      })
      .sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name)));
    const keep = Math.max(1, Math.trunc(maxBackups));
    while (backups.length > keep) {
      const oldest = backups.shift();
      if (oldest) {
        try {
          fs.unlinkSync(oldest.full);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Ignore backup pruning errors
  }

  return { backupPath, rawText };
}

export function atomicWritePrivateJson(filePath: string, payload: unknown, platform: NodeJS.Platform): void {
  const violation = findSecretViolation(payload, 'desktopSidecarState');
  if (violation !== null) {
    throw new HostBridgeError('fail_closed', `拒绝向磁盘写入疑似密钥内容：${violation}`);
  }
  writeAtomicPrivateFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { platform });
}

export function mergeWindowCraftPreference(
  current: PersistedWindowCraftPreference | undefined,
  patch: PersistedWindowCraftPreference,
): { next: PersistedWindowCraftPreference; changed: boolean } {
  const prev = current ?? {};
  const next: PersistedWindowCraftPreference = {
    ...prev,
    ...(typeof patch.fullscreen === 'boolean' ? { fullscreen: patch.fullscreen } : {}),
    ...(typeof patch.focused === 'boolean' ? { focused: patch.focused } : {}),
    ...(patch.appearance === 'light' || patch.appearance === 'dark' ? { appearance: patch.appearance } : {}),
    ...(typeof patch.prefersReducedTransparency === 'boolean'
      ? { prefersReducedTransparency: patch.prefersReducedTransparency }
      : {}),
    ...(typeof patch.prefersReducedMotion === 'boolean'
      ? { prefersReducedMotion: patch.prefersReducedMotion }
      : {}),
    ...(typeof patch.hideOnClose === 'boolean' ? { hideOnClose: patch.hideOnClose } : {}),
  };
  const changed = !(
    prev.fullscreen === next.fullscreen &&
    prev.focused === next.focused &&
    prev.appearance === next.appearance &&
    prev.prefersReducedTransparency === next.prefersReducedTransparency &&
    prev.prefersReducedMotion === next.prefersReducedMotion &&
    prev.hideOnClose === next.hideOnClose
  );
  return { next, changed };
}

export function hydrateSidecarState(
  statePath: string,
  now: () => number,
  platform: NodeJS.Platform,
): { state: PersistedDesktopSidecarState; corruptedStateBackupPath: string | null } {
  const fallback = defaultSidecarState(new Date(now()).toISOString());
  let st: fs.Stats;
  try {
    st = fs.lstatSync(statePath);
  } catch {
    return { state: fallback, corruptedStateBackupPath: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { state: fallback, corruptedStateBackupPath: null };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as unknown;
    if (!isObj(raw) || raw.schemaVersion !== 1) {
      throw new Error('Invalid desktop-sidecar-state.json schema');
    }
    let windowCraft: PersistedWindowCraftPreference | undefined;
    if (isObj(raw.windowCraft)) {
      const wc: PersistedWindowCraftPreference = {
        ...(typeof raw.windowCraft.fullscreen === 'boolean' ? { fullscreen: raw.windowCraft.fullscreen } : {}),
        ...(typeof raw.windowCraft.focused === 'boolean' ? { focused: raw.windowCraft.focused } : {}),
        ...(raw.windowCraft.appearance === 'light' || raw.windowCraft.appearance === 'dark'
          ? { appearance: raw.windowCraft.appearance }
          : {}),
        ...(typeof raw.windowCraft.prefersReducedTransparency === 'boolean'
          ? { prefersReducedTransparency: raw.windowCraft.prefersReducedTransparency }
          : {}),
        ...(typeof raw.windowCraft.prefersReducedMotion === 'boolean'
          ? { prefersReducedMotion: raw.windowCraft.prefersReducedMotion }
          : {}),
        ...(typeof raw.windowCraft.hideOnClose === 'boolean' ? { hideOnClose: raw.windowCraft.hideOnClose } : {}),
      };
      if (Object.keys(wc).length > 0) windowCraft = wc;
    }
    const panicEngaged = raw.panicEngaged === true;
    const panicEngagedAt =
      panicEngaged && typeof raw.panicEngagedAt === 'string' && raw.panicEngagedAt.trim()
        ? raw.panicEngagedAt.trim()
        : null;
    const panicSource =
      panicEngaged && typeof raw.panicSource === 'string' && VALID_PERSISTED_PANIC_SOURCES.has(raw.panicSource as PanicSource)
        ? (raw.panicSource as PanicSource)
        : null;
    return {
      state: {
        schemaVersion: 1,
        paused: raw.paused === true,
        ...(panicEngaged
          ? { panicEngaged: true, panicEngagedAt, panicSource }
          : raw.panicEngaged === false
            ? { panicEngaged: false, panicEngagedAt: null, panicSource: null }
            : {}),
        quickDispatchHotkeyEnabled: raw.quickDispatchHotkeyEnabled === true,
        ...(windowCraft !== undefined ? { windowCraft } : {}),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallback.updatedAt,
      },
      corruptedStateBackupPath: null,
    };
  } catch {
    const backed = backupCorruptJsonFile(statePath, now(), platform);
    return {
      state: fallback,
      corruptedStateBackupPath: backed?.backupPath ?? null,
    };
  }
}

export function persistSidecarState(
  statePath: string,
  state: PersistedDesktopSidecarState,
  now: () => number,
  platform: NodeJS.Platform,
): void {
  state.updatedAt = new Date(now()).toISOString();
  atomicWritePrivateJson(statePath, state, platform);
}
