import type { ThemeMode } from "../protocol/types.ts";
import { readUi, subscribeUi, writeUi } from "./ui-prefs.ts";
import { LOOPBACK_HOST_RE } from "./utils.ts";

export type SendShortcutMode = "mod-enter" | "enter";

export type BootAuthMode = "local" | "protected";

declare global {
	interface Window {
		/** A non-secret hint emitted by the same-origin Gateway before the app bundle runs. */
		__LEAF_BOOT_AUTH__?: { mode?: BootAuthMode };
	}
}

export const readBootAuthMode = (): BootAuthMode | null => {
	if (typeof window === "undefined") return null;
	const mode = window.__LEAF_BOOT_AUTH__?.mode;
	return mode === "local" || mode === "protected" ? mode : null;
};

export const readSendShortcut = () => readUi("sendShortcut"), subscribeSendShortcut = subscribeUi;
export const writeSendShortcut = (mode: SendShortcutMode) => writeUi("sendShortcut", mode);

export function modKeyLabel(): string {
	if (typeof navigator === "undefined") return "Ctrl+";
	const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
	return /mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform ?? nav.platform ?? "") ? "⌘" : "Ctrl+";
}

/** True ONLY on macOS Tauri desktop (`titleBarStyle: "Overlay"`); strictly false on web/Linux/Windows. */
export function isMacOsTauriDesktop(opts?: {
	win?: Record<string, unknown> | null;
	nav?: (Pick<Navigator, "platform" | "userAgent"> & { userAgentData?: { platform?: string } }) | null;
	doc?: Document | null;
}): boolean {
	const doc = opts?.doc !== undefined ? opts.doc : (typeof document !== "undefined" ? document : null);
	const explicit = doc?.documentElement?.dataset?.leafPlatform;
	if (explicit) return explicit === "macos-desktop";
	const win = opts?.win !== undefined ? opts.win : (typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null);
	if (!win || (win.__TAURI_INTERNALS__ == null && win.__TAURI__ == null)) return false;
	const nav = opts?.nav !== undefined ? opts.nav : (typeof navigator !== "undefined" ? (navigator as Navigator & { userAgentData?: { platform?: string } }) : null);
	const text = `${nav?.userAgentData?.platform ?? ""} ${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
	return !/iphone|ipad|ipod/i.test(text) && /mac|darwin/i.test(text);
}

export const isNativeDesktopHost = (): boolean =>
	typeof window !== "undefined" && ("__LEAF_DESKTOP_BRIDGE__" in window || "__TAURI__" in window || "__TAURI_INTERNALS__" in window);

export const isLocalHostAccess = (): boolean =>
	isNativeDesktopHost() || (typeof window !== "undefined" && LOOPBACK_HOST_RE.test(window.location?.hostname ?? ""));

export function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
	if (mode === "light" || mode === "dark") return mode;
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
