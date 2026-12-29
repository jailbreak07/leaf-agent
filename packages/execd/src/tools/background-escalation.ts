// Overdue watchdog timer scheduling, true multi-hop ancestor escalation (up to 8 hops
// with cycle guard), and privileged `bg.notify` delivery for BackgroundTaskRegistry.

import crypto from "node:crypto";
import type { WorkerIdentity } from "../capability/ctx-proxy-policy.ts";
import { isPlainObject } from "../capability/ctx-proxy-policy.ts";
import type { InternalBackgroundTask } from "./background-authz.ts";
import {
	BackgroundTaskError,
	buildExitInboxMessage,
	buildOverdueInboxMessage,
	createKernelSocketNotifier,
	sendUnixKernelRpc,
	TERMINAL_ACTOR_STATUSES,
	UNATTENDED_ACTOR_STATUSES,
	type BackgroundTaskInboxMessage,
	type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier,
	type BackgroundTaskStatus,
} from "./background-notifier.ts";

export const MAX_ESCALATION_HOPS = 8;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

interface BackgroundAlertBase {
	readonly taskId: string;
	readonly actorId: string;
	readonly actorKind: string | null;
	readonly parentId: string | null;
	readonly projectId: string | null;
	readonly command: string;
	readonly cwd: string;
	readonly status: BackgroundTaskStatus;
	readonly stdoutTail: string;
	readonly stderrTail: string;
}

interface BackgroundOverdueAlertSpec extends BackgroundAlertBase {
	readonly kind: "overdue";
	readonly pid: number | null;
	readonly startedAt: number;
	readonly elapsedMs: number;
	readonly notifyAfterMs: number;
	readonly renewalCount: number;
}

interface BackgroundExitAlertSpec extends BackgroundAlertBase {
	readonly kind: "exit";
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly durationMs: number;
	readonly killRequested: boolean;
	readonly killedBy?: string | null;
	readonly killReason?: string | null;
}

type BackgroundAlertSpec = BackgroundOverdueAlertSpec | BackgroundExitAlertSpec;

interface BackgroundAlertDeliveryResult {
	readonly delivered: boolean;
	readonly suppressed: boolean;
	readonly reachable: boolean;
	readonly ownerStatus: string;
	readonly postedMessages: BackgroundTaskInboxMessage[];
}

interface SchedulableOverdueEntry {
	overdueTimer: NodeJS.Timeout | null;
	finishedAt: number | null;
	notifyAt: number;
}

export function scheduleTaskOverdueTimer<T extends SchedulableOverdueEntry>(
	entry: T,
	isClosed: () => boolean,
	now: () => number,
	onFire: (entry: T) => void,
): void {
	if (entry.overdueTimer) {
		clearTimeout(entry.overdueTimer);
		entry.overdueTimer = null;
	}
	if (isClosed() || entry.finishedAt !== null) return;
	const remaining = Math.max(0, entry.notifyAt - now());
	const timer = setTimeout(() => {
		entry.overdueTimer = null;
		onFire(entry);
	}, Math.min(remaining, MAX_NODE_TIMEOUT_MS));
	timer.unref();
	entry.overdueTimer = timer;
}

interface ActorLookupOutcome {
	readonly known: boolean;
	readonly reachable: boolean;
	readonly actor: BackgroundTaskKernelActorInfo | null;
}

async function lookupActorWithNotifier(
	notifier: BackgroundTaskNotifier,
	actorId: string,
	kernelSockPath: string | null,
	hasCustomGetActor: boolean,
): Promise<ActorLookupOutcome> {
	const canQuery = hasCustomGetActor || Boolean(kernelSockPath);
	if (!canQuery || !notifier.getActor) {
		return { known: false, reachable: false, actor: null };
	}
	try {
		const actor = await notifier.getActor(actorId, kernelSockPath);
		return { known: true, reachable: true, actor };
	} catch {
		return { known: false, reachable: false, actor: null };
	}
}

/**
 * Walks `cur = actorState.parentId` up to 8 hops (`Set<string>` cycle guard).
 * Skips all missing or `UNATTENDED_ACTOR_STATUSES` ancestors and NEVER appends
 * known-terminal (`closed`/`killed`/`exited`/`cancelled`/`done`) or unattended ancestors after `"root"`.
 */
export async function resolveMultiHopEscalationTargets(opts: {
	ownerActorId: string;
	initialParentId: string | null;
	projectId: string | null;
	lookupActor: (actorId: string) => Promise<ActorLookupOutcome>;
}): Promise<string[]> {
	const visited = new Set<string>([opts.ownerActorId]);
	const candidates: string[] = [];
	const pushUnique = (id: string) => {
		const trimmed = id.trim();
		if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
	};

	let cur: string | null = opts.initialParentId?.trim() || opts.projectId?.trim() || "root";
	for (let hop = 0; cur && hop < MAX_ESCALATION_HOPS; hop += 1) {
		const target = cur.trim();
		if (!target || visited.has(target)) break;
		visited.add(target);

		if (target === "root") {
			pushUnique("root");
			break;
		}

		const lookup = await opts.lookupActor(target);
		if (!lookup.known) {
			pushUnique(target);
			break;
		}
		if (!lookup.actor) {
			cur = opts.projectId && !visited.has(opts.projectId) ? opts.projectId : "root";
			continue;
		}
		const status = lookup.actor.status?.trim().toLowerCase() ?? "unknown";
		if (UNATTENDED_ACTOR_STATUSES.has(status)) {
			const nextParent = lookup.actor.parentId?.trim() || lookup.actor.projectId?.trim() || "";
			cur =
				nextParent && !visited.has(nextParent)
					? nextParent
					: opts.projectId && !visited.has(opts.projectId)
						? opts.projectId
						: "root";
			continue;
		}

		pushUnique(target);
		break;
	}

	pushUnique("root");
	return candidates;
}

async function deliverBackgroundAlertDirect(opts: {
	spec: BackgroundAlertSpec;
	notifier: BackgroundTaskNotifier;
	kernelSockPath: string | null;
	hasCustomGetActor: boolean;
	allowHookOnlySuccess?: boolean;
}): Promise<BackgroundAlertDeliveryResult> {
	const { spec, notifier, kernelSockPath, hasCustomGetActor } = opts;
	const postedMessages: BackgroundTaskInboxMessage[] = [];
	const lookup = (actorId: string) =>
		lookupActorWithNotifier(notifier, actorId, kernelSockPath, hasCustomGetActor);

	const ownerLookup = await lookup(spec.actorId);
	const ownerStatus =
		ownerLookup.actor?.status?.trim().toLowerCase() ?? (ownerLookup.known ? "missing" : "unknown");
	const ownerKind =
		(ownerLookup.actor?.kind ?? spec.actorKind ?? "worker")?.trim().toLowerCase() || "worker";
	const primaryParent =
		(ownerLookup.actor?.parentId ?? spec.parentId ?? spec.projectId ?? "root").trim() || "root";
	const effectiveProject = ownerLookup.actor?.projectId?.trim() || spec.projectId;
	const ownerIsTerminal =
		ownerLookup.known && (!ownerLookup.actor || TERMINAL_ACTOR_STATUSES.has(ownerStatus));
	const ownerIsUnattended =
		ownerLookup.known && (!ownerLookup.actor || UNATTENDED_ACTOR_STATUSES.has(ownerStatus));

	const postOne = async (msg: BackgroundTaskInboxMessage): Promise<boolean> => {
		let ok = false;
		try {
			ok = await notifier.postInbox(msg, kernelSockPath);
		} catch {
			ok = false;
		}
		if (ok || opts.allowHookOnlySuccess) {
			postedMessages.push(msg);
			return true;
		}
		return false;
	};

	const makeResult = (
		delivered: boolean,
		suppressed: boolean,
		reachable: boolean,
	): BackgroundAlertDeliveryResult => ({
		delivered,
		suppressed,
		reachable,
		ownerStatus,
		postedMessages,
	});

	const deliverEscalationChain = async (
		buildForTarget: (candidate: string, escalated: boolean) => BackgroundTaskInboxMessage,
	): Promise<boolean> => {
		const chain = await resolveMultiHopEscalationTargets({
			ownerActorId: spec.actorId,
			initialParentId: primaryParent,
			projectId: effectiveProject,
			lookupActor: lookup,
		});
		for (const candidate of chain) {
			if (candidate === spec.actorId && ownerIsUnattended) continue;
			if (await postOne(buildForTarget(candidate, candidate !== spec.actorId))) return true;
		}
		return false;
	};

	if (spec.kind === "overdue") {
		const makeMsg = (targetActorId: string, escalated: boolean, escalationReason?: string) =>
			buildOverdueInboxMessage({
				targetActorId,
				taskId: spec.taskId,
				actorId: spec.actorId,
				ownerStatus,
				command: spec.command,
				cwd: spec.cwd,
				pid: spec.pid,
				status: spec.status,
				startedAt: spec.startedAt,
				elapsedMs: spec.elapsedMs,
				notifyAfterMs: spec.notifyAfterMs,
				renewalCount: spec.renewalCount,
				stdoutTail: spec.stdoutTail,
				stderrTail: spec.stderrTail,
				escalated,
				escalationReason,
			});

		const deliverEscalated = (reason: string) =>
			deliverEscalationChain((candidate, escalated) => makeMsg(candidate, escalated, reason));

		let delivered = false;
		if (ownerIsUnattended) {
			delivered = await deliverEscalated(!ownerLookup.actor ? "owner_missing" : `owner_${ownerStatus}`);
		} else if (ownerLookup.known && ownerKind === "worker" && ownerStatus === "idle") {
			const okOwner = await postOne(makeMsg(spec.actorId, false));
			const okParent = primaryParent !== spec.actorId ? await deliverEscalated("worker_idle") : false;
			delivered = okOwner || okParent;
		} else {
			delivered = await postOne(makeMsg(spec.actorId, false));
			if (!delivered && primaryParent !== spec.actorId) {
				delivered = await deliverEscalated("owner_delivery_failed");
			}
		}
		return makeResult(delivered, false, ownerLookup.reachable || delivered);
	}

	// spec.kind === "exit"
	if (spec.killRequested && ownerIsTerminal) {
		return makeResult(false, true, ownerLookup.reachable);
	}

	const makeExitMsg = (targetActorId: string, escalated: boolean) =>
		buildExitInboxMessage({
			targetActorId,
			taskId: spec.taskId,
			actorId: spec.actorId,
			ownerStatus,
			status: spec.status,
			command: spec.command,
			cwd: spec.cwd,
			exitCode: spec.exitCode,
			signal: spec.signal,
			durationMs: spec.durationMs,
			stdoutTail: spec.stdoutTail,
			stderrTail: spec.stderrTail,
			escalated,
			killedBy: spec.killedBy,
			killReason: spec.killReason,
		});

	if (!ownerIsUnattended) {
		if (await postOne(makeExitMsg(spec.actorId, false))) {
			return makeResult(true, false, true);
		}
		if (spec.killRequested && spec.killedBy !== "daemon") {
			return makeResult(false, ownerLookup.reachable, ownerLookup.reachable);
		}
		if (spec.killRequested && !ownerLookup.reachable) {
			return makeResult(false, false, false);
		}
	} else if (spec.killRequested && (spec.killedBy !== "daemon" || ownerIsTerminal)) {
		return makeResult(false, true, ownerLookup.reachable);
	}

	const delivered =
		primaryParent !== spec.actorId || ownerIsUnattended
			? await deliverEscalationChain((candidate, escalated) => makeExitMsg(candidate, escalated))
			: false;
	return makeResult(delivered, false, ownerLookup.reachable || delivered);
}

export async function deliverBackgroundAlertWithProxyFallback(opts: {
	spec: BackgroundAlertSpec;
	notifier: BackgroundTaskNotifier;
	kernelSockPath: string | null;
	fallbackProxySockPath: string | null;
	bgNotifyToken: string | null;
	hasCustomGetActor: boolean;
	hasCustomNotifier: boolean;
	onNotification?: (msg: BackgroundTaskInboxMessage) => void | Promise<void>;
}): Promise<{ delivered: boolean; suppressed: boolean; ownerStatus: string }> {
	const hasProxyNotify = Boolean(opts.fallbackProxySockPath && opts.bgNotifyToken);
	let result: BackgroundAlertDeliveryResult | null = null;

	if (opts.hasCustomNotifier || opts.kernelSockPath || !hasProxyNotify) {
		result = await deliverBackgroundAlertDirect({
			spec: opts.spec,
			notifier: opts.notifier,
			kernelSockPath: opts.kernelSockPath,
			hasCustomGetActor: opts.hasCustomGetActor,
			allowHookOnlySuccess: Boolean(
				opts.onNotification && !opts.hasCustomNotifier && !opts.kernelSockPath && !hasProxyNotify,
			),
		});
	}

	if ((!result || (!result.delivered && !result.suppressed && !result.reachable)) && hasProxyNotify) {
		try {
			const id = `bg-notify-${crypto.randomBytes(6).toString("hex")}`;
			const resp = await sendUnixKernelRpc(opts.fallbackProxySockPath!, {
				id,
				op: "bg.notify",
				bgNotifyToken: opts.bgNotifyToken!,
				alert: opts.spec,
			});
			if (resp.ok && isPlainObject(resp.data)) {
				const posted = Array.isArray(resp.data.postedMessages)
					? (resp.data.postedMessages as BackgroundTaskInboxMessage[])
					: [];
				result = {
					delivered: resp.data.delivered === true,
					suppressed: resp.data.suppressed === true,
					reachable: true,
					ownerStatus: typeof resp.data.ownerStatus === "string" ? resp.data.ownerStatus : "unknown",
					postedMessages: posted,
				};
			}
		} catch {
			// Leave fallback result as not delivered
		}
	}

	const finalRes = result ?? {
		delivered: false,
		suppressed: false,
		reachable: false,
		ownerStatus: "unknown",
		postedMessages: [],
	};
	if (opts.onNotification) {
		for (const msg of finalRes.postedMessages) {
			try {
				await opts.onNotification(msg);
			} catch {
				// Ignore observer hook errors
			}
		}
	}
	return { delivered: finalRes.delivered, suppressed: finalRes.suppressed, ownerStatus: finalRes.ownerStatus };
}

/**
 * Privileged `op === "bg.notify"` handler executed inside `RunnerCtxProxy` after constant-time
 * `bgNotifyToken` verification, using Runner's trusted `upstreamSocketPath` (`kernel.sock`) directly.
 */
export async function executePrivilegedBgNotify(
	params: Record<string, unknown>,
	identity: WorkerIdentity,
	upstreamSocketPath: string,
	upstreamAuthToken?: string,
): Promise<BackgroundAlertDeliveryResult> {
	if (!upstreamSocketPath) {
		throw new BackgroundTaskError("INVALID_STATE", "Upstream kernel socket is not configured on RunnerCtxProxy");
	}
	if (!isPlainObject(params.alert)) {
		throw new BackgroundTaskError("INVALID_PARAMS", 'bg.notify requires an "alert" object');
	}
	const raw = params.alert;
	const kind = raw.kind;
	if (kind !== "overdue" && kind !== "exit") {
		throw new BackgroundTaskError("INVALID_PARAMS", 'bg.notify alert.kind must be "overdue" or "exit"');
	}
	const taskId = typeof raw.taskId === "string" ? raw.taskId.trim() : "";
	if (!taskId) {
		throw new BackgroundTaskError("INVALID_PARAMS", 'bg.notify requires non-empty "alert.taskId"');
	}

	// Pin owning actor identity to the server-verified proxy identity so a proxy token can only notify for its actor.
	const pinnedBase = {
		taskId,
		actorId: identity.actorId,
		actorKind: identity.actorKind ?? (typeof raw.actorKind === "string" ? raw.actorKind : null),
		parentId: identity.parentId ?? (typeof raw.parentId === "string" ? raw.parentId : null),
		projectId: identity.projectId ?? (typeof raw.projectId === "string" ? raw.projectId : null),
		command: typeof raw.command === "string" ? raw.command : "",
		cwd: typeof raw.cwd === "string" ? raw.cwd : "",
		stdoutTail: typeof raw.stdoutTail === "string" ? raw.stdoutTail : "",
		stderrTail: typeof raw.stderrTail === "string" ? raw.stderrTail : "",
	};

	const spec: BackgroundAlertSpec =
		kind === "overdue"
			? {
					...pinnedBase,
					kind: "overdue",
					pid: typeof raw.pid === "number" ? raw.pid : null,
					status: (typeof raw.status === "string" ? raw.status : "overdue") as BackgroundTaskStatus,
					startedAt: typeof raw.startedAt === "number" ? raw.startedAt : Date.now(),
					elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
					notifyAfterMs: typeof raw.notifyAfterMs === "number" ? raw.notifyAfterMs : 0,
					renewalCount: typeof raw.renewalCount === "number" ? raw.renewalCount : 0,
				}
			: {
					...pinnedBase,
					kind: "exit",
					status: (typeof raw.status === "string" ? raw.status : "exited") as BackgroundTaskStatus,
					exitCode: typeof raw.exitCode === "number" ? raw.exitCode : null,
					signal: typeof raw.signal === "string" ? raw.signal : null,
					durationMs: typeof raw.durationMs === "number" ? raw.durationMs : 0,
					killRequested: raw.killRequested === true,
					...(typeof raw.killedBy === "string" && raw.killedBy.trim() ? { killedBy: raw.killedBy.trim() } : {}),
					...(typeof raw.killReason === "string" && raw.killReason.trim() ? { killReason: raw.killReason.trim() } : {}),
				};

	const notifier = createKernelSocketNotifier(upstreamSocketPath, upstreamAuthToken);
	return deliverBackgroundAlertDirect({
		spec,
		notifier,
		kernelSockPath: upstreamSocketPath,
		hasCustomGetActor: false,
	});
}

export interface TaskAlertRuntimeDeps {
	readonly notifier: BackgroundTaskNotifier;
	readonly hasCustomGetActor: boolean;
	readonly hasCustomNotifier: boolean;
	readonly onNotification?: (msg: BackgroundTaskInboxMessage) => void | Promise<void>;
	readonly log?: (entry: Record<string, unknown>) => void;
}

function buildEntryAlertBase(entry: InternalBackgroundTask, tailChars: number): BackgroundAlertBase {
	const out = entry.handle.readOutputTail(tailChars);
	return {
		taskId: entry.taskId,
		actorId: entry.actorId,
		actorKind: entry.actorKind,
		parentId: entry.parentId,
		projectId: entry.projectId,
		command: entry.command,
		cwd: entry.cwd,
		status: entry.status,
		stdoutTail: out.stdoutTail,
		stderrTail: out.stderrTail,
	};
}

function deliverEntryAlert(
	entry: InternalBackgroundTask,
	spec: BackgroundAlertSpec,
	deps: TaskAlertRuntimeDeps,
) {
	return deliverBackgroundAlertWithProxyFallback({
		spec,
		notifier: deps.notifier,
		kernelSockPath: entry.kernelSockPath,
		fallbackProxySockPath: entry.fallbackProxySockPath,
		bgNotifyToken: entry.bgNotifyToken,
		hasCustomGetActor: deps.hasCustomGetActor,
		hasCustomNotifier: deps.hasCustomNotifier,
		onNotification: deps.onNotification,
	});
}

export async function emitOverdueTaskAlert(
	entry: InternalBackgroundTask,
	nowMs: number,
	deps: TaskAlertRuntimeDeps,
	tailChars = 4_000,
): Promise<void> {
	const elapsedMs = Math.max(0, nowMs - entry.startedAt);
	const { ownerStatus } = await deliverEntryAlert(
		entry,
		{
			kind: "overdue",
			...buildEntryAlertBase(entry, tailChars),
			pid: entry.handle.pid ?? null,
			startedAt: entry.startedAt,
			elapsedMs,
			notifyAfterMs: entry.notifyAfterMs,
			renewalCount: entry.renewalCount,
		},
		deps,
	);
	deps.log?.({
		event: "execd.bg_task.overdue",
		ts: nowMs,
		taskId: entry.taskId,
		actorId: entry.actorId,
		ownerStatus,
		elapsedMs,
		renewalCount: entry.renewalCount,
	});
}

export async function emitExitTaskWakeup(
	entry: InternalBackgroundTask,
	finishedAt: number,
	deps: TaskAlertRuntimeDeps,
	tailChars = 4_000,
): Promise<{ delivered: boolean; suppressed: boolean; ownerStatus: string }> {
	return deliverEntryAlert(
		entry,
		{
			kind: "exit",
			...buildEntryAlertBase(entry, tailChars),
			exitCode: entry.exitCode,
			signal: entry.signal,
			durationMs: Math.max(0, finishedAt - entry.startedAt),
			killRequested: entry.killRequested,
			killedBy: entry.killedBy,
			killReason: entry.killReason,
		},
		deps,
	);
}
