import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isZombieState, readLinuxProcessChildren, readProcessIdentity, type ProcessIdentity } from "../../../platform/src/index.ts";
import type { NormalizedToolInput } from "../../../harness/src/index.ts";
import type { DelegateEvent } from "./provider-registry.ts";

type ActivityEvent = Extract<DelegateEvent, { type: "tool_activity" }>;

// Compare stable process identities only after a quiet baseline. Never poll while
// streaming progress, during admission, or while a retained session sits idle.
const SAMPLE_MS = 4 * 60_000;
const CROSS_PLATFORM_PROBE_TIMEOUT_MS = 2_000;

export interface CrossPlatformProcessRow {
	readonly pid: number;
	readonly ppid: number;
	readonly startTime: string;
	/** Monotonic cumulative CPU time in platform ticks (centiseconds on POSIX ps, 100ns units on Windows). */
	readonly cpuTicks: number;
	readonly state?: string;
	readonly commandLine?: string;
}

export interface ToolActivitySample {
	ticks: Map<string, number>;
	isolated: boolean;
}

export interface MonitorSilentToolsOptions {
	readonly platform?: NodeJS.Platform;
	/** Optional override returning the current cross-platform process table (for macOS/Windows & tests). */
	readonly readProcessTable?: () => ReadonlyMap<number, CrossPlatformProcessRow> | null;
}

/**
 * Parses POSIX `ps` `time=` / `cputime=` strings (`MM:SS`, `MM:SS.cc`, `HH:MM:SS`, `D-HH:MM:SS`)
 * into integer centiseconds so consecutive quiet samples can detect CPU advancement on macOS/BSD.
 */
export function parsePosixPsCpuTimeCentis(raw: string): number | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const dayMatch = /^(?:(\d+)-)?(\d+):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(trimmed);
	if (!dayMatch) return null;
	const days = dayMatch[1] ? Number.parseInt(dayMatch[1], 10) : 0;
	let hours = 0;
	let mins = 0;
	let secs = 0;
	if (dayMatch[4] !== undefined) {
		hours = Number.parseInt(dayMatch[2]!, 10);
		mins = Number.parseInt(dayMatch[3]!, 10);
		secs = Number.parseInt(dayMatch[4], 10);
	} else {
		mins = Number.parseInt(dayMatch[2]!, 10);
		secs = Number.parseInt(dayMatch[3]!, 10);
	}
	const fracRaw = dayMatch[5] ?? "";
	const centis = fracRaw ? Number.parseInt(fracRaw.padEnd(2, "0").slice(0, 2), 10) : 0;
	if (![days, hours, mins, secs, centis].every((n) => Number.isFinite(n) && n >= 0)) return null;
	return (((days * 24 + hours) * 60 + mins) * 60 + secs) * 100 + centis;
}

/** Parses macOS/POSIX `ps -ww -axo pid=,ppid=,stat=,time=,lstart=,command=` output into a PID table. */
export function parsePosixPsToolTable(stdout: string): Map<number, CrossPlatformProcessRow> {
	const out = new Map<number, CrossPlatformProcessRow>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const m =
			/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/.exec(
				line,
			);
		if (!m) continue;
		const pid = Number.parseInt(m[1]!, 10);
		const ppid = Number.parseInt(m[2]!, 10);
		const state = m[3]!;
		const cpuTicks = parsePosixPsCpuTimeCentis(m[4]!);
		const startTime = m[5]!.trim();
		const commandLine = (m[6] ?? "").trim();
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || cpuTicks === null || !startTime) continue;
		out.set(pid, { pid, ppid, state, cpuTicks, startTime, ...(commandLine ? { commandLine } : {}) });
	}
	return out;
}

/** Parses Windows PowerShell CIM tab-separated `ProcessId\tParentProcessId\tCreationDate\tKernelModeTime\tUserModeTime\tCommandLine`. */
export function parseWindowsToolTable(stdout: string): Map<number, CrossPlatformProcessRow> {
	const out = new Map<number, CrossPlatformProcessRow>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split("\t");
		if (parts.length < 5) continue;
		const pid = Number.parseInt(parts[0]!.trim(), 10);
		const ppid = Number.parseInt(parts[1]!.trim(), 10);
		const startTime = parts[2]!.trim();
		const kernel = Number(parts[3]!.trim());
		const user = Number(parts[4]!.trim());
		const commandLine = parts.slice(5).join("\t").trim();
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !startTime) continue;
		if (!Number.isFinite(kernel) || !Number.isFinite(user) || kernel < 0 || user < 0) continue;
		const cpuTicks = Math.floor(kernel + user);
		out.set(pid, { pid, ppid, startTime, cpuTicks, ...(commandLine ? { commandLine } : {}) });
	}
	return out;
}

function readCrossPlatformProcessTable(platform: NodeJS.Platform): ReadonlyMap<number, CrossPlatformProcessRow> | null {
	try {
		if (platform === "win32") {
			const res = spawnSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`Get-CimInstance Win32_Process | ForEach-Object { $cd = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; "$($_.ProcessId)\`t$($_.ParentProcessId)\`t$cd\`t$($_.KernelModeTime)\`t$($_.UserModeTime)\`t$($_.CommandLine)" }`,
				],
				{ encoding: "utf8", windowsHide: true, timeout: CROSS_PLATFORM_PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
			);
			if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
			return parseWindowsToolTable(res.stdout);
		}
		const res = spawnSync("ps", ["-ww", "-axo", "pid=,ppid=,stat=,time=,lstart=,command="], {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C" },
			timeout: CROSS_PLATFORM_PROBE_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
		});
		if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
		return parsePosixPsToolTable(res.stdout);
	} catch {
		return null;
	}
}

type ProcessTableCallback = (table: ReadonlyMap<number, CrossPlatformProcessRow> | null) => void;

/** Asynchronous Windows snapshot used by the quiet sampler. PowerShell/CIM can
 * take seconds on a busy host, so it must never run on the Runner event loop. */
function readWindowsProcessTableAsync(callback: ProcessTableCallback): void {
	let stdout = "";
	let settled = false;
	const child = spawn("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`Get-CimInstance Win32_Process | ForEach-Object { $cd = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; "$($_.ProcessId)\`t$($_.ParentProcessId)\`t$cd\`t$($_.KernelModeTime)\`t$($_.UserModeTime)\`t$($_.CommandLine)" }`,
	], { windowsHide: true });
	const timeout = setTimeout(() => {
		if (settled) return;
		try { child.kill(); } catch { /* Process already exited. */ }
		settled = true;
		callback(null);
	}, CROSS_PLATFORM_PROBE_TIMEOUT_MS);
	const finish = (table: ReadonlyMap<number, CrossPlatformProcessRow> | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		callback(table);
	};
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", chunk => { stdout += chunk; });
	child.once("error", () => finish(null));
	child.once("close", code => finish(code === 0 ? parseWindowsToolTable(stdout) : null));
}

const SHELL_CMDLINE_RE = /(?:^|[\\/])(?:sh|dash|bash|zsh|ksh|ash|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i;

function matchesCrossPlatformCommand(commandLine: string | undefined, expected: string): boolean {
	if (!commandLine) return false;
	const normCmd = commandLine.trim();
	const normExp = expected.trim();
	if (!normCmd || !normExp) return false;
	if (normCmd === normExp || normCmd.includes(normExp)) return true;
	const expTokens = normExp.split(/\s+/);
	const cmdTokens = normCmd.split(/\s+/);
	if (cmdTokens.length < expTokens.length) return false;
	const prog = expTokens[0]!;
	const cmdProg = cmdTokens[0]!;
	const progMatches =
		cmdProg === prog ||
		path.basename(cmdProg) === prog ||
		path.basename(prog) === cmdProg;
	return progMatches && expTokens.slice(1).every((arg, i) => cmdTokens[i + 1] === arg);
}

interface CrossPlatformToolScope {
	rootPid: number;
	rootStartTime: string;
	target: string | { pid: number; startTime: string };
}

/**
 * Resolves and samples a bound local command's descendant tree from a cross-platform
 * process table (macOS/POSIX `ps` or Windows CIM). Returns undefined whenever the root
 * or target cannot be positively identified (fail-safe: preserves the long window).
 */
export function sampleToolTreeFromTable(
	table: ReadonlyMap<number, CrossPlatformProcessRow>,
	scope: CrossPlatformToolScope,
): ToolActivitySample | undefined {
	const root = table.get(scope.rootPid);
	if (!root || root.startTime !== scope.rootStartTime || isZombieState(root.state)) return undefined;
	const childrenByParent = new Map<number, CrossPlatformProcessRow[]>();
	for (const row of table.values()) {
		if (isZombieState(row.state)) continue;
		const list = childrenByParent.get(row.ppid);
		if (list) list.push(row);
		else childrenByParent.set(row.ppid, [row]);
	}
	// Walk unique shell/launcher wrappers from root down to the provider process that spawned the command.
	let provider = root;
	const visited = new Set<number>([root.pid]);
	while (true) {
		const kids = childrenByParent.get(provider.pid) ?? [];
		if (kids.length !== 1) break;
		const only = kids[0]!;
		if (visited.has(only.pid)) return undefined;
		if (typeof scope.target === "string" && matchesCrossPlatformCommand(only.commandLine, scope.target)) {
			break;
		}
		if (typeof scope.target !== "string" && only.pid === scope.target.pid && only.startTime === scope.target.startTime) {
			break;
		}
		if (!SHELL_CMDLINE_RE.test(provider.commandLine ?? "") && !provider.commandLine?.includes("leaf-proc")) {
			break;
		}
		visited.add(only.pid);
		provider = only;
	}
	const siblings = childrenByParent.get(provider.pid) ?? [];
	let command: CrossPlatformProcessRow | undefined;
	if (typeof scope.target === "string") {
		const matches = siblings.filter((c) => matchesCrossPlatformCommand(c.commandLine, scope.target as string));
		if (matches.length === 1) command = matches[0];
		else {
			// Also allow matching a direct child of a unique intermediate wrapper spawned by the provider.
			const nested: CrossPlatformProcessRow[] = [];
			for (const sib of siblings) {
				for (const grand of childrenByParent.get(sib.pid) ?? []) {
					if (matchesCrossPlatformCommand(grand.commandLine, scope.target)) nested.push(grand);
				}
			}
			if (nested.length === 1) command = nested[0];
		}
	} else {
		const expected = scope.target;
		const candidate = table.get(expected.pid);
		if (candidate && candidate.startTime === expected.startTime && !isZombieState(candidate.state)) {
			// Verify candidate is still a descendant of root.
			let cur: CrossPlatformProcessRow | undefined = candidate;
			const guard = new Set<number>();
			while (cur && cur.pid !== root.pid && !guard.has(cur.pid)) {
				guard.add(cur.pid);
				cur = table.get(cur.ppid);
			}
			if (cur?.pid === root.pid) command = candidate;
		}
	}
	if (!command) return undefined;
	scope.target = { pid: command.pid, startTime: command.startTime };
	const ticks = new Map<string, number>();
	const pending = [command];
	while (pending.length > 0) {
		const member = pending.pop()!;
		const id = `${member.pid}:${member.startTime}`;
		if (ticks.has(id)) return undefined;
		ticks.set(id, member.cpuTicks);
		for (const child of childrenByParent.get(member.pid) ?? []) {
			pending.push(child);
		}
	}
	const commandSiblings = childrenByParent.get(command.ppid) ?? [];
	return { ticks, isolated: commandSiblings.length === 1 };
}

function onlyChild(parent: ProcessIdentity): ProcessIdentity | null {
	const children = readLinuxProcessChildren(parent);
	return children?.length === 1 ? children[0]! : null;
}

function namespacePids(pid: number): number[] {
	const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
	const values = /^NSpid:[ \t]+([0-9 \t]+)$/m.exec(status)?.[1]?.trim().split(/\s+/).map(Number);
	if (!values || values[0] !== pid) throw new Error("PID namespace unavailable");
	return values;
}

// bwrap --unshare-pid runs an init process in the new namespace. Walk the
// unique launch chain (possibly through leaf-proc) to that boundary. Its
// single direct child is the launch target, which may itself be a wrapper.
function resolveLaunchTarget(root: ProcessIdentity, bwrap: boolean): ProcessIdentity | null {
	try {
		const executable = (p: ProcessIdentity) => fs.readlinkSync(`/proc/${p.pid}/exe`);
		if (!bwrap) return executable(root).endsWith("/leaf-proc") ? onlyChild(root) : root;
		const depth = namespacePids(root.pid).length;
		let parent = root;
		while (true) {
			const child = onlyChild(parent);
			if (!child) return null;
			const ids = namespacePids(child.pid);
			if (ids.length !== depth) {
				if (ids.length !== depth + 1 || ids.at(-1) !== 1 || executable(parent) !== executable(child)) return null;
				const cli = onlyChild(child);
				return cli && namespacePids(cli.pid).length === ids.length && executable(cli) !== executable(child) ? cli : null;
			}
			parent = child;
		}
	} catch {
		return null;
	}
}

const SHELL = /(?:^|\/)(?:sh|dash|bash|zsh|ksh|ash)$/;
const LOCAL_COMMANDS = new Set(["bash", "Bash", "run_command", "commandExecution"]);

function identity(p: ProcessIdentity): string {
	return `${p.pid}:${p.startTime}`;
}

// Non-exec shell launchers wait while the actual driver writes the protocol.
// Follow only a unique child sharing the protocol pipe, never an arbitrary
// helper or a child connected by a different pipe.
function resolveProvider(root: ProcessIdentity, bwrap: boolean): ProcessIdentity | null {
	const target = resolveLaunchTarget(root, bwrap);
	if (!target) return null;
	const output = (p: ProcessIdentity) => fs.readlinkSync(`/proc/${p.pid}/fd/1`);
	const stream = output(target);
	if (!/^(?:pipe|socket):\[\d+\]$/.test(stream)) return null;
	let cli = target;
	while (SHELL.test(fs.readlinkSync(`/proc/${cli.pid}/exe`))) {
		const child = onlyChild(cli);
		if (!child || output(child) !== stream) return null;
		cli = child;
	}
	return cli;
}

// OAR commandExecution sends a bare string. Stream-JSON drivers may supply a
// normalized command or an object. Don't log /proc argv or include it in events.
function toolCommand(input?: NormalizedToolInput): string | undefined {
	const raw = input?.raw;
	const command = input?.command ?? (typeof raw === "object" && raw !== null && "command" in raw ? raw.command : raw);
	return typeof command === "string" ? command.trim() || undefined : undefined;
}

function matchesCommand(child: ProcessIdentity, command: string): boolean {
	const argv = fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf8").split("\0");
	if (argv.pop() !== "" || !argv[0]) return false;
	if (SHELL.test(argv[0]) && /^-[a-z]*c$/.test(argv[1] ?? "")) return argv[2] === command;
	// PATH lookup can expand "node" to "/opt/.../node". Only normalize a
	// bare program name, never collapse two distinct explicit paths.
	const expected = command.split(/\s+/);
	if (argv.length !== expected.length || argv.slice(1).some((arg, i) => arg !== expected[i + 1])) return false;
	const program = expected[0]!;
	return argv[0] === program ||
		(path.isAbsolute(argv[0]) && path.basename(argv[0]) === program) ||
		(path.isAbsolute(program) && path.basename(program) === argv[0] &&
			fs.readlinkSync(`/proc/${child.pid}/exe`) === program);
}

interface ToolScope {
	provider: ProcessIdentity;
	// A command may be reported before spawn. Once identified, never follow
	// a replacement PID, even if a later sibling has the same argv.
	target: string | ProcessIdentity;
}

function uniqueCommand(children: ProcessIdentity[], command: string): ProcessIdentity | undefined {
	const matches = children.filter(child => matchesCommand(child, command));
	return matches.length === 1 ? matches[0] : undefined;
}

function bindTool(root: ProcessIdentity, bwrap: boolean, input?: NormalizedToolInput): ToolScope | null {
	const command = toolCommand(input);
	if (!command) return null;
	const provider = resolveProvider(root, bwrap);
	if (!provider) return null;
	const children = readLinuxProcessChildren(provider);
	if (!children) return null;
	const target = children.length ? uniqueCommand(children, command) : command;
	return target ? { provider, target } : null;
}

function sampleCommand(scope: ToolScope): ToolActivitySample | undefined {
	const siblings = readLinuxProcessChildren(scope.provider);
	if (!siblings) return undefined;
	const target = scope.target;
	const command = typeof target === "string"
		? uniqueCommand(siblings, target)
		: siblings.find(child => child.pid === target.pid && child.startTime === target.startTime);
	if (!command) return undefined;
	scope.target = command;
	const ticks = new Map<string, number>();
	const pending = [command];
	while (pending.length) {
		const member = pending.pop()!;
		const id = identity(member);
		if (member.cpuTicks === undefined || ticks.has(id)) return undefined;
		ticks.set(id, member.cpuTicks);
		const children = readLinuxProcessChildren(member);
		if (!children) return undefined;
		pending.push(...children);
	}
	// Unattributed siblings cannot prove idleness or renew a tool. We can
	// still report CPU progress from the positively identified command.
	return { ticks, isolated: siblings.length === 1 };
}

export function monitorSilentTools(
	getPid: () => number | null,
	notify: (event: ActivityEvent) => void,
	bwrap = false,
	stalledToolTimeoutMs?: number,
	opts?: MonitorSilentToolsOptions,
) {
	const platform = opts?.platform ?? process.platform;
	const useLinuxProc = platform === "linux" && !opts?.readProcessTable;
	const readTable = opts?.readProcessTable ?? (() => readCrossPlatformProcessTable(platform));
	const active = new Set<string>();
	let timer: NodeJS.Timeout | undefined;
	let root: ProcessIdentity | null = null;
	let scope: ToolScope | null = null;
	let crossScope: CrossPlatformToolScope | null = null;
	let previous: ToolActivitySample | undefined;
	let quietSince = 0;
	let idleSince = 0;
	let sampleInFlight = false;

	function recordSample(current: ToolActivitySample | undefined): void {
		const now = performance.now();
		// A disappeared/replaced compiler or unavailable process table is not evidence
		// of a stall. Require an unchanged nonempty tree, including start times.
		let unchanged = current?.isolated && previous?.isolated && current.ticks.size === previous.ticks.size;
		let cpuAdvanced = false;
		if (current && previous) {
			for (const [id, ticks] of current.ticks) {
				const prior = previous.ticks.get(id);
				if (ticks !== prior) unchanged = false;
				if (prior !== undefined && ticks > prior) cpuAdvanced = true;
			}
		}
		if (!unchanged) idleSince = now;
		if (previous || !current) {
			notify({
				type: "tool_activity", descendants: current?.ticks.size ?? null, cpuAdvanced,
				cpuIdleMs: Math.floor(now - idleSince), quietMs: Math.floor(now - quietSince), ts: Date.now(),
			});
		}
		previous = current;
	}

	function sample(): void {
		const pid = getPid();
		let current: ToolActivitySample | undefined;
		if (useLinuxProc) {
			if (root && pid === root.pid && scope) {
				try { current = sampleCommand(scope); } catch { /* Incomplete /proc: use the long window. */ }
			}
			// Only the first quiet poll may complete a pending launch. A much
			// later argv match could be an unrelated helper or a new invocation.
			if (typeof scope?.target === "string") scope = null;
		} else if (crossScope && pid === crossScope.rootPid && platform === "win32" && !opts?.readProcessTable) {
			if (sampleInFlight) return;
			sampleInFlight = true;
			readWindowsProcessTableAsync(table => {
				sampleInFlight = false;
				if (getPid() !== crossScope?.rootPid || !crossScope) return;
				if (table) recordSample(sampleToolTreeFromTable(table, crossScope));
				else recordSample(undefined);
				// A pending launch gets one chance to bind. Once bound,
				// sampleToolTreeFromTable replaces the argv target with a stable
				// (pid, creation-time) identity for subsequent polls.
				if (typeof crossScope?.target === "string") crossScope = null;
			});
			return;
		} else if (crossScope && pid === crossScope.rootPid) {
			try {
				const table = readTable();
				if (table) current = sampleToolTreeFromTable(table, crossScope);
			} catch { /* Unavailable process table: use the long window. */ }
			if (typeof crossScope.target === "string") crossScope = null;
		}
		recordSample(current);
	}

	function reset(sampleNow = true): void {
		// A Windows output heartbeat only moves the deadlines. Keep the last
		// confirmed sample so the next quiet poll can still compare CPU ticks.
		if (sampleNow) previous = undefined;
		if (!active.size) {
			clearInterval(timer);
			timer = undefined;
			root = null;
			scope = null;
			crossScope = null;
			return;
		}
		quietSince = idleSince = performance.now();
		// Sample an already identified command now. If spawn is pending,
		// leave the first scheduled poll to bind it as before.
		if (sampleNow && useLinuxProc) {
			if (scope && typeof scope.target !== "string") {
				try { previous = sampleCommand(scope); } catch { /* Unconfirmed: keep the long window. */ }
			}
		} else if (sampleNow && crossScope && typeof crossScope.target !== "string") {
			try {
				const table = readTable();
				if (table) previous = sampleToolTreeFromTable(table, crossScope);
			} catch { /* Unconfirmed: keep the long window. */ }
		}
		if (timer) { timer.refresh(); return; }
		const intervalMs = stalledToolTimeoutMs && stalledToolTimeoutMs > 0
			? Math.min(SAMPLE_MS, Math.max(10, Math.floor(stalledToolTimeoutMs / 5)))
			: SAMPLE_MS;
		timer = setInterval(sample, intervalMs);
		timer.unref();
	}

	return {
		start(id: string, toolName: string, input?: NormalizedToolInput) {
			if (!active.has(id)) {
				// Concurrent calls have no unambiguous per-process ownership.
				scope = null;
				crossScope = null;
				const pid = getPid();
				if (useLinuxProc) {
					root = pid ? readProcessIdentity(pid) : null;
					if (root && !active.size && LOCAL_COMMANDS.has(toolName)) {
						try { scope = bindTool(root, bwrap, input); } catch { /* Incomplete /proc: use the long window. */ }
					}
				} else if (pid && !active.size && LOCAL_COMMANDS.has(toolName)) {
					const command = toolCommand(input);
					if (command) {
						try {
							const table = readTable();
							const rootRow = table?.get(pid);
							if (table && rootRow && !isZombieState(rootRow.state)) {
								crossScope = { rootPid: pid, rootStartTime: rootRow.startTime, target: command };
								// Attempt immediate binding if already spawned; keep string target if spawn is pending.
								const initial = sampleToolTreeFromTable(table, crossScope);
								if (initial) previous = initial;
							}
						} catch { /* Unavailable process table: use the long window. */ }
					}
				}
				active.add(id);
			}
			// The Windows admission read above already produced the first baseline.
			// Do not immediately rescan it synchronously after binding the PID.
			reset(platform !== "win32");
		},
		// Streaming stdout/stderr is positive liveness evidence. On Windows, never
		// synchronously walk the process table for each output chunk. The next
		// scheduled quiet poll will establish a fresh baseline after the heartbeat
		// deadline has expired.
		update(id: string) { if (active.has(id)) reset(platform !== "win32"); },
		end(id: string) { if (active.delete(id)) reset(); },
		dispose() { active.clear(); reset(); },
	};
}
