import {
	DESKTOP_UI_CONTRACT_VERSION,
	type CliModelOption,
	type CodingCliEntry,
	type HostPlatform,
	type LocalModelRuntime,
	type NodeScanSnapshot,
	type ReferenceImportSelection,
} from "./contracts.ts";
import {
	OAR_CLI_DISPLAY,
	asStringArray,
	normalizeWireNodeDiscovery,
	primaryNode,
	type WireNodesResponse,
	type WireSettingsResponse,
} from "./gateway-live-mappers.ts";
import { redactSecretLike } from "./secrets.ts";
import { detectHostPlatform } from "./workspace-path.ts";
import { importRuntimeSettings } from "@leaf/platform/desktop-contracts/onboarding-probe";

import { CLIENT_CURATED_CLI_MODELS, CLI_DISPLAY_NAMES, isSupportedPrimaryCliId } from "./gateway-cli.ts";

export interface WireOnboardingLocalCli {
	subscriptionType?: string;
	id?: string;
	name?: string;
	binaryPath?: string;
	version?: string | null;
	readiness?: "ready" | "needs_sign_in" | "unknown" | "unsupported";
	credential?: {
		kind?: "env_var" | "oauth_session" | "file";
		locator?: string;
		uploaded?: boolean;
	} | null;
	configuredModel?: string | null;
	suggestedModels?: readonly CliModelOption[];
	ideDetected?: boolean;
	ideInstallPath?: string | null;
	note?: string;
}

export interface WireOnboardingLocalModel {
	id?: "rt-ollama" | "rt-lmstudio";
	runtime?: "ollama" | "lm_studio";
	endpoint?: string;
	reachable?: boolean;
	models?: readonly string[];
}

export interface WireOnboardingLocalToolsResponse {
	ok?: boolean;
	platform?: HostPlatform;
	scannedAt?: string;
	scanLatencyMs?: number;
	codingClis?: readonly WireOnboardingLocalCli[];
	localModels?: readonly WireOnboardingLocalModel[];
}

export function normalizeSavedPrimaryCliId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const norm = raw.trim().toLowerCase();
	if (!norm) return null;
	const canonical = OAR_CLI_DISPLAY[norm]?.id ?? norm;
	return isSupportedPrimaryCliId(canonical) ? canonical : null;
}

function resolveSavedPrimaryCliId(
	settingsRes: WireSettingsResponse,
	importedSet: ReadonlySet<string>,
): string | undefined {
	const settings = settingsRes?.settings;
	if (!settings || typeof settings !== "object") return undefined;
	const imports =
		settings["desktop.imports"] && typeof settings["desktop.imports"] === "object"
			? (settings["desktop.imports"] as Record<string, unknown>)
			: undefined;
	const hasExplicitCliList = Boolean(imports && Array.isArray(imports.codingCliIds));
	const explicitPrimary = normalizeSavedPrimaryCliId(imports?.primaryCodingCliId);
	if (explicitPrimary && (!hasExplicitCliList || importedSet.has(explicitPrimary))) {
		return explicitPrimary;
	}
	if (hasExplicitCliList && importedSet.size === 0) {
		return undefined;
	}
	const runtimePrimary =
		normalizeSavedPrimaryCliId(settings["rootRuntime"]) ??
		normalizeSavedPrimaryCliId(settings["runtime.root"]);
	return runtimePrimary ?? undefined;
}

export function scanSelection(settingsRes: WireSettingsResponse) {
	const rawImports =
		settingsRes.settings?.["desktop.imports"] && typeof settingsRes.settings["desktop.imports"] === "object"
			? (settingsRes.settings["desktop.imports"] as Record<string, unknown>)
			: undefined;
	const importedSet = new Set<string>(asStringArray(rawImports?.codingCliIds));
	const savedPrimaryCodingCliId = resolveSavedPrimaryCliId(settingsRes, importedSet);
	const savedImports: ReferenceImportSelection | undefined = rawImports
		? {
				codingCliIds: asStringArray(rawImports.codingCliIds),
				...(savedPrimaryCodingCliId ? { primaryCodingCliId: savedPrimaryCodingCliId } : {}),
				modelRuntimeIds: asStringArray(rawImports.modelRuntimeIds),
			}
		: undefined;

	return {
		importedSet,
		selection: {
			...importRuntimeSettings(settingsRes.settings),
			...(savedPrimaryCodingCliId ? { primaryCodingCliId: savedPrimaryCodingCliId } : {}),
			...(savedImports ? { savedImports } : {}),
		},
	};
}

export function buildScanSnapshotFromLive(
	nodesRes: WireNodesResponse,
	settingsRes: WireSettingsResponse,
	startedMs: number,
	localToolsRes?: WireOnboardingLocalToolsResponse | null,
): NodeScanSnapshot {
	const node = primaryNode(nodesRes);
	const cliMap = new Map<string, CodingCliEntry>();
	const localModelMap = new Map<"rt-ollama" | "rt-lmstudio", LocalModelRuntime>();
	const { importedSet, selection } = scanSelection(settingsRes);

	for (const n of nodesRes?.nodes ?? []) {
		const discovered = normalizeWireNodeDiscovery(n);
		for (const cli of discovered.clis) {
			const existing = cliMap.get(cli.id);
			if (!existing) {
				cliMap.set(cli.id, {
					id: cli.id,
					name: cli.name,
					binaryPath: cli.binaryPath,
					version: cli.version,
					readiness: cli.readiness,
					credential:
						cli.readiness === "ready"
							? { kind: "file", locator: "本机已登录凭证（保留在本机）", uploaded: false }
							: null,
					alreadyImported: importedSet.has(cli.id),
					suggestedModels: CLIENT_CURATED_CLI_MODELS[cli.id] ?? [],
				});
			} else if (cli.readiness === "ready" && existing.readiness !== "ready") {
				existing.readiness = "ready";
				existing.credential = { kind: "file", locator: "本机已登录凭证（保留在本机）", uploaded: false };
			}
		}

		for (const lm of discovered.localModels) {
			const existing = localModelMap.get(lm.id);
			const modelEntries = lm.models.map((name) => ({
				name,
				sizeBytes: 0,
				quantization: null,
				contextLength: null,
			}));
			if (!existing) {
				localModelMap.set(lm.id, {
					id: lm.id,
					runtime: lm.runtime,
					endpoint: lm.endpoint,
					reachable: lm.reachable,
					models: modelEntries,
				});
			} else {
				existing.reachable = existing.reachable || lm.reachable;
				const seen = new Set(existing.models.map((m) => m.name));
				const extras = modelEntries.filter((m) => !seen.has(m.name));
				if (extras.length > 0) existing.models = [...existing.models, ...extras];
			}
		}

	}

	// Merge host-local CLI & local model probe returned by Gateway `/api/onboarding/local-tools`,
	// so browser-mode sessions launched via `leaf up` discover local CLIs and Ollama/LM Studio even when `/api/nodes` is empty.
	if (localToolsRes && localToolsRes.ok !== false) {
		for (const rawCli of localToolsRes.codingClis ?? []) {
			const id = typeof rawCli.id === "string" ? rawCli.id.trim() : "";
			if (!id || !isSupportedPrimaryCliId(id)) continue;
			const readiness =
				rawCli.readiness === "ready" || rawCli.readiness === "needs_sign_in" || rawCli.readiness === "unsupported"
					? rawCli.readiness
					: "unknown";
			const name = (typeof rawCli.name === "string" && rawCli.name.trim()) || CLI_DISPLAY_NAMES[id] || id;
			const binaryPath = typeof rawCli.binaryPath === "string" ? rawCli.binaryPath.trim() : "";
			const version = typeof rawCli.version === "string" && rawCli.version.trim() ? rawCli.version.trim() : null;
			const credential =
				readiness === "ready"
					? rawCli.credential && typeof rawCli.credential.locator === "string" && rawCli.credential.locator.trim()
						? {
								kind:
									rawCli.credential.kind === "env_var" ||
									rawCli.credential.kind === "oauth_session" ||
									rawCli.credential.kind === "file"
										? rawCli.credential.kind
										: ("oauth_session" as const),
								locator: redactSecretLike(rawCli.credential.locator.trim()),
								uploaded: false as const,
							}
						: { kind: "oauth_session" as const, locator: "本机已登录凭证（保留在本机）", uploaded: false as const }
					: null;
			const suggestedModels =
				Array.isArray(rawCli.suggestedModels) && rawCli.suggestedModels.length > 0
					? rawCli.suggestedModels
					: (CLIENT_CURATED_CLI_MODELS[id] ?? []);
			const subscriptionType = readiness === "ready" && typeof rawCli.subscriptionType === "string"
				? rawCli.subscriptionType.trim() : undefined;
			const existing = cliMap.get(id);
			if (!existing) {
				cliMap.set(id, {
					id,
					name,
					binaryPath,
					version,
					readiness,
					credential,
					alreadyImported: importedSet.has(id),
					...(subscriptionType ? { subscriptionType } : {}),
					...(rawCli.configuredModel !== undefined ? { configuredModel: rawCli.configuredModel } : {}),
					suggestedModels,
					...(rawCli.ideDetected ? { ideDetected: true, ideInstallPath: rawCli.ideInstallPath ?? null } : {}),
					...(typeof rawCli.note === "string" && rawCli.note.trim() ? { note: redactSecretLike(rawCli.note.trim()) } : {}),
				});
			} else {
				if (readiness !== "unsupported" && !(readiness === "unknown" && existing.readiness === "ready") && existing.readiness !== readiness) {
					existing.readiness = readiness;
					existing.credential = credential;
				}
				if (binaryPath && (!existing.binaryPath || existing.binaryPath === existing.binaryPath.split(/[\\/]/).pop())) {
					existing.binaryPath = binaryPath;
				}
				if (subscriptionType) existing.subscriptionType = subscriptionType;
				if (!existing.version && version) existing.version = version;
				if (!existing.configuredModel && rawCli.configuredModel) existing.configuredModel = rawCli.configuredModel;
				if (suggestedModels.length > (existing.suggestedModels?.length ?? 0)) {
					existing.suggestedModels = suggestedModels;
				}
				if (rawCli.ideDetected && !existing.ideDetected) {
					existing.ideDetected = true;
					existing.ideInstallPath = rawCli.ideInstallPath ?? null;
				}
				if (!existing.note && typeof rawCli.note === "string" && rawCli.note.trim()) {
					existing.note = redactSecretLike(rawCli.note.trim());
				}
			}
		}

		for (const rawLm of localToolsRes.localModels ?? []) {
			const id =
				rawLm.id === "rt-ollama" || rawLm.runtime === "ollama"
					? ("rt-ollama" as const)
					: rawLm.id === "rt-lmstudio" || rawLm.runtime === "lm_studio"
						? ("rt-lmstudio" as const)
						: null;
			if (!id) continue;
			const runtime = id === "rt-ollama" ? ("ollama" as const) : ("lm_studio" as const);
			const endpoint =
				(typeof rawLm.endpoint === "string" && rawLm.endpoint.trim()) ||
				(runtime === "ollama" ? "http://127.0.0.1:11434" : "http://127.0.0.1:1234");
			const reachable = rawLm.reachable === true;
			const modelEntries = Array.isArray(rawLm.models)
				? rawLm.models
						.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
						.map((name) => ({
							name: name.trim(),
							sizeBytes: 0,
							quantization: null,
							contextLength: null,
						}))
				: [];
			const existing = localModelMap.get(id);
			if (!existing) {
				localModelMap.set(id, {
					id,
					runtime,
					endpoint,
					reachable,
					models: modelEntries,
				});
			} else {
				existing.reachable = existing.reachable || reachable;
				const seen = new Set(existing.models.map((m) => m.name));
				const extras = modelEntries.filter((m) => !seen.has(m.name));
				if (extras.length > 0) existing.models = [...existing.models, ...extras];
			}
		}
	}

	const codingClis = [...cliMap.values()];
	const localModels = [...localModelMap.values()];
	const hostPlatform: HostPlatform =
		localToolsRes?.platform === "macos" ||
		localToolsRes?.platform === "windows" ||
		localToolsRes?.platform === "linux"
			? localToolsRes.platform
			: detectHostPlatform();

	return {
		contractVersion: DESKTOP_UI_CONTRACT_VERSION,
		nodeId: node?.nodeId ?? "gateway-local",
		nodeName: node?.deviceLabel?.trim() || node?.nodeId || "Leaf Gateway（浏览器模式）",
		platform: hostPlatform,
		scannedAt: new Date().toISOString(),
		scanLatencyMs: Math.max(1, Date.now() - startedMs),
		codingClis,
		...selection,
		localModels,
		secretsUploaded: 0,
		warnings:
			codingClis.length === 0 && !localModels.some((m) => m.reachable && m.models.length > 0)
				? ["当前未检测到已配对的本机工具。请先在本机安装并登录 Claude Code / Codex / Antigravity / OpenCode / Devin，或切换到「自定义 API」配置模型接口。"]
				: [],
	};
}
