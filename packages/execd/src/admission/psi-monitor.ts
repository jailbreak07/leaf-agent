// Linux Pressure Stall Information (PSI) parser and `/proc/<pid>/stat` starttime reader
// extracted from `psi-cgroup.ts`.

import fsp from "node:fs/promises";

export interface PsiStats {
	avg10: number;
	avg60: number;
	avg300: number;
	total: number;
}

export interface PsiResource {
	some: PsiStats;
	full?: PsiStats;
}

export interface PsiSnapshot {
	cpu: PsiResource;
	memory: PsiResource;
	ts: number;
}

export interface PsiThresholds {
	cpuSomeAvg10: number;
	memorySomeAvg10: number;
	memoryFullAvg10: number;
}

export function parseNumberEnv(
	env: NodeJS.ProcessEnv,
	key: string,
	fallback: number,
	min: number,
): number {
	const raw = env[key];
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < min) {
		throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected number >= ${min})`);
	}
	return parsed;
}

export function resolveEffectivePsiThresholds(
	explicit: Partial<PsiThresholds>,
	policyPsi: Partial<PsiThresholds> | undefined,
	base: PsiThresholds,
): PsiThresholds {
	const pick = (key: keyof PsiThresholds): number => {
		const exp = explicit[key];
		if (exp !== undefined) return exp;
		const fromPolicy = policyPsi?.[key];
		return typeof fromPolicy === "number" && Number.isFinite(fromPolicy) && fromPolicy >= 0
			? fromPolicy
			: base[key];
	};
	return {
		cpuSomeAvg10: pick("cpuSomeAvg10"),
		memorySomeAvg10: pick("memorySomeAvg10"),
		memoryFullAvg10: pick("memoryFullAvg10"),
	};
}

function parsePsiLine(line: string): PsiStats | null {
	const avg10 = /avg10=([0-9.]+)/.exec(line);
	const avg60 = /avg60=([0-9.]+)/.exec(line);
	const avg300 = /avg300=([0-9.]+)/.exec(line);
	const total = /total=([0-9]+)/.exec(line);
	if (!avg10 || !avg60 || !avg300 || !total) return null;
	return {
		avg10: Number(avg10[1]),
		avg60: Number(avg60[1]),
		avg300: Number(avg300[1]),
		total: Number(total[1]),
	};
}

/** Parses standard Linux `/proc/pressure/{cpu,memory}` content. */
export function parsePsiContent(content: string): PsiResource | null {
	let some: PsiStats | null = null;
	let full: PsiStats | undefined;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("some ")) {
			some = parsePsiLine(line);
		} else if (line.startsWith("full ")) {
			const parsed = parsePsiLine(line);
			if (parsed) full = parsed;
		}
	}
	return some ? (full ? { some, full } : { some }) : null;
}

export async function readPsiSnapshot(
	cpuPath = "/proc/pressure/cpu",
	memoryPath = "/proc/pressure/memory",
): Promise<PsiSnapshot | null> {
	try {
		const [cpuRaw, memRaw] = await Promise.all([
			fsp.readFile(cpuPath, "utf8"),
			fsp.readFile(memoryPath, "utf8"),
		]);
		const cpu = parsePsiContent(cpuRaw);
		const memory = parsePsiContent(memRaw);
		return cpu && memory ? { cpu, memory, ts: Date.now() } : null;
	} catch {
		return null;
	}
}

export function isPsiUnderPressure(snapshot: PsiSnapshot, thresholds: PsiThresholds): boolean {
	if (snapshot.cpu.some.avg10 >= thresholds.cpuSomeAvg10) return true;
	if (snapshot.memory.some.avg10 >= thresholds.memorySomeAvg10) return true;
	if (snapshot.memory.full && snapshot.memory.full.avg10 >= thresholds.memoryFullAvg10) return true;
	return false;
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Parses field 22 (`starttime`, in clock ticks since boot) from Linux `/proc/<pid>/stat`.
 * Handles process `comm` names containing spaces or parentheses by splitting after the last `)`.
 */
export function parseProcStatStartTime(content: string): string | undefined {
	const closeParen = content.lastIndexOf(")");
	if (closeParen === -1) return undefined;
	const fieldsAfterComm = content.slice(closeParen + 1).trim().split(/\s+/);
	const startTime = fieldsAfterComm[19];
	return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
}

export async function readPidStartTime(pid: number): Promise<string | undefined> {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = await fsp.readFile(`/proc/${pid}/stat`, "utf8");
		return parseProcStatStartTime(raw);
	} catch {
		return undefined;
	}
}

export interface CgroupErrorTracker {
	record: (op: string, err: unknown, extra?: Record<string, unknown>) => void;
	snapshot: () => { totalErrors: number; errorCounts: Record<string, number> };
}

export function createCgroupErrorTracker(
	warnLogStream: { write: (chunk: string) => unknown } = process.stderr,
	warnRateLimitMs = 60_000,
): CgroupErrorTracker {
	const rateLimitMs = Math.max(0, warnRateLimitMs);
	const errorCounts = new Map<string, number>();
	const warnState = new Map<string, { lastAt: number; suppressed: number }>();
	let totalErrors = 0;

	return {
		record(op: string, err: unknown, extra?: Record<string, unknown>): void {
			const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
			const message = err instanceof Error ? err.message : String(err);
			const count = (errorCounts.get(op) ?? 0) + 1;
			errorCounts.set(op, count);
			totalErrors += 1;
			const key = `${op}:${code}`;
			const now = Date.now();
			const prev = warnState.get(key);
			if (prev && rateLimitMs > 0 && now - prev.lastAt < rateLimitMs) {
				prev.suppressed += 1;
				return;
			}
			const suppressed = prev?.suppressed ?? 0;
			warnState.set(key, { lastAt: now, suppressed: 0 });
			try {
				warnLogStream.write(
					`${JSON.stringify({ level: "warn", event: "execd.psi_cgroup.error", op, code, message, count, suppressed, ts: now, ...(extra ?? {}) })}\n`,
				);
			} catch {
				// Never crash admission on log write error
			}
		},
		snapshot() {
			return { totalErrors, errorCounts: Object.fromEntries(errorCounts) };
		},
	};
}

export interface AdmissionWaiter<TRecord> {
	callId: string;
	allowForwardProgress?: boolean;
	resolve: (record: TRecord) => void;
	reject: (err: Error) => void;
	cleanup: () => void;
}

export function enqueueAdmissionWaiter<TRecord>(
	waiters: AdmissionWaiter<TRecord>[],
	callId: string,
	opts: { waitTimeoutMs?: number; signal?: AbortSignal; allowForwardProgress?: boolean },
	front: boolean,
	schedulePump: () => void,
): Promise<TRecord> {
	return new Promise<TRecord>((resolve, reject) => {
		let timeoutHandle: NodeJS.Timeout | undefined;
		const waiter: AdmissionWaiter<TRecord> = {
			callId,
			allowForwardProgress: opts.allowForwardProgress,
			resolve,
			reject,
			cleanup: () => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				opts.signal?.removeEventListener("abort", onAbort);
			},
		};
		const removeWaiter = () => {
			const idx = waiters.indexOf(waiter);
			if (idx !== -1) waiters.splice(idx, 1);
		};
		const onAbort = () => {
			removeWaiter();
			waiter.cleanup();
			reject(new Error(`Admission aborted while waiting for call "${callId}"`));
		};
		if (opts.waitTimeoutMs !== undefined && opts.waitTimeoutMs > 0) {
			timeoutHandle = setTimeout(() => {
				removeWaiter();
				waiter.cleanup();
				reject(new Error(`Admission timed out after ${opts.waitTimeoutMs}ms for call "${callId}"`));
			}, opts.waitTimeoutMs);
			timeoutHandle.unref();
		}
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		if (front) waiters.unshift(waiter);
		else waiters.push(waiter);
		schedulePump();
	});
}
