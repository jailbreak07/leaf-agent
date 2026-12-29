import type { WireActor } from "@/core/protocol/types.ts";
import { pickString } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";

const AUTH_CLI_RE = /(?:^|[^a-z0-9])(agy|antigravity|codex|claude|devin|opencode|kimi|pi)(?=$|[^a-z0-9])/i;
const extractAuthCliKey = (reason: string | null | undefined, model?: string | null, runtimeMode?: string | null): string | null =>
	(reason ? AUTH_CLI_RE.exec(reason)?.[1]?.toLowerCase() : null) ?? (model && runtimeMode !== "api" && !/^api:/i.test(model) ? AUTH_CLI_RE.exec(model)?.[1]?.toLowerCase() : null) ?? (runtimeMode ? AUTH_CLI_RE.exec(runtimeMode)?.[1]?.toLowerCase() : null) ?? null;

export function reauthTarget(actor: WireActor | null | undefined, reason?: string | null, runtimeMode?: string | null, fallbackModel?: string | null): string | null {
	// After bootstrap the hold reason may be just "circuit_breaker".
	const cli = extractAuthCliKey(reason) ?? extractAuthCliKey(actor?.statusLine, actor?.model ?? fallbackModel, runtimeMode);
	if (!cli) return null;
	const node = actor?.runtimeState?.nodeId ?? "", slot = actor?.runtimeState?.slotId ?? "";
	return node || slot ? `${cli}#${node}#${slot}` : cli;
}

export async function resumeActor(actorId: string, signal: AbortSignal, fetchImpl?: typeof fetch): Promise<void> {
	const result = await apiFetch<{ ok: boolean; status: string; error?: unknown }>(`/api/actors/${encodeURIComponent(actorId)}/resume`, { method: "POST", body: {}, fetchImpl, signal });
	if (result?.ok !== true || (result.status !== "idle" && result.status !== "running")) throw new Error(pickString(result?.error) ?? "请稍后重试");
}
