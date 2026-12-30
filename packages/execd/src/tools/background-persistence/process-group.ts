// Process group identity capture, untracked-child liveness checks, and verified
// cross-platform process-group/tree termination for background tasks.

import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
	isZombieState,
	listEnvelopeMembers,
	readHostBootId,
	readProcessIdentity,
	signalPidVerified,
	type EnvelopeMembersResult,
	type ProcessIdentity,
	type SignalVerifiedResult,
} from "../../../../platform/src/index.ts";

export interface GroupIdentity {
	readonly pid: number;
	readonly startTime: string;
	readonly bootId: string;
	readonly platform?: NodeJS.Platform;
	readonly detached?: boolean;
}

export interface BackgroundProcessOps {
	readonly platform?: NodeJS.Platform;
	readonly selfPid?: number;
	readonly getBootId?: (platform: NodeJS.Platform) => string | undefined;
	readonly readIdentity?: (pid: number, platform: NodeJS.Platform) => ProcessIdentity | null;
	readonly listMembers?: (opts: {
		rootPid?: number;
		rootPgid?: number;
		rootIdentity?: ProcessIdentity | null;
		platform: NodeJS.Platform;
	}) => EnvelopeMembersResult;
	readonly signalGroup?: (pgid: number, signal: NodeJS.Signals) => void;
	readonly signalPid?: (target: ProcessIdentity, signal: NodeJS.Signals) => SignalVerifiedResult;
	readonly terminateWin32Tree?: (pid: number) => void;
	readonly isPidAlive?: (pid: number) => boolean;
	readonly pollIntervalMs?: number;
	readonly pollAttempts?: number;
}

export type BackgroundGroupReapOutcome = "terminated" | "already_exited" | "rebooted";

/**
 * Checks whether `pid` is a live process belonging to the current daemon when full group identity
 * capture failed (e.g. transient `ps`/`powershell`/`sysctl` timeout), without treating foreign EPERM PIDs as ours.
 */
export function detectUntrackedLiveChildPid(
	pid: number | undefined,
	ops?: BackgroundProcessOps,
): number | undefined {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
	const plat = ops?.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const ident = ops?.readIdentity
		? ops.readIdentity(pid, plat)
		: readProcessIdentity(pid, { platform: plat });
	if (ident) {
		if (isZombieState(ident.state) || ident.ppid !== selfPid) return;
		return pid;
	}
	if (ops?.isPidAlive) {
		return ops.isPidAlive(pid) ? pid : undefined;
	}
	try {
		process.kill(pid, 0);
		return pid;
	} catch {
		return;
	}
}

// Capture once at promotion. A later state flush must never adopt a recycled PID.
export function captureBackgroundGroup(
	pid: number | undefined,
	opts: { detached?: boolean; ops?: BackgroundProcessOps } = {},
): GroupIdentity | undefined {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
	const ops = opts.ops;
	const plat = ops?.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const detached = opts.detached ?? (plat !== "win32");
	if (plat !== "win32" && !detached) return;

	const boot = ops?.getBootId ? ops.getBootId(plat) : readHostBootId(plat);
	if (!boot) return;
	const leader = ops?.readIdentity
		? ops.readIdentity(pid, plat)
		: readProcessIdentity(pid, { platform: plat });
	if (!leader || isZombieState(leader.state) || !leader.startTime) return;
	if (leader.ppid !== selfPid) return;
	if (plat !== "win32" && leader.pgid !== pid) return;
	return { pid, startTime: leader.startTime, bootId: boot, platform: plat, detached };
}

export async function terminateBackgroundGroup(
	group: GroupIdentity,
	ops?: BackgroundProcessOps,
): Promise<BackgroundGroupReapOutcome> {
	const plat = ops?.platform ?? group.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const { pid, startTime } = group;
	if (!group.bootId) {
		throw new Error("Persisted background group is missing bootId; refusing unverified reap");
	}
	const currentBoot = ops?.getBootId ? ops.getBootId(plat) : readHostBootId(plat);
	if (!currentBoot) {
		throw new Error(`Unable to read host bootId on ${plat}; refusing unverified reap`);
	}
	if (currentBoot !== group.bootId) return "rebooted";
	if (pid === selfPid) return "already_exited";

	const readIdent = (p: number) =>
		ops?.readIdentity ? ops.readIdentity(p, plat) : readProcessIdentity(p, { platform: plat });
	const pollIntervalMs = Math.max(5, ops?.pollIntervalMs ?? 20);
	// leaf-proc envelopes need their configured 1.5s SIGTERM grace window to
	// sweep a detached CLI process group before escalation to SIGKILL.
	const pollAttempts = Math.max(1, ops?.pollAttempts ?? 100);

	if (plat === "win32") {
		const matchesWin = (member: ProcessIdentity): boolean => {
			const current = readIdent(member.pid);
			return Boolean(current && current.startTime === member.startTime && !isZombieState(current.state));
		};
		const leader: ProcessIdentity = { pid, startTime };
		if (!matchesWin(leader)) return "already_exited";
		const scan = ops?.listMembers
			? ops.listMembers({ rootPid: pid, rootIdentity: leader, platform: "win32" })
			: listEnvelopeMembers({ rootPid: pid, rootIdentity: leader, selfPid, platform: "win32" });
		const members: ProcessIdentity[] = [
			leader,
			...scan.targets.filter((m) => m.pid !== pid),
		];
		if (!matchesWin(leader)) return "already_exited";

		const killTree =
			ops?.terminateWin32Tree ??
			((targetPid: number) => {
				const res = spawnSync("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
					windowsHide: true,
					timeout: 4_000,
				});
				if (res.error) throw res.error;
			});

		killTree(pid);
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matchesWin)) return "terminated";
		}
		for (const member of members) {
			if (matchesWin(member)) {
				killTree(member.pid);
			}
		}
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matchesWin)) return "terminated";
		}
		throw new Error("Background process tree still alive after Windows taskkill");
	}

	const matches = (member: ProcessIdentity): boolean => {
		const current = readIdent(member.pid);
		return Boolean(current && current.pgid === pid && current.startTime === member.startTime && !isZombieState(current.state));
	};
	const isLeaderRecycled = (): boolean => {
		const leaderIdent = readIdent(pid);
		return Boolean(
			leaderIdent &&
				!isZombieState(leaderIdent.state) &&
				(leaderIdent.startTime !== startTime || leaderIdent.pgid !== pid),
		);
	};
	const leader: ProcessIdentity = { pid, startTime };
	if (isLeaderRecycled()) return "already_exited";
	// The leader may exit before reconcile or on TERM while children in the same
	// process group survive. Reap all non-exempt live members sharing `pgid === pid`.
	const scan = ops?.listMembers
		? ops.listMembers({ rootPid: pid, rootPgid: pid, rootIdentity: leader, platform: plat })
		: listEnvelopeMembers({ rootPid: pid, rootPgid: pid, rootIdentity: leader, selfPid, platform: plat });
	if (scan.skippedRecycledPids.includes(pid)) return "already_exited";
	const exemptSet = new Set<number>(scan.exemptPids);
	const members: ProcessIdentity[] = [
		...(matches(leader) && !exemptSet.has(pid) ? [leader] : []),
		...scan.targets.filter((m) => m.pgid === pid && m.pid !== pid && !exemptSet.has(m.pid)),
	];
	if (members.length === 0) return "already_exited";
	if (isLeaderRecycled() || !members.some(matches)) return "already_exited";

	const hasExempt = exemptSet.size > 0;
	const signalGroup = ops?.signalGroup ?? ((pgid: number, sig: NodeJS.Signals) => process.kill(-pgid, sig));
	const signalPid =
		ops?.signalPid ??
		((target: ProcessIdentity, sig: NodeJS.Signals) =>
			signalPidVerified(target, sig, { readIdentity: readIdent }));

	let anyDelivered = false;
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (hasExempt) {
			// On macOS, never blind-signal `-pgid` when a LaunchServices desktop app is in the group.
			let anySignaled = false;
			for (const member of members) {
				if (!matches(member)) continue;
				const res = signalPid(member, signal);
				if (res === "error") {
					throw new Error(`Failed to send ${signal} to verified member pid ${member.pid}`);
				}
				if (res === "signaled") {
					anySignaled = true;
					anyDelivered = true;
				}
			}
			if (!anySignaled && !members.some(matches)) {
				return anyDelivered ? "terminated" : "already_exited";
			}
		} else {
			if (isLeaderRecycled()) {
				return anyDelivered ? "terminated" : "already_exited";
			}
			try {
				signalGroup(pid, signal);
				anyDelivered = true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ESRCH") {
					if (!members.some(matches)) {
						return anyDelivered ? "terminated" : "already_exited";
					}
				} else {
					throw err;
				}
			}
		}
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matches)) {
				return anyDelivered ? "terminated" : "already_exited";
			}
		}
	}
	throw new Error("Background process group still alive after SIGKILL");
}
