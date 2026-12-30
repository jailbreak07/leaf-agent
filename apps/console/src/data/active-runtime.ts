// Keep labels and model parsing with chat and settings. Startup only needs the shared configuration.
import { useRuntimeSnapshot, type RuntimeMode } from "./runtime-config.ts";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";
export * from "./runtime-config.ts";

export interface ActiveRuntimeDisplay {
	workspaceDir?: string;
	configured?: boolean;
	managedRuntime?: boolean;
	managedQuota?: {
		dailyLimitTokens: number | null;
		hourlyLimitTokens: number | null;
		dailyUsedTokens: number;
		hourlyUsedTokens: number;
		dayResetTz?: string;
	} | null;
	runtimeMode: RuntimeMode;
	runtimeLabel: string;
	modelLabel: string;
	displayLabel: string;
	isLocalCli: boolean;
}

export const RUNTIME_TO_CLI_ID: Partial<Record<RuntimeMode, string>> = { "claude-cli": "cli-claude-code", "codex-cli": "cli-codex", "agy-cli": "cli-antigravity", opencode: "cli-opencode", devin: "cli-devin", kimi: "cli-kimi", pi: "cli-pi" };
export const RUNTIME_MODE_OPTIONS: readonly { id: RuntimeMode; label: string; shortLabel: string; hint: string }[] = [
	{ id: "api", label: "API", shortLabel: "API", hint: "使用模型 API" },
	{ id: "agy-cli", label: "Antigravity CLI", shortLabel: "Antigravity CLI", hint: "使用本机 Antigravity，可继续上次对话" },
	{ id: "codex-cli", label: "Codex CLI", shortLabel: "Codex CLI", hint: "使用本机 Codex，可继续上次对话" },
	{ id: "claude-cli", label: "Claude Code", shortLabel: "Claude Code", hint: "使用本机 Claude，可继续上次对话" },
	{ id: "opencode", label: "OpenCode", shortLabel: "OpenCode", hint: "使用本机 OpenCode 和本机凭证" },
	{ id: "devin", label: "Devin", shortLabel: "Devin", hint: "使用本机 Devin 和本机凭证" },
	{ id: "kimi", label: "Kimi Code", shortLabel: "Kimi Code", hint: "使用本机 Kimi Code，可继续上次对话" },
	{ id: "pi", label: "Pi CLI", shortLabel: "Pi CLI", hint: "使用本机 Pi CLI，可继续上次对话" },
	{ id: "harness", label: "按模型自动", shortLabel: "自动", hint: "根据模型选择工具" },
];

export const getRuntimeModeMeta = (mode: RuntimeMode) => RUNTIME_MODE_OPTIONS.find((o) => o.id === mode) ?? RUNTIME_MODE_OPTIONS[0]!;

const BARE_ALIASES = new Set([
	"default", "auto", "none", "mock", "claude", "claude-cli", "claude-code", "claude-stream-json", "claude-oneshot", "codex", "codex-cli", "codex-exec", "agy", "agy-cli", "antigravity",
	"antigravity-cli", "agy-stream-json", "opencode", "opencode-cli", "devin", "devin-cli", "kimi", "kimi-cli", "kimi-acp", "kimi-code", "oar-kimi", "pi", "pi-cli", "pi-rpc", "oar-pi"
]);
const MODEL_PREFIXES: ReadonlyArray<readonly [string, RuntimeMode]> = [
	["api:", "api"], ["claude-stream-json/", "claude-cli"], ["claude-oneshot/", "claude-cli"], ["claude-code/", "claude-cli"], ["claude-cli/", "claude-cli"], ["claude/", "claude-cli"],
	["codex-exec/", "codex-cli"], ["codex-cli/", "codex-cli"], ["codex/", "codex-cli"],
	["antigravity-acp/", "agy-cli"], ["antigravity/", "agy-cli"], ["agy-stream-json/", "agy-cli"], ["agy-cli/", "agy-cli"], ["agy/", "agy-cli"],
	["opencode-acp/", "opencode"], ["opencode/", "opencode"], ["devin-acp/", "devin"], ["devin-cli/", "devin"], ["devin/", "devin"],
	["kimi-acp/", "kimi"], ["kimi-cli/", "kimi"], ["oar-kimi/", "kimi"], ["kimi/", "kimi"],
	["pi-rpc/", "pi"], ["pi-cli/", "pi"], ["oar-pi/", "pi"], ["pi/", "pi"],
];

function stripModelPrefix(raw: string): { inferredRuntime: RuntimeMode | null; bareModel: string | null } {
	const t = raw.trim(), l = t.toLowerCase();
	if (!t || l === "mock" || l.startsWith("mock/")) return { inferredRuntime: null, bareModel: null };
	if (l.startsWith("delegate:")) return stripModelPrefix(t.slice(9));
	for (const [prefix, inferredRuntime] of MODEL_PREFIXES) if (l.startsWith(prefix)) {
		const model = t.slice(prefix.length).trim();
		return { inferredRuntime, bareModel: model && !BARE_ALIASES.has(model.toLowerCase()) ? model : null };
	}
	if (BARE_ALIASES.has(l))
		return {
			inferredRuntime: l.startsWith("claude")
				? "claude-cli"
				: l.startsWith("codex")
					? "codex-cli"
					: l.startsWith("agy") || l.startsWith("antigravity")
						? "agy-cli"
						: l.startsWith("opencode")
							? "opencode" : l.startsWith("devin") ? "devin" : l.startsWith("kimi") || l === "oar-kimi" ? "kimi" : l === "pi" || l.startsWith("pi-") || l === "oar-pi" ? "pi" : null,
			bareModel: null };
	return { inferredRuntime: null, bareModel: t };
}

export function formatActiveRuntimeDisplay(opts: { runtimeMode: RuntimeMode; model?: string | null; providerKind?: string | null }): ActiveRuntimeDisplay {
	const { inferredRuntime, bareModel } = stripModelPrefix(opts.model ?? "");
	const mode: RuntimeMode = opts.runtimeMode === "harness" && inferredRuntime ? inferredRuntime : opts.runtimeMode;
	const isLocalCli = !!RUNTIME_TO_CLI_ID[mode];
	const runtimeLabel = mode === "api" ? (localModelByRuntimeId(opts.providerKind ?? "")?.label ?? getRuntimeModeMeta(mode).shortLabel) : getRuntimeModeMeta(mode).shortLabel;
	const modelLabel = bareModel ?? "默认模型";
	return { runtimeMode: mode, runtimeLabel, modelLabel, displayLabel: `${runtimeLabel} · ${modelLabel}`, isLocalCli };
}

export function useActiveRuntimeSummary(opts?: { fetchImpl?: typeof fetch; actorModel?: string | null; useProjectRuntime?: boolean }): ActiveRuntimeDisplay | null {
	const fetchImpl = opts?.fetchImpl, actorModel = opts?.actorModel, useProjectRuntime = Boolean(opts?.useProjectRuntime);
	const snap = useRuntimeSnapshot(fetchImpl);
	const parsed = stripModelPrefix(actorModel ?? ""), hasActor = Boolean(parsed.inferredRuntime || parsed.bareModel);
	if (!snap && !hasActor) return null;
	const runtimeMode = parsed.inferredRuntime ?? (useProjectRuntime ? snap?.projectRuntime : snap?.rootRuntime) ?? "api";
	const model = hasActor ? actorModel : useProjectRuntime ? snap?.workerModel : snap?.rootModel;
	const configured = !!snap?.configured || (useProjectRuntime && hasActor);
	return { ...formatActiveRuntimeDisplay({ runtimeMode, model, providerKind: snap?.providerKind }), workspaceDir: snap?.managedRuntime ? undefined : snap?.workspaceDir, managedRuntime: snap?.managedRuntime, managedQuota: snap?.managedQuota, configured };
}
