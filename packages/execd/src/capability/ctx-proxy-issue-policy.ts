// Pure Dream capability verification, Owner-issue guards, and
// note pin-scope validators extracted from `ctx-proxy-policy.ts`.

import { parseAndNormalizePinScope, type ParsedPinScope } from "../../../kernel/src/index.ts";

/** Server-verified capability name granting scoped Dream note pinning. */
export const DREAM_PIN_CAPABILITY = "dream:pin" as const;

export const ISSUE_META_CREATOR_ALIASES = [
	"created_by",
	"createdBy",
	"filer",
	"filedBy",
	"filed_by",
] as const;
export const CLOSED_ISSUE_STATUSES: ReadonlySet<string> = new Set([
	"done",
	"cancelled",
	"closed",
]);

export interface WorkerIdentity {
	actorId: string;
	parentId: string | null;
	/** Server-pinned parent actor kind (`root` | `project` | ...); NEVER caller-supplied. */
	parentKind?: string | null;
	projectId?: string | null;
	actorKind?: string | null;
	/** Server-pinned capabilities (e.g. `["dream:pin"]`); NEVER derived from caller input or `actorId` prefix. */
	capabilities?: readonly string[];
	/** Explicit server-verified Dream worker flag; NEVER inferred from `actorId.startsWith("dream-")`. */
	isDreamWorker?: boolean;
}

export type SanitizeWorkerRequestResult =
	| { ok: true; op: string; sanitized: Record<string, unknown> }
	| { ok: false; op: string; code: string; message: string; reason: string };

export function isPlainObject(val: unknown): val is Record<string, unknown> {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function isUserAssigneeValue(val: unknown): boolean {
	if (typeof val !== "string") return false;
	const norm = val.trim().toLowerCase();
	return norm === "user" || norm === "owner";
}

export function getAllowedActorQueryTargets(identity: WorkerIdentity): Set<string> {
	const allowedTargets = new Set<string>(["root", identity.actorId]);
	const parentId = identity.parentId?.trim();
	if (parentId) allowedTargets.add(parentId);
	const projectId = identity.projectId?.trim();
	if (projectId) allowedTargets.add(projectId);
	return allowedTargets;
}

export function validateActorQueryRequest(
	op: "actor.get" | "actor.status" | "actor.ps" | "actor.list",
	raw: Record<string, unknown>,
	sanitized: Record<string, unknown>,
	identity: WorkerIdentity,
	isPlatformActor: boolean,
): SanitizeWorkerRequestResult {
	const allowedTargets = isPlatformActor ? null : getAllowedActorQueryTargets(identity);

	if (op === "actor.get") {
		const rawTarget = typeof raw.actorId === "string" ? raw.actorId.trim() : "";
		const targetActorId = rawTarget || identity.actorId;
		if (allowedTargets && !allowedTargets.has(targetActorId)) {
			return {
				ok: false,
				op,
				code: "PERMISSION_DENIED",
				message: `PERMISSION_DENIED: worker "${identity.actorId}" cannot query actor.get for "${targetActorId}"`,
				reason: "target_actor_forbidden",
			};
		}
		sanitized.actorId = targetActorId;
		return { ok: true, op, sanitized };
	}

	if (raw.targetActorId !== undefined) {
		const targetActorId = typeof raw.targetActorId === "string" ? raw.targetActorId.trim() : "";
		if (!targetActorId) {
			return {
				ok: false,
				op,
				code: "INVALID_PARAMS",
				message: `${op} requires a non-empty string "targetActorId" when provided`,
				reason: "invalid_target",
			};
		}
		if (allowedTargets && !allowedTargets.has(targetActorId)) {
			return {
				ok: false,
				op,
				code: "PERMISSION_DENIED",
				message: `PERMISSION_DENIED: worker "${identity.actorId}" cannot query ${op} for "${targetActorId}"`,
				reason: "target_actor_forbidden",
			};
		}
		sanitized.targetActorId = targetActorId;
	}

	if (op === "actor.status") {
		return { ok: true, op, sanitized };
	}

	if (raw.filter !== undefined) {
		if (!isPlainObject(raw.filter)) {
			return {
				ok: false,
				op,
				code: "INVALID_PARAMS",
				message: `${op} requires "filter" to be a plain JSON object`,
				reason: "invalid_filter",
			};
		}
		const filter: Record<string, unknown> = { ...raw.filter };
		if (allowedTargets) {
			const actorFilterKeys =
				op === "actor.ps"
					? (["projectFilter", "projectId", "parentId", "targetActorId", "actorId"] as const)
					: (["projectId", "parentId", "targetActorId", "actorId"] as const);
			for (const key of actorFilterKeys) {
				const rawVal = filter[key];
				if (rawVal === undefined || rawVal === null) continue;
				const targetVal = typeof rawVal === "string" ? rawVal.trim() : "";
				if (!targetVal || !allowedTargets.has(targetVal)) {
					return {
						ok: false,
						op,
						code: "PERMISSION_DENIED",
						message: `PERMISSION_DENIED: worker "${identity.actorId}" cannot query ${op} with ${key} "${targetVal || String(rawVal)}"`,
						reason: "target_actor_forbidden",
					};
				}
				filter[key] = targetVal;
			}
		}
		sanitized.filter = filter;
	}

	return { ok: true, op, sanitized };
}

export function filterWorkerActorQueryResponse(
	op: string,
	upstreamResp: Record<string, unknown>,
	identity: WorkerIdentity,
	postFilterLimit?: number,
): Record<string, unknown> {
	if (identity.actorKind?.trim().toLowerCase() === "root") return upstreamResp;
	if (op !== "actor.list" && op !== "actor.ps") return upstreamResp;
	if (upstreamResp.ok !== true || !isPlainObject(upstreamResp.data)) return upstreamResp;

	const allowedTargets = getAllowedActorQueryTargets(identity);
	const data: Record<string, unknown> = { ...upstreamResp.data };
	if (Array.isArray(data.actors)) {
		const filteredActors = data.actors.filter(
			(item) => isPlainObject(item) && typeof item.id === "string" && allowedTargets.has(item.id.trim()),
		);
		data.actors =
			postFilterLimit !== undefined && Number.isInteger(postFilterLimit) && postFilterLimit > 0
				? filteredActors.slice(0, postFilterLimit)
				: filteredActors;
	}
	return { ...upstreamResp, data };
}

/**
 * Returns `true` ONLY when server-pinned identity metadata explicitly grants Dream privilege.
 * Never inspects `identity.actorId.startsWith("dream-")` so arbitrary actors cannot forge Dream scope.
 */
export function hasVerifiedDreamCapability(identity: WorkerIdentity): boolean {
	if (identity.isDreamWorker === true) return true;
	if (identity.actorKind?.trim().toLowerCase() === "dream") return true;
	if (Array.isArray(identity.capabilities)) {
		return identity.capabilities.some((cap) => {
			if (typeof cap !== "string") return false;
			const norm = cap.trim().toLowerCase();
			return norm === "dream" || norm === DREAM_PIN_CAPABILITY;
		});
	}
	return false;
}

function isSelfScope(parsed: ParsedPinScope, actorId: string): boolean {
	if (parsed.kind !== "string") return false;
	return parsed.token === actorId || parsed.token === `actor:${actorId}`;
}

export function validatePinScopeForCaller(
	op: string,
	rawScope: unknown,
	identity: WorkerIdentity,
	isPlatformActor: boolean,
): SanitizeWorkerRequestResult | null {
	if (rawScope === undefined || rawScope === null) {
		return null;
	}
	if (typeof rawScope !== "string") {
		return {
			ok: false,
			op,
			code: "INVALID_ARGUMENT",
			message: `Invalid pin scope: expected string`,
			reason: "invalid_pin_scope",
		};
	}
	const rawTrimmed = rawScope.trim();

	let parsed: ParsedPinScope;
	try {
		parsed = parseAndNormalizePinScope(rawTrimmed);
	} catch (err) {
		return {
			ok: false,
			op,
			code: "INVALID_ARGUMENT",
			message: err instanceof Error ? err.message : `Invalid pin scope "${rawTrimmed}"`,
			reason: "invalid_pin_scope",
		};
	}

	if (isPlatformActor) return null;
	if (isSelfScope(parsed, identity.actorId)) return null;

	if (!hasVerifiedDreamCapability(identity)) {
		return {
			ok: false,
			op,
			code: "PERMISSION_DENIED",
			message: `Worker "${identity.actorId}" cannot ${op === "note.pin" ? "pin" : "systemPin"} outside actor:${identity.actorId}`,
			reason: "worker_pin_scope_denied",
		};
	}

	// Even verified project-scoped Dream workers cannot pin global/wildcard/role scopes when parent is not root.
	// Root Master actors may have non-literal IDs (e.g. `agent1` with `parentKind === "root"`).
	const parentKindNorm = identity.parentKind?.trim().toLowerCase() ?? "";
	const parentNorm = identity.parentId?.trim().toLowerCase() ?? "";
	const isRootParent = parentKindNorm ? parentKindNorm === "root" : parentNorm === "root";
	if (!isRootParent && parsed.hasWildcard) {
		return {
			ok: false,
			op,
			code: "PERMISSION_DENIED",
			message: `Dream worker "${identity.actorId}" cannot pin wildcard scope "${parsed.normalized}" outside parent "${identity.parentId ?? "unknown"}"`,
			reason: "dream_wildcard_scope_denied",
		};
	}
	return null;
}

interface UpstreamIssueRow {
	ownerExposedAt?: number | null;
	owner_exposed_at?: number | null;
	assigneeId?: string | null;
	assignee_id?: string | null;
	createdBy?: string | null;
	created_by?: string | null;
	status?: string | null;
	ownerSignal?: string | null;
	owner_signal?: string | null;
	blockedBy?: readonly unknown[] | null;
	blocked_by?: readonly unknown[] | null;
	blockers?: readonly unknown[] | null;
	meta?: Record<string, unknown> | string | null;
}

const ISSUE_REMOVE_BLOCKER_KEYS = [
	"removeBlockers",
	"remove_blockers",
	"removeBlockedBy",
	"remove_blocked_by",
] as const;

const ISSUE_REPLACE_BLOCKER_KEYS = [
	"blockedBy",
	"blocked_by",
] as const;

const ISSUE_DEPENDENCY_KEYS = [
	"addBlockers",
	"add_blockers",
	...ISSUE_REMOVE_BLOCKER_KEYS,
	...ISSUE_REPLACE_BLOCKER_KEYS,
] as const;

const ISSUE_OWNER_GOVERNANCE_KEYS = [
	"ownerSignal",
	"owner_signal",
	"deferUntil",
	"defer_until",
	"exposeToOwner",
	"expose_to_owner",
] as const;

export function isTruthyFlag(val: unknown): boolean {
	return val === true || val === 1;
}

function isClosedIssueStatusValue(status: unknown): boolean {
	return typeof status === "string" && CLOSED_ISSUE_STATUSES.has(status.trim().toLowerCase());
}

function parseIssueMetaObject(meta: unknown): Record<string, unknown> | null {
	if (isPlainObject(meta)) return meta;
	if (typeof meta === "string" && meta.trim()) {
		try {
			const parsed = JSON.parse(meta) as unknown;
			if (isPlainObject(parsed)) return parsed;
		} catch {
			return null;
		}
	}
	return null;
}

function isOwnerDecisionProtectedIssueRow(row: UpstreamIssueRow): boolean {
	if (isClosedIssueStatusValue(row.status)) return false;
	const rawSignal = row.ownerSignal ?? row.owner_signal;
	const signal = typeof rawSignal === "string" ? rawSignal.trim().toLowerCase() : "";
	return signal === "needs_decision";
}

function hasIssueDependencyMutation(req: Record<string, unknown>): boolean {
	for (const key of ISSUE_DEPENDENCY_KEYS) {
		if (req[key] !== undefined) return true;
	}
	if (isPlainObject(req.issue)) {
		for (const key of ISSUE_DEPENDENCY_KEYS) {
			if (req.issue[key] !== undefined) return true;
		}
	}
	return false;
}

function issueUpdateTouchesProtectedScope(req: Record<string, unknown>): boolean {
	if (hasIssueDependencyMutation(req)) return true;
	if (!isPlainObject(req.issue)) return false;
	if (isClosedIssueStatusValue(req.issue.status)) return true;
	for (const key of ISSUE_OWNER_GOVERNANCE_KEYS) {
		if (req.issue[key] !== undefined) return true;
	}
	return false;
}

function evaluateUpstreamProtectedIssueRow(
	op: "issue.update" | "issue.dep.add" | "issue.dep.remove",
	issueId: string,
	row: UpstreamIssueRow,
): { code: string; message: string; reason: string } | null {
	const verb = op === "issue.update" ? "modify" : `run ${op} on`;
	if ((row.ownerExposedAt ?? row.owner_exposed_at) != null) {
		return {
			code: "PERMISSION_DENIED",
			reason: "owner_exposed_issue_forbidden",
			message: `PERMISSION_DENIED: workers cannot ${verb} Owner-exposed issue "${issueId}"`,
		};
	}
	if (isOwnerDecisionProtectedIssueRow(row)) {
		return {
			code: "PERMISSION_DENIED",
			reason: "owner_governed_issue_forbidden",
			message: `PERMISSION_DENIED: workers cannot ${verb} owner-governed issue "${issueId}"`,
		};
	}
	return null;
}

function hasUnresolvedOtherActorOwnerRequest(
	rows: readonly unknown[],
	callerActorId: string,
): boolean {
	const normCaller = callerActorId.trim();
	for (const item of rows) {
		if (!isPlainObject(item)) return true;
		const resolvedAt = item.resolvedAt ?? item.resolved_at;
		if (resolvedAt !== null && resolvedAt !== undefined) continue;
		const rawSender = item.senderId ?? item.sender_id;
		const sender = typeof rawSender === "string" ? rawSender.trim() : "";
		if (!sender || sender !== normCaller) return true;
	}
	return false;
}

function parseBlockerIdList(
	raw: unknown,
	fieldName: string,
): { ok: true; ids: string[] } | { ok: false; message: string } {
	if (!Array.isArray(raw)) {
		return { ok: false, message: `${fieldName} must be an array of non-empty issue IDs` };
	}
	const ids: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || !item.trim()) {
			return { ok: false, message: `${fieldName} must contain only non-empty string issue IDs` };
		}
		ids.push(item.trim());
	}
	return { ok: true, ids };
}

function extractBlockerIdFromEntry(item: unknown): string | null {
	if (typeof item === "string") {
		const trimmed = item.trim();
		return trimmed || null;
	}
	if (isPlainObject(item)) {
		for (const key of ["id", "blockedById", "blocked_by_id"] as const) {
			const val = item[key];
			if (typeof val === "string" && val.trim()) return val.trim();
		}
	}
	return null;
}

function extractBlockerIdsFromMeta(meta: unknown): string[] {
	const metaObj = parseIssueMetaObject(meta);
	if (!metaObj) return [];
	const out = new Set<string>();
	for (const key of ISSUE_REPLACE_BLOCKER_KEYS) {
		const raw = metaObj[key];
		if (!Array.isArray(raw)) continue;
		for (const item of raw) {
			const id = extractBlockerIdFromEntry(item);
			if (id) out.add(id);
		}
	}
	return [...out];
}

function extractExistingBlockerIdsFromRow(row: UpstreamIssueRow): {
	hasExplicitDepsList: boolean;
	ids: string[];
	malformed: boolean;
} {
	const out = new Set<string>(extractBlockerIdsFromMeta(row.meta));
	let hasExplicitDepsList = false;
	for (const rawList of [row.blockedBy, row.blocked_by, row.blockers]) {
		if (rawList === undefined || rawList === null) continue;
		if (!Array.isArray(rawList)) {
			return { hasExplicitDepsList: true, ids: [], malformed: true };
		}
		hasExplicitDepsList = true;
		for (const item of rawList) {
			const id = extractBlockerIdFromEntry(item);
			if (!id) {
				return { hasExplicitDepsList: true, ids: [], malformed: true };
			}
			out.add(id);
		}
	}
	return { hasExplicitDepsList, ids: [...out], malformed: false };
}

export function isWorkerOwnedIssueRow(row: UpstreamIssueRow, callerActorId: string): boolean {
	const normCaller = callerActorId.trim();
	if (!normCaller) return false;
	const rawAssignee = row.assigneeId ?? row.assignee_id;
	const assignee = typeof rawAssignee === "string" ? rawAssignee.trim() : "";
	if (assignee) {
		return assignee === normCaller;
	}
	const rawCreatedBy = row.createdBy ?? row.created_by;
	const createdBy = typeof rawCreatedBy === "string" ? rawCreatedBy.trim() : "";
	return Boolean(createdBy) && createdBy === normCaller;
}

export function evaluateWorkerIssueOwnership(
	op: "issue.update" | "issue.dep.add" | "issue.dep.remove",
	issueId: string,
	row: UpstreamIssueRow,
	callerActorId: string,
): { code: string; message: string; reason: string } | null {
	if (isWorkerOwnedIssueRow(row, callerActorId)) return null;
	const verb = op === "issue.update" ? "modify" : `run ${op} on`;
	return {
		code: "PERMISSION_DENIED",
		reason: "issue_not_owned_by_worker",
		message: `PERMISSION_DENIED: worker "${callerActorId.trim()}" cannot ${verb} issue "${issueId}" not assigned to or owned by this worker`,
	};
}

export async function authorizeUpstreamIssueMutation(
	op: "issue.update" | "issue.dep.add" | "issue.dep.remove",
	sanitized: Record<string, unknown>,
	callerActorId: string,
	callUpstream: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
	callerActorKind?: string | null,
): Promise<{ code: string; message: string; reason: string } | null> {
	const deny = (reason: string, message: string, code = "PERMISSION_DENIED") => ({ code, message, reason });
	const normCallerKind = callerActorKind?.trim().toLowerCase() ?? "";
	const isCoordinatorCaller = normCallerKind === "root";
	const issueObj = isPlainObject(sanitized.issue) ? sanitized.issue : null;
	const issueId =
		op === "issue.update"
			? (issueObj && typeof issueObj.id === "string" ? issueObj.id.trim() : "")
			: (typeof sanitized.issueId === "string" ? sanitized.issueId.trim() : "");
	if (!issueId) {
		return deny("invalid_issue_id", `${op} requires a non-empty issue id`, "INVALID_PARAMS");
	}

	const removedBlockerIds = new Set<string>();
	const replacementBlockerSets: Array<Set<string>> = [];

	if (op === "issue.dep.remove") {
		const rawBlockedById = sanitized.blockedById ?? sanitized.blocked_by_id;
		const blockedById = typeof rawBlockedById === "string" ? rawBlockedById.trim() : "";
		if (!blockedById) {
			return deny("invalid_blocked_by_id", `${op} requires a non-empty blockedById`, "INVALID_PARAMS");
		}
		removedBlockerIds.add(blockedById);
	} else if (op === "issue.update") {
		const containers: Record<string, unknown>[] = issueObj ? [sanitized, issueObj] : [sanitized];
		for (const container of containers) {
			for (const key of ISSUE_REMOVE_BLOCKER_KEYS) {
				if (container[key] === undefined) continue;
				const parsed = parseBlockerIdList(container[key], key);
				if (!parsed.ok) {
					return deny("invalid_blocker_ids", parsed.message, "INVALID_PARAMS");
				}
				for (const id of parsed.ids) removedBlockerIds.add(id);
			}
			for (const key of ISSUE_REPLACE_BLOCKER_KEYS) {
				if (container[key] === undefined) continue;
				const parsed = parseBlockerIdList(container[key], key);
				if (!parsed.ok) {
					return deny("invalid_blocker_ids", parsed.message, "INVALID_PARAMS");
				}
				replacementBlockerSets.push(new Set(parsed.ids));
			}
		}
	}

	const resp = await callUpstream({ op: "issue.get", issueId });
	if (resp.ok !== true) {
		return deny("kernel_authz_check_failed", `PERMISSION_DENIED: failed to verify ${op} authorization via kernel`);
	}
	if (resp.data !== null && resp.data !== undefined && !isPlainObject(resp.data)) {
		return deny("kernel_authz_check_failed", `PERMISSION_DENIED: malformed issue.get authorization payload for ${op}`);
	}
	const row = (resp.data ?? null) as UpstreamIssueRow | null;
	let checkedDownstreamFull = false;
	if (row) {
		const rawIdemKey =
			op === "issue.update" &&
			!isCoordinatorCaller &&
			removedBlockerIds.size === 0 &&
			replacementBlockerSets.length === 0 &&
			!hasIssueDependencyMutation(sanitized) &&
			issueObj &&
			issueObj.meta === undefined &&
			typeof issueObj.idempotencyKey === "string"
				? issueObj.idempotencyKey.trim()
				: "";
		let verifiedIdemReplay: boolean | null = null;
		const isCommittedIdemReplay = async (): Promise<boolean> => {
			if (!rawIdemKey) return false;
			if (verifiedIdemReplay !== null) return verifiedIdemReplay;
			const idemResp = await callUpstream({
				op: "issue.get",
				issueId,
				idempotencyKey: rawIdemKey,
				idempotencyActorId: callerActorId,
			});
			verifiedIdemReplay =
				idemResp.ok === true &&
				isPlainObject(idemResp.data) &&
				idemResp.data.idempotentReplayForCaller === true;
			return verifiedIdemReplay;
		};
		const protectionErr = evaluateUpstreamProtectedIssueRow(op, issueId, row);
		if (protectionErr && !(await isCommittedIdemReplay())) return protectionErr;
		if (op === "issue.dep.add" || op === "issue.dep.remove" || issueUpdateTouchesProtectedScope(sanitized)) {
			const reqResp = await callUpstream({ op: "issue.request.list", issueId, openOnly: true });
			if (reqResp.ok !== true || !Array.isArray(reqResp.data)) {
				return deny(
					"kernel_authz_check_failed",
					`PERMISSION_DENIED: failed to verify open owner_requests for ${op} via kernel`,
				);
			}
			if (hasUnresolvedOtherActorOwnerRequest(reqResp.data, callerActorId) && !(await isCommittedIdemReplay())) {
				const verb = op === "issue.update" ? "modify" : `run ${op} on`;
				return deny(
					"owner_request_protected_issue_forbidden",
					`PERMISSION_DENIED: workers cannot ${verb} issue "${issueId}" while unresolved owner_requests from other actors exist`,
				);
			}
			checkedDownstreamFull = true;
		}
		if (!isCoordinatorCaller) {
			const ownershipErr = evaluateWorkerIssueOwnership(op, issueId, row, callerActorId);
			if (ownershipErr && !(await isCommittedIdemReplay())) return ownershipErr;
		}

		if (op === "issue.update" && replacementBlockerSets.length > 0) {
			const extracted = extractExistingBlockerIdsFromRow(row);
			if (extracted.malformed) {
				return deny(
					"kernel_authz_check_failed",
					`PERMISSION_DENIED: malformed existing blockers payload for ${op}`,
				);
			}
			const existingBlockers = new Set<string>(extracted.ids);
			if (!extracted.hasExplicitDepsList) {
				const showResp = await callUpstream({ op: "issue.show", issueId, callerActorId });
				if (
					showResp.ok !== true ||
					!isPlainObject(showResp.data) ||
					!Array.isArray(showResp.data.blockers)
				) {
					return deny(
						"kernel_authz_check_failed",
						`PERMISSION_DENIED: failed to verify existing blockers for ${op} via kernel`,
					);
				}
				for (const item of showResp.data.blockers) {
					const existingId = extractBlockerIdFromEntry(item);
					if (!existingId) {
						return deny(
							"kernel_authz_check_failed",
							`PERMISSION_DENIED: malformed existing blocker entry for ${op}`,
						);
					}
					existingBlockers.add(existingId);
				}
			}
			for (const desiredSet of replacementBlockerSets) {
				for (const existingId of existingBlockers) {
					if (!desiredSet.has(existingId)) {
						removedBlockerIds.add(existingId);
					}
				}
			}
		}

		if (op === "issue.update" && issueObj && issueObj.meta !== undefined) {
			const prevMetaBlockers = extractBlockerIdsFromMeta(row.meta);
			if (prevMetaBlockers.length > 0) {
				const nextMetaBlockers = new Set(extractBlockerIdsFromMeta(issueObj.meta));
				for (const prevId of prevMetaBlockers) {
					if (!nextMetaBlockers.has(prevId)) {
						removedBlockerIds.add(prevId);
					}
				}
			}
		}
	}

	// Removing a blocker edge from an unprotected downstream issue must not bypass
	// an upstream Owner-exposed, owner-governed, or open-owner_requests issue.
	for (const blockerId of removedBlockerIds) {
		if (blockerId === issueId && checkedDownstreamFull) continue;
		const blockerResp = await callUpstream({ op: "issue.get", issueId: blockerId });
		if (blockerResp.ok !== true) {
			return deny(
				"kernel_authz_check_failed",
				`PERMISSION_DENIED: failed to verify upstream blocker "${blockerId}" authorization for ${op} via kernel`,
			);
		}
		if (blockerResp.data !== null && blockerResp.data !== undefined && !isPlainObject(blockerResp.data)) {
			return deny(
				"kernel_authz_check_failed",
				`PERMISSION_DENIED: malformed issue.get authorization payload for upstream blocker "${blockerId}" in ${op}`,
			);
		}
		const blockerRow = (blockerResp.data ?? null) as UpstreamIssueRow | null;
		if (!blockerRow) continue;
		const blockerProtectionErr = evaluateUpstreamProtectedIssueRow(op, blockerId, blockerRow);
		if (blockerProtectionErr) {
			return {
				...blockerProtectionErr,
				message: `PERMISSION_DENIED: workers cannot remove blocker "${blockerId}" from issue "${issueId}" via ${op} (${blockerProtectionErr.message.replace(/^PERMISSION_DENIED:\s*/i, "")})`,
			};
		}
		const blockerReqResp = await callUpstream({ op: "issue.request.list", issueId: blockerId, openOnly: true });
		if (blockerReqResp.ok !== true || !Array.isArray(blockerReqResp.data)) {
			return deny(
				"kernel_authz_check_failed",
				`PERMISSION_DENIED: failed to verify open owner_requests for upstream blocker "${blockerId}" in ${op} via kernel`,
			);
		}
		if (hasUnresolvedOtherActorOwnerRequest(blockerReqResp.data, callerActorId)) {
			return deny(
				"owner_request_protected_issue_forbidden",
				`PERMISSION_DENIED: workers cannot remove blocker "${blockerId}" from issue "${issueId}" via ${op} while unresolved owner_requests from other actors exist`,
			);
		}
	}

	return null;
}
