import { useEffect } from "react";
import { isHostBridgeError, type CliModelsProbeResult, type CliOnboardingActionKind } from "@/data/desktop/contracts.ts";
import { errorMessage } from "@/data/desktop/hooks.ts";
import {
	CLI_LOGIN_COMMANDS,
	cancelCliActionOnGateway,
	filterChatModels,
	fetchCliModelsFromGateway,
	getCliActionStatusFromGateway,
	getCliInstallCommand,
	getDefaultCliProbeTimeoutMs,
	isSupportedPrimaryCliId,
	startCliActionOnGateway,
	submitCliActionInputOnGateway,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { resolveGatewayApiBase } from "@/data/desktop/gateway-live-mappers.ts";
import { copyTextWithFallback } from "@/data/desktop/platform-ui.ts";
import { Icon } from "@/ui/desktop/primitives.tsx";

import { CLI_ACTION_POLL_INTERVAL_MS, CLI_ACTION_POLL_RETRY_DELAYS_MS, CLI_ACTION_POLL_MAX_RETRIES } from "./onboarding-model.ts";
import type { useOnboardingState } from "./use-onboarding-state.ts";

export function useCliActions(state: ReturnType<typeof useOnboardingState>) {
	const {
		hostPlatform, mode, scanning, setScanning, scanSnapshot, setScanSnapshot, setScanError,
		setPrimaryEngine, cliProbes, setCliProbes, cliActions, setCliActions, guideCopyState, setGuideCopyState, alive,
		autoScannedRef, probeAbortControllersRef, probeGenRef, actionPollTimersRef, actionGenRef, pathValidation,
		primaryCliEntry, probeWorkspaceDirRef, invalidateLaunch, bridge, initialSettings, initialSettingsReady,
		onboardingStatus,
	} = state;
	const copyIdeGuide = async (cliId: string, text: string) => {
		const ok = await copyTextWithFallback(text);
		if (!alive.current) return;
		setGuideCopyState({ cliId, status: ok ? "copied" : "failed" });
		if (ok) {
			setTimeout(() => {
				if (alive.current) {
					setGuideCopyState((prev) => (prev?.cliId === cliId && prev.status === "copied" ? null : prev));
				}
			}, 1800);
		}
	};

	const triggerCliModelProbe = async (cliId: string, refresh = false) => {
		// A scan, the active-card effect, and settings hydration can all request
		// the same initial probe in one render turn. Reuse the in-flight request
		// unless the user explicitly asked for a fresh probe.
		if (!refresh && (probeAbortControllersRef.current.has(cliId) || cliProbes[cliId]?.loading || cliProbes[cliId]?.result)) return;
		probeAbortControllersRef.current.get(cliId)?.abort();
		const controller = new AbortController();
		probeAbortControllersRef.current.set(cliId, controller);
		const probeGen = (probeGenRef.current.get(cliId) ?? 0) + 1;
		probeGenRef.current.set(cliId, probeGen);
		const startedAt = Date.now();
		const timeoutMs = getDefaultCliProbeTimeoutMs(cliId);

		setCliProbes((prev) => ({
			...prev,
			[cliId]: {
				loading: true,
				startedAt,
				// A fresh scan may require login again. Do not reuse a previous positive probe.
				result: refresh && prev[cliId]?.result?.authState === "authenticated" ? null : prev[cliId]?.result ?? null,
			},
		}));

		try {
			const wsDir = probeWorkspaceDirRef.current;
			let probed: CliModelsProbeResult | null = null;
			if (bridge.fetchCliModels) {
				probed = await bridge.fetchCliModels({
					cliId,
					workspaceDir: wsDir,
					refresh,
					timeoutMs,
					signal: controller.signal,
				});
			} else if (bridge.kind !== "mock" && typeof fetch === "function") {
				const base = resolveGatewayApiBase();
				probed = await fetchCliModelsFromGateway(
					{
						cliId,
						workspaceDir: wsDir,
						refresh,
						timeoutMs,
						signal: controller.signal,
					},
					{
						fetchImpl: fetch.bind(globalThis),
						urlFor: (p) => `${base}${p}`,
					},
				);
			}
			if (!alive.current || controller.signal.aborted || probeGenRef.current.get(cliId) !== probeGen) return;
			const resolvedResult: CliModelsProbeResult | null =
				probed ??
				({
					ok: false,
					cliId,
					source: "curated",
					authState: "unknown",
					defaultModel: null,
					models: [],
					cached: false,
					timedOut: true,
					diagnosticHints:
						cliId === "cli-antigravity"
							? [
									"首次运行 agy 会自动解压约 1 GB 运行时组件（Windows 首次约需 30–60 秒），解压完成后点击「重新检测」通常会快速返回。",
									"若持续超时，请排查本机异常 IPv6 导致 Google 连接卡死，或点击「应用内登录」确认登录状态。",
								]
							: ["请确认本地 Leaf 服务正在运行，然后点击「重新检测」重试。"],
					latencyMs: Math.max(1, Date.now() - startedAt),
					note:
						cliId === "cli-antigravity"
							? "暂未能获取 Antigravity（agy）模型列表（可能正在首次解压或受异常 IPv6 影响），请稍候点击「重新检测」。"
							: "暂无法连接本地模型探测服务，请点击「重新检测」重试。",
				} satisfies CliModelsProbeResult);
			setCliProbes((prev) => ({
				...prev,
				[cliId]: { loading: false, startedAt: null, result: resolvedResult },
			}));
		} catch {
			if (!alive.current || controller.signal.aborted || probeGenRef.current.get(cliId) !== probeGen) return;
			setCliProbes((prev) => ({
				...prev,
				[cliId]: {
					loading: false,
					startedAt: null,
					result: prev[cliId]?.result ?? {
						ok: false,
						cliId,
						source: "curated",
						authState: "unknown",
						defaultModel: null,
						models: [],
						cached: false,
						timedOut: true,
						latencyMs: Math.max(1, Date.now() - startedAt),
						note: "实时模型探测异常，请点击「重新检测」重试。",
					},
				},
			}));
		} finally {
			if (probeAbortControllersRef.current.get(cliId) === controller) {
				probeAbortControllersRef.current.delete(cliId);
			}
		}
	};

	const canRunCliAction =
		(bridge.kind !== "gateway" || onboardingStatus !== undefined) && !onboardingStatus?.containerIsolated &&
		(Boolean(bridge.startCliAction) || (bridge.kind !== "mock" && typeof fetch === "function"));

	const clearActionPollTimer = (cliId: string) => {
		const existing = actionPollTimersRef.current.get(cliId);
		if (existing !== undefined) {
			clearTimeout(existing);
			actionPollTimersRef.current.delete(cliId);
		}
	};

	const handleCliActionSucceeded = (cliId: string) => {
		void runScan(true);
		void triggerCliModelProbe(cliId, true);
	};

	const isCliActionRunning = (cliId: string): boolean => {
		const st = cliActions[cliId];
		return Boolean(st?.starting) || (st?.job?.status === "running" && st?.polling === true);
	};

	const resolveCliActionStatusFetcher = (jobId: string) =>
		bridge.getCliActionStatus
			? () => bridge.getCliActionStatus!(jobId)
			: bridge.kind !== "mock" && typeof fetch === "function"
				? () => {
						const base = resolveGatewayApiBase();
						return getCliActionStatusFromGateway(jobId, {
							fetchImpl: fetch.bind(globalThis),
							urlFor: (p) => `${base}${p}`,
						});
					}
				: null;

	const pollCliActionUntilDone = (cliId: string, jobId: string, gen: number, consecutiveErrors = 0) => {
		clearActionPollTimer(cliId);
		const delayMs =
			consecutiveErrors > 0
				? (CLI_ACTION_POLL_RETRY_DELAYS_MS[
						Math.min(consecutiveErrors - 1, CLI_ACTION_POLL_RETRY_DELAYS_MS.length - 1)
					] ?? CLI_ACTION_POLL_INTERVAL_MS)
				: CLI_ACTION_POLL_INTERVAL_MS;
		const timer = setTimeout(() => {
			void (async () => {
				actionPollTimersRef.current.delete(cliId);
				if (!alive.current || actionGenRef.current.get(cliId) !== gen) return;
				const fetchStatus = resolveCliActionStatusFetcher(jobId);
				if (!fetchStatus) {
					setCliActions((prev) => {
						const prevJob = prev[cliId]?.job ?? null;
						return {
							...prev,
							[cliId]: {
								job: prevJob ? { ...prevJob, status: "failed", finishedAt: new Date().toISOString() } : null,
								starting: false,
								polling: false,
								pollInterrupted: false,
								error: "状态同步暂时中断，请点击重试",
							},
						};
					});
					return;
				}
				let scheduledNext = false;
				try {
					const job = await fetchStatus();
					if (!alive.current || actionGenRef.current.get(cliId) !== gen) return;
					const stillRunning = job.status === "running";
					setCliActions((prev) => ({
						...prev,
						[cliId]: {
							...(stillRunning ? prev[cliId] : {}),
							job,
							starting: false,
							polling: stillRunning,
							pollInterrupted: false,
							error: null,
						},
					}));
					if (stillRunning) {
						scheduledNext = true;
						pollCliActionUntilDone(cliId, job.jobId, gen, 0);
					} else if (job.status === "succeeded") {
						handleCliActionSucceeded(cliId);
					}
				} catch (err) {
					if (!alive.current || actionGenRef.current.get(cliId) !== gen) return;
					const nonRetryable =
						isHostBridgeError(err) && (err.code === "not_found" || err.code === "fail_closed");
					const nextErrors = consecutiveErrors + 1;
					if (!nonRetryable && nextErrors <= CLI_ACTION_POLL_MAX_RETRIES) {
						scheduledNext = true;
						setCliActions((prev) => ({
							...prev,
							[cliId]: {
								...prev[cliId],
								job: prev[cliId]?.job ?? null,
								starting: false,
								polling: true,
								pollInterrupted: false,
								error: `正在自动重试（${nextErrors}/${CLI_ACTION_POLL_MAX_RETRIES}）…`,
							},
						}));
						pollCliActionUntilDone(cliId, jobId, gen, nextErrors);
						return;
					}
					if (!nonRetryable) {
						setCliActions((prev) => {
							const prevJob = prev[cliId]?.job ?? null;
							return {
								...prev,
								[cliId]: {
									...prev[cliId],
									job: prevJob,
									starting: false,
									polling: false,
									pollInterrupted: true,
									error: "状态同步暂时中断，请点击重试",
								},
							};
						});
						return;
					}
					setCliActions((prev) => {
						const prevJob = prev[cliId]?.job ?? null;
						return {
							...prev,
							[cliId]: {
								job: prevJob ? { ...prevJob, status: "failed", finishedAt: new Date().toISOString() } : null,
								starting: false,
								polling: false,
								pollInterrupted: false,
								error: "状态同步暂时中断，请点击重试",
							},
						};
					});
				} finally {
					if (!scheduledNext && alive.current && actionGenRef.current.get(cliId) === gen) {
						clearActionPollTimer(cliId);
						setCliActions((prev) => {
							const cur = prev[cliId];
							if (!cur || cur.pollInterrupted) return prev;
							if (!cur.starting && !cur.polling && cur.job?.status !== "running") return prev;
							return {
								...prev,
								[cliId]: {
									...cur,
									job:
										cur.job && cur.job.status === "running"
											? { ...cur.job, status: "failed", finishedAt: new Date().toISOString() }
											: cur.job,
									starting: false,
									polling: false,
								},
							};
						});
					}
				}
			})();
		}, delayMs);
		actionPollTimersRef.current.set(cliId, timer);
	};

	const runCliAction = async (cliId: string, action: CliOnboardingActionKind) => {
		if (!canRunCliAction) return;
		const existing = cliActions[cliId];
		const resumableJob =
			existing?.pollInterrupted &&
			existing.job &&
			existing.job.status === "running" &&
			existing.job.action === action
				? existing.job
				: null;

		const nextGen = (actionGenRef.current.get(cliId) ?? 0) + 1;
		actionGenRef.current.set(cliId, nextGen);
		clearActionPollTimer(cliId);

		if (resumableJob) {
			const fetchStatus = resolveCliActionStatusFetcher(resumableJob.jobId);
			if (fetchStatus) {
				setCliActions((prev) => ({
					...prev,
					[cliId]: {
						...prev[cliId],
						job: resumableJob,
						starting: false,
						polling: true,
						pollInterrupted: false,
						error: null,
					},
				}));
				try {
					const probed = await fetchStatus();
					if (!alive.current || actionGenRef.current.get(cliId) !== nextGen) return;
					if (probed.status === "running") {
						setCliActions((prev) => ({
							...prev,
							[cliId]: {
								...prev[cliId],
								job: probed,
								starting: false,
								polling: true,
								pollInterrupted: false,
								error: null,
							},
						}));
						pollCliActionUntilDone(cliId, probed.jobId, nextGen, 0);
						return;
					}
					if (probed.status === "succeeded") {
						setCliActions((prev) => ({
							...prev,
							[cliId]: {
								job: probed,
								starting: false,
								polling: false,
								pollInterrupted: false,
								error: null,
							},
						}));
						handleCliActionSucceeded(cliId);
						return;
					}
					// Terminal `failed` or `cancelled`: fall through to spawn a fresh CLI action below.
				} catch (probeErr) {
					if (!alive.current || actionGenRef.current.get(cliId) !== nextGen) return;
					const gone =
						isHostBridgeError(probeErr) &&
						(probeErr.code === "not_found" || probeErr.code === "fail_closed");
					if (!gone) {
						setCliActions((prev) => ({
							...prev,
							[cliId]: {
								...prev[cliId],
								job: resumableJob,
								starting: false,
								polling: false,
								pollInterrupted: true,
								error: "状态同步暂时中断，请点击重试",
							},
						}));
						return;
					}
					// `not_found` / `fail_closed`: server dropped or rejected prior job; fall through to start fresh.
				}
			}
		}

		setCliActions((prev) => ({
			...prev,
			[cliId]: {
				job: prev[cliId]?.job ?? null,
				starting: true,
				polling: false,
				pollInterrupted: false,
				error: null,
			},
		}));

		try {
			const wsDir = pathValidation.valid ? pathValidation.normalized : undefined;
			const job = bridge.startCliAction
				? await bridge.startCliAction({ cliId, action, workspaceDir: wsDir })
				: await startCliActionOnGateway(
						{ cliId, action, workspaceDir: wsDir },
						{
							fetchImpl: fetch.bind(globalThis),
							urlFor: (p) => `${resolveGatewayApiBase()}${p}`,
						},
					);
			if (!alive.current || actionGenRef.current.get(cliId) !== nextGen) return;
			const stillRunning = job.status === "running";
			setCliActions((prev) => ({
				...prev,
				[cliId]: { job, starting: false, polling: stillRunning, pollInterrupted: false, error: null },
			}));
			if (stillRunning) {
				pollCliActionUntilDone(cliId, job.jobId, nextGen, 0);
			} else if (job.status === "succeeded") {
				handleCliActionSucceeded(cliId);
			}
		} catch (err) {
			if (!alive.current || actionGenRef.current.get(cliId) !== nextGen) return;
			setCliActions((prev) => ({
				...prev,
				[cliId]: { job: null, starting: false, polling: false, pollInterrupted: false, error: errorMessage(err) },
			}));
		}
	};

	const submitCliActionInput = async (cliId: string) => {
		const cur = cliActions[cliId];
		const currentJob = cur?.job;
		const draft = cur?.inputDraft?.trim() ?? "";
		if (!currentJob || currentJob.status !== "running" || !draft) return;
		setCliActions((prev) => ({
			...prev,
			[cliId]: {
				...(prev[cliId] ?? { job: currentJob, starting: false, polling: true, error: null }),
				submittingInput: true,
				inputError: null,
			},
		}));
		try {
			const updated = bridge.submitCliActionInput
				? await bridge.submitCliActionInput(currentJob.jobId, draft)
				: await submitCliActionInputOnGateway(currentJob.jobId, draft, {
						fetchImpl: fetch.bind(globalThis),
						urlFor: (p) => `${resolveGatewayApiBase()}${p}`,
					});
			if (!alive.current) return;
			setCliActions((prev) => ({
				...prev,
				[cliId]: {
					...(prev[cliId] ?? { job: updated, starting: false, polling: updated.status === "running", error: null }),
					job: updated,
					polling: updated.status === "running",
					submittingInput: false,
					inputDraft: "",
					inputError: null,
				},
			}));
			if (updated.status === "succeeded") {
				clearActionPollTimer(cliId);
				handleCliActionSucceeded(cliId);
			}
		} catch (err) {
			if (!alive.current) return;
			setCliActions((prev) => ({
				...prev,
				[cliId]: {
					...(prev[cliId] ?? { job: currentJob, starting: false, polling: true, error: null }),
					submittingInput: false,
					inputError: errorMessage(err),
				},
			}));
		}
	};

	const cancelCliAction = async (cliId: string) => {
		const currentJob = cliActions[cliId]?.job;
		if (!currentJob || currentJob.status !== "running") return;
		clearActionPollTimer(cliId);
		const nextGen = (actionGenRef.current.get(cliId) ?? 0) + 1;
		actionGenRef.current.set(cliId, nextGen);
		try {
			const cancelled = bridge.cancelCliAction
				? await bridge.cancelCliAction(currentJob.jobId)
				: bridge.kind !== "mock" && typeof fetch === "function"
					? await cancelCliActionOnGateway(currentJob.jobId, {
							fetchImpl: fetch.bind(globalThis),
							urlFor: (p) => `${resolveGatewayApiBase()}${p}`,
						})
					: { ...currentJob, status: "cancelled" as const, message: "已取消当前操作" };
			if (!alive.current) return;
			setCliActions((prev) => ({
				...prev,
				[cliId]: { job: cancelled, starting: false, polling: false, error: null },
			}));
		} catch (err) {
			if (!alive.current) return;
			setCliActions((prev) => ({
				...prev,
				[cliId]: {
					job: { ...currentJob, status: "failed", finishedAt: new Date().toISOString() },
					starting: false,
					polling: false,
					error: errorMessage(err),
				},
			}));
		}
	};

	const renderCliActionPanel = (cliId: string) => {
		const state = cliActions[cliId];
		if (!state || (!state.starting && !state.job && !state.error)) return null;
		const job = state.job;
		const status =
			state.starting || (job?.status === "running" && state.polling)
				? "running"
				: state.pollInterrupted
					? "interrupted"
					: job?.status === "succeeded" || job?.status === "cancelled"
						? job.status
						: "failed";
		const fallbackCmd =
			job?.fallbackCommand ||
			(job?.action === "login" ? CLI_LOGIN_COMMANDS[cliId] : getCliInstallCommand(cliId, hostPlatform)) ||
			"";
		const copyKey = `action-fallback:${cliId}`;
		const copyStatus = guideCopyState?.cliId === copyKey ? guideCopyState.status : "idle";

		return (
			<div
				className={`ldk-cli-action-panel ldk-cli-action-${status === "interrupted" ? "failed" : status}`}
				role="status"
				data-cli-action-panel={cliId}
				data-cli-action-status={status}
			>
				<div className="ldk-cli-action-head">
					<span className="ldk-cli-action-msg">
						{status === "running" ? <Icon name="refresh" size={12} className="ldk-spin" /> : null}
						{status === "succeeded" ? <Icon name="check" size={12} /> : null}
						{state.error || job?.message || "正在执行应用内引导操作…"}
					</span>
					{status === "running" && job ? (
						<button
							type="button"
							className="ldk-link-btn"
							data-cli-action-cancel={cliId}
							onClick={() => void cancelCliAction(cliId)}
						>
							取消
						</button>
					) : null}
				</div>

				{job?.authUrl ? (
					<div className="ldk-cli-action-auth-url">
						<span>如浏览器未自动打开，请点击授权链接：</span>
						<a href={job.authUrl} target="_blank" rel="noopener noreferrer" data-cli-action-auth-url={cliId}>
							{job.authUrl}
						</a>
					</div>
				) : null}

				{job?.deviceCode ? (
					<div className="ldk-cli-action-device-code" data-cli-action-device-code-box={cliId}>
						<span>一次性设备码（请在授权页面输入）：</span>
						<code className="ldk-guide-code" data-cli-action-device-code={cliId}>
							{job.deviceCode}
						</code>
						<button
							type="button"
							className="ldk-link-btn"
							data-cli-action-copy-device-code={cliId}
							onClick={() => void copyIdeGuide(`action-device-code:${cliId}`, job.deviceCode ?? "")}
						>
							{guideCopyState?.cliId === `action-device-code:${cliId}` && guideCopyState.status === "copied"
								? "已复制"
								: guideCopyState?.cliId === `action-device-code:${cliId}` && guideCopyState.status === "failed"
									? "复制失败"
									: "复制设备码"}
						</button>
					</div>
				) : null}

				{status === "running" && job?.awaitingInput ? (
					<div className="ldk-cli-action-input-row" data-cli-action-input-box={cliId}>
						<input
							type="text"
							className="ldk-input"
							data-cli-action-input={cliId}
							value={state.inputDraft ?? ""}
							disabled={state.submittingInput === true}
							placeholder="粘贴授权码或登录跳转后的完整 URL"
							onChange={(e) => {
								const nextVal = e.target.value;
								setCliActions((prev) => ({
									...prev,
									[cliId]: {
										...(prev[cliId] ?? state),
										inputDraft: nextVal,
										inputError: null,
									},
								}));
							}}
							onKeyDown={(e) => {
								if (
									e.nativeEvent.isComposing ||
									(e as unknown as { isComposing?: boolean }).isComposing ||
									e.keyCode === 229 ||
									e.nativeEvent.keyCode === 229 ||
									e.key === "Process"
								) {
									return;
								}
								if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
									e.preventDefault();
									void submitCliActionInput(cliId);
								}
							}}
						/>
						<button
							type="button"
							className="ldk-link-btn"
							data-cli-action-submit-input={cliId}
							disabled={state.submittingInput === true || !(state.inputDraft?.trim())}
							onClick={() => void submitCliActionInput(cliId)}
						>
							{state.submittingInput ? "提交中…" : "提交授权码"}
						</button>
						{state.inputError ? (
							<span className="ldk-cli-action-input-err" role="alert">
								{state.inputError}
							</span>
						) : null}
					</div>
				) : null}

				{job && job.outputTail.length > 0 ? (
					<pre className="ldk-cli-action-log" data-cli-action-log={cliId}>
						{job.outputTail.slice(-6).join("\n")}
					</pre>
				) : null}

				{(status === "failed" || status === "cancelled" || status === "interrupted") && fallbackCmd ? (
					<div className="ldk-cli-action-fallback" data-cli-action-fallback={cliId}>
						<span className="ldk-muted">手动回退命令：</span>
						<code className="ldk-guide-code">{fallbackCmd}</code>
						<button
							type="button"
							className="ldk-link-btn"
							data-cli-action-copy-fallback={cliId}
							onClick={() => void copyIdeGuide(copyKey, fallbackCmd)}
						>
							{copyStatus === "copied" ? "已复制" : copyStatus === "failed" ? "复制失败" : "复制命令"}
						</button>
						{job ? (
							<button
								type="button"
								className="ldk-link-btn"
								data-cli-action-retry={cliId}
								onClick={() => void runCliAction(cliId, job.action)}
							>
								重试
							</button>
						) : null}
					</div>
				) : null}
			</div>
		);
	};

	// Trigger L1 async model catalog probe whenever a CLI card becomes active (never blocks UI)
	const activePrimaryCliId = primaryCliEntry?.id ?? null;
	useEffect(() => {
		if (mode !== "local_tools" || !activePrimaryCliId || primaryCliEntry?.readiness === "needs_sign_in") return;
		const existing = cliProbes[activePrimaryCliId];
		if (existing?.loading || existing?.result) return;
		void triggerCliModelProbe(activePrimaryCliId, false);
	}, [mode, activePrimaryCliId, primaryCliEntry?.readiness]);

	const runScan = async (isManualRefresh = false) => {
		if (isManualRefresh) invalidateLaunch();
		setScanning(true);
		setScanError(null);
		try {
			const reuseSettings = !isManualRefresh && bridge.kind === "gateway" && initialSettings;
			const quick = !isManualRefresh && !scanSnapshot;
			const scanOpts =
				reuseSettings || quick
					? { ...(reuseSettings ? { initialSettings } : {}), ...(quick ? { quick: true } : {}) }
					: undefined;
			const snap = await bridge.scanLocalTools(scanOpts);
			if (!alive.current) return;
			setScanSnapshot(snap);
			const supported = snap.codingClis.filter(
				(c) => isSupportedPrimaryCliId(c.id) && c.readiness !== "unsupported",
			);
			const usableLocals = snap.localModels.filter(
				(m) => m.reachable && filterChatModels(m.models.map((item) => item.name)).length > 0,
			);
			// Preserve explicit user choice only if still discovered; otherwise let `effectivePrimaryEngine`
			// dynamically prefer healthy engines as parallel L1 pre-probes resolve.
			setPrimaryEngine((prev) => {
				if (
					prev &&
					((prev.kind === "cli" && supported.some((c) => c.id === prev.id)) ||
						(prev.kind === "local_model" && usableLocals.some((m) => m.id === prev.id)))
				) {
					return prev;
				}
				return null;
			});
			// A ready CLI may still have uncached model and subscription metadata.
			// Probe each detected tool once per scan, without blocking the first screen.
			if (initialSettingsReady && (bridge.fetchCliModels || (bridge.kind !== "mock" && typeof fetch === "function"))) {
				for (const cli of supported) {
					if (cli.readiness !== "needs_sign_in" || isManualRefresh) void triggerCliModelProbe(cli.id, isManualRefresh);
				}
			}
		} catch (err) {
			if (!alive.current) return;
			setScanError(errorMessage(err));
		} finally {
			if (alive.current) setScanning(false);
		}
	};

	// The inventory may render before a deferred settings read resolves, but do
	// not spend model-probe work on a transient default selection. Probe the
	// already-rendered tools once the saved setup has been hydrated.
	useEffect(() => {
		if (!initialSettingsReady || !scanSnapshot) return;
		const supported = scanSnapshot.codingClis.filter(
			(c) => isSupportedPrimaryCliId(c.id) && c.readiness !== "unsupported",
		);
		if (!bridge.fetchCliModels && (bridge.kind === "mock" || typeof fetch !== "function")) return;
		for (const cli of supported) {
			if (cli.readiness !== "needs_sign_in") void triggerCliModelProbe(cli.id, false);
		}
	}, [initialSettingsReady, scanSnapshot]);

	// Auto-scan once on mount in local_tools mode so user sees engines immediately
	useEffect(() => {
		if (mode === "local_tools" && !scanSnapshot && !scanning && !autoScannedRef.current) {
			autoScannedRef.current = true;
			void runScan();
		}
	}, [mode]);

	return {
		copyIdeGuide, triggerCliModelProbe, canRunCliAction, isCliActionRunning, runCliAction, renderCliActionPanel, runScan,
	};
}
