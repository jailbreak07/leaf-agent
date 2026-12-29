/**
 * Browser-safe workspace path validation helpers for Cold-Start Onboarding.
 * Uses platform-sensible home-relative defaults (never hardcoded nonexistent `/home/owner/workspace`).
 */
import type { HostPlatform } from "./contracts.ts";

import {
	defaultWorkspaceExample as contractDefaultWorkspaceExample,
	validateWorkspacePath as contractValidateWorkspacePath,
} from "@leaf/platform/desktop-contracts/workspace-path";

export {
	platformQuickWorkspacePresets,
	validateCustomBaseUrl,
} from "@leaf/platform/desktop-contracts/workspace-path";

type WorkspaceValidationContext = Parameters<typeof contractValidateWorkspacePath>[1] & { platform?: HostPlatform };

/** Placeholder copy is platform-specific while the value default remains a usable path. */
export function workspacePathPlaceholder(platform: HostPlatform): string {
	return platform === "windows" ? "例如 C:\\Users\\你的用户名\\LeafAgent" : "例如 ~/LeafAgent";
}

export const defaultWorkspaceExample = contractDefaultWorkspaceExample;

export function validateWorkspacePath(raw: string, context?: WorkspaceValidationContext) {
	const result = contractValidateWorkspacePath(raw, context);
	if (result.valid) return result;
	const platform = context?.platform ?? detectHostPlatform();
	if (/用户主目录|文件系统根目录/.test(result.error)) {
		return {
			valid: false as const,
			error: platform === "windows"
				? "工作目录不能直接设为用户主目录或磁盘根目录，请选择具体子目录（如 C:\\Users\\你的用户名\\LeafAgent）。"
				: "工作目录不能直接设为用户主目录（~）或系统根目录，请选择具体子目录（如 ~/LeafAgent）。",
		};
	}
	return result;
}

/**
 * Bounded platform detector: checks macOS/Darwin BEFORE bounded Windows tokens so "Darwin"
 * (which contains the substring "win") is NEVER misclassified as Windows.
 */
export function detectHostPlatform(
	nav?: { userAgent?: string; platform?: string; userAgentData?: { platform?: string } },
): HostPlatform {
	const source =
		nav ??
		(typeof navigator !== "undefined"
			? (navigator as { userAgent?: string; platform?: string; userAgentData?: { platform?: string } })
			: undefined);
	if (!source) return "browser";
	const hint = `${source.userAgentData?.platform ?? ""} ${source.platform ?? ""} ${source.userAgent ?? ""}`.toLowerCase();
	if (hint.includes("darwin") || hint.includes("mac")) return "macos";
	if (/\bwin(?:32|64|dows|ce|nt)?\b/.test(hint) || hint.includes("windows")) return "windows";
	if (hint.includes("linux") || hint.includes("x11")) return "linux";
	return "browser";
}
