// Pure fail-closed request validator, identity pinner, and
// verified-capability scope checker for WorkerCapabilityProxy (`ctx-proxy.ts`).

import { CONTEXT_READ_OPS, EXISTING_CONTEXT_READ_OPS } from "../../../kernel/src/protocol/context-read.ts";
import { parseWhenSchedule } from "../../../kernel/src/scheduler/time-parser.ts";
import {
	CLOSED_ISSUE_STATUSES,
	filterWorkerActorQueryResponse,
	getAllowedActorQueryTargets,
	ISSUE_META_CREATOR_ALIASES,
	isPlainObject,
	isTruthyFlag,
	isUserAssigneeValue,
	validateActorQueryRequest,
	validatePinScopeForCaller,
	type SanitizeWorkerRequestResult,
	type WorkerIdentity,
} from "./ctx-proxy-issue-policy.ts";

export {
	CLOSED_ISSUE_STATUSES,
	filterWorkerActorQueryResponse,
	getAllowedActorQueryTargets,
	isPlainObject,
	isUserAssigneeValue,
	type SanitizeWorkerRequestResult,
	type WorkerIdentity,
};

/**
 * Fail-closed allowlist of kernel RPC operations permitted for a Worker process.
 * Every operation outside this set (including `actor.upsert`, `actor.kill`,
 * `boundary.commit`, etc.)
 * is rejected with `PERMISSION_DENIED` before reaching `leaf-kernel`.
 * `compact.commit` is permitted strictly self-scoped (`compact.actorId === identity.actorId`).
 */
export const WORKER_ALLOWED_KERNEL_OPS: ReadonlySet<string> = new Set([
	"ping",
	"metrics",
	"node.list",
	"actor.get",
	"sql.query",
	...CONTEXT_READ_OPS,
	...EXISTING_CONTEXT_READ_OPS,
	"inbox.post",
	"inbox.drain",
	"issue.create",
	"issue.update",
	"issue.request.resolve",
	"issue.dep.add",
	"issue.dep.remove",
	"note.create",
	"note.pin",
	"note.unpin",
	"note.list_pinned_all",
	"wait.register",
	"wait.cancel",
	"compact.commit",
]);

/** Management primitives granted exclusively to `root` platform actors through the capability proxy. */
export const PLATFORM_ALLOWED_KERNEL_OPS: ReadonlySet<string> = new Set([
	...WORKER_ALLOWED_KERNEL_OPS,
	"actor.upsert",
	"actor.patch",
	"actor.kill",
	"actor.hold",
	"actor.resume",
	"actor.quarantine",
	"actor.interrupt",
	"boundary.commit",
	"compact.commit",
	"worktree_lease.release",
	"system.diagnostics",
]);

/** Ops whose `actorId` field is the target actor rather than the caller identity. */
export const TARGET_ACTOR_ID_OPS: ReadonlySet<string> = new Set([
	"actor.get",
	"actor.patch",
	"actor.kill",
	"actor.hold",
	"actor.resume",
	"actor.quarantine",
	"actor.interrupt",
	"note.pin",
	"note.unpin",
]);

/** Root actors additionally keep `policy.*`; leaf-kernel still re-validates the root token. */
export const ROOT_ALLOWED_KERNEL_OPS: ReadonlySet<string> = new Set([
	...PLATFORM_ALLOWED_KERNEL_OPS,
	"policy.get",
	"policy.set",
	"policy.diff",
]);

function pinSpoofableIdentityFields(
	obj: Record<string, unknown>,
	actorId: string,
	parentId: string | null,
	pinActorId = true,
): void {
	if (pinActorId && "actorId" in obj) obj.actorId = actorId;
	if ("by" in obj) obj.by = actorId;
	if ("senderId" in obj) obj.senderId = actorId;
	if ("parentId" in obj) obj.parentId = parentId;
}

function isReservedBgTaskKind(val: unknown): boolean {
	return typeof val === "string" && val.trim().toLowerCase().startsWith("bg_task.");
}

/** Strict allowlist of inbox.post kinds permitted for non-platform workers (R65 #2). */
export const WORKER_ALLOWED_INBOX_KINDS: ReadonlySet<string> = new Set([
	"message",
	"issue_say",
]);

/** Legacy provisioning/system/owner-decision kinds kept for structured deny reason compatibility. */
const WORKER_PROVISIONING_INBOX_KINDS = new Set<string>([
	"delegate",
	"goal",
	"issue.approved",
	"issue.rejected",
]);

const WORKER_FORBIDDEN_INBOX_SPOOF_KEYS_LOWER = new Set<string>([
	"dream",
	"external",
	"targetid",
	"target_id",
	"targetactorid",
	"target_actor_id",
]);

function isAllowedWorkerInboxKind(val: unknown): val is string {
	return typeof val === "string" && WORKER_ALLOWED_INBOX_KINDS.has(val.trim().toLowerCase());
}

function getDisallowedWorkerInboxKindReason(val: unknown): string {
	if (typeof val === "string" && WORKER_PROVISIONING_INBOX_KINDS.has(val.trim().toLowerCase())) {
		return "provisioning_kind_forbidden";
	}
	return "inbox_kind_forbidden";
}

function findWorkerInboxSpoofField(
	obj: Record<string, unknown> | null | undefined,
	actorId: string,
): string | null {
	if (!obj) return null;
	for (const [key, val] of Object.entries(obj)) {
		if (val === undefined) continue;
		const lower = key.toLowerCase();
		if (WORKER_FORBIDDEN_INBOX_SPOOF_KEYS_LOWER.has(lower)) {
			return key;
		}
		if (lower === "from" && (typeof val !== "string" || val.trim() !== actorId)) {
			return key;
		}
	}
	return null;
}

function isPeriodicWhenExpression(whenExpr: string): boolean {
	const trimmed = whenExpr.trim();
	if (!trimmed || /^if\s+/i.test(trimmed)) return false;
	try {
		return parseWhenSchedule(trimmed, Date.now(), { minPeriodMs: 0 }).kind === "periodic";
	} catch {
		return /^(?:every\s+|.+\s+every\s+)/i.test(trimmed);
	}
}

/** Provisioning & routing/sandbox control keys stripped from worker `inbox.post` payloads to prevent Turn-2 self-escalation. */
const WORKER_FORBIDDEN_INBOX_PROVISIONING_KEYS_LOWER = new Set<string>([
	"writescope",
	"write_scope",
	"worktree",
	"worktreepath",
	"worktree_path",
	"worktreeroot",
	"worktree_root",
	"readonly",
	"read_only",
	"workdir",
	"work_dir",
	"baserepo",
	"base_repo",
	"branch",
	"sandboxmode",
	"sandbox_mode",
	"requiredcapabilities",
	"required_capabilities",
	"blobrefs",
	"blob_refs",
	"inputmanifestsha256",
	"input_manifest_sha256",
]);

function stripWorkerProvisioningFields(obj: Record<string, unknown>): void {
	for (const key of Object.keys(obj)) {
		if (WORKER_FORBIDDEN_INBOX_PROVISIONING_KEYS_LOWER.has(key.toLowerCase())) {
			delete obj[key];
		}
	}
}

/**
 * Pure request validator & identity-pinner for Worker Capability Proxy.
 * - Enforces strict allowlist (fail-closed `PERMISSION_DENIED`).
 * - Overwrites any caller-spoofed `actorId`, `by`, `senderId`, `parentId`.
 * - Rejects reserved system wakeup kinds (`bg_task.*`) on `inbox.post`.
 * - Forbids `issue.create` / `issue.update` assigning to `"user"`.
 * - Verifies cross-scope `note.create(systemPin)` / `note.pin` strictly via server-pinned capability metadata.
 */
export function sanitizeWorkerKernelRequest(
	raw: Record<string, unknown>,
	identity: WorkerIdentity,
	allowedOps: ReadonlySet<string> = WORKER_ALLOWED_KERNEL_OPS,
): SanitizeWorkerRequestResult {
	const op = typeof raw.op === "string" ? raw.op.trim() : "";
	const deny = (
		code: "PERMISSION_DENIED" | "INVALID_REQUEST" | "INVALID_PARAMS",
		reason: string,
		message: string,
	): SanitizeWorkerRequestResult => ({ ok: false, op, code, message, reason });
	const hasUserAssignee = (obj: Record<string, unknown>): boolean =>
		isUserAssigneeValue(obj.assigneeId) || isUserAssigneeValue(obj.assignee) || isUserAssigneeValue(obj.assignee_id);
	const pinPresentActorKeys = (
		obj: Record<string, unknown>,
		keys: readonly string[],
	): void => {
		for (const k of keys) {
			if (k in obj) obj[k] = identity.actorId;
		}
	};

	if (!op) {
		return deny("INVALID_REQUEST", "missing_op", 'Missing required "op" field');
	}

	const isRootActor = identity.actorKind?.trim().toLowerCase() === "root";
	if (!allowedOps.has(op) || (!isRootActor && !WORKER_ALLOWED_KERNEL_OPS.has(op))) {
		return deny(
			"PERMISSION_DENIED",
			"op_not_allowlisted",
			`PERMISSION_DENIED: operation "${op}" is forbidden for actor "${identity.actorId}"`,
		);
	}

	const isPlatformActor = isRootActor;
	const sanitized: Record<string, unknown> = { ...raw, op };
	delete sanitized.capabilities;
	delete sanitized.callerActorId;
	delete sanitized.callerActorKind;
	delete sanitized.actorKind;
	pinSpoofableIdentityFields(
		sanitized,
		identity.actorId,
		identity.parentId,
		!TARGET_ACTOR_ID_OPS.has(op),
	);
	if (op.startsWith("policy.") || op === "system.diagnostics") {
		sanitized.actorId = identity.actorId;
	}

	if (op === "actor.get" || op === "actor.status" || op === "actor.ps" || op === "actor.list") {
		return validateActorQueryRequest(op, raw, sanitized, identity, isPlatformActor);
	}

	if (op === "inbox.post") {
		const topPayloadKind = isPlainObject(raw.payload) ? raw.payload.kind : undefined;
		if (isReservedBgTaskKind(raw.kind) || isReservedBgTaskKind(topPayloadKind)) {
			return deny(
				"PERMISSION_DENIED",
				"reserved_bg_task_kind_forbidden",
				"Reserved system wakeup kind bg_task.* cannot be posted by guest actors",
			);
		}
		if (!isPlainObject(raw.message)) {
			return deny("INVALID_PARAMS", "invalid_message", 'inbox.post requires a "message" object');
		}
		let parsedStringMsgPayload: Record<string, unknown> | null = null;
		if (typeof raw.message.payload === "string") {
			const trimmed = raw.message.payload.trim();
			if (trimmed.startsWith("{")) {
				try {
					const parsed = JSON.parse(trimmed) as unknown;
					if (isPlainObject(parsed)) {
						parsedStringMsgPayload = parsed;
					}
				} catch {
					// Not a valid JSON object; will be wrapped safely below for workers.
				}
			}
		}

		const msgKind = raw.message.kind;
		const msgPayloadKind = isPlainObject(raw.message.payload)
			? raw.message.payload.kind
			: parsedStringMsgPayload?.kind;
		if (isReservedBgTaskKind(msgKind) || isReservedBgTaskKind(msgPayloadKind)) {
			return deny(
				"PERMISSION_DENIED",
				"reserved_bg_task_kind_forbidden",
				"Reserved system wakeup kind bg_task.* cannot be posted by guest actors",
			);
		}

		if (!isPlatformActor) {
			if (!isAllowedWorkerInboxKind(msgKind)) {
				return deny(
					"PERMISSION_DENIED",
					getDisallowedWorkerInboxKindReason(msgKind),
					`PERMISSION_DENIED: workers cannot send inbox.post with kind "${String(msgKind ?? "")}" (allowed: message, issue_say)`,
				);
			}
			const disallowedExtraKind = [raw.kind, topPayloadKind, msgPayloadKind].find(
				(k) => k !== undefined && !isAllowedWorkerInboxKind(k),
			);
			if (disallowedExtraKind !== undefined) {
				return deny(
					"PERMISSION_DENIED",
					getDisallowedWorkerInboxKindReason(disallowedExtraKind),
					`PERMISSION_DENIED: workers cannot send inbox.post with kind "${String(disallowedExtraKind)}" (allowed: message, issue_say)`,
				);
			}
			delete sanitized.payload;
		}

		const message: Record<string, unknown> = { ...raw.message };
		if (!isPlatformActor && typeof msgKind === "string") {
			message.kind = msgKind.trim().toLowerCase();
		}
		message.senderId = identity.actorId;
		pinPresentActorKeys(message, ["actorId", "by"]);

		if (
			!isPlatformActor &&
			typeof message.readUrgency === "string" &&
			message.readUrgency.trim().toLowerCase() === "interrupt"
		) {
			return deny(
				"PERMISSION_DENIED",
				"interrupt_urgency_forbidden",
				'PERMISSION_DENIED: workers cannot send inbox.post with readUrgency "interrupt"',
			);
		}

		const rawTarget = typeof message.targetActorId === "string" ? message.targetActorId.trim() : "";
		if (!rawTarget) {
			return deny("INVALID_PARAMS", "invalid_target", 'inbox.post requires a non-empty "message.targetActorId"');
		}
		const resolveTarget = (id: string) => id === "parent" ? (identity.parentId ?? "root") : id;
		const resolvedTarget = resolveTarget(rawTarget);
		const pending = message.preflightTargetActorIds;
		if (pending !== undefined && (!Array.isArray(pending) || pending.some(id => typeof id !== "string" || !id.trim()))) {
			return deny("INVALID_PARAMS", "invalid_target", "Invalid inbox.post preflightTargetActorIds");
		}
		const preflight = Array.isArray(pending) ? pending.map(id => resolveTarget(id.trim())) : [];
		if (pending !== undefined) message.preflightTargetActorIds = preflight;
		if (!isPlatformActor) {
			const allowedTargets = new Set<string>([identity.actorId, identity.parentId ?? "root"]);
			if (identity.projectId) allowedTargets.add(identity.projectId);
			// The kernel checks the current lead and turn fence in the write transaction.
			const issueReply = resolvedTarget === "user" && message.kind === "issue_say" &&
				typeof message.refId === "string" && /^I[1-9]\d*$/.test(message.refId) &&
				!preflight.length && !message.issueMutation && !message.deliverAt;
			const forbidden = issueReply ? undefined : [resolvedTarget, ...preflight].find(id => isUserAssigneeValue(id) || !allowedTargets.has(id));
			if (forbidden) {
				return deny(
					"PERMISSION_DENIED",
					"target_actor_forbidden",
					`PERMISSION_DENIED: worker "${identity.actorId}" cannot post to target "${forbidden}"`,
				);
			}
		}
		message.targetActorId = resolvedTarget;

		const inspectablePayload = isPlainObject(message.payload)
			? message.payload
			: parsedStringMsgPayload;
		if (!isPlatformActor && inspectablePayload) {
			if (
				Object.prototype.hasOwnProperty.call(inspectablePayload, "_schedule") &&
				inspectablePayload._schedule !== undefined
			) {
				return deny(
					"PERMISSION_DENIED",
					"internal_schedule_forbidden",
					`PERMISSION_DENIED: worker "${identity.actorId}" cannot supply internal payload._schedule in inbox.post`,
				);
			}
			const spoofField = findWorkerInboxSpoofField(inspectablePayload, identity.actorId);
			if (spoofField !== null) {
				return deny(
					"PERMISSION_DENIED",
					"inbox_payload_spoof_forbidden",
					`PERMISSION_DENIED: worker "${identity.actorId}" cannot include spoofed or reserved payload field "${spoofField}" in inbox.post`,
				);
			}
			const targetsNonSelf =
				resolvedTarget !== identity.actorId || preflight.some((id) => id !== identity.actorId);
			if (
				targetsNonSelf &&
				typeof inspectablePayload.when === "string" &&
				isPeriodicWhenExpression(inspectablePayload.when)
			) {
				return deny(
					"PERMISSION_DENIED",
					"periodic_target_forbidden",
					`PERMISSION_DENIED: worker "${identity.actorId}" cannot schedule periodic inbox timer for another actor "${resolvedTarget}"`,
				);
			}
		}

		const sanitizePayloadObject = (src: Record<string, unknown>): Record<string, unknown> => {
			const payload: Record<string, unknown> = { ...src };
			if (!isPlatformActor) {
				stripWorkerProvisioningFields(payload);
			}
			pinPresentActorKeys(payload, ["senderId", "sender_id", "actorId", "actor_id", "by", "from"]);
			return payload;
		};

		if (isPlainObject(message.payload)) {
			message.payload = sanitizePayloadObject(message.payload);
		} else if (typeof message.payload === "string") {
			if (parsedStringMsgPayload) {
				message.payload = sanitizePayloadObject(parsedStringMsgPayload);
			} else if (!isPlatformActor) {
				// Wrap non-JSON-object string payloads so raw string smuggling into inbox.payload is impossible.
				message.payload = { body: message.payload };
			}
		} else if (message.payload !== undefined && !isPlatformActor) {
			return deny(
				"INVALID_PARAMS",
				"invalid_payload",
				'inbox.post requires "message.payload" to be a plain JSON object or string',
			);
		}
		if (!isPlatformActor) {
			stripWorkerProvisioningFields(message);
		}
		sanitized.message = message;
		return { ok: true, op, sanitized };
	}

	if (op === "inbox.drain") {
		sanitized.ownerActorId = identity.actorId;
		return { ok: true, op, sanitized };
	}

	if (op === "issue.create" || op === "issue.update") {
		if (!isPlainObject(raw.issue)) {
			return deny("INVALID_PARAMS", "invalid_issue", `${op} requires an "issue" object`);
		}
		const issue: Record<string, unknown> = { ...raw.issue };
		if (op === "issue.update") {
			const issueId = typeof issue.id === "string" ? issue.id.trim() : "";
			if (!issueId) {
				return deny("INVALID_PARAMS", "invalid_issue_id", 'issue.update requires a non-empty "issue.id"');
			}
			issue.id = issueId;
		}

		if (issue.meta !== undefined && !isPlainObject(issue.meta)) {
			return deny("INVALID_PARAMS", "invalid_issue_meta", `${op} requires "issue.meta" to be a plain JSON object`);
		}

		for (const key of ["assigneeId", "assignee", "assignee_id"] as const) {
			if (typeof issue[key] === "string" && issue[key].trim() === "parent") {
				issue[key] = identity.parentId ?? "root";
			}
		}

		if (!isPlatformActor && hasUserAssignee(issue)) {
			return deny(
				"PERMISSION_DENIED",
				"user_assignee_forbidden",
				`PERMISSION_DENIED: workers cannot assign issues to "user" via "${op}"`,
			);
		}

		const rawOwnerSignal = issue.ownerSignal ?? issue.owner_signal;
		const normOwnerSignal = typeof rawOwnerSignal === "string" ? rawOwnerSignal.trim().toLowerCase() : "";
		if (
			!isPlatformActor &&
			(normOwnerSignal === "notify" ||
				normOwnerSignal === "needs_decision" ||
				isTruthyFlag(issue.exposeToOwner) ||
				isTruthyFlag(issue.expose_to_owner))
		) {
			return deny(
				"PERMISSION_DENIED",
				"owner_governance_field_forbidden",
				`PERMISSION_DENIED: workers cannot set owner notification/exposure fields via "${op}"`,
			);
		}

		if (op === "issue.create") {
			issue.createdBy = identity.actorId;
			delete issue.created_by;
		}
		pinPresentActorKeys(issue, ["actorId", "by", "senderId"]);

		if (isPlainObject(issue.meta)) {
			const meta: Record<string, unknown> = { ...issue.meta };
			if (op === "issue.create") {
				for (const alias of ISSUE_META_CREATOR_ALIASES) {
					delete meta[alias];
				}
			}
			if (!isPlatformActor && hasUserAssignee(meta)) {
				return deny(
					"PERMISSION_DENIED",
					"user_assignee_forbidden",
					`PERMISSION_DENIED: workers cannot assign issues to "user" via "${op}"`,
				);
			}
			pinPresentActorKeys(meta, ["actorId", "by", "senderId"]);
			issue.meta = meta;
		}

		sanitized.issue = issue;
		return { ok: true, op, sanitized };
	}

	if (op === "issue.dep.add" || op === "issue.dep.remove") {
		const issueId = typeof raw.issueId === "string" ? raw.issueId.trim() : "";
		if (!issueId) {
			return deny("INVALID_PARAMS", "invalid_issue_id", `${op} requires a non-empty "issueId"`);
		}
		const blockedById = typeof raw.blockedById === "string" ? raw.blockedById.trim() : "";
		if (!blockedById) {
			return deny("INVALID_PARAMS", "invalid_blocked_by_id", `${op} requires a non-empty "blockedById"`);
		}
		sanitized.issueId = issueId;
		sanitized.blockedById = blockedById;
		return { ok: true, op, sanitized };
	}

	if (op === "note.create") {
		if (!isPlainObject(raw.note)) {
			return deny("INVALID_PARAMS", "invalid_note", 'note.create requires a "note" object');
		}
		const note: Record<string, unknown> = { ...raw.note };
		const rawNoteActorId = typeof note.actorId === "string" ? note.actorId.trim() : "";
		note.actorId = isPlatformActor ? (rawNoteActorId || identity.actorId) : identity.actorId;
		if (note.pinnedBy !== undefined) {
			if (!isPlatformActor) {
				note.pinnedBy = identity.actorId;
			} else if (typeof note.pinnedBy === "string") {
				const trimmedPinnedBy = note.pinnedBy.trim();
				note.pinnedBy = trimmedPinnedBy || identity.actorId;
			}
		}
		pinPresentActorKeys(note, ["by", "senderId"]);
		if (note.systemPin === true) {
			const scopeErr = validatePinScopeForCaller(op, note.scope, identity, isPlatformActor);
			if (scopeErr) return scopeErr;
		}
		sanitized.note = note;
		return { ok: true, op, sanitized };
	}

	if (op === "note.list_pinned_all") {
		if (!isPlatformActor) {
			return deny(
				"PERMISSION_DENIED",
				"worker_pinned_audit_denied",
				`Worker "${identity.actorId}" is not permitted to run note.list_pinned_all (root only)`,
			);
		}
		sanitized.callerActorId = identity.actorId;
		return { ok: true, op, sanitized };
	}

	if (op === "note.pin" || op === "note.unpin") {
		if (op === "note.pin") {
			const rawScope = typeof raw.scope === "string" ? raw.scope.trim() : "";
			const scopeErr = validatePinScopeForCaller(op, raw.scope, identity, isPlatformActor);
			if (scopeErr) return scopeErr;
			if (!isPlatformActor && !rawScope) {
				sanitized.scope = `actor:${identity.actorId}`;
			}
		}
		const rawTargetActorId = typeof raw.actorId === "string" ? raw.actorId.trim() : "";
		sanitized.actorId = isPlatformActor ? (rawTargetActorId || identity.actorId) : identity.actorId;
		return { ok: true, op, sanitized };
	}

	if (op === "issue.request.resolve") {
		if (!isPlainObject(raw.resolve)) {
			return deny("INVALID_PARAMS", "invalid_resolve", 'issue.request.resolve requires a "resolve" object');
		}
		sanitized.resolve = { ...raw.resolve, resolvedBy: identity.actorId, callerRole: "actor" };
		sanitized.callerActorId = identity.actorId;
		return { ok: true, op, sanitized };
	}

	if (op === "wait.register") {
		if (!isPlainObject(raw.wait)) {
			return deny("INVALID_PARAMS", "invalid_wait", 'wait.register requires a "wait" object');
		}
		const wait: Record<string, unknown> = { ...raw.wait, actorId: identity.actorId };
		pinPresentActorKeys(wait, ["by", "senderId"]);
		sanitized.wait = wait;
		return { ok: true, op, sanitized };
	}

	if (op === "wait.cancel") {
		const waitId = typeof raw.waitId === "string" ? raw.waitId.trim() : "";
		if (!waitId) {
			return deny("INVALID_PARAMS", "invalid_wait_id", 'wait.cancel requires a non-empty "waitId" string');
		}
		sanitized.waitId = waitId;
		sanitized.actorId = identity.actorId;
		sanitized.callerActorId = identity.actorId;
		sanitized.callerActorKind = identity.actorKind ?? null;
		sanitized.actorKind = identity.actorKind ?? null;
		return { ok: true, op, sanitized };
	}

	if (op === "boundary.commit") {
		if (!isRootActor) {
			return deny(
				"PERMISSION_DENIED",
				"op_not_allowlisted",
				`PERMISSION_DENIED: non-root actor "${identity.actorId}" cannot submit boundary.commit via WorkerCapabilityProxy`,
			);
		}
		if (!isPlainObject(raw.boundary)) {
			return deny("INVALID_PARAMS", "invalid_boundary", 'boundary.commit requires a "boundary" object');
		}
		const rawActorId = typeof raw.boundary.actorId === "string" ? raw.boundary.actorId.trim() : "";
		if (!rawActorId) {
			return deny("INVALID_PARAMS", "invalid_boundary", 'boundary.commit requires a non-empty "boundary.actorId"');
		}
		sanitized.boundary = { ...raw.boundary, actorId: rawActorId };
		return { ok: true, op, sanitized };
	}

	if (op === "compact.commit") {
		if (!isPlainObject(raw.compact)) {
			return deny("INVALID_PARAMS", "invalid_compact", 'compact.commit requires a "compact" object');
		}
		const rawActorId = typeof raw.compact.actorId === "string" ? raw.compact.actorId.trim() : "";
		if (!rawActorId) {
			return deny("INVALID_PARAMS", "invalid_compact", 'compact.commit requires a non-empty "compact.actorId"');
		}
		if (!isPlatformActor && rawActorId !== identity.actorId) {
			return deny(
				"PERMISSION_DENIED",
				"target_actor_forbidden",
				`PERMISSION_DENIED: worker "${identity.actorId}" cannot invoke compact.commit for another actor "${rawActorId}"`,
			);
		}
		const compactObj: Record<string, unknown> = {
			...raw.compact,
			actorId: isPlatformActor ? rawActorId : identity.actorId,
		};
		pinPresentActorKeys(compactObj, ["by", "senderId"]);
		sanitized.compact = compactObj;
		return { ok: true, op, sanitized };
	}

	if (op === "worktree_lease.release") {
		const leaseId = typeof raw.leaseId === "string" ? raw.leaseId.trim() : "";
		if (!leaseId) {
			return deny("INVALID_PARAMS", "invalid_lease_id", 'worktree_lease.release requires a non-empty "leaseId" string');
		}
		let leaseEpoch: number | undefined;
		if (raw.leaseEpoch !== undefined) {
			if (typeof raw.leaseEpoch !== "number" || !Number.isInteger(raw.leaseEpoch) || raw.leaseEpoch < 1) {
				return deny(
					"INVALID_PARAMS",
					"invalid_lease_epoch",
					'worktree_lease.release "leaseEpoch" must be a positive integer when provided',
				);
			}
			leaseEpoch = raw.leaseEpoch;
		}
		return {
			ok: true,
			op,
			sanitized: {
				op,
				leaseId,
				...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
			},
		};
	}

	return { ok: true, op, sanitized };
}
