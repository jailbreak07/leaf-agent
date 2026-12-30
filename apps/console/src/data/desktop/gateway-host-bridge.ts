/**
 * Live Gateway HTTP + SSE implementation of LeafDesktopHostBridge.
 * Always reflects authoritative Gateway responses; throws `HostBridgeError("unavailable", ...)`
 * when unreachable (never fabricates live state or persists raw secrets to `/api/settings`).
 */
import {
	HostBridgeError,
	type CapabilityConfig,
	type CapabilityConfigPatch,
	type LeafDesktopHostBridge,
	type NodeRuntimeStatus,
	type NodeScanSnapshot,
	type OnboardingCompleteRequest,
	type OnboardingStatus,
} from "./contracts.ts";
import {
	buildConfigFromLive,
	computeOnboardingStatus,
	parseOnboardingStatusWire,
	primaryNode,
	resolveGatewayApiBase,
	type ExtendedOnboardingStatus,
	type WireNodesResponse,
	type WireResourcesResponse,
	type WireSettingsResponse,
} from "./gateway-live-mappers.ts";
import {
	CLIENT_CURATED_CLI_MODELS,
	buildOnboardingSettingsPatch,
	buildScanSnapshotFromLive,
	cancelCliActionOnGateway,
	cliImportRuntimePatch,
	fetchCliModelsFromGateway,
	getCliActionStatusFromGateway,
	isNonChatModelId,
	normalizeLocalModelEndpoint,
	persistCustomApiCredential,
	resolvePrimaryCodingCliRuntime,
	runGatewayConnectivityCheck,
	sanitizeLocalToolImports,
	selectVerifiedModel,
	startCliActionOnGateway,
	submitCliActionInputOnGateway,
	type WireOnboardingLocalToolsResponse,
} from "./gateway-onboarding-client.ts";
import { notifyAuthIf401 } from "../api.ts";
import { redactSecretLike } from "./secrets.ts";
import { createPairingMethods } from "./gateway-pairing.ts";
import { scanSelection } from "./gateway-scan.ts";
import { createGatewayEvents } from "./gateway-events.ts";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";

const ACTIVE_GATEWAY_ACTOR_STATUSES = new Set(["running"]);
interface ActivityPage {
	agents: Array<{ id: string; kind: string; status: string; hasQueuedInput?: number | boolean }>;
	more?: boolean;
	nextCursor?: string | null;
}

interface AbortResponse {
	ok: boolean;
	nodeCancelled?: boolean;
	interrupted?: boolean;
	cancelled?: number;
	interruptedCount?: number;
	data?: { interrupted?: boolean; reason?: string; cancelled?: number; fenced?: number };
}

export interface GatewayHostBridgeOptions {
	/** Optional explicit Gateway base URL (defaults to `<meta name="leaf-api-base">` or same-origin `""`). */
	apiBase?: string;
	/** Injectable fetch implementation for tests or custom transports. */
	fetchImpl?: typeof fetch;
	/** Injectable EventSource constructor (disabled when null). */
	eventSourceImpl?: (typeof EventSource) | null;
	/** Optional connectivity check server timeout budget in ms (clamped to 300..5000ms, default 3000ms). */
	connectivityTimeoutMs?: number;
	/** SSE `ping` / frame inactivity watchdog timeout in ms (default 37500ms = 2.5x 15s Gateway ping). */
	sseHeartbeatTimeoutMs?: number;
	/** Delayed follow-up wake reconnect probe in ms for TUN/virtual NICs where `navigator.onLine` stays true (default 2000ms). */
	wakeFollowUpDelayMs?: number;
}

export function createGatewayHostBridge(
	options: GatewayHostBridgeOptions = {},
	nativeScan?: LeafDesktopHostBridge["scanLocalTools"],
): LeafDesktopHostBridge {
	const base = resolveGatewayApiBase(options.apiBase);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
	const connectivityTimeoutMs = Math.max(300, Math.min(5000, options.connectivityTimeoutMs ?? 3000));
	let onboardingCompleteGeneration = 0;
	let activeOnboardingCompleteAbort: AbortController | null = null;

	const urlFor = (p: string) => `${base}${p.startsWith("/") ? p : `/${p}`}`;

	const requestJson = async <T>(
		p: string,
		init?: { method?: string; body?: unknown; signal?: AbortSignal },
	): Promise<T> => {
		if (init?.signal?.aborted) {
			throw new HostBridgeError("unavailable", "请求已取消");
		}
		const method = (init?.method ?? "GET").toUpperCase();
		const targetUrl = urlFor(p);
		const headers: Record<string, string> = {
			accept: "application/json",
			...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
		};
		if (method !== "GET") {
			try {
				const dbEpoch = globalThis.localStorage?.getItem("leaf.workspace.dbEpoch");
				if (dbEpoch) headers["x-leaf-db-epoch"] = dbEpoch;
			} catch {
				// storage can be unavailable in embedded or privacy modes
			}
		}
		let res: Response;
		try {
			res = await fetchImpl(targetUrl, {
				method,
				credentials: "include",
				signal: init?.signal,
				headers,
				body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
			});
		} catch (err) {
			if (init?.signal?.aborted) throw new HostBridgeError("unavailable", "请求已取消");
			throw new HostBridgeError(
				"unavailable",
				`无法连接到 Leaf Gateway（${redactSecretLike(err instanceof Error ? err.message : "网络不可达")}）`,
			);
		}
		if (init?.signal?.aborted) {
			throw new HostBridgeError("unavailable", "请求已取消");
		}

		const contentType = res.headers.get("content-type") ?? "";
		const payload = contentType.includes("application/json")
			? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
			: null;
		if (init?.signal?.aborted) {
			throw new HostBridgeError("unavailable", "请求已取消");
		}

		if (!res.ok) {
			const msg =
				typeof payload?.error === "string"
					? payload.error
					: typeof payload?.message === "string"
						? payload.message
						: typeof payload?.reason === "string"
							? payload.reason
							: `Gateway 请求失败（HTTP ${res.status}）`;
			notifyAuthIf401(res.status, targetUrl, redactSecretLike(msg));
			if (res.status === 404) throw new HostBridgeError("not_found", redactSecretLike(msg));
			throw new HostBridgeError("unavailable", redactSecretLike(msg));
		}
		if (!payload || typeof payload !== "object") {
			throw new HostBridgeError("fail_closed", "Leaf 服务返回的数据格式异常，请刷新后重试。");
		}
		return payload as T;
	};

	const { emit, subscribe } = createGatewayEvents(options, urlFor, requestJson, () => bridge.getCapabilityConfig());
	const syncExecutionHold = async (reason: "panic_stop" | "node_paused" | "desktop_execution_gate") => {
		try {
			const result = await requestJson<{ ok: boolean }>("/api/desktop/update-drain", {
				method: "PUT",
				body: { draining: reason !== "desktop_execution_gate", reason },
				signal: AbortSignal.timeout(3000),
			});
			if (result.ok !== true) throw new HostBridgeError("fail_closed", "Leaf 服务返回的数据格式异常，请刷新后重试。");
		} catch (err) {
			// Gateways predating the desktop execution hook only support persisted settings.
			if (!(err instanceof HostBridgeError && err.code === "not_found")) throw err;
		}
	};

	const abortActiveLocalActors = async (reason: string) => {
		const targets = new Map<string, "interrupt" | "stop">();
		const cursors = new Set<string>();
		const params = new URLSearchParams({ activeOnly: "1", view: "activity" });
		let complete = true;
		// Keep targets already found if a later page is unavailable or has an invalid cursor.
		const signal = AbortSignal.timeout(5000);
		while (true) {
			const response = await requestJson<ActivityPage | ActivityPage["agents"]>(`/api/agents?${params}`, { signal }).catch(() => null);
			const page = Array.isArray(response) ? { agents: response } : response;
			if (!page || !Array.isArray(page.agents)) {
				complete = false;
				break;
			}
			for (const actor of page.agents) {
				if (typeof actor?.id !== "string" || !actor.id.trim() || typeof actor.status !== "string") {
					complete = false;
					continue;
				}
				const id = actor.id.trim();
				const status = actor.status.trim().toLowerCase();
				const queued = actor.hasQueuedInput === true || actor.hasQueuedInput === 1;
				const running = ACTIVE_GATEWAY_ACTOR_STATUSES.has(status);
				const kind = typeof actor.kind === "string" ? actor.kind.trim().toLowerCase() : "";
				const coordinator = kind === "root" || id === "root";
				if (status === "idle" && queued) targets.set(id, "interrupt");
				else if (coordinator) {
					if (running || (status === "waiting" && queued)) targets.set(id, "interrupt");
				} else if (running || status === "waiting") targets.set(id, "stop");
			}
			if (!page.more) break;
			const cursor = page.nextCursor;
			if (typeof cursor !== "string" || !cursor.trim() || cursors.has(cursor)) {
				complete = false;
				break;
			}
			cursors.add(cursor);
			params.set("cursor", cursor);
		}

		const stopSignal = AbortSignal.timeout(5000);
		const results = await Promise.all(Array.from(targets, async ([id, action]) => {
			const result = await requestJson<AbortResponse>(`/api/agents/${encodeURIComponent(id)}/${action}`, {
				method: "POST", body: { reason }, signal: stopSignal,
			}).catch(() => null);
			if (result?.ok !== true) return false;
			if (
				action === "stop" ||
				result.nodeCancelled === true ||
				result.interrupted === true ||
				result.data?.interrupted === true ||
				(result.interruptedCount ?? 0) > 0 ||
				result.data?.reason === "no_active_turn"
			) {
				return true;
			}
			if (
				(result.cancelled ?? 0) > 0 ||
				(result.data?.cancelled ?? 0) > 0 ||
				(result.data?.fenced ?? 0) > 0
			) {
				return true;
			}
			return false;
		}));
		return complete && results.every(Boolean);
	};

	let lastScanSnapshot: NodeScanSnapshot | null = null;

	const bridge: LeafDesktopHostBridge = {
		kind: "gateway",

		async scanLocalTools(opts): Promise<NodeScanSnapshot> {
			const started = Date.now();
			const settingsRequest = Promise.resolve(opts?.initialSettings).catch(() => undefined).then((settings) =>
				settings ? { settings } : requestJson<WireSettingsResponse>("/api/settings", { signal: opts?.signal }).catch(() => ({})),
			);
			if (nativeScan) {
				// The host updates its WSS manifest during discovery. Only the Gateway owns imports.
				const [rawResult, settingsResult] = await Promise.allSettled([nativeScan(opts), settingsRequest]);
				if (rawResult.status === "rejected") throw rawResult.reason;
				const raw = rawResult.value;
				const settings = settingsResult.status === "fulfilled" ? settingsResult.value : {};
				const { selection, importedSet } = scanSelection(settings);
				lastScanSnapshot = {
					...raw,
					...selection,
					codingClis: raw.codingClis.map(cli => ({ ...cli, alreadyImported: importedSet.has(cli.id) })),
				};
				return lastScanSnapshot;
			}
			// Local discovery is the critical path. `/api/nodes` describes optional remote
			// peers and must not delay or fail a local scan when a peer is slow or offline.
			const nodeController = new AbortController();
			const nodeTimer = setTimeout(() => nodeController.abort(), 1200);
			const forwardAbort = () => nodeController.abort();
			let nodeScanResponse: WireNodesResponse | null = null;
			opts?.signal?.addEventListener("abort", forwardAbort, { once: true });
			const nodesRequest = requestJson<WireNodesResponse>("/api/nodes", { signal: nodeController.signal })
				.then((response) => {
					nodeScanResponse = response;
					return response;
				})
				.catch(() => null)
				.finally(() => {
					clearTimeout(nodeTimer);
					opts?.signal?.removeEventListener("abort", forwardAbort);
				});
			// Do not include the optional node request in the awaited set. It is
			// intentionally fire-and-forget so a hung remote registry cannot hold up
			// local CLI/model detection.
			void nodesRequest.then(() => undefined);
			const [settingsResult, localToolsResult] = await Promise.allSettled([
				settingsRequest,
				requestJson<WireOnboardingLocalToolsResponse>(opts?.quick === true ? "/api/onboarding/local-tools?quick=1" : "/api/onboarding/local-tools", {
					signal: opts?.signal,
				}),
			]);
			// Older Gateways do not expose the local-tools endpoint yet. Keep the
			// node-backed scan usable there while still surfacing real scan failures.
			if (localToolsResult.status === "rejected" && !(localToolsResult.reason instanceof HostBridgeError && localToolsResult.reason.code === "not_found")) {
				throw localToolsResult.reason;
			}
			const settingsRes = settingsResult.status === "fulfilled" ? settingsResult.value : {};
			const localToolsRes = localToolsResult.status === "fulfilled" ? localToolsResult.value : null;
			if (localToolsRes?.ok === false) {
				throw new HostBridgeError("unavailable", "本机工具扫描失败，无法确认是否已安装本地 CLI");
			}
			const publishNodeMerge = (nodesRes: WireNodesResponse) => {
				const merged = buildScanSnapshotFromLive(nodesRes, settingsRes, started, localToolsRes);
				lastScanSnapshot = merged;
				emit({ type: "scan", snapshot: merged });
			};
			const initialNodesResponse = nodeScanResponse;
			const snapshot = buildScanSnapshotFromLive(initialNodesResponse ?? {}, settingsRes, started, localToolsRes);
			// If the optional registry wins the race later, merge its discovery into
			// the already-returned local snapshot without delaying the local result.
			void nodesRequest.then((nodesRes) => {
				if (nodesRes && nodesRes !== initialNodesResponse) publishNodeMerge(nodesRes);
			});
			// P1-08: When a live node advertises a reachable local model tag (e.g. `local-model:lmstudio`)
			// without model names, probe Gateway's live `/api/onboarding/verify-provider` to hydrate real models.
			await Promise.all(snapshot.localModels.map(async (lm) => {
				if (!lm.reachable || lm.models.length > 0) return;
				const descriptor = localModelByRuntimeId(lm.runtime);
				if (!descriptor) return;
				const kind = descriptor.verifyKind as "ollama" | "lmstudio";
				const targetUrl = normalizeLocalModelEndpoint(lm.endpoint, kind);
				const probeUrl = urlFor("/api/onboarding/verify-provider");
				try {
					const probeRes = await fetchImpl(probeUrl, {
						method: "POST",
						credentials: "include",
						headers: { accept: "application/json", "content-type": "application/json" },
						body: JSON.stringify({
							providerKind: kind,
							baseUrl: targetUrl,
							timeoutMs: Math.min(connectivityTimeoutMs, 2000),
						}),
						signal: opts?.signal,
					});
					if (!probeRes.ok) notifyAuthIf401(probeRes.status, probeUrl);
					const ct = probeRes.headers?.get?.("content-type") ?? "";
					const body = ct.toLowerCase().includes("application/json")
						? ((await probeRes.json().catch(() => null)) as Record<string, unknown> | null)
						: null;
					const discovered = Array.isArray(body?.models)
						? body.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
						: [];
					if (probeRes.ok && body?.ok === true && discovered.length > 0) {
						lm.models = discovered.map((name) => ({
							name,
							sizeBytes: 0,
							quantization: null,
							contextLength: null,
						}));
					} else if (probeRes.ok && body && body.ok === false) {
						lm.reachable = false;
					}
				} catch {
					// Best-effort scan hydration only
				}
			}));
			lastScanSnapshot = snapshot;
			emit({ type: "scan", snapshot });
			return snapshot;
		},

		async getCapabilityConfig(): Promise<CapabilityConfig> {
			const [settingsRes, nodesRes] = await Promise.all([
				requestJson<WireSettingsResponse>("/api/settings"),
				requestJson<WireNodesResponse>("/api/nodes").catch(() => null),
			]);
			const config = buildConfigFromLive(settingsRes, nodesRes);
			return config;
		},

		async saveCapabilityConfig(patch: CapabilityConfigPatch): Promise<CapabilityConfig> {
			const nextSettings: Record<string, unknown> = {};
			if (patch.imports) {
				const cleanImports = sanitizeLocalToolImports(patch.imports, patch.imports.modelRuntimeIds.length > 0);
				const primaryCliId = cleanImports.primaryCodingCliId ?? cleanImports.codingCliIds[0];
				const scannedPrimary = primaryCliId ? lastScanSnapshot?.codingClis.find((c) => c.id === primaryCliId) : undefined;
				if (scannedPrimary && (scannedPrimary.readiness === "needs_sign_in" || scannedPrimary.readiness === "unsupported")) {
					throw new HostBridgeError(
						"fail_closed",
						scannedPrimary.readiness === "needs_sign_in"
							? `${scannedPrimary.name} 需登录，请先在运行 Leaf 的电脑上完成登录后重新扫描，或选择已就绪的工具`
							: `${scannedPrimary.name} 暂不支持作为首选编码工具`,
					);
				}
				nextSettings["desktop.imports"] = cleanImports;
				const primaryRuntime = resolvePrimaryCodingCliRuntime(cleanImports);
				if (primaryRuntime && patch.switchToPrimaryCli !== false) {
					const current = await requestJson<WireSettingsResponse>("/api/settings");
					Object.assign(nextSettings, cliImportRuntimePatch(primaryRuntime, current.settings, patch.switchToPrimaryCli === true));
				}
			}
			if (patch.desktopControl?.panicHotkey) nextSettings["desktop.panicHotkey"] = patch.desktopControl.panicHotkey;

			const updated = await requestJson<WireSettingsResponse>("/api/settings", {
				method: "PUT",
				body: { settings: nextSettings },
			});
			const config = buildConfigFromLive(updated, null);
			emit({ type: "config", config });
			return config;
		},

		async pauseNode(request): Promise<NodeRuntimeStatus> {
			const updated = await requestJson<WireSettingsResponse>("/api/settings", {
				method: "PUT",
				body: {
					settings: {
						"desktop.paused": request.paused,
						...(request.paused === false
							? { "desktop.panicEngaged": false, "desktop.panicEngagedAt": null }
							: {}),
					},
				},
			});
			await syncExecutionHold(request.paused ?
				(updated.settings?.["desktop.panicEngaged"] === true ? "panic_stop" : "node_paused")
				: "desktop_execution_gate");
			const [status, nodesRes] = await Promise.all([
				bridge.getNodeStatus(),
				requestJson<WireNodesResponse>("/api/nodes").catch(() => null),
			]);
			const config = buildConfigFromLive(updated, nodesRes);
			if (typeof updated.settings?.["desktop.paused"] !== "boolean") {
				config.paused = status.paused;
			}
			emit({ type: "runtime", status });
			emit({ type: "config", config });
			return status;
		},

		async panicStop(request): Promise<CapabilityConfig> {
			const nowIso = new Date().toISOString();
			// Persist and pause dispatch before freeing any slots. A failed gate must
			// still allow best-effort interruption, but cannot acknowledge a full stop.
			let settingsError: unknown;
			const updated = await requestJson<WireSettingsResponse>("/api/settings", {
				method: "PUT",
				signal: AbortSignal.timeout(3000),
				body: {
					settings: {
						"desktop.tier2Enabled": false,
						"desktop.panicEngaged": true,
						"desktop.panicEngagedAt": nowIso,
					},
				},
			}).catch((error: unknown) => {
				settingsError = error;
				return null;
			});
			const gated = await syncExecutionHold("panic_stop").then(() => true, () => false);
			const [aborted, nodesRes] = await Promise.all([
				abortActiveLocalActors(`panic_stop:${request.source}`),
				requestJson<WireNodesResponse>("/api/nodes", { signal: AbortSignal.timeout(5000) }).catch(() => null),
			]);
			const confirmed = gated && aborted &&
				updated?.settings?.["desktop.panicEngaged"] === true && updated.settings["desktop.tier2Enabled"] === false;
			if (!updated) throw settingsError;
			const config = buildConfigFromLive(updated, nodesRes);
			if (config.panic.engaged) {
				config.panic.source = request.source;
				config.panic.localAbort = confirmed ? "confirmed" : "unconfirmed";
			}
			emit({ type: "config", config });
			if (!confirmed) throw new HostBridgeError("unavailable", "未能确认任务已停止");
			return config;
		},

		async getNodeStatus(): Promise<NodeRuntimeStatus> {
			const [nodesRes, resourcesRes, settingsRes] = await Promise.all([
				requestJson<WireNodesResponse>("/api/nodes"),
				requestJson<WireResourcesResponse>("/api/resources").catch(() => null),
				requestJson<WireSettingsResponse>("/api/settings").catch(() => ({ settings: {} }) as WireSettingsResponse),
			]);
			const node = primaryNode(nodesRes);
			const activeTaskCount = resourcesRes?.blocks?.projects?.runningWorkers?.value ?? 0;
			const paused = settingsRes.settings?.["desktop.paused"] === true;
			return {
				nodeId: node?.nodeId ?? "gateway-local",
				nodeName: node?.deviceLabel?.trim() || node?.nodeId || "Leaf Gateway",
				paused,
				online: node ? Boolean(node.connected && (node.status ?? "online") === "online") : true,
				activeTaskCount: typeof activeTaskCount === "number" && Number.isFinite(activeTaskCount) ? activeTaskCount : 0,
			};
		},

		async openQuickDispatch(request) {
			emit({ type: "quick_dispatch_requested", request });
			return { opened: true };
		},

		async getOnboardingStatus(): Promise<ExtendedOnboardingStatus> {
			try {
				const rawStatus = await requestJson<Record<string, unknown>>("/api/onboarding/status");
				const parsed = parseOnboardingStatusWire(rawStatus);
				if (parsed) return parsed;
			} catch (err) {
				// Fall back to /api/settings + /api/nodes on older Gateways without /api/onboarding/status
				if (err instanceof HostBridgeError && err.code !== "not_found" && err.code !== "fail_closed") {
					// If Gateway itself is unreachable, still try /api/settings below so error propagation stays consistent
				}
			}
			const [settingsRes, nodesRes] = await Promise.all([
				requestJson<WireSettingsResponse>("/api/settings"),
				requestJson<WireNodesResponse>("/api/nodes").catch(() => null),
			]);
			if ((!settingsRes.settings || typeof settingsRes.settings !== "object") && !Array.isArray(settingsRes.models)) {
				throw new HostBridgeError("fail_closed", "无法识别 /api/settings 响应结构");
			}
			return computeOnboardingStatus(settingsRes, nodesRes);
		},

		async fetchCliModels(req) {
			const res = await fetchCliModelsFromGateway(req, { fetchImpl, urlFor });
			if (res) return res;
			const curated = CLIENT_CURATED_CLI_MODELS[req.cliId] ?? [];
			return {
				ok: false,
				cliId: req.cliId,
				source: "curated",
				authState: "unknown",
				defaultModel: curated[0]?.id ?? null,
				models: curated.map((m) => ({ ...m })),
				cached: false,
				latencyMs: 1,
				note:
					curated.length > 0
						? "当前无法连接本地模型探测服务，已回退常用模型预设"
						: "当前无法连接本地模型探测服务，暂无可用模型预设，请稍后重试",
			};
		},

		async startCliAction(req) {
			return await startCliActionOnGateway(req, { fetchImpl, urlFor });
		},

		async getCliActionStatus(jobId) {
			return await getCliActionStatusFromGateway(jobId, { fetchImpl, urlFor });
		},

		async submitCliActionInput(jobId, input) {
			return await submitCliActionInputOnGateway(jobId, input, { fetchImpl, urlFor });
		},

		async cancelCliAction(jobId) {
			return await cancelCliActionOnGateway(jobId, { fetchImpl, urlFor });
		},

		...createPairingMethods(requestJson),

		verifyConnectivity: (req) => {
			const endpointsByRuntimeId: Partial<Record<"rt-ollama" | "rt-lmstudio", string>> = {};
			if (lastScanSnapshot) {
				for (const rt of lastScanSnapshot.localModels) {
					if ((rt.id === "rt-ollama" || rt.id === "rt-lmstudio") && rt.endpoint?.trim()) {
						endpointsByRuntimeId[rt.id] = rt.endpoint.trim();
					}
				}
			}
			return runGatewayConnectivityCheck(req, {
				fetchImpl,
				urlFor,
				connectivityTimeoutMs,
				endpointsByRuntimeId,
			});
		},

		async completeOnboarding(req: OnboardingCompleteRequest): Promise<{ ok: boolean; status: OnboardingStatus }> {
			const externalSignal = req.signal;
			const cancelErr = () => new HostBridgeError("unavailable", "请求已取消");
			if (externalSignal?.aborted) {
				throw cancelErr();
			}

			const completeGen = ++onboardingCompleteGeneration;
			activeOnboardingCompleteAbort?.abort();
			const controller = new AbortController();
			activeOnboardingCompleteAbort = controller;
			const onExternalAbort = () => controller.abort();
			externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

			const assertActive = () => {
				if (completeGen !== onboardingCompleteGeneration || controller.signal.aborted || externalSignal?.aborted) {
					throw cancelErr();
				}
			};

			try {
				let enrichedReq = req;
				if (req.mode === "local_tools") {
					const cleanForCheck = sanitizeLocalToolImports(req.imports, true);
					const hasCodingCli = resolvePrimaryCodingCliRuntime(cleanForCheck) !== null;
					// P1-10: ONLY enrich model/baseUrl from localModels on model-only selections (NEVER leak LM Studio/Ollama model onto a CLI like agy-cli!)
					if (!hasCodingCli) {
						const endpointsByRuntimeId: Partial<Record<"rt-ollama" | "rt-lmstudio", string>> = {};
						if (lastScanSnapshot) {
							for (const rt of lastScanSnapshot.localModels) {
								if ((rt.id === "rt-ollama" || rt.id === "rt-lmstudio") && rt.endpoint?.trim()) {
									endpointsByRuntimeId[rt.id] = rt.endpoint.trim();
								}
							}
						}
						if (lastScanSnapshot && (!req.model?.trim() || !req.baseUrl?.trim())) {
							const selectedIds = cleanForCheck.modelRuntimeIds;
							const matchedRt = lastScanSnapshot.localModels.find(
								(rt) => selectedIds.includes(rt.id) && rt.reachable && rt.models.length > 0,
							);
							if (matchedRt) {
								const preferredLocalModel = selectVerifiedModel(matchedRt.models.map((m) => m.name));
								enrichedReq = {
									...req,
									...(!req.model?.trim() && preferredLocalModel ? { model: preferredLocalModel } : {}),
									...(!req.baseUrl?.trim() && matchedRt.endpoint ? { baseUrl: matchedRt.endpoint } : {}),
								};
							}
						}
						// P1-08 / P1-12 / R3-P2-02: Revalidate live local model endpoints & select the verified reachable runtime
						if (cleanForCheck.modelRuntimeIds.length > 0) {
							assertActive();
							const liveCheck = await runGatewayConnectivityCheck(
								{
									mode: "local_tools",
									workspaceDir: enrichedReq.workspaceDir,
									selectedCliIds: [],
									selectedModelRuntimeIds: cleanForCheck.modelRuntimeIds,
									...(req.baseUrl?.trim() ? { baseUrl: req.baseUrl.trim() } : {}),
									...(req.model?.trim() ? { model: req.model.trim() } : {}),
									signal: controller.signal,
								},
								{ fetchImpl, urlFor, connectivityTimeoutMs, endpointsByRuntimeId },
							);
							assertActive();
							if (!liveCheck.ok || !liveCheck.models || liveCheck.models.length === 0) {
								throw new HostBridgeError(
									"fail_closed",
									liveCheck.detail || "所选本地模型服务当前未运行或尚未加载可用模型，无法完成配置",
								);
							}
							const requestedLocalModel = req.model?.trim() ?? "";
							if (requestedLocalModel && isNonChatModelId(requestedLocalModel)) {
								throw new HostBridgeError(
									"fail_closed",
									`所选模型「${requestedLocalModel}」属于非对话模型，无法用于对话`,
								);
							}
							const resolvedLocalModel = requestedLocalModel || selectVerifiedModel(liveCheck.models);
							if (!resolvedLocalModel) {
								throw new HostBridgeError(
									"fail_closed",
									"所选本地模型服务仅检测到非对话模型（如向量模型），请先拉取对话模型后再试",
								);
							}
							const verifiedRtId = liveCheck.verifiedModelRuntimeId;
							const nextModelRuntimeIds = verifiedRtId
								? [verifiedRtId, ...cleanForCheck.modelRuntimeIds.filter((id) => id !== verifiedRtId)]
								: cleanForCheck.modelRuntimeIds;
							enrichedReq = {
								...enrichedReq,
								...(enrichedReq.imports
									? {
											imports: {
												...enrichedReq.imports,
												modelRuntimeIds: nextModelRuntimeIds,
											},
										}
									: {}),
								model: resolvedLocalModel,
								...(req.baseUrl?.trim()
									? { baseUrl: req.baseUrl.trim() }
									: liveCheck.verifiedBaseUrl
										? { baseUrl: liveCheck.verifiedBaseUrl }
										: {}),
							};
						}
					}
				}
				assertActive();
				const settingsPatch = buildOnboardingSettingsPatch(enrichedReq);
				const credOutcome = await persistCustomApiCredential(enrichedReq, {
					fetchImpl,
					urlFor,
					signal: controller.signal,
				});
				assertActive();
				if (credOutcome.stagingId) {
					settingsPatch.providerKeyStagingId = credOutcome.stagingId;
				}
				const updated = await requestJson<WireSettingsResponse>("/api/settings", {
					method: "PUT",
					body: { settings: settingsPatch, plan: enrichedReq.plan },
					signal: controller.signal,
				});
				assertActive();
				// Saving local onboarding state must not wait for optional remote-node
				// discovery. The next background refresh can hydrate remote peers.
				const status = computeOnboardingStatus(updated, null);
				const config = buildConfigFromLive(updated, null);
				emit({ type: "config", config });
				return { ok: true, status };
			} finally {
				externalSignal?.removeEventListener("abort", onExternalAbort);
				if (activeOnboardingCompleteAbort === controller) {
					activeOnboardingCompleteAbort = null;
				}
			}
		},

		subscribe,
	};

	return bridge;
}
