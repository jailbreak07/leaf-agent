import "@/styles/components.css";
import { redactSecretLike } from "@/data/desktop/secrets.ts";
import { workspacePathPlaceholder } from "@/data/desktop/workspace-path.ts";
import { Button, Icon, Notice, StatusDot } from "@/ui/desktop/primitives.tsx";

import type { ColdStartOnboardingWizardProps } from "./onboarding-model.ts";
import { useOnboardingState } from "./use-onboarding-state.ts";
import { useCliActions } from "./use-cli-actions.tsx";
import { useOnboardingLaunch } from "./use-onboarding-launch.ts";
import { LocalEngines } from "./LocalEngines.tsx";
import { CustomApiSettings } from "./CustomApiSettings.tsx";
import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, CircleCheck, SlidersHorizontal } from "lucide-react";
import ChannelPairingPanel from "../FeishuPairingPanel.tsx";

const HistoryImport = lazy(async () => ({ default: (await import("./CliHistoryImportCard.tsx")).CliHistoryImportCard }));
export const READY_TITLE = "已就绪，直接开始对话";

function AdvancedChevron() {
	return <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true"
		className="ml-auto shrink-0 transition-transform duration-150 group-aria-expanded:[transform:rotate(90deg)]! motion-reduce:transition-none" />;
}

export function ColdStartOnboardingWizard(props: ColdStartOnboardingWizardProps & { onReadyChange?: (ready: boolean) => void }) {
	const state = useOnboardingState(props);
	const cli = useCliActions(state);
	const actions = useOnboardingLaunch(state);
	const {
		hostPlatform, workspaceDir, setWorkspaceDir, pickingDir, workspaceEditorOpen, setWorkspaceEditorOpen,
		mode, apiTestResult, verifying, verifyResult, submitError, setSubmitError, confirmSkipProbe,
		setConfirmSkipProbe, headingId, workspaceInputId, onboardScrollRef, workspaceExtraRef, workspaceDirtyRef,
		pathValidation, effectiveWorkspaceValid, effectiveWorkspaceError, presets, bridge, onDismiss,
		embeddedInDialog, sendAfterSetup,
	} = state;
	const {
		pickDirectory, handleDismiss, switchMode, canBypassProbeFailure, runVerifyAndLaunch, workspaceExistsState,
		canLaunch,
	} = actions;
	const [expanded, setExpanded] = useState(false);
	const workspaceInputRef = useRef<HTMLInputElement>(null);
	const [channelsExpanded, setChannelsExpanded] = useState(false);
	const advancedId = useId(), connectionId = useId(), channelsId = useId();
	const primary = state.primaryCliEntry;
	const ready = mode === "local_tools" && !!primary && canLaunch && state.readyCliIds.has(primary.id);
	const hasBoundWorkspace = Boolean(
		props.initialWorkspaceDir?.trim() ||
		state.onboardingStatus?.workspaceDir?.trim() ||
		state.onboardingStatus?.launchWorkspaceDir?.trim(),
	);
	// A suggested directory can be valid and already exist while still being a
	// fresh install default. Keep the directory step visible until a real
	// workspace binding is known, so completing setup never silently selects an
	// empty folder.
	const workspaceSelectionRequired = !hasBoundWorkspace || workspaceExistsState === false;
	const open = expanded || !effectiveWorkspaceValid;
	const workspaceOpen = expanded || workspaceSelectionRequired || !effectiveWorkspaceValid;
	const { onReadyChange } = props;
	useLayoutEffect(() => { onReadyChange?.(ready); }, [onReadyChange, ready]);
	useLayoutEffect(() => {
		if (embeddedInDialog && expanded) workspaceInputRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [embeddedInDialog, expanded]);
	const disclosure = (
		<button type="button" className="ldk-advanced-toggle group" data-onboarding-advanced=""
			aria-controls={ready ? `${connectionId} ${advancedId}` : advancedId} aria-expanded={open} disabled={!effectiveWorkspaceValid}
			onClick={() => setExpanded(!open)}>
			<SlidersHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
			高级运行环境与目录设置
			<AdvancedChevron />
		</button>
	);
	return (
		<section
			className={`ldk-panel ldk-onboarding${embeddedInDialog ? " ldk-onboarding-embedded" : ""}`}
			aria-labelledby={embeddedInDialog ? undefined : headingId}
			data-onboarding-wizard="" data-ready={ready || undefined}
		>
			{!embeddedInDialog ? (
				<header className="ldk-panel-head">
					<div>
						<h2 id={headingId} className="ldk-title">
							{ready ? READY_TITLE : "连接工具与工作区"}
						</h2>
						{!ready && <p className="ldk-lead">选用本机已登录的编程工具或配置模型接口，凭证仅保留在本机。</p>}
					</div>
					{onDismiss ? (
						<div className="ldk-head-badges">
							<Button variant="ghost" onClick={handleDismiss} ariaLabel="稍后再配置">
								稍后再说
							</Button>
						</div>
					) : null}
				</header>
			) : null}

			{/* Keep the QR in view if the history list above it finishes loading after the click. */}
			<div ref={onboardScrollRef} className="ldk-onboard-card ldk-onboard-scroll pb-8! [&:has([data-pairing-pending])>:not([data-onboarding-channels])]:[overflow-anchor:none]">
				{ready && !open && (
					<div data-ready-engine={primary.id} className="flex items-center gap-2 text-meta font-medium text-ink">
						<CircleCheck className="text-live-ink" size={18} strokeWidth={1.5} aria-hidden="true" />
						{primary.name}
					</div>
				)}
				{ready && disclosure}
				<div id={connectionId} className="ldk-step-block" data-onboarding-step="1" hidden={ready && !open}>
					<span className="ldk-sr-only">选择连接方式</span>
					{/* Mode switch tabs */}
					<div className="ldk-tab-strip" role="tablist" aria-label="连接方式">
						<button
							type="button"
							role="tab"
							aria-selected={mode === "local_tools"}
							data-mode-tab="local_tools"
							className="ldk-tab-btn"
							onClick={() => switchMode("local_tools")}
						>
							<Icon name="terminal" size={14} />
							本机工具与本地模型{state.preferContainerApi ? null : "（推荐）"}
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={mode === "custom_api"}
							data-mode-tab="custom_api"
							className="ldk-tab-btn"
							onClick={() => switchMode("custom_api")}
						>
							<Icon name="plug" size={14} />
							自定义 API 接口
						</button>
					</div>

					{mode === "local_tools" ? (
						<>
							{state.containerWithoutCli && (
								<Notice role="status">当前运行在隔离容器中，容器内默认不包含本机命令行工具。建议直接配置云端模型密钥，或在宿主机运行 leaf node connect 配对本机环境。</Notice>
							)}
							<LocalEngines state={state} cli={cli} actions={actions} />
						</>
					) : (
						<CustomApiSettings state={state} actions={actions} />
					)}
				</div>

				{/* Inline verification / submission feedback directly adjacent to connection setup */}
				{verifyResult && !verifyResult.ok ? (
					<Notice
						tone="danger"
						role="alert"
						data-onboarding-verify-error=""
						title={`连接验证未通过（${verifyResult.latencyMs} ms）`}
						action={
							canBypassProbeFailure(verifyResult) ? (
								<div className="ldk-notice-actions" data-skip-probe-escape="">
									{!confirmSkipProbe ? (
										<Button
											variant="secondary"
											className="ldk-btn-sm"
											disabled={verifying || pickingDir}
											onClick={() => setConfirmSkipProbe(true)}
											data-skip-probe-save-trigger=""
										>
											跳过校验直接保存
										</Button>
									) : (
										<>
											<Button
												variant="primary"
												className="ldk-btn-sm"
												busy={verifying}
												disabled={pickingDir}
												onClick={() => void runVerifyAndLaunch({ skipProbe: true })}
												data-skip-probe-save-confirm=""
											>
												{sendAfterSetup ? "确认跳过校验，保存并发送" : "确认跳过并保存"}
											</Button>
											<Button
												variant="ghost"
												className="ldk-btn-sm"
												disabled={verifying}
												onClick={() => setConfirmSkipProbe(false)}
												data-skip-probe-save-cancel=""
											>
												取消
											</Button>
										</>
									)}
								</div>
							) : undefined
						}
					>
						<div>{redactSecretLike(verifyResult.detail)}</div>
						{canBypassProbeFailure(verifyResult) && confirmSkipProbe ? (
							<div className="ldk-field-hint" data-skip-probe-confirm-hint="">
								部分国内模型或中转接口未开放模型列表/探活路径。确认接口地址与密钥无误后，可跳过校验直接保存当前配置。
							</div>
						) : null}
					</Notice>
				) : !verifyResult && apiTestResult && !apiTestResult.ok && canBypassProbeFailure(apiTestResult) ? (
					<Notice
						tone="warn"
						role="status"
						title="无法通过模型列表自动校验"
						action={
							<div className="ldk-notice-actions" data-skip-probe-escape="">
								{!confirmSkipProbe ? (
									<Button
										variant="secondary"
										className="ldk-btn-sm"
										disabled={verifying || pickingDir}
										onClick={() => setConfirmSkipProbe(true)}
										data-skip-probe-save-trigger=""
									>
										跳过校验直接保存
									</Button>
								) : (
									<>
										<Button
											variant="primary"
											className="ldk-btn-sm"
											busy={verifying}
											disabled={pickingDir}
											onClick={() => void runVerifyAndLaunch({ skipProbe: true })}
											data-skip-probe-save-confirm=""
										>
											{sendAfterSetup ? "确认跳过校验，保存并发送" : "确认跳过并保存"}
										</Button>
										<Button
											variant="ghost"
											className="ldk-btn-sm"
											disabled={verifying}
											onClick={() => setConfirmSkipProbe(false)}
											data-skip-probe-save-cancel=""
										>
											取消
										</Button>
									</>
								)}
							</div>
						}
					>
						<div>
							{confirmSkipProbe
								? "部分国内模型或中转接口未开放模型列表/探活路径。确认接口地址与密钥无误后，可跳过校验直接保存当前配置。"
								: `如果该上游接口不支持模型列表探活，也可直接填写模型 ID 后点击「${sendAfterSetup ? "验证并发送" : embeddedInDialog ? "验证并进入主对话" : "开始使用"}」（将自动进行最小对话探活），或跳过校验直接保存。`}
						</div>
					</Notice>
				) : null}

				{submitError ? (
					<Notice tone="danger" role="alert" title="保存配置失败" data-onboarding-submit-error="">
						{submitError}
					</Notice>
				) : null}

				{!ready && disclosure}
				<div id={advancedId} className="ldk-step-block" data-onboarding-step="2" hidden={!workspaceOpen}>
					<div className="ldk-step-head">
						<span className="ldk-step-title">确认默认工作目录</span>
					</div>
					<p className="ldk-field-hint">
						用于存放日常工作记录与交付物；可直接选你正在开发的项目目录。
					</p>
					<p className="ldk-field-hint" data-onboarding-permission-notice="">
						本地模式默认以当前系统账号权限读写所选工作目录，建议指定具体项目文件夹而非个人主目录。
					</p>
					<div className="ldk-workspace-bar" data-workspace-bar="">
						<div className="ldk-workspace-bar-row">
							<label htmlFor={workspaceInputId} className="ldk-workspace-bar-label">
								工作目录
							</label>
							{effectiveWorkspaceValid && pathValidation.valid ? (
								<span
									className="ldk-ws-status"
									role="status"
									data-workspace-normalized=""
									data-workspace-exists={
										workspaceExistsState === true ? "true" : workspaceExistsState === false ? "false" : "unknown"
									}
									title={
										workspaceExistsState === true
											? `目录已存在：${pathValidation.normalized}`
											: `目录不存在时将自动创建：${pathValidation.normalized}`
									}
								>
									<StatusDot tone={workspaceExistsState === true ? "ok" : "mono"} />
									<span>{workspaceExistsState === true ? "已就绪" : workspaceExistsState === false ? "将自动创建" : "待验证"}</span>
								</span>
							) : null}
							{bridge.pickWorkspaceDirectory ? (
								<Button variant="secondary" className="ldk-btn-sm" onClick={() => void pickDirectory()} disabled={verifying} busy={pickingDir}>
									更换目录
								</Button>
							) : (
								<button
									type="button"
									className="ldk-link-btn"
									aria-expanded={workspaceEditorOpen}
									data-workspace-quick-paths=""
									onClick={() => setWorkspaceEditorOpen((v) => !v)}
								>
									{workspaceEditorOpen ? "收起快捷路径" : "快捷路径"}
								</button>
							)}
						</div>
						<input
							ref={workspaceInputRef}
							id={workspaceInputId}
							type="text"
							className="ldk-input ldk-workspace-input scroll-mb-8"
							data-workspace-input=""
							value={workspaceDir}
							disabled={verifying}
							onFocus={() => setWorkspaceEditorOpen(true)}
							onChange={(e) => {
								if (verifying) return;
								workspaceDirtyRef.current = true;
								setWorkspaceDir(e.target.value);
								if (submitError) setSubmitError(null);
							}}
							placeholder={workspacePathPlaceholder(hostPlatform)}
							aria-invalid={!effectiveWorkspaceValid || undefined}
						/>
						{!effectiveWorkspaceValid && (
							<p className="ldk-field-err" role="alert" data-workspace-error="">
								{effectiveWorkspaceError}
							</p>
						)}

						{workspaceEditorOpen || !effectiveWorkspaceValid ? (
							<div ref={workspaceExtraRef} className="ldk-workspace-bar-extra" data-workspace-presets="">
								<p className="ldk-field-hint">也可输入完整目录路径。目录不存在时，确认后将自动创建。</p>
								<div className="ldk-preset-row" aria-label="快捷路径">
									{presets.map((p) => (
										<button
											key={p.path}
											disabled={verifying}
											type="button"
											className="ldk-preset-btn"
											title={p.path}
											onClick={() => {
												workspaceDirtyRef.current = true;
												setWorkspaceDir(p.path);
												if (submitError) setSubmitError(null);
											}}
										>
											<span className="shrink-0 whitespace-nowrap">{p.label}：</span><code className="min-w-0">{p.path}</code>
										</button>
									))}
								</div>
							</div>
						) : null}
					</div>
				</div>

				<Suspense fallback={null}><HistoryImport onboarding workspaceDir={workspaceDir} /></Suspense>

				{canLaunch && <div data-onboarding-step="4" data-onboarding-channels="" className="ldk-step-block">
					<button
						type="button"
						className="ldk-advanced-toggle group"
						data-onboarding-channels-toggle=""
						aria-controls={channelsId}
						aria-expanded={channelsExpanded}
						onClick={() => setChannelsExpanded((v) => !v)}
					>
						<span>连接飞书或钉钉（可选，支持手机远程发任务）</span>
						<AdvancedChevron />
					</button>
					{channelsExpanded ? (
						<div id={channelsId} data-onboarding-channels-body="" className="flex flex-col gap-2">
							<p className="ldk-field-hint">手机扫码即可随时远程发任务、收进展；也可跳过，稍后在「设置 → 消息通道」绑定。</p>
							<ChannelPairingPanel onboarding />
						</div>
					) : null}
				</div>}
			</div>

			<footer className="ldk-onboard-foot border-t border-rule" data-onboarding-step="3">
				<div className="ldk-wizard-foot-actions">
					{embeddedInDialog && onDismiss ? (
						<Button variant="ghost" onClick={handleDismiss} ariaLabel="稍后再配置">
							稍后再说
						</Button>
					) : null}
					<Button
						variant="primary"
						disabled={!canLaunch || pickingDir}
						busy={verifying}
						onClick={() => void runVerifyAndLaunch()}
						data-onboarding-verify=""
					>
						<Icon name="play" size={14} />
						{verifying ? "正在验证…" : sendAfterSetup ? "验证并发送" : embeddedInDialog ? "验证并进入主对话" : "开始使用"}
					</Button>
				</div>
			</footer>
		</section>
	);
}
