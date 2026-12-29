import { readStorage, writeStorage } from "./drafts.ts";
import type { WorkspaceLayout } from "./workspace-layout.ts";

// The older preview modes remain in use for standalone chat and the mobile stack.
type PaneMode = "three_pane" | "four_pane" | "dominant" | "workspace";
type Breakpoint = "wide" | "medium" | "narrow" | "mobile";
type Surface = "overview" | "board_split";
export interface PaneState { mode: PaneMode; tabs: string[]; active: string | null; railPinned: boolean; workspace?: WorkspaceLayout; }

const STAGE_MIN_WIDTH = 420;
export const OPEN_RAIL_WIDTH = 272, RAIL_MIN_WIDTH = 220, RAIL_MAX_WIDTH = 380, FOLDED_RAIL_WIDTH = 56;
export const RAIL_COLLAPSE_THRESHOLD = 140;
export const COLLABORATION_DRAWER_WIDTH = 372, CHAT_DEFAULT_WIDTH = 360, CHAT_MIN_WIDTH = 320, CHAT_MAX_WIDTH = 680;
export const ARTIFACT_RATIO_MIN = 0.30, ARTIFACT_RATIO_MAX = 0.75, STAGE_SPLIT_MIN_WIDTH = 760;
const ISSUE_SPLIT_MIN_WIDTH = 256;
export const DOCK_OVERLAY_MAX_WIDTH = FOLDED_RAIL_WIDTH + STAGE_MIN_WIDTH + CHAT_MIN_WIDTH;
const CHAT_WIDTH_KEY = "leaf.pref.chatWidth", RAIL_WIDTH_KEY = "leaf.pref.railWidth", ARTIFACT_RATIO_KEY = "leaf.pref.artifactRatio";

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
const readStoredNumber = (key: string, min: number, max: number): number | null => {
	const raw = Number(readStorage(key));
	return Number.isFinite(raw) && raw >= min && raw <= max ? raw : null;
};
const clampStagePane = (desired: number, viewportWidth: number, otherWidth: number, min: number, max: number): number =>
	clamp(Math.round(desired), min, Math.min(max, Math.max(min, viewportWidth - otherWidth - STAGE_MIN_WIDTH)));

export const readStoredChatWidth = (): number => Math.round(readStoredNumber(CHAT_WIDTH_KEY, CHAT_MIN_WIDTH, CHAT_MAX_WIDTH) ?? CHAT_DEFAULT_WIDTH);
export const writeStoredChatWidth = (w: number): void => void writeStorage(CHAT_WIDTH_KEY, String(clamp(Math.round(w), CHAT_MIN_WIDTH, CHAT_MAX_WIDTH)));
export const clampChatWidth = (desired: number, vw: number, railW: number): number => clampStagePane(desired, vw, railW, CHAT_MIN_WIDTH, CHAT_MAX_WIDTH);
export const readStoredRailWidth = (): number => Math.round(readStoredNumber(RAIL_WIDTH_KEY, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH) ?? OPEN_RAIL_WIDTH);
export const writeStoredRailWidth = (w: number): void => void writeStorage(RAIL_WIDTH_KEY, String(clamp(Math.round(w), RAIL_MIN_WIDTH, RAIL_MAX_WIDTH)));
export const clampRailWidth = (desired: number, vw: number, chatW: number): number => clampStagePane(desired, vw, chatW, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH);
export const clampArtifactRatio = (desired: number, max = ARTIFACT_RATIO_MAX): number => Math.round(clamp(desired, ARTIFACT_RATIO_MIN, max) * 1000) / 1000;
export const maxArtifactSplitRatio = (stageWidth: number): number => clampArtifactRatio(Math.floor((1 - ISSUE_SPLIT_MIN_WIDTH / Math.max(1, stageWidth)) * 1000) / 1000);
export const readStoredArtifactRatio = (): number | null => {
	const raw = readStoredNumber(ARTIFACT_RATIO_KEY, ARTIFACT_RATIO_MIN, ARTIFACT_RATIO_MAX);
	return raw === null ? null : Math.round(raw * 1000) / 1000;
};
export const writeStoredArtifactRatio = (ratio: number | null): void => void writeStorage(ARTIFACT_RATIO_KEY, ratio === null ? "" : String(clampArtifactRatio(ratio)));

export const breakpointOf = (w: number): Breakpoint => w < 768 ? "mobile" : w < 1120 ? "narrow" : w < 1360 ? "medium" : "wide";

export const isArtifactPaneMode = (mode: unknown): mode is "four_pane" | "dominant" =>
	mode === "four_pane" || mode === "dominant";

export const initialPaneState = (width: number): PaneState => ({
	mode: "three_pane", tabs: [], active: null, railPinned: readStorage(`artifacts.rail.pinned.${breakpointOf(width)}`) === "1",
});
export const openArtifact = (state: PaneState, id: string): PaneState => ({
	...state, tabs: state.tabs.includes(id) ? state.tabs : [...state.tabs, id], active: id, mode: "four_pane",
});
export const activateArtifact = (state: PaneState, id: string): PaneState =>
	state.tabs.includes(id) ? { ...state, active: id } : state;

export function closeArtifact(state: PaneState, id: string): PaneState {
	const tabs = state.tabs.filter((t) => t !== id);
	if (tabs.length === state.tabs.length) return state;
	if (!tabs.length) return { ...state, tabs, active: null, mode: "three_pane" };
	return { ...state, tabs, active: state.active === id ? (tabs.at(-1) ?? null) : state.active, mode: state.mode === "dominant" ? "dominant" : "four_pane" };
}

export const toggleDominant = (state: PaneState): PaneState =>
	state.tabs.length === 0 ? state : { ...state, mode: state.mode === "dominant" ? "four_pane" : "dominant" };

type EscResult = { state: PaneState; boardFull?: never } | { state: null; boardFull: true } | null;
export function unwindEsc(state: PaneState, surface: Surface = "overview", opts?: { canSplitArtifact?: boolean }): EscResult {
	if (state.mode === "dominant" && opts?.canSplitArtifact !== false) return { state: { ...state, mode: "four_pane" } };
	if (state.mode !== "three_pane") return { state: { ...state, mode: "three_pane", tabs: [], active: null } };
	return surface === "board_split" ? { state: null, boardFull: true } : null;
}

export function pinRail(state: PaneState, width: number, pinned: boolean): PaneState {
	writeStorage(`artifacts.rail.pinned.${breakpointOf(width)}`, pinned ? "1" : "");
	return { ...state, railPinned: pinned };
}
