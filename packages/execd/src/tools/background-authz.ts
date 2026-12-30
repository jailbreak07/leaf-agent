// Fail-closed bg.* RPC dispatcher.

import { BackgroundTaskError } from "./background-notifier.ts";
import type { CallerRoleVerificationDeps } from "./background-authz/policy.ts";
import { resolveVerifiedCallerActorKind } from "./background-authz/policy.ts";

export * from "./background-authz/state.ts";
export * from "./background-authz/snapshot.ts";
export * from "./background-authz/policy.ts";

interface BgRpcDispatchTargets {
	list(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		actorId?: string | null;
		all?: boolean;
	}): { tasks: import("./background-notifier.ts").BackgroundTaskSnapshot[] };
	status(input: { callerActorId: string; callerActorKind?: string | null; taskId: string }): import("./background-notifier.ts").BackgroundTaskSnapshot;
	extend(input: { callerActorId: string; callerActorKind?: string | null; taskId: string; extendMs?: unknown; by?: unknown }): import("./background-notifier.ts").BackgroundTaskSnapshot;
	kill(input: { callerActorId: string; callerActorKind?: string | null; taskId: string; reason?: string }): Promise<import("./background-notifier.ts").BackgroundTaskSnapshot>;
}

export async function dispatchBackgroundTaskRpc(
	method: string,
	rawParams: unknown,
	targets: BgRpcDispatchTargets,
	verifyDeps?: CallerRoleVerificationDeps,
): Promise<unknown> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new BackgroundTaskError("INVALID_PARAMS", "bg.* requires non-empty callerActorId");
	}
	const params = rawParams as Record<string, unknown>;
	if (typeof params.callerActorId !== "string" || !params.callerActorId.trim()) {
		throw new BackgroundTaskError("INVALID_PARAMS", "bg.* requires non-empty callerActorId");
	}
	const callerActorId = params.callerActorId.trim();
	const callerActorKind = await resolveVerifiedCallerActorKind(
		callerActorId,
		params.callerActorKind,
		params.rootToken,
		verifyDeps,
	);

	switch (method) {
		case "bg.list":
			return targets.list({
				callerActorId,
				callerActorKind,
				actorId: typeof params.actorId === "string" ? params.actorId : null,
				all: params.all === true,
			});
		case "bg.status":
			return targets.status({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
			});
		case "bg.extend":
			return targets.extend({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
				extendMs: params.extendMs,
				by: params.by,
			});
		case "bg.kill":
			return targets.kill({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
				reason: typeof params.reason === "string" ? params.reason : undefined,
			});
		default:
			throw new BackgroundTaskError("INVALID_PARAMS", `Unsupported bg RPC method: "${method}"`);
	}
}
