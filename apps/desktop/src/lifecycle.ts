/**
 * Desktop shell window craft (`⌘W` hide-on-close without stopping `@leaf/node`) and
 * drain-safe update staging controller for `@leaf/desktop`.
 */

import {
  HostBridgeError,
  PANIC_HOTKEY_LABEL,
  type HostPlatform,
  type ThemeMode,
  type WindowCloseEffect,
  type WindowCraftState,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { sanitizeFreeText } from './redact.ts';
import { mapNodePlatformToHostPlatform } from './scan-adapter.ts';

const WINDOWS_PANIC_HOTKEY_LABEL = 'Ctrl+Alt+Shift+Escape' as const;
const LINUX_PANIC_HOTKEY_LABEL = 'Ctrl+Shift+Escape' as const;

export function resolveDefaultPanicHotkey(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return PANIC_HOTKEY_LABEL;
  if (platform === 'win32') return WINDOWS_PANIC_HOTKEY_LABEL;
  return LINUX_PANIC_HOTKEY_LABEL;
}

export interface StagedDesktopUpdate {
  readonly version: string;
  readonly artifactPath: string;
  readonly sha256: string;
  readonly stagedAt: string;
}

export interface DesktopUpdateStatus {
  readonly staged: StagedDesktopUpdate | null;
  readonly draining: boolean;
  readonly activeTaskCount: number;
  readonly readyToRestart: boolean;
}

export interface BeginUpdateDrainOptions {
  /**
   * Allows OS-managed overwrite installers (Windows NSIS, Linux .deb, macOS bundle swap)
   * to enter graceful update drain without a separately staged local archive + SHA-256.
   */
  readonly externalInstaller?: boolean;
}

export interface WindowCloseOutcome {
  readonly hidden: boolean;
  readonly shouldExitProcess: boolean;
  readonly windowVisible: boolean;
  readonly nodeOnline: boolean;
  readonly state: WindowCraftState;
}

export interface WindowCloseEffectInput {
  readonly platform: HostPlatform;
  readonly hideOnClose?: boolean | null;
  readonly trayAvailable?: boolean | null;
}

/**
 * Single determination logic matching Tauri `tray_and_hotkeys.rs` / `lib.rs`.
 * Combines real host platform, tray availability, and `hideOnClose`; never guesses from browser UA.
 */
export function resolveWindowCloseEffect(input: WindowCloseEffectInput): WindowCloseEffect {
  if (input.platform === 'browser') return 'unknown';
  if (input.trayAvailable === false) return 'quit';
  if (input.hideOnClose === false) return 'quit';
  if (input.trayAvailable === true && input.hideOnClose === true) return 'hide';
  return 'unknown';
}

export interface DesktopLifecycleOptions {
  readonly platform?: NodeJS.Platform;
  readonly initialWindow?: Partial<WindowCraftState>;
  readonly hideOnClose?: boolean;
  readonly trayAvailable?: boolean | null;
  readonly now?: () => number;
  readonly onWindowChange?: (state: WindowCraftState) => void;
  readonly onWindowPreferenceChange?: (state: WindowCraftState) => void;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function createDefaultWindowCraftState(
  nodePlatform: NodeJS.Platform = process.platform,
  overrides: Partial<WindowCraftState> = {},
  closePolicy?: { readonly hideOnClose?: boolean | null; readonly trayAvailable?: boolean | null },
): WindowCraftState {
  const hostPlatform: HostPlatform = overrides.platform ?? mapNodePlatformToHostPlatform(nodePlatform);
  const isMac = hostPlatform === 'macos';
  const isWin = hostPlatform === 'windows';
  const hideOnClose = closePolicy?.hideOnClose ?? overrides.hideOnClose;
  const closeEffect =
    overrides.closeEffect ??
    resolveWindowCloseEffect({
      platform: hostPlatform,
      hideOnClose,
      trayAvailable: closePolicy?.trayAvailable ?? null,
    });
  return {
    platform: hostPlatform,
    fullscreen: false,
    focused: true,
    vibrancySupported: isMac || isWin,
    prefersReducedTransparency: false,
    prefersReducedMotion: false,
    appearance: 'light',
    titlebarHeight: isMac ? 48 : 36,
    trafficLightSafeZone: isMac ? 84 : 0,
    ...(typeof hideOnClose === 'boolean' ? { hideOnClose } : {}),
    closeEffect,
    ...overrides,
  };
}

export class DesktopLifecycleController {
  readonly #now: () => number;
  readonly #onWindowChange?: (state: WindowCraftState) => void;
  readonly #onWindowPreferenceChange?: (state: WindowCraftState) => void;
  #windowState: WindowCraftState;
  #windowVisible = true;
  #hideOnClose: boolean;
  #trayAvailable: boolean | null;

  #stagedUpdate: StagedDesktopUpdate | null = null;
  #draining = false;
  #externalUpdateDrain = false;

  constructor(opts: DesktopLifecycleOptions = {}) {
    this.#now = opts.now ?? (() => Date.now());
    this.#onWindowChange = opts.onWindowChange;
    this.#onWindowPreferenceChange = opts.onWindowPreferenceChange;
    this.#hideOnClose = opts.hideOnClose ?? opts.initialWindow?.hideOnClose ?? true;
    this.#trayAvailable = typeof opts.trayAvailable === 'boolean' ? opts.trayAvailable : null;
    this.#windowState = createDefaultWindowCraftState(opts.platform, opts.initialWindow, {
      hideOnClose: this.#hideOnClose,
      trayAvailable: this.#trayAvailable,
    });
  }

  get windowVisible(): boolean {
    return this.#windowVisible;
  }

  get hideOnClose(): boolean {
    return this.#hideOnClose;
  }

  get trayAvailable(): boolean | null {
    return this.#trayAvailable;
  }

  get closeEffect(): WindowCloseEffect {
    return resolveWindowCloseEffect({
      platform: this.#windowState.platform,
      hideOnClose: this.#hideOnClose,
      trayAvailable: this.#trayAvailable,
    });
  }

  setTrayAvailable(available: boolean | null): WindowCraftState {
    const next = typeof available === 'boolean' ? available : null;
    const trayChanged = this.#trayAvailable !== next;
    this.#trayAvailable = next;
    return this.#syncCloseEffectState(trayChanged);
  }

  get isDrainingForUpdate(): boolean {
    return this.#draining;
  }

  getWindowCraftState(): WindowCraftState {
    return {
      ...this.#windowState,
      hideOnClose: this.#hideOnClose,
      closeEffect: this.closeEffect,
    };
  }

  updateWindowCraftState(patch: Partial<WindowCraftState>): WindowCraftState {
    if (typeof patch.hideOnClose === 'boolean') {
      this.#hideOnClose = patch.hideOnClose;
    }
    const appearance: ThemeMode =
      patch.appearance === 'dark' || patch.appearance === 'light'
        ? patch.appearance
        : this.#windowState.appearance;
    this.#windowState = {
      ...this.#windowState,
      ...(typeof patch.fullscreen === 'boolean' ? { fullscreen: patch.fullscreen } : {}),
      ...(typeof patch.focused === 'boolean' ? { focused: patch.focused } : {}),
      ...(typeof patch.vibrancySupported === 'boolean'
        ? { vibrancySupported: patch.vibrancySupported }
        : {}),
      ...(typeof patch.prefersReducedTransparency === 'boolean'
        ? { prefersReducedTransparency: patch.prefersReducedTransparency }
        : {}),
      ...(typeof patch.prefersReducedMotion === 'boolean'
        ? { prefersReducedMotion: patch.prefersReducedMotion }
        : {}),
      ...(typeof patch.titlebarHeight === 'number' && Number.isFinite(patch.titlebarHeight)
        ? { titlebarHeight: Math.max(0, patch.titlebarHeight) }
        : {}),
      ...(typeof patch.trafficLightSafeZone === 'number' && Number.isFinite(patch.trafficLightSafeZone)
        ? { trafficLightSafeZone: Math.max(0, patch.trafficLightSafeZone) }
        : {}),
      appearance,
      hideOnClose: this.#hideOnClose,
      closeEffect: this.closeEffect,
    };
    const snapshot = this.getWindowCraftState();
    this.#onWindowPreferenceChange?.(snapshot);
    this.#onWindowChange?.(snapshot);
    return snapshot;
  }

  #syncCloseEffectState(forceEmit = false): WindowCraftState {
    const closeEffect = this.closeEffect;
    const changed =
      forceEmit ||
      this.#windowState.hideOnClose !== this.#hideOnClose ||
      this.#windowState.closeEffect !== closeEffect;
    this.#windowState = {
      ...this.#windowState,
      hideOnClose: this.#hideOnClose,
      closeEffect,
    };
    const snapshot = this.getWindowCraftState();
    if (changed) this.#onWindowChange?.(snapshot);
    return snapshot;
  }

  /**
   * Handles native `⌘W` / window-close requests: hides the desktop window without stopping
   * the background `@leaf/node` daemon or dropping in-flight execution leases.
   */
  handleWindowCloseRequested(nodeOnline: boolean): WindowCloseOutcome {
    if (this.#hideOnClose) {
      this.#windowVisible = false;
      const state = this.updateWindowCraftState({ focused: false, fullscreen: false });
      return {
        hidden: true,
        shouldExitProcess: false,
        windowVisible: false,
        nodeOnline,
        state,
      };
    }
    this.#windowVisible = false;
    const state = this.updateWindowCraftState({ focused: false });
    return {
      hidden: false,
      shouldExitProcess: true,
      windowVisible: false,
      nodeOnline,
      state,
    };
  }

  showWindow(): WindowCraftState {
    this.#windowVisible = true;
    return this.updateWindowCraftState({ focused: true });
  }

  stageUpdate(input: { version: string; artifactPath: string; sha256: string }): DesktopUpdateStatus {
    const version = typeof input.version === 'string' ? input.version.trim() : '';
    const artifactPath = typeof input.artifactPath === 'string' ? input.artifactPath.trim() : '';
    const sha256 = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : '';
    if (!version || !artifactPath || !SHA256_HEX_RE.test(sha256)) {
      throw new HostBridgeError(
        'fail_closed',
        '更新包参数不完整或 SHA-256 校验摘要格式无效，已拒绝暂存更新',
      );
    }
    this.#stagedUpdate = {
      version: sanitizeFreeText(version),
      artifactPath: sanitizeFreeText(artifactPath),
      sha256,
      stagedAt: new Date(this.#now()).toISOString(),
    };
    return this.getUpdateStatus();
  }

  beginUpdateDrain(options?: BeginUpdateDrainOptions): DesktopUpdateStatus {
    const external = options?.externalInstaller === true;
    if (!this.#stagedUpdate && !external) {
      throw new HostBridgeError('fail_closed', '尚未暂存已校验的更新包，无法进入排空重启流程');
    }
    this.#draining = true;
    if (external) {
      this.#externalUpdateDrain = true;
    }
    return this.getUpdateStatus();
  }

  cancelUpdateDrain(): DesktopUpdateStatus {
    this.#draining = false;
    this.#externalUpdateDrain = false;
    return this.getUpdateStatus();
  }

  getUpdateStatus(): DesktopUpdateStatus {
    return {
      staged: this.#stagedUpdate ? { ...this.#stagedUpdate } : null,
      draining: this.#draining,
      // The host adds live Gateway and remote turn counts.
      activeTaskCount: 0,
      readyToRestart: this.#draining && (this.#stagedUpdate !== null || this.#externalUpdateDrain),
    };
  }
}
