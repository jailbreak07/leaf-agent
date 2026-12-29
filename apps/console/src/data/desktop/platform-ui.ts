import type { HostPlatform } from "./contracts.ts";
import { detectHostPlatform } from "./workspace-path.ts";

function isMacUiPlatform(platform?: HostPlatform | null): boolean {
	return (platform ?? detectHostPlatform()) === "macos";
}

/**
 * Resolves the effective UI platform for desktop panels strictly from platform metadata
 * (NEVER by guessing OS from shortcut spelling, which misclassified Windows as Linux).
 * Preserves macOS defaults for mock bridges unless an explicit platform is provided.
 */
export function resolveCapabilityUiPlatform(opts: {
	explicitPlatform?: HostPlatform;
	hostPlatform?: HostPlatform | null;
	bridgeKind?: string;
	/** @deprecated Ignored for OS detection — kept optional for call-site compatibility. */
	panicHotkey?: string | null;
}): HostPlatform {
	if (opts.explicitPlatform) return opts.explicitPlatform;
	if (opts.hostPlatform && opts.hostPlatform !== "browser") return opts.hostPlatform;
	if (opts.bridgeKind === "mock") {
		return "macos";
	}
	return detectHostPlatform();
}

export function platformPanicHotkeyLabel(platform?: HostPlatform | null, override?: string | null): string {
	const resolved = platform ?? detectHostPlatform();
	const trimmed = override?.trim() ?? "";
	if (/^(?:unbound|none|disabled|未绑定)$/i.test(trimmed)) {
		return "未绑定";
	}
	if (resolved === "macos") {
		return trimmed || "⌘⇧Esc";
	}
	if (resolved === "windows") {
		// Never display Windows Task Manager shortcut (Ctrl+Shift+Esc/Escape) or macOS glyphs on Windows
		if (!trimmed || /[⌘⇧⎋⌥⌃]/.test(trimmed) || /^ctrl\+shift\+esc(?:ape)?$/i.test(trimmed)) {
			return "Ctrl+Alt+Shift+Escape";
		}
		return trimmed;
	}
	if (trimmed && !/[⌘⇧⎋⌥⌃]/.test(trimmed)) {
		return trimmed;
	}
	return "Ctrl+Shift+Escape";
}

export function platformCredentialStoreLabel(platform?: HostPlatform | null): string {
	return isMacUiPlatform(platform) ? "系统钥匙串" : "系统凭据库";
}

export function platformKeychainLabel(platform?: HostPlatform | null): string {
	return isMacUiPlatform(platform) ? "钥匙串" : "系统凭据库";
}

/**
 * Copies text to clipboard using Clipboard API with a hidden-textarea `execCommand("copy")`
 * fallback for restricted webviews / non-HTTPS browser contexts. Returns `false` when both
 * mechanisms are unavailable or fail so callers can render explicit fallback feedback.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
	try {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		// fall through to execCommand fallback
	}
	if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
	let ta: HTMLTextAreaElement | null = null;
	try {
		ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		return Boolean(document.execCommand("copy"));
	} catch {
		return false;
	} finally {
		if (ta && ta.parentNode) {
			ta.parentNode.removeChild(ta);
		}
	}
}
