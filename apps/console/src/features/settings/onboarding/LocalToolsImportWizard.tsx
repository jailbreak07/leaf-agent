import "@/styles/components.css";
/** Choose allowed coding CLIs and the primary runtime from a local scan. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
	type CapabilityConfig,
	type CredentialReference,
	type HostPlatform,
	type ImportReadiness,
	type LeafDesktopHostBridge,
	type NodeScanSnapshot,
	type ReferenceImportSelection,
} from "@/data/desktop/contracts.ts";
import { errorMessage } from "@/data/desktop/hooks.ts";
import { formatDisplayVersion, tildePath } from "@/core/desktop-format.ts";
import { hasLocalCliRoot, isSupportedPrimaryCliId } from "@/data/desktop/gateway-onboarding-client.ts";
import { platformCredentialStoreLabel, platformKeychainLabel, resolveCapabilityUiPlatform } from "@/data/desktop/platform-ui.ts";
import { redactSecretLike } from "@/data/desktop/secrets.ts";
import { Badge, Button, Icon, Notice } from "@/ui/desktop/primitives.tsx";

type Stage = "intro" | "scanning" | "review" | "importing" | "done" | "error";

interface LocalToolsImportWizardProps {
	bridge: LeafDesktopHostBridge;
	/** Optional platform override (useful for tests & native shells). */
	platform?: HostPlatform;
	/** Start scanning on mount (e.g. first-run onboarding). */
	autoScan?: boolean;
	/** Render full-width flat inside a host card drawer without duplicate display title or nested card shadow. */
	embedded?: boolean;
	onImported?: (selection: ReferenceImportSelection, config: CapabilityConfig) => void;
	/** Fired after each successful scan. */
	onSnapshot?: (snapshot: NodeScanSnapshot) => void;
	readiness?: Record<string, ImportReadiness>;
}

function credentialLabel(kind: CredentialReference["kind"], keychainLabel: string): string {
	switch (kind) {
		case "keychain":
			return `已登录 · 凭证在${keychainLabel}`;
		case "file":
			return "已登录 · 凭证在本机文件";
		case "oauth_session":
			return "已登录 · 本机登录会话（OAuth）";
		case "env_var":
			return "凭证来自环境变量";
		default:
			return "凭证留在本机";
	}
}

export function LocalToolsImportWizard({ bridge, platform: explicitPlatform, autoScan = false, embedded = false, onImported, onSnapshot, readiness }: LocalToolsImportWizardProps) {
	const [snapshot, setSnapshot] = useState<NodeScanSnapshot | null>(null);
	const uiPlatform = resolveCapabilityUiPlatform({
		explicitPlatform,
		hostPlatform: snapshot?.platform,
		bridgeKind: bridge.kind,
	});
	const keychainLabel = explicitPlatform || snapshot?.platform ? platformKeychainLabel(uiPlatform) : "系统凭据库";
	const credentialStoreLabel = platformCredentialStoreLabel(uiPlatform);
	const [stage, setStage] = useState<Stage>(autoScan ? "scanning" : "intro");
	const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
	const [primaryCliId, setPrimaryCliId] = useState<string | null>(null);
	const [userEdited, setUserEdited] = useState(false);
	const [resolvingUnknown, setResolvingUnknown] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const headingId = useId();
	const alive = useRef(true);
	const importingRef = useRef(false);
	const scanSeqRef = useRef(0);
	const userEditedRef = useRef(false);
	const isImporting = stage === "importing";
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	const applySnapshot = (snap: NodeScanSnapshot, preserveUserEdits: boolean) => {
		setSnapshot(snap);
		if (!preserveUserEdits) {
			const usable = snap.codingClis.filter((c) => isSupportedPrimaryCliId(c.id) && c.readiness !== "unsupported" && c.readiness !== "needs_sign_in");
			const hasSavedSelection = snap.savedImports !== undefined || snap.codingClis.some((c) => c.alreadyImported);
			const selected = new Set(
				usable
					.filter((c) => (hasSavedSelection ? c.alreadyImported || (snap.savedImports?.codingCliIds.includes(c.id) ?? false) : c.readiness === "ready" || c.id === snap.primaryCodingCliId))
					.map((c) => c.id),
			);
			setSelection(selected);
			setPrimaryCliId(snap.primaryCodingCliId && selected.has(snap.primaryCodingCliId) ? snap.primaryCodingCliId : null);
		}
		onSnapshot?.(snap);
	};

	const runScan = async () => {
		const seq = ++scanSeqRef.current;
		userEditedRef.current = false;
		setUserEdited(false);
		setResolvingUnknown(false);
		setStage("scanning");
		setError(null);
		try {
			const snap = await bridge.scanLocalTools({ quick: true });
			if (!alive.current || scanSeqRef.current !== seq) return;
			applySnapshot(snap, false);
			setStage("review");
			const hasUnknown = snap.codingClis.some((c) => isSupportedPrimaryCliId(c.id) && c.readiness === "unknown");
			if (hasUnknown) {
				setResolvingUnknown(true);
				try {
					const fullSnap = await bridge.scanLocalTools({ quick: false });
					if (!alive.current || scanSeqRef.current !== seq) return;
					applySnapshot(fullSnap, userEditedRef.current);
				} catch {
					// Keep the initial snapshot visible; unknown entries settle to a neutral 待确认 badge.
				} finally {
					if (alive.current && scanSeqRef.current === seq) setResolvingUnknown(false);
				}
			}
		} catch (err) {
			if (!alive.current || scanSeqRef.current !== seq) return;
			setError(errorMessage(err));
			setStage("error");
		}
	};

	// Auto-scan once on mount when requested (ref guard keeps StrictMode double-mount to one scan).
	const autoStarted = useRef(false);
	useEffect(() => {
		if (!autoScan || autoStarted.current) return;
		autoStarted.current = true;
		void runScan();
		// Mount-only by design.
	}, []);

	const supportedCodingClis = useMemo(
		() => (snapshot ? snapshot.codingClis.filter((c) => isSupportedPrimaryCliId(c.id))
			.map(c => ({ ...c, readiness: readiness?.[c.id] ?? c.readiness })) : []),
		[snapshot, readiness],
	);
	const canSelectCli = (id: string) => {
		const cli = supportedCodingClis.find((c) => c.id === id);
		return Boolean(cli && cli.readiness !== "unsupported" && cli.readiness !== "needs_sign_in");
	};
	const toggle = (id: string) => {
		if (isImporting || importingRef.current || !canSelectCli(id)) return;
		userEditedRef.current = true;
		setUserEdited(true);
		if (stage === "done") setStage("review");
		const next = new Set(selection);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		setSelection(next);
		if (id === primaryCliId || !next.has(primaryCliId ?? "")) setPrimaryCliId(null);
	};

	const selectPrimaryCli = (id: string) => {
		if (isImporting || importingRef.current || !canSelectCli(id)) return;
		userEditedRef.current = true;
		setUserEdited(true);
		if (stage === "done") setStage("review");
		setSelection(new Set(selection).add(id));
		setPrimaryCliId(id);
	};

	const effectivePrimaryCliId = primaryCliId ?? [...selection].find(canSelectCli) ?? selection.values().next().value;
	const effectivePrimaryCli = supportedCodingClis.find((cli) => cli.id === effectivePrimaryCliId);
	const primaryBlockedReason =
		effectivePrimaryCli?.readiness === "needs_sign_in"
			? `${effectivePrimaryCli.name} 需登录，请先在运行 Leaf 的电脑上完成登录后重新扫描，或选择已就绪的工具。`
			: effectivePrimaryCli?.readiness === "unsupported"
				? `${effectivePrimaryCli.name} 暂不支持作为首选工具。`
				: null;
	const hasNeedsSignInCli = supportedCodingClis.some((cli) => cli.readiness === "needs_sign_in");
	const importsOnly = embedded && (!snapshot || !hasLocalCliRoot(snapshot));
	const isZeroSelection = selection.size === 0;
	const hadSavedClis = Boolean(
		snapshot &&
			(snapshot.codingClis.some((c) => c.alreadyImported) ||
				(snapshot.savedImports?.codingCliIds.length ?? 0) > 0 ||
				hasLocalCliRoot(snapshot)),
	);
	const canSaveEmptySelection = isZeroSelection && (userEdited || (embedded && hadSavedClis));
	const saveDisabled = isZeroSelection
		? !canSaveEmptySelection
		: !effectivePrimaryCliId || Boolean(primaryBlockedReason);

	const runImport = async () => {
		if (isImporting || importingRef.current) return;
		if (isZeroSelection ? !canSaveEmptySelection : !effectivePrimaryCliId) return;
		if (!isZeroSelection && primaryBlockedReason) {
			setError(primaryBlockedReason);
			return;
		}
		scanSeqRef.current += 1;
		setResolvingUnknown(false);
		const prev = snapshot?.savedImports;
		const payload: ReferenceImportSelection = {
			codingCliIds: [...selection],
			...(effectivePrimaryCliId ? { primaryCodingCliId: effectivePrimaryCliId } : {}),
			modelRuntimeIds: [...(prev?.modelRuntimeIds ?? [])],
		};
		importingRef.current = true;
		setStage("importing");
		try {
			const config = await bridge.saveCapabilityConfig({
				imports: payload,
				switchToPrimaryCli: isZeroSelection ? false : !embedded ? true : importsOnly ? false : undefined,
			});
			importingRef.current = false;
			if (!alive.current) return;
			setSnapshot((prevSnap) =>
				prevSnap
					? {
							...prevSnap,
							primaryCodingCliId: effectivePrimaryCliId,
							codingClis: prevSnap.codingClis.map((c) => ({ ...c, alreadyImported: selection.has(c.id) })),
							savedImports: payload,
						}
					: prevSnap,
			);
			setStage("done");
			onImported?.(payload, config);
		} catch (err) {
			importingRef.current = false;
			if (!alive.current) return;
			setError(errorMessage(err));
			setStage("review");
		}
	};

	const switchTo = !importsOnly && bridge.kind !== "mock" && effectivePrimaryCliId ? effectivePrimaryCli?.name || effectivePrimaryCliId : null;

	return (
		<section className={embedded ? "ldk-panel ldk-wizard ldk-wizard-embedded" : "ldk-panel ldk-wizard"} aria-label={embedded ? "选择编码 CLI" : undefined} aria-labelledby={embedded ? undefined : headingId} data-stage={stage}>
			{!embedded ? (
				<header className="ldk-panel-head">
					<div>
						<h2 id={headingId} className="ldk-title">
							选择编码 CLI
						</h2>
					</div>
					<div className="ldk-head-badges">
						<Badge>
							<Icon name="lock" size={12} />
							凭证留在本机
						</Badge>
					</div>
				</header>
			) : null}

			{stage === "intro" ? (
				<div className="ldk-wizard-intro">
					<p>勾选允许使用的编码 CLI，并指定首选工具。</p>
					<Button variant="primary" onClick={() => void runScan()}>
						<Icon name="search" />
						扫描工具
					</Button>
				</div>
			) : null}

			{stage === "scanning" ? (
				<div className="ldk-wizard-scanning" role="status" aria-live="polite">
					<span className="ldk-spinner" aria-hidden="true" />
					<span>正在查找编码 CLI…</span>
					<div className="ldk-skeleton-rows" aria-hidden="true">
						<span />
						<span />
						<span />
					</div>
				</div>
			) : null}

			{stage === "error" ? (
				<Notice tone="danger" role="alert" title="扫描没有完成" action={<Button onClick={() => void runScan()}>再试一次</Button>}>
					{error}
				</Notice>
			) : null}

			{snapshot && (stage === "review" || stage === "importing" || stage === "done") ? (
				<div className="ldk-wizard-review">
					<p className="ldk-scan-meta" role="status">共发现 {supportedCodingClis.length} 个编码 CLI</p>

					{stage === "done" ? (
						<div className="ldk-wizard-done" role="status">
							<span className="ldk-done-mark" aria-hidden="true">
								<Icon name="check" size={18} />
							</span>
							<div>
								<p className="ldk-title-sm">已保存选择</p>
							</div>
						</div>
					) : null}

					{snapshot.warnings.length > 0 ? (
						<Notice tone="warn" role="status" title="扫描提示">
							{snapshot.warnings.map((w) => redactSecretLike(w)).join("；")}
						</Notice>
					) : null}

					{error ? (
						<Notice tone="danger" role="alert" title="这一步没有成功">
							{error}
						</Notice>
					) : null}

					{supportedCodingClis.length === 0 ? <p className="ldk-empty">没有找到编码 CLI，请安装后重新扫描。</p> : (
						<div className="ldk-card-grid">
							{supportedCodingClis.map((cli) => {
								const isPrimary = effectivePrimaryCliId === cli.id;
								const isNeedsSignIn = cli.readiness === "needs_sign_in";
								const isBlocked = cli.readiness === "unsupported" || isNeedsSignIn;
								return (
									<SelectableCard
										key={cli.id}
										checked={selection.has(cli.id)}
										disabled={isImporting || isBlocked}
										onToggle={() => toggle(cli.id)}
										title={cli.name}
										meta={[
											cli.configuredModel ? `默认: ${cli.configuredModel}` : null,
											formatDisplayVersion(cli.version),
										]}
										titleTooltip={`程序路径：${tildePath(cli.binaryPath)}`}
										badges={
											<>
												{cli.readiness !== "unsupported" ? (
													<button
														type="button"
														role="radio"
														aria-checked={isPrimary}
														aria-label={`将 ${cli.name} 设为首选工具`}
														data-import-primary-cli={cli.id}
														data-selected={isPrimary ? "true" : "false"}
														className="ldk-primary-pill"
														disabled={isImporting || isNeedsSignIn}
														title={isNeedsSignIn ? `${cli.name} 需登录，请先在运行 Leaf 的电脑上完成登录后重新扫描` : undefined}
														onClick={() => selectPrimaryCli(cli.id)}
													>
														{isPrimary ? "首选工具" : "设为首选"}
													</button>
												) : null}
												{cli.readiness === "ready" ? (
													cli.credential ? (
														<Badge tone="ok">{credentialLabel(cli.credential.kind, keychainLabel)}</Badge>
													) : (
														<Badge>无需凭证</Badge>
													)
												) : isNeedsSignIn ? (
													<Badge
														tone="warn"
														title={
															cli.note ??
															`当前未登录，请先在运行 Leaf 的电脑上完成登录后重新扫描（凭证保存在本机${credentialStoreLabel}）`
														}
													>
														需登录
													</Badge>
												) : cli.readiness === "unknown" ? (
													<Badge
														tone="neutral"
														title={
															resolvingUnknown
																? "正在检测本机登录状态…"
																: (cli.note ?? "暂未确认本机登录状态，可点击重新扫描或在终端确认")
														}
													>
														{resolvingUnknown ? "检测中…" : "待确认"}
													</Badge>
												) : (
													<Badge tone="warn" title={cli.note ?? "暂不支持作为对话 CLI"}>
														{cli.ideDetected ? "未找到命令行工具" : "暂不支持"}
													</Badge>
												)}
											</>
										}
									/>
								);
							})}
						</div>
					)}

					<footer className="ldk-wizard-foot">
						<p className="ldk-foot-note">
							<Icon name="shield" size={14} />
							{primaryBlockedReason ??
								(switchTo
									? `主对话和项目将改用 ${switchTo}，切换工具可能重置默认模型`
									: canSaveEmptySelection
										? importsOnly
											? "未勾选任何编码 CLI，保存后将清空已接入的本机 CLI"
											: "未勾选任何编码 CLI，保存后将停用本机 CLI 并切回 API 服务"
										: hasNeedsSignInCli
											? "未登录的工具需先在本机完成登录后重新扫描，才可勾选并设为首选"
											: "凭证留在本机")}
						</p>
						<div className="ldk-wizard-foot-actions">
							<Button variant="ghost" onClick={() => void runScan()} disabled={stage === "importing"}>
								<Icon name="refresh" />
								重新扫描
							</Button>
							<Button variant="primary" onClick={() => void runImport()} disabled={saveDisabled} busy={stage === "importing"}>
								{isZeroSelection || importsOnly ? "保存配置" : switchTo ? `保存并切换到 ${switchTo}` : `保存所选 ${selection.size} 项`}
							</Button>
						</div>
					</footer>
				</div>
			) : null}
		</section>
	);
}

function SelectableCard({
	checked,
	disabled,
	onToggle,
	title,
	titleTooltip,
	meta,
	badges,
}: {
	checked: boolean;
	disabled?: boolean;
	onToggle: () => void;
	title: string;
	titleTooltip?: string;
	meta: ReadonlyArray<string | null>;
	badges?: ReactNode;
}) {
	const id = useId();
	const parts = meta.filter((m): m is string => !!m).map((m) => redactSecretLike(m));
	return (
		<article className="ldk-card" data-selected={checked ? "true" : "false"} data-disabled={disabled ? "true" : undefined}>
			<div className="ldk-card-row">
				<input id={id} type="checkbox" className="ldk-check" checked={checked} disabled={disabled} onChange={onToggle} />
				<label htmlFor={id} className="ldk-card-title" title={titleTooltip}>
					{title}
				</label>
				<span className="ldk-card-badges">{badges}</span>
			</div>
			{parts.length > 0 ? (
				<p className="ldk-card-meta" title={titleTooltip}>
					{parts.join(" · ")}
				</p>
			) : null}
		</article>
	);
}
