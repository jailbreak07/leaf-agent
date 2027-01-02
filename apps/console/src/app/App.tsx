import { ApiError, type WireActor, type WireArtifactTab } from "@/core/protocol/types.ts"; import type { DraftRequest } from "@/core/security/frame-bridge.ts"; import { readUi, writeUi } from "@/core/state/ui-prefs.ts";
import { markRumIssueSwitch, recordRumError } from "@/core/telemetry/rum.ts"; import { isRootActor, isRootActorId } from "@/core/state/actor-label.ts";
import { formatAppLocation, HOME_LOCATION, originLabelFor, parseAppLocation } from "@/core/state/app-route.ts"; import { isLocalHostAccess, isMacOsTauriDesktop, isNativeDesktopHost, readBootAuthMode } from "@/core/state/platform.ts";
import { extractDeliverableIssueId } from "@/core/state/issue-artifacts.ts";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readStorage, writeStorage } from "@/core/state/drafts.ts"; import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { errorMessage, handleCmdKKeyDown, hasModalBlockingCmdK, hasOpenNativeDialog, isEditableTarget, isImeComposing, listenWindow } from "@/core/state/utils.ts"; import { fetchSession, signInWithPassphrase, signOutSession } from "@/data/api.ts";
import { handleDesktopDownload } from "@/data/download.ts"; import type { DesktopNotifyTarget } from "@/data/desktop-notify.ts"; import { isIssueStillListed } from "@/data/issue-feeds.ts"; import { SESSION_EXPIRED_REASON, syncEngine } from "@/data/sync-engine.ts";
import { countIssuePendingReplies, type ReplyAnchor } from "@/core/state/issue-classify.ts"; import { syncStore, useAuthState, useIssueById, useSyncSlice } from "@/data/sync-store.ts";
import type { ConversationContext } from "@/features/conversations/ConversationsPage.tsx"; import { publishOnboardingRuntime, refreshActiveRuntimeConfig, subscribeSettingsUpdated, useActiveRuntimeConfigured, useRuntimeSnapshot } from "@/data/runtime-config.ts";
import { useAppearance } from "@/features/settings/skin-storage.ts"; import { subscribeQuickDispatchRequested, type QuickDispatchRequest } from "@/features/settings/quick-dispatch-listener.ts";
import { openRefTarget } from "@/features/workbench/open-ref.ts"; import { MobileNavBar } from "@/features/workbench/WorkbenchChrome.tsx"; import { AutopilotControl, AutopilotProvider } from "@/features/workbench/AutopilotControl.tsx";
import { WorkbenchShell, type CompactPane, type WorkbenchArtifactRequest, type WorkbenchPaneContext } from "@/features/workbench/WorkbenchShell.tsx"; import { showToast } from "@/ui/feedback/Toast.tsx";
import { useVisualViewportHeight } from "@/ui/feedback/use-visual-viewport.ts"; import { Button, LeafMark } from "@/ui/primitives/index.ts";
import { lazyWithReload, retryFailedViews } from "@/ui/lazy-with-reload.ts"; import { useViewportBelow, viewMemory } from "@/ui/view-memory.ts";
import { Component, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { artifactTargetOf, injectArtifactDraft, useArtifactTabList } from "./artifact-draft.ts"; import { ArtifactsLibraryPage, ArtifactsPane, BranchConversation, ChatPane, IssueDetailPane, preloadIssue, preloadRoutePanes } from "./load-core-panes.ts";
import { isOnboardingReady, probeOnboardingStatusRaw } from "@/features/settings/onboarding-probe.ts"; import { currentPath, useAppRouter } from "./use-app-router.ts";
const lazyNamed = <M, K extends keyof M>(load: () => Promise<M>, k: K) => lazyWithReload(() => load().then((m) => ({ default: m[k] as M[K] extends ComponentType<any> ? M[K] : never })));

/** Prime the auth state from the same-origin Gateway's non-secret boot hint.
 * This runs while the module is evaluated, before React paints the first frame,
 * so local no-auth workspaces never show the auth spinner while bootstrap loads.
 * Protected gateways deliberately leave the state unchecked until /api/session
 * or /api/bootstrap proves the request is authorized. */
export function primeInitialAuthState(): void {
	if (readBootAuthMode() === "local" && !syncStore.getAuthState().checked) {
		syncStore.setAuthState({ authenticated: true, checked: true });
	}
}
primeInitialAuthState();

const NativeDesktopOverlays = lazyWithReload(() => import("@/features/desktop/overlays.ts").then(({ NativeRuntimeRecoveryBanner, NativeQuitConfirmationDialog }) => ({
default: (props: ComponentProps<typeof NativeRuntimeRecoveryBanner>) => (<div data-native-banner-stack="" className="contents"><NativeRuntimeRecoveryBanner {...props} /><NativeQuitConfirmationDialog /></div>), })));
const ConversationsPage = lazyNamed(() => import("@/features/conversations/ConversationsPage.tsx"), "ConversationsPage");
const CreateIssueDialog = lazyNamed(() => import("@/features/monitor/CreateIssueDialog.tsx"), "CreateIssueDialog");
const KanbanBoard = lazyNamed(() => import("@/features/monitor/KanbanBoard.tsx"), "KanbanBoard");
const ResourcesPane = lazyNamed(() => import("@/features/monitor/ResourcesPane.tsx"), "ResourcesPane");
const SettingsPage = lazyNamed(() => import("@/features/settings/SettingsPage.tsx"), "SettingsPage");
const LocalOnboardingTour = lazyWithReload(() => import("@/features/chat/LocalOnboardingTour.tsx"));
const CommandPalette = lazyNamed(() => import("@/features/settings/CommandPalette.tsx"), "CommandPalette"); const loadSetup = () => import("@/features/settings/DesktopOnboardingModal.tsx");
type SetupModule = Awaited<ReturnType<typeof loadSetup>>; const Discovery = lazyWithReload(() => import("@/features/settings/Discovery.tsx")); const ManualSetup = lazyNamed(loadSetup, "DesktopOnboardingModal");
const QuickDispatchModal = lazyNamed(() => import("@/features/settings/QuickDispatchModal.tsx"), "QuickDispatchModal");
const TopBar = lazyNamed(() => import("@/features/workbench/TopBar.tsx"), "TopBar"); const DesktopAlertsMount = lazyNamed(() => import("@/data/desktop-notify.ts"), "DesktopAlertsMount");
const DesktopUpdateBanner = lazyNamed(() => import("@/features/settings/DesktopUpdateBanner.tsx"), "DesktopUpdateBanner"); export function App() { return <AppErrorBoundary><AppShell /></AppErrorBoundary>; }
export class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> { state: { error: Error | null } = { error: null }; static getDerivedStateFromError(error: Error) { return { error }; }
componentDidCatch(error: Error, info: ErrorInfo) { recordRumError("react.boundary", error); console.error("[LeafAgent] Uncaught render error:", error, info.componentStack); } render() { if (!this.state.error) return this.props.children;
return <div className="flex h-full items-center justify-center bg-bg p-6 text-ink"> <div className="w-full max-w-md space-y-4 rounded-md border border-card-edge bg-sheet p-6 shadow-soft"> <h1 className="text-title font-semibold">界面出现意外错误</h1>
<p className="text-meta text-muted">{this.state.error.message}</p> <div className="flex gap-2"> <Button variant="primary" onClick={() => { retryFailedViews(); this.setState({ error: null }); }}>重试</Button>
<Button onClick={() => window.location.reload()}>重新加载</Button> </div> </div> </div>; } }

function formatAuthReason(reason?: string): string | null {
	const trimmed = reason?.trim();
	if (!trimmed) return null;
	if (/^(?:sign in required|请先登录(?:后继续)?)$/i.test(trimmed)) return "当前工作区已开启访问认证，请先登录后继续";
	return trimmed === SESSION_EXPIRED_REASON ? "会话已过期，重新登录后可继续（草稿与已打开的报告已保留）" : trimmed;
}

function LoginGate({ reason, onSignedIn }: { reason?: string; onSignedIn: (authMode: boolean) => void }) {
	const [passphrase, setPassphrase] = useState(""), [showPass, setShowPass] = useState(false);
	const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
	const notice = formatAuthReason(reason);
	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		const trimmed = passphrase.trim();
		if (!trimmed) return;
		setPending(true); setError(null);
		try {
			const res = await signInWithPassphrase(trimmed);
			setPassphrase(""); setShowPass(false);
			onSignedIn(Boolean(res?.session?.mode && res.session.mode !== "local"));
		} catch (err) { setError(errorMessage(err, "口令验证失败")); }
		finally { setPending(false); }
	};
	return (
		<main className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-bg px-4 py-8">
			<form onSubmit={handleSubmit} className="flex w-full max-w-[360px] flex-col gap-5 rounded-xl border border-card-edge bg-sheet p-7 shadow-float">
				<div className="flex flex-col items-center gap-3 text-center">
					<span className="inline-flex size-11 items-center justify-center rounded-[12px] bg-sig text-sig-ink shadow-soft"><LeafMark className="h-5" /></span>
					<div><h1 className="text-title leading-snug font-semibold text-ink">登录 Leaf Agent</h1><p className="mt-1 text-meta text-muted">输入访问口令以连接工作区</p></div>
				</div>
				{notice && !error && <p role="status" data-auth-reason="" className="rounded-lg border border-warn-edge bg-warn-surface px-3 py-2 text-center text-caption text-warn-ink">{notice}</p>}
				<div className="flex flex-col gap-3">
					<div className="relative flex items-center">
						<input type="text" name="username" autoComplete="username" value="leaf" readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />
						<input type={showPass ? "text" : "password"} name="password" autoComplete="current-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)}
							placeholder="访问口令" aria-label="访问口令" aria-invalid={error ? true : undefined} autoFocus
							className="h-10 w-full min-w-0 rounded-sm border border-input-edge bg-input-surface pl-3 pr-14 text-body text-ink shadow-xs placeholder:text-placeholder transition-colors outline-none focus-visible:border-focus focus-visible:ring-3 focus-visible:ring-accent/15 aria-invalid:border-danger aria-invalid:ring-3 aria-invalid:ring-danger/20" />
						<button type="button" data-toggle-passphrase="" onClick={() => setShowPass((v) => !v)} aria-label={showPass ? "隐藏口令" : "显示口令"} aria-pressed={showPass}
							className="absolute right-2 rounded px-1.5 py-1 text-caption text-muted transition-colors hover:text-ink">{showPass ? "隐藏" : "显示"}</button>
					</div>
					{error && <p role="alert" className="flex items-center gap-2 text-meta text-danger"><span className="size-1.5 shrink-0 rounded-pill bg-danger" aria-hidden="true" /><span>{error}</span></p>}
				</div>
				<Button type="submit" variant="primary" size="lg" loading={pending} className="w-full">登录</Button>
			</form>
		</main>
	);
}
const FALLBACK = <div className="flex h-full items-center justify-center gap-2 p-6 text-meta text-muted"><span className="size-1.5 rounded-pill bg-accent animate-breathe" />正在加载视图…</div>;
const TOPBAR_FALLBACK = <div aria-hidden="true" data-topbar-placeholder="" className="sticky top-0 z-20 h-12 w-full max-w-full min-w-0 shrink-0 border-b border-rule bg-bg max-md:h-[52px]" />;
const readSessionStorage = (key: string): string | null => {
	try { return typeof window !== "undefined" ? window.sessionStorage.getItem(key) : null; }
	catch { return null; }
};
const Lazy = ({ children, fallback = FALLBACK }: { children: ReactNode; fallback?: ReactNode }) => <Suspense fallback={fallback}>{children}</Suspense>;
const workbenchArtifactTarget = (ctx: WorkbenchPaneContext) => ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null;
const workbenchDraftKey = (ctx: WorkbenchPaneContext) =>
	ctx.selectedIssueId ? draftKeyForIssue(ctx.selectedIssueId) : draftKeyForThread();
const withMainArtifactIssueContext = (req: DraftRequest, issueId?: string): DraftRequest => {
	const id = issueId?.trim().toUpperCase();
	return id && /^I\d+$/.test(id) && req.text.trim() && !req.text.trimStart().startsWith(`[[${id}]]`) ? { ...req, text: `[[${id}]] ${req.text}` } : req;
};
const navOrigin = (from: string) => ({ origin: from, originLabel: originLabelFor(from) }); const prefersMobileIssueChat = (issueId: string | null | undefined, mobile: boolean, pending = false) =>
Boolean(mobile && issueId && (pending || countIssuePendingReplies(syncStore.getIssueById(issueId), syncStore.getOwnerRailItemById(issueId)) > 0)); function AppShell() { const authState = useAuthState();
const connectionStatus = useSyncSlice((s) => s.getConnectionStatus(), Object.is); const updatedBuild = useSyncSlice(s => s.build !== s.initialBuild ? s.build : undefined); const [dismissedBuild, setDismissedBuild] = useState<string>();
const [canSignOut, setCanSignOut] = useState(false); const { location, origin, navigate, back } = useAppRouter(); const pendingMobileIssue = useRef<string | null>(null);
const isMobileViewport = useViewportBelow(768), canSplitChatArtifacts = !useViewportBelow(1024);
const [compactPane, setCompactPane] = useState<CompactPane>(() => (isMobileViewport && ((location.tab === "chat" && !location.actorId && !location.chatIssueId) || (location.tab === "overview" && prefersMobileIssueChat(location.issueId, true))) ? "chat" : "main"));
useVisualViewportHeight(isMobileViewport);
const [createOpen, setCreateOpen] = useState<boolean | null>(null);
const openCreateIssue = useCallback(() => setCreateOpen(true), []);
const [artifactsMobilePreview, setArtifactsMobilePreview] = useState(false);
const [workbenchArtifactRequest, setWorkbenchArtifactRequest] = useState<WorkbenchArtifactRequest | null>(null);
const [artifactOpenSeq, setArtifactOpenSeq] = useState(0); const settingsRequest = useRef<ReturnType<typeof refreshActiveRuntimeConfig> | undefined>(undefined); const [setup, setSetup] = useState<{
Modal: SetupModule["DesktopOnboardingModal"] | typeof ManualSetup; initialStatus?: Awaited<ReturnType<SetupModule["readOnboardingStatus"]>> | ReturnType<SetupModule["readOnboardingStatus"]>;
initialSettings?: ReturnType<typeof refreshActiveRuntimeConfig>; sendAfterSetup?: () => void; } | null>(null); const runtimeConfigured = useActiveRuntimeConfigured(); const runtimeSnapshot = useRuntimeSnapshot();
const [paletteOpen, setPaletteOpen] = useState(false), [paletteDraft, setPaletteDraft] = useState(""), [closeOverlaysSeq, setCloseOverlaysSeq] = useState(0); const paletteTriggerRef = useRef<HTMLElement | null>(null), paletteOpenRef = useRef(false), paletteMountedRef = useRef(false);
const closePalette = useCallback(() => { paletteOpenRef.current = paletteMountedRef.current = false; setPaletteOpen(false); }, []);
const openPalette = useCallback(() => {
	if (paletteOpenRef.current) {
		if (paletteMountedRef.current) document.querySelector<HTMLElement>('[data-command-palette] input[role="combobox"]')?.focus();
		return;
	}
	if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
		paletteTriggerRef.current = document.activeElement;
	}
	paletteOpenRef.current = true; paletteMountedRef.current = false; setPaletteOpen(true);
}, []);
const markPaletteMounted = useCallback(() => { paletteMountedRef.current = true; }, []);
useEffect(() => listenWindow("keydown", (e: KeyboardEvent) => {
	if (!paletteOpenRef.current || paletteMountedRef.current || e.defaultPrevented || isImeComposing(e)) return;
	if (!syncStore.getAuthState().authenticated) { closePalette(); return; }
	if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePalette(); return; }
	if (e.key === "Enter" || (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Tab"))) { e.preventDefault(); e.stopPropagation(); return; }
	if (e.ctrlKey || e.metaKey || e.altKey) return;
	if (e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); setPaletteDraft((prev) => Array.from(prev).slice(0, -1).join("")); }
	else if (e.key.length === 1) { e.preventDefault(); e.stopPropagation(); setPaletteDraft((prev) => prev + e.key); }
}, true), [closePalette]);
const [showTour, setShowTour] = useState(false);
const [setupPending, setSetupPending] = useState(false), [setupDoneLocally, setSetupDoneLocally] = useState(false); const [quickDispatchReq, setQuickDispatchReq] = useState<(QuickDispatchRequest & { seq: number }) | null>(null);
const quickDispatchSeqRef = useRef(0); useEffect(() => subscribeQuickDispatchRequested((req) => { if (!hasModalBlockingCmdK(true)) setQuickDispatchReq({ ...req, seq: ++quickDispatchSeqRef.current }); }), []);
const { theme } = useAppearance(), setTheme = (v: typeof theme) => writeUi("theme", v);
const isNativeDesktop = isNativeDesktopHost(), macOverlay = !isMobileViewport && isMacOsTauriDesktop();
const canUseOnboarding = (authState.authenticated || isLocalHostAccess()) && !runtimeSnapshot?.managedRuntime;
// Wait for the runtime snapshot before initiating local scans or exposing host actions.
const canShowHostTools = canUseOnboarding && runtimeSnapshot?.loaded === true;
const canShowLocalDiscovery = canShowHostTools && isLocalHostAccess();
useEffect(() => { if (!("__TAURI__" in window || "__TAURI_INTERNALS__" in window)) return;
return listenWindow("click", (e) => { void handleDesktopDownload(e).catch((err) => showToast({ message: errorMessage(err, "下载失败，请检查网络和保存位置"), tone: "danger" })); }); }, []);
const [branchActorMeta, setBranchActorMeta] = useState<{ actor: WireActor | null; primaryIssueId: string | null }>({ actor: null, primaryIssueId: null }); const [chatTabIssueId, setChatTabIssueId] = useState<string | undefined>();
const invalidBranch = useSyncSlice(s => {
	if (!location.actorId || !s.epoch) return false;
	const actor = s.actors.get(location.actorId);
	// An open branch may leave the live actor list while a send is in flight.
	// Let ConversationsPage load its history and keep the draft handoff mounted.
	if (actor) return isRootActor(actor);
	return location.tab !== "conversations" && branchActorMeta.actor?.id !== location.actorId;
}, Object.is);
useEffect(() => { if (!invalidBranch) return; navigate(location.chatIssueId ? { ...HOME_LOCATION, issueId: location.chatIssueId } : { ...HOME_LOCATION, tab: "chat" }, { replace: true }); }, [invalidBranch, location.chatIssueId, navigate]);
const isConversationList = location.tab === "conversations" && !location.actorId;
const isBranchChatRoute = (location.tab === "conversations" || location.tab === "chat") && Boolean(location.actorId) && !invalidBranch; const isMainChatRoute = location.tab === "chat" && !isBranchChatRoute;
const handleBranchActorChange = useCallback((actor: WireActor | null, primaryIssueId: string | null) => { setBranchActorMeta((prev) => (prev.actor === actor && prev.primaryIssueId === primaryIssueId ? prev : { actor, primaryIssueId })); }, []);
const storeBranchActor = useSyncSlice((s) => (isBranchChatRoute && location.actorId ? s.actors.get(location.actorId) : undefined), Object.is);
const activeBranchActor = storeBranchActor ?? (branchActorMeta.actor?.id === location.actorId ? branchActorMeta.actor : undefined);
const activeBranchActorIssueId = (activeBranchActor?.issueId ?? activeBranchActor?.issue_id ?? "").trim().toUpperCase() || (branchActorMeta.actor?.id === location.actorId ? branchActorMeta.primaryIssueId : null) || undefined;
const branchSession = isBranchChatRoute && location.actorId && authState.authenticated ? `branch:${location.actorId}${location.chatIssueId ? `?issue=${location.chatIssueId}` : ""}` : null;
const chatLinkedIssueId = isBranchChatRoute ? (location.chatIssueId ?? activeBranchActorIssueId ?? chatTabIssueId) : undefined; const chatIssue = useIssueById(chatLinkedIssueId);
const chatArt = useArtifactTabList(chatIssue?.artifactTabs, branchSession, canSplitChatArtifacts); const chatArtifactsOpen = isBranchChatRoute && chatArt.tabs.length > 0 && chatArt.activeId !== null;
const chatArtDominant = canSplitChatArtifacts && chatArt.dominant; const chatPageShellRef = useRef<HTMLDivElement>(null), prevChatArtRef = useRef({ open: false, actorId: location.actorId, branch: isBranchChatRoute });
const chatActiveArtifactTab = chatArtifactsOpen ? (chatArt.tabs.find((t) => t.id === chatArt.activeId) ?? chatArt.tabs[0]) : null; const chatActiveArtifactTarget = artifactTargetOf(chatActiveArtifactTab);
const openChatArtifacts = useCallback((tabs: readonly WireArtifactTab[]) => { setChatTabIssueId(extractDeliverableIssueId(tabs[0]?.path)); chatArt.openTabs(tabs); }, [chatArt.openTabs]);
const tabIssueId = extractDeliverableIssueId(chatActiveArtifactTab?.path); if (chatTabIssueId !== tabIssueId) setChatTabIssueId(tabIssueId); useLayoutEffect(() => { const prev = prevChatArtRef.current;
prevChatArtRef.current = { open: chatArtifactsOpen, actorId: location.actorId, branch: isBranchChatRoute }; if (!isBranchChatRoute || prev.actorId !== location.actorId) { chatArt.clearOpener(); return; }
if (prev.open && !chatArtifactsOpen && prev.branch) chatArt.restoreFocus([chatPageShellRef.current]); }, [chatArt.clearOpener, chatArt.restoreFocus, chatArtifactsOpen, isBranchChatRoute, location.actorId]);
const isBranchActorEnded = Boolean(activeBranchActor && (activeBranchActor.status === "exited" || activeBranchActor.status === "killed" || activeBranchActor.status === "closed"));
const [discover, setDiscover] = useState(false);
const onboardingDone = useSyncSlice((s) => (s.epoch ? s.onboardingDone : "pending"), Object.is), onboardingDbEpoch = useSyncSlice((s) => s.dbEpoch, Object.is);
const sessionCheckedRef = useRef(false);
useEffect(() => {
	// Dispatch first on every origin. Bootstrap remains a fallback if the probe
	// fails, and a later 401 or sign-in must always supersede this probe.
	const controller = new AbortController(), initial = syncStore.getAuthState();
	const current = () => !controller.signal.aborted && syncStore.getAuthState() === initial;
	void fetchSession(undefined, controller.signal).then((s) => {
		if (!current() || typeof s?.signedIn !== "boolean") return;
		if (!s.signedIn) return syncEngine.onAuthChange(false, s.needSignIn ? "请先登录后继续" : undefined);
		sessionCheckedRef.current = location.tab === "settings" && Boolean(s.mode);
		setCanSignOut(Boolean(s.mode && s.mode !== "local"));
		syncStore.setAuthState({ authenticated: true, checked: true });
	}, (err: unknown) => {
		if (current() && err instanceof ApiError && err.status === 401) syncEngine.onAuthChange(false, "请先登录后继续");
	});
	syncEngine.start();
	return () => { controller.abort(); syncEngine.stop(); };
}, []);
useEffect(() => { if (authState.checked) syncEngine.onAuthChange(authState.authenticated); }, [authState.checked, authState.authenticated]); useEffect(() => { preloadRoutePanes(location); }, [location.tab, location.issueId, location.actorId]);
useEffect(() => {
	if (!authState.authenticated) { sessionCheckedRef.current = false; setCanSignOut(false); closePalette(); setPaletteDraft(""); return; }
	settingsRequest.current = refreshActiveRuntimeConfig();
	return subscribeSettingsUpdated(() => { settingsRequest.current = refreshActiveRuntimeConfig(); });
}, [authState.authenticated, closePalette]);
useEffect(() => {
	if (!authState.authenticated || location.tab !== "settings" || sessionCheckedRef.current) return;
	let active = true; sessionCheckedRef.current = true;
	void fetchSession().then((s) => {
		if (!active || !s || typeof s !== "object" || typeof s.signedIn !== "boolean") return;
		if (!s.signedIn && s.needSignIn) {
			setCanSignOut(false);
			syncEngine.onAuthChange(false, SESSION_EXPIRED_REASON, { clearUserData: false });
			return;
		}
		setCanSignOut(Boolean(s.signedIn && s.mode && s.mode !== "local"));
	}).catch(() => { if (active) sessionCheckedRef.current = false; });
	return () => { active = false; };
}, [authState.authenticated, location.tab]);
useEffect(() => { if (runtimeConfigured === true) setSetupPending(false); }, [runtimeConfigured]);
useEffect(() => { if (!authState.checked || !authState.authenticated || onboardingDone === "pending") return; if (readStorage("leaf.onboarding.dismissed.user") === "1") return;
if (readSessionStorage("leaf.onboarding.dismissed.session") === "1") return;
if (location.issueId || (location.tab === "artifacts" && Boolean(location.artifactPath))) return;
const onboardingScope = `${typeof window !== "undefined" ? window.location.origin : ""}|${onboardingDbEpoch ?? ""}`;
const dismissed = readStorage("leaf.onboarding.dismissed") === "1", dismissedScope = readStorage("leaf.onboarding.dismissed.scope");
if (dismissed && dismissedScope === onboardingScope) return;
if (onboardingDone === true && !isNativeDesktop) { writeStorage("leaf.onboarding.dismissed", "1"); writeStorage("leaf.onboarding.dismissed.scope", onboardingScope); return; }
if (!canShowHostTools) return;
let active = true;
void (async () => {
const raw = await probeOnboardingStatusRaw();
if (!active) return;
if (isOnboardingReady(raw)) {
setSetupPending(false); writeStorage("leaf.onboarding.dismissed", "1"); writeStorage("leaf.onboarding.dismissed.scope", onboardingScope); return; } const { DesktopOnboardingModal, parseOnboardingStatusWire, readOnboardingStatus } = await loadSetup(), st = parseOnboardingStatusWire(raw) ?? (await readOnboardingStatus()); if (!active || !st) return;
if (!st.configured && !st.onboardingCompleted && st.configuredRuntimeCount === 0) { if (readStorage("leaf.onboarding.dismissed") === "1") { writeStorage("leaf.onboarding.dismissed", ""); writeStorage("leaf.onboarding.dismissed.scope", ""); } setSetupPending(true);
const initialSettings = settingsRequest.current; setSetup((current) => current ?? { Modal: DesktopOnboardingModal, initialStatus: st, initialSettings }); } else { setSetupPending(false); writeStorage("leaf.onboarding.dismissed", "1"); writeStorage("leaf.onboarding.dismissed.scope", onboardingScope); }
})().catch(() => undefined); return () => { active = false; }; },
[canShowHostTools, isNativeDesktop, authState.checked, authState.authenticated, onboardingDone, onboardingDbEpoch, location.issueId, location.tab, location.artifactPath]);
useEffect(() => {
if (typeof document !== "undefined" && isMacOsTauriDesktop())
  document.documentElement.dataset.leafPlatform = "macos-desktop";
}, []);
useEffect(() => {
if (location.tab === "overview") { viewMemory.overviewIssueId = location.issueId;
if (location.issueId && workbenchArtifactRequest?.issueId === location.issueId) { pendingMobileIssue.current = null; return; }
setCompactPane(location.issueId ? (prefersMobileIssueChat(location.issueId, window.innerWidth < 768, pendingMobileIssue.current === location.issueId) ? "chat" : "main") : "inbox"); pendingMobileIssue.current = null; } else if (isMainChatRoute) {
viewMemory.overviewIssueId = null; setCompactPane("chat"); } }, [isMainChatRoute, location.tab, location.issueId]);
useEffect(() => { if (!canSplitChatArtifacts && chatArt.dominant) chatArt.setDominant(false); }, [canSplitChatArtifacts, chatArt.dominant, chatArt.setDominant]);
/** Returning to 总览 from another tab restores its last selected issue (re-clicking 总览 on 总览 resets). */ const goOverview = useCallback(() => { setCompactPane(isMobileViewport ? "inbox" : "main");
if (location.tab === "overview") return navigate(HOME_LOCATION); const remembered = isIssueStillListed(viewMemory.overviewIssueId) ? viewMemory.overviewIssueId : null; if (!remembered) viewMemory.overviewIssueId = null;
navigate({ ...HOME_LOCATION, issueId: remembered }); }, [isMobileViewport, location.tab, navigate]); useEffect(() => { if (!authState.checked || !authState.authenticated) return; return listenWindow("keydown", (e: KeyboardEvent) => {
if (handleCmdKKeyDown(e, paletteOpenRef.current || paletteOpen, () => (paletteOpenRef.current ? closePalette() : openPalette()), readUi("cmdKShortcut"))) return;
if (e.key === "Escape" && chatArtifactsOpen && !e.defaultPrevented && !isImeComposing(e) && !paletteOpen && !hasOpenNativeDialog() && !isEditableTarget(e.target)) { e.preventDefault();
if (chatArtDominant) chatArt.setDominant(false); else chatArt.closeAll(); } }); }, [authState.checked, authState.authenticated, chatArtDominant, chatArt.setDominant, chatArt.closeAll, chatArtifactsOpen, closePalette, openPalette, paletteOpen]);
const [searchHit, setSearchHit] = useState<{ issueId?: string; id: string; seq: number; nonce: number; close: () => void; replyAnchor?: ReplyAnchor }>(); const clearSearchHit = useCallback(() => setSearchHit(undefined), []);
const mainSearch = searchHit && !searchHit.issueId ? searchHit : undefined, issueSearch = searchHit?.issueId ? searchHit : undefined;
const openIssue = useCallback((issueId: string, list?: readonly string[], pending = false, anchor?: ReplyAnchor) => {
markRumIssueSwitch(issueId); const next = { ...HOME_LOCATION, issueId }, from = currentPath(), focusChat = prefersMobileIssueChat(issueId, isMobileViewport, pending || Boolean(anchor));
setSearchHit(anchor ? { issueId, ...anchor, nonce: ++quickDispatchSeqRef.current, close: clearSearchHit, replyAnchor: anchor } : undefined); setCompactPane(focusChat ? "chat" : "main"); if (formatAppLocation(next) === from) return;
pendingMobileIssue.current = focusChat ? issueId : null; navigate(next, { origin: list ? { ...navOrigin(from), list } : navOrigin(from) }); }, [clearSearchHit, navigate, isMobileViewport]);
const handleDesktopNotifyNavigate = useCallback((target: DesktopNotifyTarget) => {
	if (target.kind === "issue") openIssue(target.issueId);
	else { setCompactPane(isMobileViewport ? "chat" : "main"); navigate(isMobileViewport ? { ...HOME_LOCATION, tab: "chat" } : HOME_LOCATION); }
}, [isMobileViewport, navigate, openIssue]);
const handleSignOut = useCallback(async () => {
	try { await signOutSession(); } catch { /* clear local session even if server already invalidated */ }
	window.dispatchEvent(new Event("leaf:logout"));
	setCanSignOut(false); setPaletteDraft("");
	resetWorkspaceDrafts(true); resetReadingMemory(true);
	syncEngine.onAuthChange(false, "已退出登录，请重新输入口令");
}, []);
const stepIssue = useCallback((issueId: string) => { markRumIssueSwitch(issueId); const next = { ...HOME_LOCATION, issueId }, from = currentPath(); setCompactPane(prefersMobileIssueChat(issueId, isMobileViewport) ? "chat" : "main");
if (formatAppLocation(next) === from) return; const keepOrigin = Boolean(origin.list?.includes(issueId)); navigate(next, { replace: keepOrigin, origin: keepOrigin ? origin : navOrigin(from) }); }, [isMobileViewport, navigate, origin]);
useEffect(() => { if (!searchHit) return; const ok = searchHit.issueId ? location.tab === "overview" && location.issueId === searchHit.issueId : (isMainChatRoute || location.tab === "overview") && !location.issueId; if (!ok) setSearchHit(undefined);
}, [searchHit, isMainChatRoute, location.tab, location.issueId]); const selectMainChat = useCallback(() => { setSearchHit(undefined); setCompactPane(isMobileViewport ? "chat" : "main");
navigate(isMobileViewport ? { ...HOME_LOCATION, tab: "chat" } : HOME_LOCATION); }, [isMobileViewport, navigate]); const selectActor = useCallback((actorId: string | null, anchor?: { id: string; seq: number }) => {
if (!actorId || isRootActorId(actorId) || isRootActor(syncStore.actors.get(actorId))) { selectMainChat(); if (anchor) setSearchHit({ ...anchor, nonce: ++quickDispatchSeqRef.current, close: clearSearchHit }); } else { setSearchHit(undefined); const from = currentPath();
navigate({ ...HOME_LOCATION, tab: "conversations", actorId }, { origin: isBranchChatRoute && location.actorId && origin.origin ? origin : navOrigin(from) }); }
}, [clearSearchHit, isBranchChatRoute, location.actorId, navigate, origin, selectMainChat]); const openConversations = useCallback(() => navigate({ ...HOME_LOCATION, tab: "conversations" }, { origin: navOrigin(currentPath()) }), [navigate]);
const closeIssue = useCallback(() => back(origin.origin ? parseAppLocation(origin.origin).location : HOME_LOCATION), [back, origin.origin]); const openKanban = useCallback(() => navigate({ ...HOME_LOCATION, tab: "board" }), [navigate]);
const closeBranchChat = useCallback(() => back(location.tab === "conversations" && location.actorId ? { ...HOME_LOCATION, tab: "conversations" } : { ...HOME_LOCATION, tab: "chat" }), [back, location.actorId, location.tab]);
const openTab = useCallback((tab: "settings" | "resources") => { const next = { ...HOME_LOCATION, tab }, from = currentPath(); if (formatAppLocation(next) !== from) navigate(next, { origin: navOrigin(from) }); }, [navigate]);
const openSettings = useCallback(() => openTab("settings"), [openTab]); const startSetup = useCallback((sendAfterSetup?: () => void) => setSetup({
Modal: ManualSetup, initialStatus: loadSetup().then((m) => m.readOnboardingStatus()), initialSettings: refreshActiveRuntimeConfig(), sendAfterSetup, }), []); const openSetup = useCallback(() => startSetup(), [startSetup]);
const openDiscovery = useCallback(() => setDiscover(true), []);
const needsSetup = canShowHostTools && !setupDoneLocally && runtimeConfigured !== true &&
  (setupPending || onboardingDone === false || (runtimeConfigured === false && onboardingDone !== true));
const chatSetup = needsSetup ? startSetup : undefined;
const [artifactChat, setArtifactChat] = useState<{ issueId: string; seq: number }>();
const openArtifactIssue = useCallback((issueId: string) => {
	setArtifactChat({ issueId, seq: ++quickDispatchSeqRef.current });
	openIssue(issueId, undefined, true);
}, [openIssue]);
const openArtifactInWorkbench = useCallback((issueId: string, path: string) => {
	setCloseOverlaysSeq((n) => n + 1);
	setWorkbenchArtifactRequest({ issueId, path });
	openIssue(issueId, undefined, false);
}, [openIssue]);
const renderIssueDetail = useCallback((ctx: WorkbenchPaneContext) => ctx.selectedIssueId ? <Lazy><IssueDetailPane
issueId={ctx.selectedIssueId} backLabel={origin.originLabel} onClose={closeIssue} onOpenKanban={openKanban} onSelectIssue={openIssue} onStepIssue={stepIssue}
issueOrder={origin.list ?? ctx.inboxOrder} onOpenCollaboration={ctx.openCollaboration} replyAnchor={issueSearch?.issueId === ctx.selectedIssueId && issueSearch.replyAnchor ? { ...issueSearch.replyAnchor, nonce: issueSearch.nonce } : undefined} onOpenArtifacts={ctx.openArtifacts} collaborationSlot={ctx.isMobile ? ctx.collaborationTrigger : undefined}
mobileMode={ctx.isMobile} mobileSegment={ctx.mobileSegment} onMobileSegmentChange={ctx.setMobileSegment} onMobileBack={origin.origin ? closeIssue : ctx.mobileBackToInbox} activeArtifactTarget={workbenchArtifactTarget(ctx)}
headerTrailing={ctx.isMobile && !ctx.artifactsOpen ? ctx.chatReopenTrigger : undefined} /></Lazy> : null, [closeIssue, issueSearch, openIssue, openKanban, origin.list, origin.origin, origin.originLabel, stepIssue]);
const renderArtifacts = useCallback((ctx: WorkbenchPaneContext) => {
if (ctx.paneState.mode === "three_pane") return null;
const dom = ctx.paneState.mode === "dominant", dk = workbenchDraftKey(ctx);
return <Lazy><ArtifactsPane
issue={ctx.selectedIssue} issueId={ctx.selectedIssueId ?? undefined} tabs={ctx.artifactTabs} overviewTabs={ctx.artifactOverviewTabs} historyTabs={ctx.artifactHistoryTabs} onOpenTab={ctx.openArtifactTab} activeTabId={ctx.activeArtifactTab?.id ?? null}
isDominant={dom} visible={ctx.artifactsOpen} onSelectTab={ctx.activateArtifactTab} onCloseTab={ctx.closeArtifactTab} onToggleDominant={ctx.canToggleDominant ? ctx.toggleDominantMode : undefined}
isNarrowMobile={ctx.isMobile}
onReturnToIssue={dom || ctx.isMobile ? ctx.returnToIssue : undefined} onClose={ctx.closeAllArtifacts} onRefClick={ctx.openRef}
collaborationSlot={ctx.selectedIssueId && dom ? ctx.collaborationTrigger : undefined}
headerTrailing={ctx.chatReopenTrigger}
draftKey={dk} onOpenIssue={openArtifactIssue} onHtmlDraft={(req) => injectArtifactDraft(ctx.selectedIssueId ? req : withMainArtifactIssueContext(req, req.issueId ?? extractDeliverableIssueId(ctx.activeArtifactTab?.path)), dk)} /></Lazy>;
}, [openArtifactIssue]);
const openStageRef = useCallback((ref: string) => openRefTarget(ref, {
	selectIssue: (id) => openIssue(id),
	openArtifacts: ([tab]) => {
		const path = artifactTargetOf(tab);
		if (!path) return;
		const issueId = extractDeliverableIssueId(path);
		if (issueId) openArtifactInWorkbench(issueId, path);
		else navigate({ ...HOME_LOCATION, tab: "artifacts", artifactRef: path });
	},
}), [openIssue, openArtifactInWorkbench, navigate]);
const renderChat = useCallback((ctx: WorkbenchPaneContext) => (
	<Lazy><ChatPane
		mainSearch={ctx.selectedIssueId ? undefined : mainSearch} issueSearch={ctx.selectedIssueId && issueSearch?.issueId === ctx.selectedIssueId ? issueSearch : undefined}
		onMainHistoryChange={ctx.selectedIssueId ? undefined : ctx.onMainHistoryChange} mainHistoryResetSeq={ctx.mainHistoryResetSeq}
		pendingVisit={ctx.pendingVisit} selectedIssue={ctx.selectedIssue ?? null} issueId={ctx.selectedIssueId} title="主对话" minimalHeader dockedTabs centered={ctx.chatExpanded}
		mobileMode={ctx.isMobile} onMobileSegmentChange={ctx.setMobileSegment}
		onRevealIssue={() => {
			if (ctx.stageChat && ctx.selectedIssueId) openStageRef(ctx.selectedIssueId);
			else if (ctx.isMobile) ctx.setMobileSegment("detail");
			else if (ctx.paneState.workspace) ctx.activateArtifactTab("issue");
		}}
		onMobileBack={ctx.selectedIssueId ? (origin.origin ? closeIssue : ctx.mobileBackToInbox) : undefined} onCollapseDock={ctx.onCollapseDock} onExpand={ctx.onToggleChatExpand} expanded={ctx.chatExpanded}
		headerTrailing={ctx.isMobile || Boolean(ctx.selectedIssueId) || ctx.stageChat ? ctx.collaborationTrigger : null}
		stageChat={ctx.stageChat && { ...ctx.stageChat, mainHeaderTrailing: <AutopilotControl>{ctx.collaborationTrigger}</AutopilotControl> }} onBack={() => setCompactPane("main")}
		onOpenSettings={openSettings} onOpenDiscovery={canShowLocalDiscovery ? openDiscovery : undefined} onOpenSetup={chatSetup}
		onRefClick={ctx.stageChat ? openStageRef : ctx.openRef}
		activeArtifactTarget={location.tab === "artifacts" ? location.artifactRef ?? location.artifactPath : workbenchArtifactTarget(ctx)}
	/></Lazy>
), [location.tab, location.artifactRef, location.artifactPath, openStageRef, mainSearch, issueSearch, closeIssue, chatSetup, openSettings, canShowLocalDiscovery, openDiscovery, origin.origin]);
const renderStandaloneMainChat = useCallback((ctx: WorkbenchPaneContext) => {
	const dom = ctx.artifactsOpen && (ctx.paneState.mode === "dominant" || !ctx.canToggleDominant);
	return (
		<Lazy><ChatPane
			mainSearch={mainSearch} onMainHistoryChange={ctx.onMainHistoryChange} mainHistoryResetSeq={ctx.mainHistoryResetSeq}
			onRevealSearch={dom ? ctx.returnToIssue : undefined} selectedIssue={null} issueId={null} title="主对话" centered
			headerTrailing={!dom && <AutopilotControl>{ctx.collaborationTrigger}</AutopilotControl>} onOpenSettings={openSettings}
			onOpenDiscovery={canShowLocalDiscovery ? openDiscovery : undefined} onOpenSetup={chatSetup}
			onRefClick={ctx.openRef} activeArtifactTarget={workbenchArtifactTarget(ctx)}
		/></Lazy>
	);
}, [mainSearch, chatSetup, openSettings, canShowLocalDiscovery, openDiscovery]);
const renderConversation = useCallback((ctx: ConversationContext) => {
	const onRefClick = (ref: string) => openRefTarget(ref, { selectIssue: (id) => openIssue(id), openArtifacts: openChatArtifacts });
	return (
		<Lazy><BranchConversation
			key={ctx.actor.id} actor={ctx.actor} issues={ctx.issues} issueId={location.chatIssueId ?? undefined}
			onOpenIssue={ctx.onOpenIssue} onOpenMainChat={selectMainChat} centered headerLeading={ctx.headerLeading} headerTrailing={ctx.headerTrailing}
			headerExtra={ctx.issueStrip} issueCardHiddenClass={ctx.issueCardHiddenClass} onBack={ctx.onBack}
			onRenameActor={ctx.onRenameActor} onRefClick={onRefClick} activeArtifactTarget={chatActiveArtifactTarget}
		/></Lazy>
	);
}, [chatActiveArtifactTarget, location.chatIssueId, openChatArtifacts, openIssue, selectMainChat]);
const onNativeRecovered = useCallback(() => { void syncEngine.resync(); }, []);
let content: ReactNode;
if (!authState.checked) {
const retryable = connectionStatus === "reconnecting" || connectionStatus === "offline"; content = <main data-auth-checking="" className="flex min-h-0 flex-1 items-center justify-center bg-bg px-4 text-meta text-muted">
<div className="flex flex-col items-center gap-3 text-center"> <span className="inline-flex size-10 items-center justify-center rounded-[12px] bg-sig text-sig-ink shadow-soft"><LeafMark className="h-4" /></span>
<p className="flex items-center gap-2"><span className="size-1.5 rounded-pill bg-accent animate-breathe" /><span>{retryable ? "正在连接工作区…" : "正在验证访问权限…"}</span></p>
{retryable && <Button size="sm" variant="secondary" data-auth-retry="" onClick={() => void syncEngine.resync()}>重试连接</Button>} </div> </main>; } else if (!authState.authenticated) {
content = <LoginGate reason={authState.reason} onSignedIn={(authMode) => { if (authMode) setCanSignOut(true); syncEngine.onAuthChange(true); }} />; } else { const isPrimaryWorkbench = location.tab === "overview" || isMainChatRoute;
const activeContextIssueId = isMainChatRoute ? null : location.issueId ?? (location.tab === "artifacts" ? location.artifactIssueId : null);
const navigateLibrary = (next: typeof location, returning: boolean, replace = false) => { if (!isMobileViewport) return navigate(next, { replace }); if (returning && origin.origin === formatAppLocation(next)) return back(next);
if (returning || replace) return navigate(next, { replace: true }); navigate(next, { origin: { origin: currentPath() } }); }; const chatTargetIssueDraftId = isBranchActorEnded ? chatLinkedIssueId : undefined;
const chatDraftKey = chatTargetIssueDraftId ? draftKeyForIssue(chatTargetIssueDraftId)
	: location.actorId && !isBranchActorEnded ? draftKeyForThread(`actor:${location.actorId}`) : draftKeyForThread();
const handlePreviewDraft = (req: DraftRequest, issueId?: string) => {
	const result = injectArtifactDraft(req, issueId ? draftKeyForIssue(issueId) : chatDraftKey);
	if (req.quote || !result.ok || result.status === "appended_after_user_edit") return result;
	if (issueId) {
		if (result.selected === false) {
			showToast({ message: result.status === "removed"
				? `已从关联工单 ${issueId} 草稿移除`
				: `内容已修改，已保留关联工单 ${issueId} 草稿` });
		} else showToast({ message: `已写入关联工单 ${issueId} 草稿`, tone: "ok" });
	} else if (!canSplitChatArtifacts || chatArtDominant || isBranchActorEnded) {
		showToast({
			message: result.selected === false ? "已从对话草稿移除" : "已写入对话草稿",
			tone: result.selected === false ? "neutral" : "ok",
		});
	}
	return result;
};
const stageControls = ({ chatReopenTrigger, collaborationTrigger }: WorkbenchPaneContext) =>
	chatReopenTrigger && <>{collaborationTrigger}{chatReopenTrigger}</>;
const secondaryStage = location.tab === "board" ? (ctx: WorkbenchPaneContext) => (
<section data-board-page="" className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-bg p-3 text-ink sm:px-5 sm:py-4">
<Lazy>
	<KanbanBoard windowControls={stageControls(ctx)} onSelectIssue={openIssue} onSelectActor={selectActor} onCreateIssue={openCreateIssue} />
</Lazy>
</section> ) : isConversationList || isBranchChatRoute ? ( <div ref={chatPageShellRef} tabIndex={-1} data-chat-page-shell="" className="flex h-full min-h-0 flex-1 overflow-hidden outline-none">
<div className={chatArtifactsOpen ? (chatArtDominant ? "hidden" : "hidden min-h-0 min-w-0 flex-col overflow-hidden lg:flex lg:w-[46%] lg:min-w-[380px] lg:shrink-0") : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"}>
<Lazy><ConversationsPage actorId={location.actorId} artifactsOpen={chatArtifactsOpen && !chatArtDominant} onSelectActor={selectActor} onOpenIssue={openIssue} onBack={isConversationList ? closeIssue : closeBranchChat} onSelectedActorChange={handleBranchActorChange} renderConversation={renderConversation} /></Lazy>
</div> {chatArtifactsOpen && <aside aria-label="对话交付物预览" data-chat-artifacts-pane="" className="lg:order-first flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-rule bg-sheet max-lg:border-r-0">
<Lazy><ArtifactsPane issue={chatIssue} issueId={chatLinkedIssueId} tabs={chatArt.tabs} activeTabId={chatArt.activeId} isNarrowMobile={isMobileViewport} isDominant={chatArtDominant}
onSelectTab={chatArt.setActiveId} onCloseTab={chatArt.closeTab} onToggleDominant={canSplitChatArtifacts ? () => chatArt.setDominant((v) => !v) : undefined}
onReturnToIssue={chatArtDominant ? () => chatArt.setDominant(false) : chatArt.closeAll} onClose={chatArt.closeAll} onRefClick={(ref) => openRefTarget(ref, { selectIssue: (id) => openIssue(id), openArtifacts: openChatArtifacts })}
onOpenIssue={openArtifactIssue} draftKey={chatDraftKey}
onHtmlDraft={(req) => handlePreviewDraft(req, chatTargetIssueDraftId)} /></Lazy> </aside>} </div> ) : location.tab === "artifacts" ? (ctx: WorkbenchPaneContext) => (
<Lazy><ArtifactsLibraryPage windowControls={stageControls(ctx)} selectedPath={location.artifactPath} selectedIssueId={location.artifactIssueId} selectedRef={location.artifactRef ?? null} resetFiltersSeq={artifactOpenSeq}
onSelectPath={(path, issueId, replace) => navigateLibrary({ ...HOME_LOCATION, tab: "artifacts", artifactPath: path, artifactIssueId: issueId ?? null }, !path, replace || (isMobileViewport && !!location.artifactPath))}
onSelectRef={(ref, returnPath) => navigateLibrary({ ...location, artifactPath: returnPath ?? location.artifactPath, artifactRef: ref }, !ref, isMobileViewport && !!location.artifactRef)}
onMobilePreviewChange={setArtifactsMobilePreview} onOpenIssue={openArtifactIssue} onHtmlDraft={(req, issueId) => (issueId ? handlePreviewDraft(req, issueId) : { ok: false, status: "rejected", error: "no_issue" })}
onRefClick={(ref) => openRefTarget(ref, { selectIssue: (id) => openIssue(id), openArtifacts: (tabs) => { const nextPath = artifactTargetOf(tabs[0]); if (nextPath) navigate({ ...location, artifactRef: nextPath }); } })} /></Lazy>
) : location.tab === "resources" ? ( <Lazy><ResourcesPane onBack={closeIssue} backLabel={origin.originLabel} onOpenIssue={openIssue} onSelectActor={selectActor} /></Lazy> ) : location.tab === "settings" ? (
<Lazy><SettingsPage onOpenIssue={openIssue} onBack={!isMobileViewport || origin.origin ? closeIssue : undefined} spendWindow={location.spendWindow}
onSpendWindowChange={(win) => navigate({ ...HOME_LOCATION, tab: "settings", spendWindow: win }, { replace: true })}
onOpenConversations={openConversations} onOpenResources={() => openTab("resources")} onOpenSetup={canShowHostTools ? openSetup : undefined}
onOpenDiscovery={canShowLocalDiscovery && !needsSetup ? openDiscovery : undefined}
showDesktopCapabilities={isLocalHostAccess()}
onSignOut={canSignOut ? handleSignOut : undefined} /></Lazy> ) : undefined;
const showMobileTopBar = isMobileViewport && !location.issueId && !isBranchChatRoute && (isConversationList || compactPane !== "artifacts"); content = ( <AutopilotProvider> {isNativeDesktop && <Lazy fallback={null}><DesktopUpdateBanner macOverlay={macOverlay} /></Lazy>}
{!isNativeDesktop && connectionStatus === "open" && updatedBuild && updatedBuild !== dismissedBuild &&
	<div role="status" data-build-update="" className="flex shrink-0 items-center justify-between gap-2 border-b border-rule bg-well px-4 py-1 text-caption text-ink"> <span>工作台已更新（未发草稿会自动保留）</span>
	<div className="flex shrink-0 items-center gap-1"><Button size="sm" className="shrink-0" onClick={() => window.location.reload()}>立即刷新</Button><Button size="sm" variant="ghost" className="shrink-0" onClick={() => setDismissedBuild(updatedBuild)}>稍后</Button></div> </div>} {showMobileTopBar &&
<Lazy fallback={TOPBAR_FALLBACK}><TopBar mainChat={isPrimaryWorkbench && compactPane === "chat"} onNavChange={goOverview} theme={theme} onThemeChange={setTheme} onOpenCommandPalette={openPalette} /></Lazy>}
<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
	<WorkbenchShell onIssueIntent={preloadIssue} onCreateIssue={openCreateIssue}
		activeNav={isBranchChatRoute || location.tab === "conversations" ? null : location.tab} stageContent={!isPrimaryWorkbench ? secondaryStage : undefined}
		selectedIssueId={activeContextIssueId}
		chatRevealSeq={issueSearch?.issueId === location.issueId ? issueSearch.nonce : artifactChat?.issueId === location.issueId ? artifactChat.seq : undefined} mainChatHistoryOpen={Boolean(mainSearch)}
		onSelectIssue={(id, list, pending) => (id ? openIssue(id, list, pending) : navigate(HOME_LOCATION))} onSelectMainChat={selectMainChat}
		onOpenKanban={openKanban} onOpenArtifacts={() => navigate({ ...HOME_LOCATION, tab: "artifacts" })} onOpenSettings={openSettings}
		onOpenSearch={openPalette} onOpenConversations={openConversations} onSelectActor={selectActor}
		compactPane={compactPane} onCompactPaneChange={setCompactPane} hideMobileHeader={showMobileTopBar} mainChatReadManaged closeOverlaysSeq={closeOverlaysSeq}
		artifactOpenRequest={workbenchArtifactRequest} onArtifactOpenRequestHandled={() => setWorkbenchArtifactRequest(null)}
		standaloneMainChatPanel={renderStandaloneMainChat} issueDetailPanel={renderIssueDetail} artifactsPanel={renderArtifacts} artifactsHasChrome chatPanel={renderChat}
	/>
</div>
{(isConversationList || location.tab === "board" || location.tab === "resources" || location.tab === "settings" || (location.tab === "artifacts" && !artifactsMobilePreview) || (isMainChatRoute && compactPane !== "artifacts") || (location.tab === "overview" && !location.issueId && compactPane !== "artifacts")) &&
<MobileNavBar activeTab={location.tab === "resources" ? "settings" : location.tab === "conversations" ? "chat" : location.tab === "overview" && compactPane === "chat" ? "chat" : location.tab} onSelectTab={(tab) => {
if (tab === "overview") { setCompactPane("inbox"); navigate(HOME_LOCATION); } else if (tab === "chat") { setCompactPane("chat"); navigate({ ...HOME_LOCATION, tab: "chat" }); } else navigate({ ...HOME_LOCATION, tab }); }} />}
{paletteOpen && <Lazy fallback={null}><CommandPalette
	open onReady={markPaletteMounted} onClose={closePalette} query={paletteDraft} onQueryChange={setPaletteDraft}
	onNavigate={(path) => {
		setCloseOverlaysSeq((n) => n + 1);
		const [p, h] = path.split("#", 2), next = parseAppLocation(p!).location, from = currentPath();
		if (next.artifactPath) setArtifactOpenSeq((seq) => seq + 1);
		navigate(next, { origin: formatAppLocation(next) !== from && (next.tab === "resources" || next.tab === "settings") ? navOrigin(from) : undefined, hash: h });
	}}
	onSelectIssue={(id, anchor) => {
		setCloseOverlaysSeq((n) => n + 1);
		openIssue(id, undefined, false, anchor);
	}}
	onSelectActor={(actorId, anchor) => { setCloseOverlaysSeq((n) => n + 1); selectActor(actorId, anchor); }}
	onOpenSetup={canShowHostTools ? () => { setCloseOverlaysSeq((n) => n + 1); openSetup(); } : undefined}
	currentIssueId={location.issueId} onOpenArtifactInWorkbench={openArtifactInWorkbench}
/></Lazy>}
{canShowLocalDiscovery && discover && <Lazy fallback={null}><Discovery close={() => setDiscover(false)}
onChat={() => navigate({ ...HOME_LOCATION, tab: "chat" })} /></Lazy>}
{showTour && canShowHostTools && isMainChatRoute && !location.chatIssueId && !setup && !paletteOpen && <Lazy fallback={null}><LocalOnboardingTour /></Lazy>}
{canUseOnboarding && setup && <Lazy fallback={null}><setup.Modal open initialStatus={setup.initialStatus} initialSettings={setup.initialSettings} sendAfterSetup={!!setup.sendAfterSetup} onClose={() => setSetup(null)} onComplete={({ status }) => {
publishOnboardingRuntime(status); setSetupPending(false); setSetupDoneLocally(true); void refreshActiveRuntimeConfig();
if (setup.sendAfterSetup) return setup.sendAfterSetup();
setShowTour(needsSetup && isLocalHostAccess());
navigate({ ...HOME_LOCATION, tab: "chat" }); }} /></Lazy>}
{createOpen !== null && (
	<Lazy fallback={null}>
		<CreateIssueDialog open={createOpen} setOpen={setCreateOpen} onOpenSetup={canShowHostTools ? openSetup : undefined}
			onCreated={location.tab === "board" ? undefined : openIssue} />
	</Lazy>
)}
{quickDispatchReq && (
	<Lazy fallback={null}><QuickDispatchModal
		listenHostEvents={false} externalRequest={quickDispatchReq}
		activeIssueId={location.issueId ?? location.chatIssueId ?? null}
		activeActorId={isBranchChatRoute ? location.actorId : null}
		onBeforeOpen={() => {
			closePalette();
			const t = paletteTriggerRef.current;
			paletteTriggerRef.current = null;
			if (t?.isConnected && (!document.activeElement || document.activeElement === document.body || document.activeElement.closest('[data-dialog-kind="command-palette"]'))) {
				t.focus({ preventScroll: true });
			}
		}}
	/></Lazy>
)}
<Lazy fallback={null}><DesktopAlertsMount onNavigate={handleDesktopNotifyNavigate} /></Lazy> </AutopilotProvider> ); } return <div className="flex h-full w-full max-w-full min-h-0 min-w-0 flex-col overflow-hidden bg-bg text-ink">
{isNativeDesktop && <Suspense fallback={null}><NativeDesktopOverlays macOverlay={macOverlay} onRecovered={onNativeRecovered} /></Suspense>} {content} </div>; }
