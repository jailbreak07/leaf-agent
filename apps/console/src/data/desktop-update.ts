import { useSyncExternalStore } from "react";
import { ApiError } from "@/core/protocol/types.ts";
import { isSafeHttpUrl } from "@/core/security/frame-bridge.ts";
import { readStorage, writeStorage } from "@/core/state/drafts.ts";
import { asRecord, createListeners, errorMessage, isAbortError, pickString } from "@/core/state/utils.ts";
import { apiFetch } from "./api.ts";

const DISMISSED_KEY = "leaf.desktop.update.dismissedVersion";
const SEMVER_RE =
	/^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const SEMVER_IDENT_RE = /^[0-9A-Za-z-]+$/;
const NUMERIC_IDENT_RE = /^\d+$/;
type CheckStatus = "update_available" | "up_to_date" | "disabled" | "offline" | "error";
const CHECK_STATUSES = new Set<CheckStatus>(["update_available", "up_to_date", "disabled", "offline", "error"]);
interface UpdatePayload {
	readonly status: CheckStatus; readonly currentVersion: string; readonly latestVersion: string | null;
	readonly latestBuildSha: string | null; readonly updateAvailable: boolean; readonly downloadUrl: string | null;
	readonly sha256: string | null; readonly sizeBytes: number | null;
	readonly releaseNotes: string | null; readonly publishedAt: string | null; readonly checkedAt: string;
	readonly cached: boolean; readonly message?: string;
}
interface UpdateState extends Pick<UpdatePayload, "latestVersion" | "latestBuildSha" | "updateAvailable" | "downloadUrl" | "sha256" | "sizeBytes" | "releaseNotes"> {
	readonly status: "idle" | "checking" | CheckStatus; readonly checking: boolean; readonly currentVersion: string | null;
	readonly message: string | null; readonly dismissedVersion: string | null;
}
interface DesktopClientMetadata {
	readonly platform?: "darwin" | "win32" | "linux";
	readonly arch?: "arm64" | "x64";
	readonly currentVersion?: string;
}

const normalizeTag = (raw: string | null | undefined): string | null => typeof raw === "string" ? raw.trim().replace(/^[vV]/, "") || null : null;
function normalizeClientPlatform(raw: unknown): "darwin" | "win32" | "linux" | null {
	const value = pickString(raw)?.toLowerCase();
	if (value === "macos" || value === "darwin") return "darwin";
	if (value === "windows" || value === "win32") return "win32";
	return value === "linux" ? "linux" : null;
}
function normalizeClientArch(raw: unknown): "arm64" | "x64" | null {
	const value = pickString(raw)?.toLowerCase();
	if (value === "arm64" || value === "aarch64") return "arm64";
	return value === "x64" || value === "x86_64" || value === "amd64" ? "x64" : null;
}
function isValidClientSemver(raw: string): boolean {
	if (raw.length > 128) return false;
	const match = SEMVER_RE.exec(raw);
	if (!match) return false;
	if (match[4] !== undefined) {
		for (const part of match[4].split(".")) {
			if (!part || !SEMVER_IDENT_RE.test(part)) return false;
			if (NUMERIC_IDENT_RE.test(part) && part.length > 1 && part.startsWith("0")) return false;
		}
	}
	if (match[5] !== undefined) {
		for (const part of match[5].split(".")) {
			if (!part || !SEMVER_IDENT_RE.test(part)) return false;
		}
	}
	return true;
}
function normalizeClientVersion(rawVersion: unknown, rawBuildSha?: unknown): string | null {
	const version = pickString(rawVersion);
	if (!version || !isValidClientSemver(version)) return null;
	if (version.includes("+")) return version;
	const sha = pickString(rawBuildSha);
	if (sha) {
		const candidate = `${version}+${sha}`;
		if (isValidClientSemver(candidate)) return candidate;
	}
	return version;
}
async function readDesktopClientMetadata(): Promise<DesktopClientMetadata> {
	if (typeof globalThis === "undefined") return {};
	const g = globalThis as Record<string, unknown>;
	const bridge = asRecord(g.__LEAF_DESKTOP_BRIDGE__);
	const tauri = asRecord(g.__TAURI__);
	const tauriInternals = asRecord(g.__TAURI_INTERNALS__);
	if (!bridge && !tauri && !tauriInternals) return {};
	let platform = normalizeClientPlatform(bridge?.platform);
	let arch = normalizeClientArch(bridge?.arch);
	let rawVersion = bridge?.currentVersion ?? bridge?.appVersion;
	let rawBuildSha = bridge?.buildSha;
	const tauriCore = asRecord(tauri?.core);
	const invoke = [tauriCore?.invoke, tauriInternals?.invoke, bridge?.invoke].find(
		(fn): fn is (command: string, args?: Record<string, unknown>) => Promise<unknown> => typeof fn === "function",
	);
	if (invoke && (!platform || !arch || !normalizeClientVersion(rawVersion, rawBuildSha))) {
		try {
			const status = asRecord(await Promise.resolve(invoke("leaf_desktop_get_local_runtime_status")));
			if (status) {
				platform ??= normalizeClientPlatform(status.platform);
				arch ??= normalizeClientArch(status.arch);
				rawVersion ??= status.currentVersion ?? status.appVersion;
				rawBuildSha ??= status.buildSha;
			}
		} catch {
			// Ignore unavailable desktop IPC and fall back to Gateway host metadata.
		}
	}
	if (!arch && typeof navigator !== "undefined") {
		const nav = navigator as Navigator & {
			userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }> };
		};
		if (typeof nav.userAgentData?.getHighEntropyValues === "function") {
			try {
				const hints = await Promise.resolve(nav.userAgentData.getHighEntropyValues(["architecture", "bitness"]));
				const cpu = pickString(hints?.architecture)?.toLowerCase();
				const bits = pickString(hints?.bitness);
				if (cpu === "arm" && bits === "64") arch = "arm64";
				else if (cpu === "x86" && bits === "64") arch = "x64";
				else arch = normalizeClientArch(cpu);
			} catch {
				// Ignore browser UA client hints failures.
			}
		}
	}
	const currentVersion = normalizeClientVersion(rawVersion, rawBuildSha);
	return {
		...(platform ? { platform } : {}),
		...(arch ? { arch } : {}),
		...(currentVersion ? { currentVersion } : {}),
	};
}
function buildUpdateCheckPath(force: boolean, meta: DesktopClientMetadata): string {
	const params = new URLSearchParams();
	if (force) params.set("force", "1");
	if (meta.platform) params.set("platform", meta.platform);
	if (meta.arch) params.set("arch", meta.arch);
	if (meta.currentVersion) params.set("currentVersion", meta.currentVersion);
	const qs = params.toString();
	return qs ? `/api/desktop/update-check?${qs}` : "/api/desktop/update-check";
}
function safeHttpUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || !isSafeHttpUrl(raw)) return null;
	try { const u = new URL(raw.trim()); return !u.username && !u.password ? u.toString() : null; } catch { return null; }
}
export const readDismissedUpdateVersion = (): string | null => normalizeTag(readStorage(DISMISSED_KEY));
export const writeDismissedUpdateVersion = (version: string | null): void => void writeStorage(DISMISSED_KEY, normalizeTag(version) ?? "");
export const isUpdateVersionDismissed = (latest: string | null | undefined, dismissed: string | null | undefined = readDismissedUpdateVersion()): boolean => {
	const a = normalizeTag(latest), b = normalizeTag(dismissed);
	if (!a || !b) return false;
	const [version, sha] = a.split("@"), [ignoredVersion, ignoredSha] = b.split("@");
	return a === b || Boolean(version === ignoredVersion && sha && ignoredSha && (sha.startsWith(ignoredSha) || ignoredSha.startsWith(sha)));
};

export const desktopUpdateLabel = ({ currentVersion, latestVersion, latestBuildSha }: UpdateState): string =>
	currentVersion === latestVersion && latestBuildSha
		? `发现新构建 v${latestVersion}（${latestBuildSha.slice(0, 8)}）`
		: `发现新版本 ${currentVersion ? `v${currentVersion} → ` : ""}v${latestVersion}`;

const initialState = (): UpdateState => ({
	status: "idle", checking: false, currentVersion: null, latestVersion: null, latestBuildSha: null, updateAvailable: false,
	downloadUrl: null, sha256: null, sizeBytes: null, releaseNotes: null, message: null, dismissedVersion: readDismissedUpdateVersion(),
});
let state: UpdateState = initialState(), inFlight: Promise<UpdatePayload> | null = null, checkSeq = 0;
const bus = createListeners();
const patch = (next: Partial<UpdateState>) => { state = { ...state, ...next }; bus.emit(); };
const snapshot = () => state;
export const useDesktopUpdateState = (): UpdateState => useSyncExternalStore(bus.subscribe, snapshot, snapshot);
export function dismissDesktopUpdate(version: string): void {
	const normalized = normalizeTag(version);
	if (!normalized) return;
	writeDismissedUpdateVersion(normalized);
	patch({ dismissedVersion: normalized });
}

function parseResponse(raw: unknown): UpdatePayload | null {
	const o = asRecord(raw);
	if (!o || typeof o.status !== "string" || !CHECK_STATUSES.has(o.status as CheckStatus)) return null;
	const s = o.status as CheckStatus, latestVersion = normalizeTag(typeof o.latestVersion === "string" ? o.latestVersion : null);
	const updateAvailable = s === "update_available" && Boolean(o.updateAvailable) && Boolean(latestVersion), message = pickString(o.message);
	return {
		status: updateAvailable ? "update_available" : s === "update_available" ? "up_to_date" : s,
		currentVersion: normalizeTag(typeof o.currentVersion === "string" ? o.currentVersion : "") ?? "",
		latestVersion, latestBuildSha: pickString(o.latestBuildSha)?.toLowerCase() ?? null, updateAvailable,
		downloadUrl: safeHttpUrl(o.downloadUrl), releaseNotes: pickString(o.releaseNotes) ?? null,
		sha256: typeof o.sha256 === "string" && /^[0-9a-f]{64}$/i.test(o.sha256) ? o.sha256.toLowerCase() : null,
		sizeBytes: typeof o.sizeBytes === "number" && Number.isSafeInteger(o.sizeBytes) && o.sizeBytes > 0 ? o.sizeBytes : null,
		publishedAt: pickString(o.publishedAt) ?? null, checkedAt: pickString(o.checkedAt) ?? new Date().toISOString(),
		cached: o.cached === true, ...(message ? { message } : {}),
	};
}

export async function checkDesktopUpdate(opts?: { force?: boolean; fetchImpl?: typeof fetch; signal?: AbortSignal }): Promise<UpdatePayload> {
	const force = opts?.force === true;
	if (!force && inFlight && !opts?.fetchImpl) return inFlight;
	const prevStatus = state.status, seq = ++checkSeq;
	patch({ checking: true, status: prevStatus === "idle" ? "checking" : prevStatus });
	const apply = (res: UpdatePayload) => {
		if (seq === checkSeq) patch({
			status: res.status, checking: false, currentVersion: res.currentVersion || state.currentVersion,
			latestVersion: res.latestVersion, latestBuildSha: res.latestBuildSha, updateAvailable: res.updateAvailable, downloadUrl: res.downloadUrl,
			sha256: res.sha256, sizeBytes: res.sizeBytes,
			releaseNotes: res.releaseNotes, message: res.message ?? null, dismissedVersion: readDismissedUpdateVersion(),
		});
		return res;
	};
	const fallback = (status: "offline" | "error", message: string): UpdatePayload => ({
		status, currentVersion: state.currentVersion ?? "", latestVersion: null, latestBuildSha: null, updateAvailable: false,
		downloadUrl: null, sha256: null, sizeBytes: null, releaseNotes: null, publishedAt: null, checkedAt: new Date().toISOString(), cached: false, message,
	});
	const task = readDesktopClientMetadata()
		.then((meta) => {
			if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
			return apiFetch<unknown>(buildUpdateCheckPath(force, meta), {
				method: "GET", reauth: false, fetchImpl: opts?.fetchImpl, signal: opts?.signal,
			});
		})
		.then((raw) => apply(parseResponse(raw) ?? fallback("error", "更新检查响应格式异常，请稍后重试")))
		.catch((err: unknown) => {
			if (opts?.signal?.aborted || isAbortError(err)) {
				if (seq === checkSeq) patch({ checking: false, status: state.status === "checking" ? prevStatus : state.status });
				return {
					status: CHECK_STATUSES.has(prevStatus as CheckStatus) ? (prevStatus as CheckStatus) : "up_to_date", currentVersion: state.currentVersion ?? "", latestVersion: state.latestVersion,
					latestBuildSha: state.latestBuildSha, updateAvailable: state.updateAvailable, downloadUrl: state.downloadUrl, releaseNotes: state.releaseNotes, publishedAt: null,
					sha256: state.sha256, sizeBytes: state.sizeBytes,
					checkedAt: new Date().toISOString(), cached: true, ...(state.message ? { message: state.message } : {}) };
			}
			return apply(err instanceof ApiError ? fallback("error", `检查更新失败：${errorMessage(err, `服务异常（HTTP ${err.status}）`)}`) : fallback("offline", "当前处于离线或受限网络环境，暂无法检查更新"));
		});
	if (!opts?.fetchImpl) { inFlight = task; void task.finally(() => { if (inFlight === task) inFlight = null; }); }
	return task;
}

export function resetDesktopUpdateStoreForTests(): void { inFlight = null; checkSeq = 0; state = initialState(); bus.emit(); }
