import type { ActiveDelegateEntry } from "./provider-registry.ts";

export function isDelegatePreemption(reason: string): boolean {
	return reason === "worker_compact_session_rotate" || reason === "context_compacted_conflict" ||
		reason === "user_input_interrupt" || reason === "inbox_interrupt" ||
		reason === "interrupt" || reason === "turn_lease_expired" || reason === "turn_heartbeat:lease_expired";
}

export async function waitForActiveDelegateDrain(
	draining: readonly Promise<unknown>[],
	maxWaitMs = 2_500,
): Promise<boolean> {
	if (draining.length === 0) return true;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			Promise.allSettled(draining).then(results => results.every(result => result.status === "fulfilled")),
			new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), maxWaitMs).unref(); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Only a verified lease can displace another run. Publish it before awaiting
 * teardown so a delayed older RPC can never cancel its successor. */
export async function fenceDelegateTurn(
	current: ActiveDelegateEntry,
	active: Iterable<ActiveDelegateEntry>,
	lease: ActiveDelegateEntry["turnLease"],
): Promise<"ready" | "turn_not_owned" | "drain_timeout"> {
	if (current.controller.signal.aborted) return "turn_not_owned";
	const prior: ActiveDelegateEntry[] = [];
	for (const other of active) {
		if (other === current || other.actorId !== current.actorId) continue;
		const prev = other.turnLease;
		if (lease && prev && prev.kernelSockPath === lease.kernelSockPath) {
			if (prev.leaseEpoch > lease.leaseEpoch || (prev.leaseEpoch === lease.leaseEpoch &&
				(prev.turnId !== lease.turnId || !other.controller.signal.aborted))) return "turn_not_owned";
			prior.push(other);
		} else if ((!lease || !prev) && other.controller.signal.aborted && other.workDir === current.workDir) {
			// Also cover callers without a lease that have already cancelled a run.
			prior.push(other);
		}
	}
	current.turnLease = lease;
	const draining: Promise<void>[] = [];
	for (const other of prior) {
		other.controller.abort("turn_not_owned");
		if (other.done) draining.push(other.done);
	}
	// A timed-out client or cancel RPC is never proof that the CLI exited.
	// Leave the old entry registered and refuse to dispatch if it cannot drain.
	if (draining.length !== prior.length || !await waitForActiveDelegateDrain(draining, 10_000)) return "drain_timeout";
	return current.controller.signal.aborted ? "turn_not_owned" : "ready";
}
