import { cliSubscriptionBlock, formatCliUsage } from "@leaf/platform/onboarding-concurrency";
import { type CliModelOption } from "@/data/desktop/contracts.ts";
import {
	CLI_LOGIN_COMMANDS,
	filterChatModels,
	selectVerifiedModel,
	getCliInstallCommand,
	getClientFallbackCliModels,
	getSlowCliProbePhaseHint,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { formatDisplayVersion, tildePath } from "@/core/desktop-format.ts";
import { platformCredentialStoreLabel } from "@/data/desktop/platform-ui.ts";
import { OnboardingModelPicker } from "./OnboardingModelPicker.tsx";
import { Badge, Button, Icon, Notice, StatusDot } from "@/ui/desktop/primitives.tsx";
import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";

import {
	ANTIGRAVITY_IDE_ONLY_EXPLANATION,
	getAntigravityInstallCommand,
	buildAntigravityCliGuideCopy,
	formatScanWarnings,
	toolNames,
	cliNeedsLogin,
} from "./onboarding-model.ts";
import type { useOnboardingState } from "./use-onboarding-state.ts";
import type { useCliActions } from "./use-cli-actions.tsx";
import type { useOnboardingLaunch } from "./use-onboarding-launch.ts";

export function LocalEngines({ state, cli, actions }: {
	state: ReturnType<typeof useOnboardingState>;
	cli: ReturnType<typeof useCliActions>;
	actions: ReturnType<typeof useOnboardingLaunch>;
}) {
	const [missingClisExpanded, setMissingClisExpanded] = useState(false);
	const loginPanelId = useId();
	const {
		hostPlatform, scanning, scanSnapshot, scanError, setPrimaryEngine, setSelectedCliModelsById,
		setSelectedLocalModelsById, cliProbes, probeTickNow, cliActions, savedClis, loginPanel, extrasExpanded,
		setExtrasExpanded, guideCopyState, verifying, setVerifyResult, setSubmitError, selectableCodingClis,
		missingClis, unsupportedCodingClis, selectableLocalModels, unavailableLocalModels, getCliLiveState,
		allPrimaryChoices, interactiveCodingClis, activeSavedLocalModel, probingAuthIds, readyCliIds, connectedIds,
		effectivePrimaryEngine, tabStop, primaryCliEntry, cliModel, resolveLocalModelName,
		cliPlan, invalidateLaunch,
	} = state;
	const {
		copyIdeGuide, triggerCliModelProbe, canRunCliAction, isCliActionRunning, runCliAction, renderCliActionPanel, runScan,
	} = cli;
	const {
		selectPrimaryEngine, handleEngineRadioKeyDown, toggleLoginPanel, toggleCli, switchMode, engineNotice,
	} = actions;
	return (
			<div className="ldk-onboard-section" role="tabpanel">
				<div className="ldk-section-head">
					<div className="ldk-section-head-title">
						<span className="ldk-mini-title">可用对话引擎</span>
						{!scanSnapshot ? (
							<span className="ldk-muted">
								支持 Antigravity（反重力） / Claude Code / Codex / Kimi Code / OpenCode / Devin / Ollama
							</span>
						) : null}
					</div>
					<Button variant="ghost" className="ldk-btn-sm" onClick={() => void runScan(true)} busy={scanning} data-onboarding-scan="">
						<Icon name="refresh" size={13} className={scanning ? "ldk-spin" : undefined} />
						{scanning ? "正在扫描…" : "重新扫描"}
					</Button>
				</div>

			{scanError ? (
				<Notice
					tone="danger"
					role="alert"
					title="未能自动检测本机工具"
					action={
						<Button variant="secondary" onClick={() => switchMode("custom_api")}>
							改用自定义 API
						</Button>
					}
				>
					{scanError}
				</Notice>
			) : null}

			{scanning && !scanSnapshot ? (
				<div className="ldk-skeleton-rows" aria-label="正在检测本机对话引擎">
					<span />
					<span />
				</div>
			) : null}

			{scanSnapshot ? (
				<div className="ldk-engine-list-wrap">
					{allPrimaryChoices.length > 0 ? (
						<div className="ldk-engine-list" role={tabStop ? "radiogroup" : "group"} aria-label="主对话引擎">
							{selectableCodingClis.map((cli) => {
								const probe = cliProbes[cli.id];
								const isActionRunning = isCliActionRunning(cli.id);
								const slowProbeHint =
									probe?.loading && probe.startedAt !== null
										? getSlowCliProbePhaseHint(cli.id, Math.max(0, probeTickNow - probe.startedAt))
										: null;
								const {
									liveResult,
									isLiveUnsupported,
									isLiveNotFound,
									isLiveUnavailable,
									isLiveUnauthenticated,
								} = getCliLiveState(cli.id);
								const isSelected = primaryCliEntry?.id === cli.id;
								const isTabStop = tabStop?.id === cli.id;
								const effectiveReady = readyCliIds.has(cli.id);
								const isProbingAuth = probingAuthIds.has(cli.id);
								const needsLogin = !isLiveUnavailable && !isProbingAuth && cliNeedsLogin(cli, liveResult);
								const isExpanded = needsLogin && loginPanel === cli.id;
								const loginLabel = isExpanded ? "收起设置" : "登录设置";
								const hasProbeDiagnostic = liveResult?.timedOut === true || Boolean(liveResult?.diagnosticHints?.length);
								const showDetails = isProbingAuth
									? (isSelected || !effectivePrimaryEngine) && Boolean(slowProbeHint || cliActions[cli.id])
									: needsLogin ? isExpanded
									: isSelected || (!effectivePrimaryEngine && interactiveCodingClis.length === 1 && (!effectiveReady || hasProbeDiagnostic));
								const unconfirmed = !effectiveReady && !isLiveUnauthenticated &&
									(cli.readiness === "unknown" || cli.id === "cli-antigravity");
								const fallbackModels = getClientFallbackCliModels(cli);
								const pickerOptions =
									liveResult && liveResult.models.length > 0 ? liveResult.models : fallbackModels;
								const effectiveDefaultModel =
									liveResult?.defaultModel ??
									cli.configuredModel ??
									pickerOptions.find((m) => m.isDefault)?.id ??
									null;
								const pickerSource =
									liveResult && liveResult.models.length > 0
										? liveResult.source
										: cli.configuredModel
											? "local_config"
											: fallbackModels.length > 0
												? "curated"
												: undefined;
								const plan = cliPlan(cli);
								const connected = connectedIds.includes(cli.id);
								const expiry = Date.parse(liveResult?.subscriptionExpiresAt ?? "");
								const expires = Number.isFinite(expiry) ? new Date(expiry).toISOString().slice(0, 10) : null;
								const readyHint = plan
									? [plan, expires && expires + "到期", effectiveDefaultModel ? "默认 " + effectiveDefaultModel : !expires && "已登录"].filter(Boolean).join(" · ")
									: effectiveDefaultModel ? "默认：" + effectiveDefaultModel : "已检测到本机登录态";
								const usage = liveResult ? formatCliUsage(liveResult) : "";
								const missingDependency = isLiveUnsupported && liveResult?.installationCode === "dependency_missing";
								const subtitle = missingDependency ? "当前运行环境缺少内置适配依赖，无需升级本机 CLI"
									: isLiveUnsupported
										? liveResult?.installationCode === "version_unsupported" ? "当前 CLI 版本过低，升级后即可使用" : "检测到的程序与官方 CLI 不兼容"
									: isLiveNotFound ? "本机尚未安装，可一键安装或在终端配置后重新扫描"
									: isLiveUnavailable ? (liveResult && cliSubscriptionBlock(liveResult) ? usage : "当前没有可用模型")
									: effectiveReady ? [readyHint, usage || (!connected && !probe?.loading && "订阅或余量未确认")].filter(Boolean).join(" · ")
									: probe?.loading ? cli.id === "cli-antigravity" && probe.startedAt !== null && probeTickNow - probe.startedAt > 3000
										? "正在连接 Antigravity（反重力）服务…" : "正在确认登录态与可用模型…"
									: unconfirmed ? "暂未确认本地登录态" : "未检测到登录态，登录后即可调用";
								const tooltipParts = [
									formatDisplayVersion(cli.version ?? liveResult?.version ?? null),
									`程序路径：${tildePath(cli.binaryPath)}`,
									cli.credential?.locator ? `凭证位置：${cli.credential.locator}` : null,
								].filter(Boolean);

								return (
									<div
										key={cli.id}
										className={`ldk-engine-card${isLiveUnavailable ? " ldk-engine-card-guide" : ""}`}
										data-cli-row={cli.id}
										data-engine-card={cli.id}
										data-cli-readiness={
											isLiveUnavailable ? "unsupported" : effectiveReady ? "ready" : isProbingAuth ? "probing" : unconfirmed ? "unknown" : "needs_sign_in"
										}
										data-primary-cli={isSelected ? "true" : "false"}
										data-selected={isSelected ? "true" : "false"}
									>
										<div className="ldk-engine-card-head ldk-cli-head">
											<label className="ldk-cli-name">
												<input type="checkbox" className="ldk-check" aria-label={`接入 ${cli.name}`}
													checked={connected}
													disabled={verifying || isLiveUnavailable || isProbingAuth || needsLogin || (connected && connectedIds.length === 1)}
													onChange={e => toggleCli(cli.id, e.target.checked)} />
												<span className="ldk-engine-name">{cli.name}</span>
											</label>
											<span
												className="ldk-info-tip"
												title={tooltipParts.join(" · ")}
												aria-label={tooltipParts.join("，")}
												data-engine-tooltip={cli.id}
											>
												<Icon name="info" size={14} />
											</span>

											<Badge
												tone={isLiveUnavailable ? "warn" : effectiveReady ? "ok" : "neutral"}
												title={
													missingDependency ? subtitle : isLiveUnavailable
														? liveResult?.note ?? "当前 CLI 版本不兼容或不可用，请升级或检查安装后重试"
														: effectiveReady
															? "已检测到本机登录态，可直接使用"
															: isProbingAuth
																? "正在确认本机登录态与可用模型"
																: isLiveUnauthenticated
																	? "实时探测确认该 CLI 尚未登录，请先在终端完成登录"
																	: cli.note ??
																		`未在常见路径检测到凭证文件（若已通过${platformCredentialStoreLabel(hostPlatform)}登录仍可直接选中）`
												}
											>
												{missingDependency ? "缺少运行组件" : isLiveUnsupported
													? liveResult?.installationCode === "version_unsupported"
														? "需升级"
														: "不兼容"
													: isLiveNotFound
														? "未安装"
														: isLiveUnavailable ? "不可用" : effectiveReady
															? "已就绪"
															: isProbingAuth
																? "检测中"
																: unconfirmed
																	? "待确认"
																	: "需登录"}
											</Badge>
											<span className="ldk-engine-sub" title={subtitle} data-wrap={missingDependency || undefined}>
												{subtitle}
											</span>
											{needsLogin ? (
												<button
													type="button"
													aria-expanded={isExpanded}
													aria-controls={isExpanded ? loginPanelId : undefined}
													aria-label={`${cli.name} ${loginLabel}`}
													data-primary-cli-btn={cli.id}
													className="ldk-cli-default aria-expanded:bg-selected! aria-expanded:text-accent!"
													onClick={() => toggleLoginPanel(cli.id)}
												>
													{loginLabel}
												</button>
											) : (
												<button
													type="button" disabled={isLiveUnavailable || isProbingAuth}
													role={effectiveReady ? "radio" : undefined}
													tabIndex={effectiveReady ? (isTabStop ? 0 : -1) : undefined}
													aria-checked={effectiveReady ? isSelected : undefined}
													aria-current={!effectiveReady && isSelected || undefined}
													aria-label={isProbingAuth ? `正在检测 ${cli.name} 登录态` : `选择 ${cli.name} 作为主对话引擎`}
													data-primary-cli-btn={cli.id} data-primary-engine-btn={effectiveReady ? cli.id : undefined}
													data-selected={isSelected ? "true" : "false"}
													className="ldk-cli-default"
													onClick={() => selectPrimaryEngine({ kind: "cli", id: cli.id })}
													onKeyDown={effectiveReady ? e => handleEngineRadioKeyDown(e, cli.id) : undefined}
												>
													{isSelected ? "默认主对话" : isProbingAuth ? "检测中…" : "设为默认"}
												</button>
											)}
										</div>
										{isLiveUnavailable ? (
											<div className="ldk-engine-guide-body" data-cli-unavailable-guide={cli.id}>
												{!missingDependency ? (
													<p className="ldk-engine-guide-text">
														{liveResult?.note ||
															(isLiveNotFound
																? `当前运行环境未找到 ${cli.name} 可执行文件，请确认安装路径后重新检测。`
																: isLiveUnsupported ? `${cli.name} 当前版本不兼容，请升级官方 CLI 后点击重新检测。` : subtitle)}
													</p>
												) : null}
												<div className="ldk-engine-guide-actions">
													{canRunCliAction && !missingDependency && (isLiveNotFound || isLiveUnsupported) ? (
														<Button
															variant="secondary"
															className="ldk-btn-sm"
															onClick={() => void runCliAction(cli.id, "install")}
															busy={isActionRunning}
															data-cli-install-btn={cli.id}
														>
															{isActionRunning
																? "正在安装…"
																: isLiveUnsupported
																	? "一键升级 CLI"
																	: "一键安装 CLI"}
														</Button>
													) : null}
													<Button
														variant="ghost"
														className="ldk-btn-sm"
														onClick={() => void triggerCliModelProbe(cli.id, true)}
														busy={Boolean(probe?.loading)}
														data-cli-recheck={cli.id}
													>
														<Icon name="refresh" size={13} className={probe?.loading ? "ldk-spin" : undefined} />
														{probe?.loading ? "正在检测…" : "重新检测"}
													</Button>
												</div>
												{renderCliActionPanel(cli.id)}
											</div>
										) : showDetails ? (
											<div className="ldk-engine-card-body" id={isExpanded ? loginPanelId : undefined} data-primary-cli-summary={isSelected ? "" : undefined}>
												<OnboardingModelPicker
													mode="cli"
													engineName={cli.name}
													value={cliModel(cli.id)}
													onChange={(nextModel) => {
														invalidateLaunch();
														setPrimaryEngine({ kind: "cli", id: cli.id });
														setSelectedCliModelsById((prev) =>
															prev[cli.id] === nextModel ? prev : { ...prev, [cli.id]: nextModel },
														);
														setVerifyResult(null);
														setSubmitError(null);
													}}
													options={pickerOptions}
													defaultModel={effectiveDefaultModel}
													loading={Boolean(probe?.loading)}
													source={pickerSource}
													authState={effectiveReady ? liveResult?.authState : unconfirmed ? "unconfirmed" : "unauthenticated"}
													note={liveResult?.note ?? null}
													slowProbeHint={slowProbeHint}
													timedOut={liveResult?.timedOut === true}
													diagnosticHints={liveResult?.diagnosticHints}
													loginCommand={CLI_LOGIN_COMMANDS[cli.id] ?? null}
													onRefresh={() => void triggerCliModelProbe(cli.id, true)}
													onInAppLogin={canRunCliAction ? () => void runCliAction(cli.id, "login") : undefined}
													inAppLoginBusy={isActionRunning}
													actionPanel={renderCliActionPanel(cli.id)}
												/>
											</div>
										) : null}
									</div>
								);
							})}

							{selectableLocalModels.map((rt) => {
								const isSelected = effectivePrimaryEngine?.kind === "local_model" && effectivePrimaryEngine.id === rt.id;
								const isTabStop = tabStop?.id === rt.id;
								const engineName = localModelByRuntimeId(rt.runtime)?.label ?? rt.runtime;
								const chatModelNames = filterChatModels(rt.models.map((m) => m.name));
								const fallbackLocalModel = selectVerifiedModel(chatModelNames) ?? chatModelNames[0] ?? "";
								const savedModelForRt = activeSavedLocalModel?.id === rt.id ? activeSavedLocalModel.model?.trim() : undefined;
								const defaultLocalModel =
									savedModelForRt && chatModelNames.includes(savedModelForRt)
										? savedModelForRt
										: !activeSavedLocalModel && !savedClis?.primary
											? fallbackLocalModel
											: null;
								const modelOptions: CliModelOption[] = chatModelNames.map((name) => ({
									id: name,
									source: "live",
									...(defaultLocalModel && name === defaultLocalModel ? { isDefault: true } : {}),
								}));
								const currentModel = resolveLocalModelName(rt);

								return (
									<div
										key={rt.id}
										className="ldk-engine-card"
										data-local-model-row={rt.id}
										data-engine-card={rt.id}
										data-selected={isSelected ? "true" : "false"}
									>
										<div className="ldk-engine-card-head">
											<button
												type="button"
												role="radio"
												tabIndex={isTabStop ? 0 : -1}
												aria-checked={isSelected}
												aria-label={`选择 ${engineName} 作为主对话引擎`}
												data-primary-engine-btn={rt.id}
												data-selected={isSelected ? "true" : "false"}
												className="ldk-engine-radio-btn"
												onClick={() => selectPrimaryEngine({ kind: "local_model", id: rt.id })}
												onKeyDown={(e) => handleEngineRadioKeyDown(e, rt.id)}
											>
												<span className="ldk-radio-ring" data-checked={isSelected ? "true" : "false"} aria-hidden="true" />
												<span className="ldk-engine-name">{engineName}</span>
												<span className="ldk-engine-sub">
													本地运行中 · {chatModelNames.length} 个可用模型
												</span>
											</button>

											<span
												className="ldk-info-tip"
												title={`服务地址：${rt.endpoint}`}
												aria-label={`服务地址：${rt.endpoint}`}
												data-engine-tooltip={rt.id}
											>
												<Icon name="info" size={14} />
											</span>

											<Badge tone="ok">运行中</Badge>
										</div>

										{isSelected ? (
											<div className="ldk-engine-card-body" data-primary-local-model-summary="">
												<OnboardingModelPicker
													mode="local_model"
													engineName={engineName}
													value={currentModel}
													onChange={(nextModel) => {
														invalidateLaunch();
														setPrimaryEngine({ kind: "local_model", id: rt.id });
														setSelectedLocalModelsById((prev) =>
															prev[rt.id] === nextModel ? prev : { ...prev, [rt.id]: nextModel },
														);
														setVerifyResult(null);
														setSubmitError(null);
													}}
													options={modelOptions}
													defaultModel={defaultLocalModel || null}
													source="live"
												/>
											</div>
										) : null}
									</div>
								);
							})}
						</div>
					) : null}

					{/* Explicit Antigravity IDE-only / missing-CLI card in the main engine area (never hidden in bottom drawer) */}
					{unsupportedCodingClis.length > 0 ? (
						<div className="ldk-ide-guide-list" data-ide-only-section="">
							{unsupportedCodingClis.map((cli) => {
								const isAntigravity = cli.id === "cli-antigravity";
								const displayName = cli.name;
								const installPath = cli.ideInstallPath || cli.binaryPath;
								const guideText = isAntigravity && cli.ideDetected
									? ANTIGRAVITY_IDE_ONLY_EXPLANATION
									: cli.note ||
										`已检测到本机 ${cli.name}，Leaf 需要独立命令行工具才能调用，请先安装并登录后点重新扫描。`;
								const installCmd = isAntigravity
									? getAntigravityInstallCommand(hostPlatform)
									: getCliInstallCommand(cli.id, hostPlatform);
								const copyPayload = isAntigravity
									? buildAntigravityCliGuideCopy(hostPlatform)
									: `请先安装并登录 ${cli.name} 命令行工具，然后回到 Leaf 点击「重新扫描」`;
								const loginCmd = CLI_LOGIN_COMMANDS[cli.id] ?? null;
								const copyStatus = guideCopyState?.cliId === cli.id ? guideCopyState.status : "idle";
								const ideActionRunning = isCliActionRunning(cli.id);

								return (
									<div
										key={cli.id}
										className="ldk-engine-card ldk-engine-card-guide"
										data-ide-only-card={cli.id}
										data-engine-card={cli.id}
										data-cli-readiness="unsupported"
									>
										<div className="ldk-engine-card-head">
											<div className="ldk-engine-static-head">
												<StatusDot tone="amber" />
												<span className="ldk-engine-name">{displayName}</span>
												<span className="ldk-engine-sub">
													{isAntigravity && cli.ideDetected ? "已检测到 Antigravity IDE" : "未检测到独立 CLI"}
												</span>
											</div>

											{installPath ? (
												<span
													className="ldk-info-tip"
													title={`已检测到安装位置：${tildePath(installPath)}`}
													aria-label={`已检测到安装位置：${tildePath(installPath)}`}
													data-engine-tooltip={cli.id}
												>
													<Icon name="info" size={14} />
												</span>
											) : null}

											<Badge tone="warn">需装 CLI</Badge>
										</div>

										<div className="ldk-engine-guide-body">
											<p className="ldk-engine-guide-text">{guideText}</p>
											<div className="ldk-engine-guide-actions">
												{canRunCliAction ? (
													<Button
														variant="secondary"
														className="ldk-btn-sm"
														onClick={() => void runCliAction(cli.id, "install")}
														busy={ideActionRunning}
														data-cli-install-btn={cli.id}
													>
														{ideActionRunning ? "正在安装…" : "一键安装 CLI"}
													</Button>
												) : null}
												{installCmd ? (
													<code className="ldk-guide-code" data-cli-install-cmd={cli.id}>
														{installCmd}
													</code>
												) : null}
												{loginCmd ? (
													<code className="ldk-guide-code" data-cli-login-cmd={cli.id}>
														{loginCmd}
													</code>
												) : null}
												<Button
													variant="secondary"
													className="ldk-btn-sm"
													onClick={() => void copyIdeGuide(cli.id, copyPayload)}
													data-copy-cli-guide={cli.id}
													data-copy-state={copyStatus}
												>
													{copyStatus === "copied"
														? "已复制指引"
														: copyStatus === "failed"
															? "复制失败，请手动复制"
															: "复制安装/登录指引"}
												</Button>
												<Button
													variant="ghost"
													className="ldk-btn-sm"
													onClick={() => void runScan(true)}
													busy={scanning}
													data-ide-rescan={cli.id}
												>
													<Icon name="refresh" size={13} className={scanning ? "ldk-spin" : undefined} />
													{scanning ? "正在扫描…" : "重新扫描"}
												</Button>
											</div>
											{renderCliActionPanel(cli.id)}
										</div>
									</div>
								);
							})}
						</div>
					) : null}

					{!state.containerWithoutCli && missingClis.length > 0 && (
						<div className="ldk-zero-cli-install" data-zero-cli-quick-install="">
							<button type="button" className="ldk-zero-cli-toggle" data-missing-cli-toggle="" aria-expanded={missingClisExpanded} onClick={() => setMissingClisExpanded((value) => !value)}>
								{missingClisExpanded ? "收起未安装的工具" : `查看其他支持的工具（${missingClis.length} 个未安装）`}
							</button>
							{missingClisExpanded && missingClis.map(id => (
							<div key={id} className="ldk-engine-card" data-missing-cli={id}>
								<div className="ldk-zero-cli-install-row">
									<span className="ldk-engine-name">{toolNames[id]}</span>
									<span className="ldk-engine-sub" title="本机尚未安装，可一键安装或在终端配置后重新扫描">本机尚未安装，可一键安装或在终端配置后重新扫描</span>
									<Badge tone="neutral">未安装</Badge>
									{canRunCliAction && <Button variant="secondary" className="ldk-btn-sm" busy={isCliActionRunning(id)}
										onClick={() => void runCliAction(id, "install")} data-cli-install-btn={id}>一键安装</Button>}
								</div>
								{renderCliActionPanel(id)}
							</div>
							))}
						</div>
					)}
					{allPrimaryChoices.length === 0 ? (
						<Notice
							tone="warn"
							role="status"
							title="暂未检测到可用对话引擎"
							action={
								<div className="ldk-notice-actions">
									<Button variant="ghost" className="ldk-btn-sm" onClick={() => void runScan(true)} busy={scanning}>
										重新扫描
									</Button>
									<Button variant="secondary" className="ldk-btn-sm" onClick={() => switchMode("custom_api")}>
										改用自定义 API
									</Button>
								</div>
							}
						>
							{formatScanWarnings(scanSnapshot.warnings)}
							</Notice>
					) : null}
				</div>
			) : null}

			{unavailableLocalModels.length > 0 ? (
				<div className="ldk-extras-disclosure" data-extras-disclosure="">
					<button
						type="button"
						className="ldk-extras-toggle group"
						aria-expanded={extrasExpanded}
						data-extras-toggle=""
						onClick={() => setExtrasExpanded((v) => !v)}
					>
						<ChevronRight size={14} strokeWidth={1.5} aria-hidden="true"
							className="shrink-0 transition-transform duration-150 group-aria-expanded:rotate-90 motion-reduce:transition-none" />
						<span className="ldk-extras-summary">
							未就绪的本地模型服务（{unavailableLocalModels.length}）
						</span>
						<span className="ldk-extras-action">{extrasExpanded ? "收起" : "展开"}</span>
					</button>

					{extrasExpanded ? (
						<div className="ldk-extras-body" data-extras-body="">
							<div className="ldk-mini-group" data-unavailable-local-models="">
								<p className="ldk-mini-title">启动服务并加载对话模型后，请重新扫描。</p>
								{unavailableLocalModels.map((rt) => (
									<div key={rt.id} className="ldk-mini-item ldk-mini-item-static">
										<span className="ldk-mini-name">{localModelByRuntimeId(rt.runtime)?.label ?? rt.runtime}</span>
										<span className="ldk-mini-meta" title={rt.endpoint}>
											{rt.reachable
												? rt.models.length > 0
													? "已启动，但仅检测到非对话模型（如向量模型）"
													: "已启动，尚未拉取可用模型"
												: "当前未启动"}
										</span>
										<Badge tone="neutral">
											{rt.reachable ? (rt.models.length > 0 ? "无对话模型" : "无模型") : "未启动"}
										</Badge>
									</div>
								))}
							</div>
						</div>
					) : null}
				</div>
			) : null}

			{engineNotice ? (
				<div data-primary-cli-blocked={engineNotice.kind}
					className="dark:[--ldk-amber-surface:color-mix(in_srgb,var(--warn)_9%,var(--sheet))] dark:[--ldk-amber-edge:color-mix(in_srgb,var(--warn)_30%,var(--sheet))]
						[&_.ldk-notice]:flex-wrap [&_.ldk-notice]:gap-y-2! @[541px]:[&_.ldk-notice-body]:flex-[1_1_21em] [&_.ldk-notice-action]:max-w-full">
					<Notice
						tone="warn"
						role="status"
						title={engineNotice.title}
						action={
							<div className="ldk-notice-actions">
								<Button
									variant="ghost"
									className="ldk-btn-sm shrink-0 whitespace-nowrap dark:text-ink-2!"
									onClick={() => void runScan(true)}
									busy={scanning}
								>
									重新检测
								</Button>
								<Button variant="secondary" className="ldk-btn-sm shrink-0 whitespace-nowrap" onClick={() => switchMode("custom_api")}>
									改用自定义 API
								</Button>
							</div>
						}
					>
						<span className="dark:text-ink">
							{engineNotice.detail}
							{engineNotice.followUp && <span className="inline-block">{engineNotice.followUp}</span>}
						</span>
					</Notice>
				</div>
			) : null}
		</div>
	);
}
