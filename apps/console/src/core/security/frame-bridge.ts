/** Sandboxed HTML artifact bridge protocol (Layer 0, pure TS; RT-G14..G18). */
import { artifactDraftTools, type DraftAnnotation } from "@leaf/platform/artifact-bridge";
export type { DraftAnnotation } from "@leaf/platform/artifact-bridge";
import { resolveEffectiveTheme } from "../state/platform.ts";
import { readUi } from "../state/ui-prefs.ts";
import { asRecord, getApiBase, isTrustedDeliverableUrl, parseConfiguredApiBase, resolveApiUrl } from "../state/utils.ts";

export const FRAME_SANDBOX_ATTR = "allow-scripts allow-downloads";
export const FRAME_REFERRER_POLICY = "no-referrer";
const DELIVERABLE_API_PREFIX = "/api/deliverables/";

const resolveHostOrigin = (baseOrigin?: string): string =>
	baseOrigin ?? (typeof location !== "undefined" && (location.protocol === "http:" || location.protocol === "https:") ? location.origin : "");

function parseDeliverableRelativeUrl(trimmed: string, hostOrigin: string): URL | null {
	if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
	try {
		const parsed = new URL(trimmed, hostOrigin || "http://leaf.invalid");
		return parsed.pathname.startsWith(DELIVERABLE_API_PREFIX) ? parsed : null;
	} catch { return null; }
}

export function isSameOriginDeliverableUrl(rawUrl: string, baseOrigin?: string): boolean {
	const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
	if (!trimmed) return false;
	const hostOrigin = resolveHostOrigin(baseOrigin);
	if (trimmed.startsWith("/")) return parseDeliverableRelativeUrl(trimmed, hostOrigin) !== null;
	if (!hostOrigin) return false;
	try {
		const p = new URL(trimmed);
		return (p.protocol === "http:" || p.protocol === "https:") && p.origin === hostOrigin && p.pathname.startsWith(DELIVERABLE_API_PREFIX);
	} catch { return false; }
}

export function isSafeHttpUrl(rawUrl: string): boolean {
	if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
	try { const p = new URL(rawUrl.trim()); return p.protocol === "http:" || p.protocol === "https:"; } catch { return false; }
}

type OpenLinkValidation = { ok: true; url: string } | { ok: false; reason: "no_user_gesture" | "unsafe_protocol" | "invalid_url" };

/** Strictly validates an `openLink` request from a sandboxed frame. */
export function validateOpenLink(rawUrl: string, opts?: { userActivationActive?: boolean; baseOrigin?: string }): OpenLinkValidation {
	if (!hasDraftUserGesture(opts)) return { ok: false, reason: "no_user_gesture" };
	const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
	if (!trimmed) return { ok: false, reason: "invalid_url" };
	const hostOrigin = resolveHostOrigin(opts?.baseOrigin);
	if (trimmed.startsWith("/")) {
		const parsed = parseDeliverableRelativeUrl(trimmed, hostOrigin);
		if (!parsed) return { ok: false, reason: "invalid_url" };
		const relPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
		if (opts?.baseOrigin === undefined && getApiBase()) {
			const resolved = resolveApiUrl(relPath);
			return { ok: true, url: resolved.startsWith("/") && hostOrigin ? new URL(resolved, hostOrigin).toString() : resolved };
		}
		return { ok: true, url: hostOrigin ? parsed.toString() : relPath };
	}
	let parsed: URL;
	try { parsed = new URL(trimmed); } catch { return { ok: false, reason: "invalid_url" }; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "unsafe_protocol" };
	if ((parsed.origin === hostOrigin || parsed.origin === parseConfiguredApiBase()?.origin) && !isTrustedDeliverableUrl(parsed.href, hostOrigin))
		return { ok: false, reason: "invalid_url" };
	return { ok: true, url: parsed.href };
}

export interface FrameEntry {
	readonly id: string; readonly expectedKey: string; readonly cap: string; readonly contentWindow: unknown;
	readonly issueId?: string; ready: boolean; tampered: boolean;
}

export function createFrameEntry(opts: { id: string; contentWindow: unknown; cap: string; issueId?: string; keyGenerator?: () => string }): FrameEntry {
	const expectedKey = opts.keyGenerator?.() ?? crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
	return { id: opts.id, expectedKey, cap: opts.cap, contentWindow: opts.contentWindow, issueId: opts.issueId, ready: false, tampered: false };
}

const ARTIFACT_THEME_TOKENS = [
	"--bg", "--sheet", "--well", "--bubble", "--selected", "--hover", "--active", "--rule", "--edge",
	"--card-edge", "--input-edge", "--input-surface", "--strong", "--ink", "--ink-2", "--muted", "--faint", "--placeholder",
	"--accent", "--accent-ink", "--accent-surface", "--accent-edge", "--focus", "--link", "--inverse", "--inverse-ink",
	"--tone-base", "--tone-fill", "--tone-border",
	"--ok", "--ok-ink", "--ok-surface", "--ok-edge", "--warn", "--warn-ink", "--warn-surface", "--warn-edge",
	"--danger", "--danger-ink", "--danger-surface", "--danger-edge", "--live", "--live-ink", "--live-surface", "--live-edge",
	"--info", "--info-ink", "--info-surface", "--info-edge", "--sig", "--sig-ink", "--sig-hover",
	"--code-surface", "--code-ink", "--selection", "--segment-on", "--segment-track", "--sig-active",
	"--priority-urgent", "--priority-urgent-bg", "--priority-high", "--priority-high-bg",
	"--diff-add-surface", "--diff-del-surface", "--diff-add-ink", "--diff-del-ink",
	"--font-ui", "--font-mono", "--radius-sm", "--radius-md", "--radius-pill",
] as const;

interface HostThemeSnapshot { theme: "light" | "dark"; skin: string; tokens: Record<string, string>; }

const TOKEN_NAME_RE = /^--[a-z0-9-]{1,48}$/;
const UNSAFE_TOKEN_VALUE_RE = /[;{}<>]|url\(|expression\(|@import/i;

function sanitizeThemeTokens(raw: Record<string, unknown>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (!TOKEN_NAME_RE.test(name) || typeof value !== "string") continue;
		const trimmed = value.trim();
		if (trimmed && trimmed.length <= 400 && !UNSAFE_TOKEN_VALUE_RE.test(trimmed)) out[name] = trimmed;
	}
	return out;
}

export function readHostThemeSnapshot(root?: HTMLElement | null): HostThemeSnapshot {
	const el = root ?? (typeof document !== "undefined" ? document.documentElement : null);
	if (!el) return { theme: "light", skin: "estuary", tokens: {} };
	const themeAttr = el.getAttribute("data-theme");
	const theme: "light" | "dark" = themeAttr === "light" || themeAttr === "dark" ? themeAttr : el.classList.contains("dark") ? "dark" : resolveEffectiveTheme(readUi("theme"));
	const skin = el.getAttribute("data-skin") || "estuary";
	const raw: Record<string, string> = {};
	try {
		const computed = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
		for (const name of ARTIFACT_THEME_TOKENS) {
			const value = computed?.getPropertyValue(name) || el.style.getPropertyValue(name);
			if (value) raw[name] = value;
		}
	} catch { /* non-browser env */ }
	return { theme, skin, tokens: sanitizeThemeTokens(raw) };
}

export function subscribeHostTheme(onChange: () => void, root?: HTMLElement | null): () => void {
	const el = root ?? (typeof document !== "undefined" ? document.documentElement : null);
	if (!el || typeof MutationObserver === "undefined") return () => {};
	let queued = false;
	const fire = () => { if (!queued) { queued = true; queueMicrotask(() => { queued = false; onChange(); }); } };
	const observer = new MutationObserver(fire);
	observer.observe(el, { attributes: true, attributeFilter: ["data-theme", "data-skin", "class", "style"] });
	const mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
	mq?.addEventListener?.("change", fire);
	return () => { observer.disconnect(); mq?.removeEventListener?.("change", fire); };
}

export interface SelectedDraftItem { id: string; group?: string; }
const copyDraftItems = (items: readonly SelectedDraftItem[]) => items.map((i) => (i.group ? { id: i.id, group: i.group } : { id: i.id }));
const copyAnnotationItems = (items: readonly DraftAnnotation[]) => items.map((item) => ({ id: item.id, quote: item.quote, ...(item.beforeText ? { beforeText: item.beforeText } : {}), ...(item.afterText ? { afterText: item.afterText } : {}) }));

interface FrameOptions { quote?: boolean; readOnly?: boolean; }
export interface ArtifactViewState { tabs?: readonly number[]; details?: readonly number[]; }
interface ChallengeOptions extends FrameOptions { scrollTop?: number; draftItems?: readonly SelectedDraftItem[]; annotationItems?: readonly DraftAnnotation[]; viewState?: ArtifactViewState; }
// Saved artifacts still use the piplus alias.
function buildHostFrameMsg<T extends "challenge" | "theme">(type: T, entry: FrameEntry, snapshot?: HostThemeSnapshot, opts?: ChallengeOptions) {
	return {
		leaf: type, piplus: type, key: entry.expectedKey, cap: entry.cap,
		...(snapshot ? { theme: snapshot.theme, skin: snapshot.skin, tokens: { ...snapshot.tokens } } : {}),
		...(opts?.quote !== undefined ? { quote: opts.quote } : {}),
		...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
		...(opts?.scrollTop !== undefined ? { scrollTop: opts.scrollTop } : {}),
		...(opts?.draftItems !== undefined ? { draftItems: copyDraftItems(opts.draftItems) } : {}),
		...(opts?.annotationItems !== undefined ? { annotationItems: copyAnnotationItems(opts.annotationItems) } : {}),
		...(opts?.viewState ? { viewState: { tabs: [...(opts.viewState.tabs ?? [])], details: [...(opts.viewState.details ?? [])] } } : {}),
	};
}
export const buildChallengeMessage = (entry: FrameEntry, snapshot?: HostThemeSnapshot, opts?: ChallengeOptions) =>
	buildHostFrameMsg("challenge", entry, snapshot, opts);
export const buildThemeMessage = (entry: FrameEntry, snapshot: HostThemeSnapshot, opts?: FrameOptions) =>
	buildHostFrameMsg("theme", entry, snapshot, opts);
export const buildDraftSyncMessage = (entry: FrameEntry, items: readonly SelectedDraftItem[]) =>
	({ leaf: "draftSync" as const, piplus: "draftSync" as const, key: entry.expectedKey, cap: entry.cap, items: copyDraftItems(items) });
export const buildAnnotationSyncMessage = (entry: FrameEntry, items: readonly DraftAnnotation[]) =>
	({ leaf: "annotationSync" as const, piplus: "annotationSync" as const, key: entry.expectedKey, cap: entry.cap, items: copyAnnotationItems(items) });
export const buildReadTextMessage = (entry: FrameEntry, id: string) =>
	({ leaf: "readText" as const, piplus: "readText" as const, key: entry.expectedKey, cap: entry.cap, id });

export type DraftInjectMode = "replace_block" | "append" | "toggle";
type DraftResultStatus = "replaced" | "appended" | "appended_after_user_edit" | "removed" | "kept_user_edit" | "rejected";
const MAX_DRAFT_TEXT_LENGTH = 20_000, DRAFT_ITEM_ID_RE = /^[\w:.-]{1,128}$/, ISSUE_REF_RE = /^I\d{1,12}$/;

export interface DraftResult { ok: boolean; status?: DraftResultStatus; error?: string; selected?: boolean; }
export interface DraftRequest {
	frameId: string; sourceId?: string; draftId: string; text: string; mode: DraftInjectMode;
	itemId?: string; group?: string; quote?: boolean; synced?: boolean; issueId?: string; createdAt: number;
}
export interface FrameAnnotationRequest { frameId: string; sourceId?: string; text: string; beforeText?: string; afterText?: string; createdAt: number; }

export const { normalizeArtifactSourceId } = artifactDraftTools;

export function buildDraftResultMessage(entry: FrameEntry, id: string, result: DraftResult) {
	return {
		leaf: "draftResult" as const, piplus: "draftResult" as const, key: entry.expectedKey, id, ok: result.ok,
		...(result.status ? { status: result.status } : {}), ...(result.error ? { error: result.error } : {}),
		...(typeof result.selected === "boolean" ? { selected: result.selected } : {}),
	};
}

/** Fail-closed check for active user gesture (never auto-prefill on load). */
export function hasDraftUserGesture(opts?: { userActivationActive?: boolean }): boolean {
	if (opts?.userActivationActive !== undefined) return opts.userActivationActive;
	if (typeof navigator === "undefined") return false;
	const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation;
	return Boolean(activation && typeof activation.isActive === "boolean" && activation.isActive);
}

/** WebKit can activate the outer page without focusing the tapped iframe.
 * Never borrow activation from the host, including the click that mounted the frame. */
export function trackFrameGestures() {
	let lastOuterInteractionAt = navigator.userActivation?.isActive ? Date.now() : -Infinity;
	const record = () => { lastOuterInteractionAt = Date.now(); };
	const events = ["pointerdown", "touchstart", "keydown"];
	for (const type of events) window.addEventListener(type, record, { capture: true, passive: true });
	return {
		accept(frame: HTMLIFrameElement | null, frameGestureAt?: number) {
			const active = navigator.userActivation?.isActive;
			// Retained artifact frames can finish an async request after their tab
			// is hidden. Hidden or inert frames are never an interactive source.
			if (!frame || !frame.isConnected || frame.hidden || frame.closest("[hidden],[inert]")) return false;
			if (active === false) return false;
			if (document.activeElement === frame) return true;
			if (!active) return false;
			const now = Date.now();
			if (now - lastOuterInteractionAt > 5500) return true;
			return typeof frameGestureAt === "number" && Number.isFinite(frameGestureAt) && frameGestureAt > 0
				&& frameGestureAt > lastOuterInteractionAt && now - frameGestureAt >= -250 && now - frameGestureAt <= 1500;
		},
		dispose() { for (const type of events) window.removeEventListener(type, record, true); },
	};
}

type FrameAction =
	| { kind: "ready" } | { kind: "scroll"; top: number } | { kind: "resize"; height: number }
	| { kind: "viewState"; state: ArtifactViewState }
	| { kind: "annotate"; id: string; text: string; beforeText?: string; afterText?: string; gestureAt?: number }
	| { kind: "draft"; id: string; text: string; mode: DraftInjectMode; itemId?: string; group?: string; quote?: boolean; synced?: boolean; gestureAt?: number }
	| { kind: "download"; url: string; name: string; gestureAt?: number }
	| { kind: "openLink"; url: string; gestureAt?: number } | { kind: "openRef"; target: string; gestureAt?: number } | { kind: "escape" } | { kind: "commandPalette" } | { kind: "textResult"; id: string; text: string };
type FrameVerifyResult = { ok: true; action: FrameAction } | { ok: false; reason: "tampered" | "source_mismatch" | "origin_mismatch" | "invalid_payload" | "key_mismatch" | "cap_mismatch" | "unknown_action" };

export function verifyFrameMessage(entry: FrameEntry, eventSource: unknown, data: unknown, eventOrigin: unknown): FrameVerifyResult {
	if (entry.tampered) return { ok: false, reason: "tampered" };
	if (eventSource !== entry.contentWindow) return { ok: false, reason: "source_mismatch" };
	if (eventOrigin !== "null") return { ok: false, reason: "origin_mismatch" };
	const msg = asRecord(data);
	if (!msg || (msg.leaf !== undefined && typeof msg.leaf !== "string") || (msg.piplus !== undefined && typeof msg.piplus !== "string")) return { ok: false, reason: "invalid_payload" };
	if (typeof msg.leaf === "string" && typeof msg.piplus === "string" && msg.leaf !== msg.piplus) return { ok: false, reason: "invalid_payload" };
	const actionName = typeof msg.leaf === "string" ? msg.leaf : typeof msg.piplus === "string" ? msg.piplus : null;
	if (actionName === null) return { ok: false, reason: "invalid_payload" };
	if (typeof msg.key !== "string" || msg.key !== entry.expectedKey) return { ok: false, reason: "key_mismatch" };
	if (typeof msg.cap !== "string" || msg.cap !== entry.cap) return { ok: false, reason: "cap_mismatch" };

	const gestureAt = typeof msg.gestureAt === "number" && Number.isFinite(msg.gestureAt) && msg.gestureAt > 0 ? msg.gestureAt : undefined;

	switch (actionName) {
		case "ready":
		case "document":
			entry.ready = true;
			return { ok: true, action: { kind: "ready" } };
		case "scroll":
			return typeof msg.top === "number" && msg.top >= 0 && msg.top <= 34_000_000 ? { ok: true, action: { kind: "scroll", top: msg.top } } : { ok: false, reason: "invalid_payload" };
		case "resize": {
			const height = typeof msg.height === "number" && Number.isFinite(msg.height) ? msg.height : -1;
			return height < 0 || height > 50_000 ? { ok: false, reason: "invalid_payload" } : { ok: true, action: { kind: "resize", height } };
		}
		case "viewState": {
			const state = asRecord(msg.state);
			if (!state) return { ok: false, reason: "invalid_payload" };
			const indices = (v: unknown, limit: number) => Array.isArray(v)
				? v.slice(0, limit).map(i => Number.isSafeInteger(i) && i >= 0 ? i as number : -1) : [];
			const tabs = indices(state.tabs, 64), details = indices(state.details, 256);
			return { ok: true, action: { kind: "viewState", state: { tabs, details } } };
		}
		case "draft": {
			const id = typeof msg.id === "string" && msg.id.trim() ? msg.id : "", text = typeof msg.text === "string" ? msg.text : "";
			const mode = msg.mode === undefined ? "replace_block" : msg.mode;
			if (!id || !text.trim() || text.length > MAX_DRAFT_TEXT_LENGTH || (mode !== "replace_block" && mode !== "append" && mode !== "toggle")) return { ok: false, reason: "invalid_payload" };
			const quote = msg.quote === true;
			if (mode !== "toggle") return { ok: true, action: { kind: "draft", id, text, mode, ...(quote ? { quote: true } : {}), ...(gestureAt !== undefined ? { gestureAt } : {}) } };
			const itemId = typeof msg.itemId === "string" ? msg.itemId : "";
			if (msg.group !== undefined && (typeof msg.group !== "string" || !DRAFT_ITEM_ID_RE.test(msg.group))) return { ok: false, reason: "invalid_payload" };
			const group = typeof msg.group === "string" ? msg.group : undefined, synced = msg.synced === true;
			return !DRAFT_ITEM_ID_RE.test(itemId) ? { ok: false, reason: "invalid_payload" } : { ok: true, action: { kind: "draft", id, text, mode, itemId, ...(group ? { group } : {}), ...(synced ? { synced: true } : {}), ...(gestureAt !== undefined ? { gestureAt } : {}) } };
		}
		case "annotate": {
			const id = typeof msg.id === "string" && msg.id.trim() ? msg.id : "", text = typeof msg.text === "string" ? msg.text : "";
			if (!id || !text.trim() || text.length > MAX_DRAFT_TEXT_LENGTH) return { ok: false, reason: "invalid_payload" };
			const beforeText = typeof msg.beforeText === "string" ? msg.beforeText.slice(0, 512) : undefined;
			const afterText = typeof msg.afterText === "string" ? msg.afterText.slice(0, 512) : undefined;
			return { ok: true, action: { kind: "annotate", id, text, ...(beforeText ? { beforeText } : {}), ...(afterText ? { afterText } : {}), ...(gestureAt !== undefined ? { gestureAt } : {}) } };
		}
		case "download":
		case "openLink": {
			const { url, name } = msg;
			if (typeof url !== "string" || !url) return { ok: false, reason: "invalid_payload" };
			const link = { url, ...(gestureAt !== undefined ? { gestureAt } : {}) };
			if (actionName === "openLink") return { ok: true, action: { kind: actionName, ...link } };
			return typeof name === "string" ? { ok: true, action: { kind: actionName, name, ...link } } : { ok: false, reason: "invalid_payload" };
		}
		case "openRef": { const target = typeof msg.target === "string" ? msg.target.trim() : ""; return !ISSUE_REF_RE.test(target) ? { ok: false, reason: "invalid_payload" } : { ok: true, action: { kind: "openRef", target, ...(gestureAt !== undefined ? { gestureAt } : {}) } }; }
		case "escape": return { ok: true, action: { kind: "escape" } };
		case "commandPalette": return { ok: true, action: { kind: "commandPalette" } };
		case "textResult": return typeof msg.id === "string" && msg.id.trim() && typeof msg.text === "string" && msg.text.length <= 2_000_002 ? { ok: true, action: { kind: "textResult", id: msg.id, text: msg.text } } : { ok: false, reason: "invalid_payload" };
		default: return { ok: false, reason: "unknown_action" };
	}
}
