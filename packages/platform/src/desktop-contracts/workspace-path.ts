/**
 * Cross-platform workspace directory & provider endpoint validation for Cold-Start Onboarding.
 * Cleanly handles macOS/Linux POSIX paths (`/Users/...`, `/home/...`, `~/...`) and Windows paths
 * (`C:\Users\...`, `D:/work/...`, UNC `\\server\share\...`).
 */
import type { HostPlatform } from "./contracts.ts";

export type WorkspacePathStyle = "windows" | "posix";

export type WorkspacePathValidation =
	| { valid: true; normalized: string; style: WorkspacePathStyle }
	| { valid: false; error: string };

export type BaseUrlValidation =
	| { valid: true; normalized: string }
	| { valid: false; error: string };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^([A-Za-z]):([\\/])(.*)$/;
const WINDOWS_UNC_RE = /^\\\\([^\\/]+)\\([^\\/]+)(?:\\(.*))?$/;
const WINDOWS_INVALID_SEG_RE = /[<>:"|?*]/;

export function detectHostPlatform(
	nav?: { userAgent?: string; platform?: string; userAgentData?: { platform?: string } },
): HostPlatform {
	const source = nav ?? (typeof navigator !== "undefined" ? (navigator as { userAgent?: string; platform?: string; userAgentData?: { platform?: string } }) : undefined);
	if (!source) return "browser";
	const hint = `${source.userAgentData?.platform ?? ""} ${source.platform ?? ""} ${source.userAgent ?? ""}`.toLowerCase();
	if (hint.includes("mac") || hint.includes("darwin")) return "macos";
	if (hint.includes("win")) return "windows";
	if (hint.includes("linux") || hint.includes("x11")) return "linux";
	return "browser";
}

export function defaultWorkspaceExample(platform: HostPlatform): string {
	return platform === "windows" ? "~\\LeafAgent" : "~/LeafAgent";
}

export interface QuickWorkspacePreset {
	label: string;
	path: string;
}

export function platformQuickWorkspacePresets(
	platform: HostPlatform,
	suggested?: string,
	candidates?: readonly QuickWorkspacePreset[],
): readonly QuickWorkspacePreset[] {
	const caseInsensitive = platform === "macos" || platform === "windows";
	const normalizeKey = (p: string) => {
		const clean = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		return caseInsensitive ? clean.toLowerCase() : clean;
	};
	if (Array.isArray(candidates) && candidates.length > 0) {
		const out: QuickWorkspacePreset[] = [];
		const seen = new Set<string>();
		for (const item of candidates) {
			const label = item?.label?.trim();
			const p = item?.path?.trim();
			if (!label || !p) continue;
			const key = normalizeKey(p);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ label, path: p });
		}
		if (out.length > 0) return out;
	}
	return [{ label: "默认工作目录", path: suggested?.trim() || defaultWorkspaceExample(platform) }];
}

interface WorkspacePathContext {
	home?: string;
	dataDir?: string;
	containerIsolated?: boolean;
	tempDir?: string;
	caseInsensitive?: boolean;
}

// WebViews have no access to the host environment. The picker and sidecar also
// check host-specific roots and canonical paths before reporting success.
function workspaceContext(): WorkspacePathContext {
	if (typeof process === "undefined" || !process.env) return {};
	const { env, platform } = process;
	return {
		home: platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE,
		dataDir: env.LEAF_DATA_DIR,
		tempDir: env.TMPDIR || env.TEMP || env.TMP,
		caseInsensitive: platform === "darwin" || platform === "win32",
	};
}

export function validateWorkspacePath(raw: string, context = workspaceContext()): WorkspacePathValidation {
	const parsed = parseWorkspacePath(raw);
	if (!parsed.valid) return parsed;
	const windows = parsed.style === "windows";
	const key = (value: string) => {
		const clean = value.replace(/\\/g, "/").replace(/\/+$/, "");
		return windows || context.caseInsensitive ? clean.toLowerCase() : clean;
	};
	const input = key(parsed.normalized);
	if (!input || /^[a-z]:$/i.test(input) || /^\/\/[^/]+\/[^/]+$/.test(input)) {
		return { valid: false, error: "工作目录不能设为文件系统根目录" };
	}
	const home = context.home && key(context.home);
	const candidate = home && input.startsWith("~/") ? home + input.slice(1) : input;
	const data = context.dataDir && key(context.dataDir);
	// In isolated containers, workspaces is the project mount provided by the Gateway.
	const mountedProject = context.containerIsolated && data &&
		(candidate === data + "/workspaces" || candidate.startsWith(data + "/workspaces/"));
	if (data && !mountedProject && (candidate === data || candidate.startsWith(data + "/"))) {
		return { valid: false, error: "不能将 Leaf 内部数据目录设为工作目录，请另选项目文件夹。" };
	}
	if (input === "~" || (home && (candidate === home || home.startsWith(candidate + "/")))) {
		return { valid: false, error: "工作目录不能直接设为用户主目录（~）或其上级目录，请指定具体子目录（例如 ~/LeafAgent）" };
	}
	if (["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].includes(candidate) ||
		(context.tempDir && candidate === key(context.tempDir))) {
		return { valid: false, error: "工作目录不能直接设为系统临时根目录，请指定具体子目录" };
	}
	if (/^\/(?:etc|private\/etc|proc|sys|dev|root|run|var\/run)(?:\/|$)/i.test(candidate)) {
		return { valid: false, error: "工作目录不能设为系统受保护目录或 Leaf 状态根目录" };
	}
	if (data && data.startsWith(candidate + "/")) {
		return { valid: false, error: "工作目录不能与 Leaf 运行数据目录重合或包含状态目录" };
	}
	if (/(?:^|\/)(?:\.(?:git|ssh|gnupg|aws|kube|docker|config)|secrets?|vault|browser-runs|keychains?)(?:\/|$)/i.test(candidate) ||
		/\/\.[^/]*$/.test(candidate) || /^~\/\./.test(input) || (home && candidate.startsWith(home + "/."))) {
		return { valid: false, error: "该目录不可用作工作目录，请更换其他路径" };
	}
	return parsed;
}

function parseWorkspacePath(raw: string): WorkspacePathValidation {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { valid: false, error: "请输入工作目录路径（支持 /Users/... 或 C:\\Users\\...）" };
	}
	if (CONTROL_CHAR_RE.test(trimmed)) {
		return { valid: false, error: "路径包含非法控制字符，请检查后重新输入" };
	}

	// Windows drive path: C:\Users\name\workspace or C:/Users/name/workspace
	const driveMatch = WINDOWS_DRIVE_RE.exec(trimmed);
	if (driveMatch) {
		const drive = driveMatch[1]!.toUpperCase();
		const restRaw = driveMatch[3]!.replace(/\//g, "\\");
		const segments = restRaw.split("\\").filter(Boolean);
		if (segments.some((s) => s === ".." || s === ".")) {
			return { valid: false, error: "请使用明确的绝对路径，不要包含 .. 或 ." };
		}
		if (segments.some((s) => WINDOWS_INVALID_SEG_RE.test(s))) {
			return { valid: false, error: "Windows 路径不能包含 < > : \" | ? * 字符" };
		}
		const normalized = segments.length > 0 ? `${drive}:\\${segments.join("\\")}` : `${drive}:\\`;
		return { valid: true, normalized, style: "windows" };
	}

	// Windows UNC path: \\server\share\dir
	const uncMatch = WINDOWS_UNC_RE.exec(trimmed);
	if (uncMatch) {
		const server = uncMatch[1]!;
		const share = uncMatch[2]!;
		const tail = (uncMatch[3] ?? "").replace(/\//g, "\\");
		const segments = tail.split("\\").filter(Boolean);
		if (segments.some((s) => s === ".." || s === ".")) {
			return { valid: false, error: "请使用明确的绝对路径，不要包含 .. 或 ." };
		}
		if (WINDOWS_INVALID_SEG_RE.test(server) || WINDOWS_INVALID_SEG_RE.test(share) || segments.some((s) => WINDOWS_INVALID_SEG_RE.test(s))) {
			return { valid: false, error: "Windows 网络路径包含非法字符" };
		}
		const normalized = segments.length > 0 ? `\\\\${server}\\${share}\\${segments.join("\\")}` : `\\\\${server}\\${share}`;
		return { valid: true, normalized, style: "windows" };
	}

	// Windows home tilde: ~\workspace
	if (trimmed === "~\\" || trimmed.startsWith("~\\")) {
		const segments = trimmed.slice(2).replace(/\//g, "\\").split("\\").filter(Boolean);
		if (segments.some((s) => s === ".." || s === ".")) {
			return { valid: false, error: "路径不要包含 .. 或 ." };
		}
		if (segments.some((s) => WINDOWS_INVALID_SEG_RE.test(s))) {
			return { valid: false, error: "Windows 路径不能包含 < > : \" | ? * 字符" };
		}
		return { valid: true, normalized: segments.length > 0 ? `~\\${segments.join("\\")}` : "~", style: "windows" };
	}

	// POSIX home tilde: ~ or ~/workspace
	if (trimmed === "~" || trimmed.startsWith("~/")) {
		const segments = trimmed.slice(2).split(/[\\/]/).filter(Boolean);
		if (segments.some((s) => s === ".." || s === ".")) {
			return { valid: false, error: "路径不要包含 .. 或 ." };
		}
		return { valid: true, normalized: segments.length > 0 ? `~/${segments.join("/")}` : "~", style: "posix" };
	}

	// POSIX absolute path: /Users/name/workspace or /home/name/workspace
	if (trimmed.startsWith("/")) {
		const segments = trimmed.split("/").filter(Boolean);
		if (segments.some((s) => s === ".." || s === ".")) {
			return { valid: false, error: "请使用明确的绝对路径，不要包含 .. 或 ." };
		}
		return { valid: true, normalized: segments.length > 0 ? `/${segments.join("/")}` : "/", style: "posix" };
	}

	return {
		valid: false,
		error: "请输入完整路径：macOS/Linux 用 /Users/... 或 ~/...，Windows 用 C:\\Users\\...",
	};
}

export function validateCustomBaseUrl(raw: string): BaseUrlValidation {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { valid: false, error: "请输入接口地址（Base URL），例如 https://api.openai.com/v1" };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { valid: false, error: "Base URL 格式不正确，请以 https:// 或 http:// 开头" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { valid: false, error: "只支持 http:// 或 https:// 接口地址" };
	}
	if (parsed.username || parsed.password) {
		return { valid: false, error: "请不要把密钥或账号密码写在 Base URL 中，请填写在下方 API Key 栏" };
	}
	if (parsed.search || parsed.hash || trimmed.includes("?") || trimmed.includes("#")) {
		return { valid: false, error: "Base URL 不能包含查询参数（?）或锚点（#），请填写干净的接口根地址" };
	}
	const normalized = parsed.toString().replace(/\/+$/, "");
	return { valid: true, normalized };
}
