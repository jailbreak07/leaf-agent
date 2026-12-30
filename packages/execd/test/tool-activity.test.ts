import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import {
	monitorSilentTools,
	parsePosixPsCpuTimeCentis,
	parsePosixPsToolTable,
	parseWindowsToolTable,
	type CrossPlatformProcessRow,
} from "../src/delegate/tool-activity.ts";
import type { DelegateEvent } from "../src/delegate/provider-registry.ts";

it("samples only quiet in-flight tools and distinguishes a busy child from a sleeping one", { skip: process.platform !== "linux" }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-late-command-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const worker = path.join(dir, "worker.cjs");
	fs.writeFileSync(worker, `
		process.stdout.write("ready");
		process.stdin.on("data", () => {
			const stop = performance.now() + 150;
			while (performance.now() < stop) {}
			process.stdout.write("done");
		});
	`);
	const child = spawn(process.execPath, ["-e", `
		process.stdout.write("waiting");
		process.stdin.once("data", () => {
			process.stdin.pause();
			require("node:child_process").spawnSync(process.execPath, [process.argv[1]], { stdio: "inherit" });
		});
	`, worker]);
	const events: Array<Extract<DelegateEvent, { type: "tool_activity" }>> = [];
	const monitor = monitorSilentTools(() => child.pid ?? null, ev => events.push(ev));
	try {
		await once(child.stdout, "data");
		t.mock.timers.enable({ apis: ["setInterval", "Date"] });
		t.mock.method(performance, "now", () => Date.now());
		const interval = 240_000;
		monitor.start("build", "run_command", { raw: { command: `node ${worker}` } });
		child.stdin.write("start");
		await once(child.stdout, "data");
		t.mock.timers.tick(interval);
		assert.equal(events.length, 0);
		child.stdin.write("work");
		await once(child.stdout, "data");
		t.mock.timers.tick(interval);
		assert.equal(events[0]?.cpuAdvanced, true);
		assert.equal(events[0]?.descendants, 1);
		assert.equal(events[0]?.cpuIdleMs, 0);
		t.mock.timers.tick(interval);
		assert.equal(events[1]?.cpuAdvanced, false);
		assert.equal(events[1]?.cpuIdleMs, interval);
		monitor.update("build");
		t.mock.timers.tick(interval);
		assert.equal(events[2]?.cpuIdleMs, interval);
		assert.equal(events[2]?.quietMs, interval);
		monitor.end("build");
		t.mock.timers.tick(interval);
		assert.equal(events.length, 3);
		monitor.start("next", "bash");
		monitor.dispose();
		t.mock.timers.tick(interval);
		assert.equal(events.length, 3);
	} finally {
		monitor.dispose();
		child.stdin.end();
		if (child.exitCode === null) await once(child, "exit");
	}
});

it("a missing sandbox boundary cannot supply evidence of an idle tool", { skip: process.platform !== "linux" }, async t => {
	const child = spawn(process.execPath, ["-e", `
		const sleeper = require("node:child_process").spawn("sleep", ["10"]);
		process.stdin.on("end", () => sleeper.kill()).resume();
		process.stdout.write("ready");
	`]);
	const events: Array<Extract<DelegateEvent, { type: "tool_activity" }>> = [];
	const monitor = monitorSilentTools(() => child.pid ?? null, ev => events.push(ev), true);
	try {
		await once(child.stdout, "data");
		t.mock.timers.enable({ apis: ["setInterval"] });
		monitor.start("unknown", "run_command", { raw: "sleep 10" });
		t.mock.timers.tick(2 * 240_000);
		assert.equal(events.length, 2);
		for (const ev of events) {
			assert.equal(ev.descendants, null);
			assert.equal(ev.cpuIdleMs, 0);
			assert.equal(ev.cpuAdvanced, false);
		}
	} finally {
		monitor.dispose();
		child.stdin.end();
		if (child.exitCode === null) await once(child, "exit");
	}
});

it("neither an unconfirmed launch nor a replaced command can adopt a later argv match", { skip: process.platform !== "linux" }, async t => {
	const driver = spawn(process.execPath, ["-e", `
		const { spawn } = require("node:child_process");
		let first, sibling, replacement;
		process.stdin.on("data", msg => {
			if (msg.toString() === "launch") {
				first = spawn("sleep", ["30"]);
				process.stdout.write("launched");
			} else if (msg.toString() === "add") {
				sibling = spawn("sleep", ["20"]);
				process.stdout.write("added");
			} else {
				first.on("exit", () => {
					replacement = spawn("sleep", ["30"]);
					process.stdout.write("replaced");
				});
				first.kill();
			}
		});
		process.stdin.on("end", () => { first?.kill(); sibling?.kill(); replacement?.kill(); });
		process.stdout.write("ready");
	`]);
	const events: Array<Extract<DelegateEvent, { type: "tool_activity" }>> = [];
	const monitor = monitorSilentTools(() => driver.pid ?? null, ev => events.push(ev));
	try {
		await once(driver.stdout, "data");
		t.mock.timers.enable({ apis: ["setInterval", "Date"] });
		t.mock.method(performance, "now", () => Date.now());
		const poll = 240_000;
		monitor.start("unconfirmed", "commandExecution", { raw: "sleep 30" });
		t.mock.timers.tick(poll);
		driver.stdin.write("launch");
		await once(driver.stdout, "data");
		t.mock.timers.tick(2 * poll);
		assert.equal(events.at(-1)?.descendants, null);
		monitor.end("unconfirmed");
		monitor.start("cmd", "commandExecution", { raw: "sleep 30" });
		t.mock.timers.tick(poll);
		assert.equal(events.at(-1)?.cpuIdleMs, poll);
		for (const action of ["add", "replace"]) {
			driver.stdin.write(action);
			await once(driver.stdout, "data");
			for (let i = 0; i < 7; i++) {
				t.mock.timers.tick(poll);
				assert.equal(events.at(-1)?.descendants, action === "add" ? 1 : null);
				assert.equal(events.at(-1)?.cpuIdleMs, 0);
			}
		}
	} finally {
		monitor.dispose();
		driver.stdin.end();
		if (driver.exitCode === null) await once(driver, "exit");
	}
});

it("parses POSIX ps and Windows CIM CPU time tables and distinguishes silent CPU-advancing builds from stalled tools cross-platform", t => {
	assert.equal(parsePosixPsCpuTimeCentis("0:00.00"), 0);
	assert.equal(parsePosixPsCpuTimeCentis("02:15.40"), 13_540);
	assert.equal(parsePosixPsCpuTimeCentis("1:02:03"), 372_300);
	assert.equal(parsePosixPsCpuTimeCentis("2-01:00:05.5"), 17_640_550);
	assert.equal(parsePosixPsCpuTimeCentis("invalid"), null);

	// 1. macOS / POSIX `ps` table: CPU-advancing silent compile vs stalled sleeping child
	const macSample1 = parsePosixPsToolTable([
		"100 1 S 0:01.00 Sun Dec 27 10:00:00 2026 /usr/local/bin/codex exec",
		"101 100 S 0:00.05 Sun Dec 27 10:01:00 2026 /bin/zsh -c cargo build",
		"102 101 R 0:04.20 Sun Dec 27 10:01:01 2026 cargo build",
	].join("\n"));
	const macSample2Advancing = parsePosixPsToolTable([
		"100 1 S 0:01.05 Sun Dec 27 10:00:00 2026 /usr/local/bin/codex exec",
		"101 100 S 0:00.05 Sun Dec 27 10:01:00 2026 /bin/zsh -c cargo build",
		"102 101 R 0:18.90 Sun Dec 27 10:01:01 2026 cargo build",
	].join("\n"));
	const macSample3Stalled = parsePosixPsToolTable([
		"100 1 S 0:01.05 Sun Dec 27 10:00:00 2026 /usr/local/bin/codex exec",
		"101 100 S 0:00.05 Sun Dec 27 10:01:00 2026 /bin/zsh -c cargo build",
		"102 101 S 0:18.90 Sun Dec 27 10:01:01 2026 cargo build",
	].join("\n"));

	let macCurrentTable: ReadonlyMap<number, CrossPlatformProcessRow> = macSample1;
	const macEvents: Array<Extract<DelegateEvent, { type: "tool_activity" }>> = [];
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
	t.mock.method(performance, "now", () => Date.now());
	const macMonitor = monitorSilentTools(() => 100, ev => macEvents.push(ev), false, undefined, {
		platform: "darwin",
		readProcessTable: () => macCurrentTable,
	});
	try {
		const interval = 240_000;
		// start() captures macSample1 baseline immediately when the child is already running
		macMonitor.start("cargo", "run_command", { raw: { command: "cargo build" } });
		// Poll 1 (negative control): silent compile advanced CPU time -> cpuAdvanced=true, cpuIdleMs=0
		macCurrentTable = macSample2Advancing;
		t.mock.timers.tick(interval);
		assert.equal(macEvents[0]?.descendants, 2);
		assert.equal(macEvents[0]?.cpuAdvanced, true);
		assert.equal(macEvents[0]?.cpuIdleMs, 0);
		// Poll 2 & 3 (positive): CPU frozen across consecutive samples -> cpuIdleMs accumulates
		macCurrentTable = macSample3Stalled;
		t.mock.timers.tick(interval);
		assert.equal(macEvents[1]?.cpuAdvanced, false);
		assert.equal(macEvents[1]?.cpuIdleMs, interval);
		t.mock.timers.tick(interval);
		assert.equal(macEvents[2]?.cpuAdvanced, false);
		assert.equal(macEvents[2]?.cpuIdleMs, 2 * interval);
	} finally {
		macMonitor.dispose();
	}

	// 2. Windows CIM table: static KernelModeTime+UserModeTime triggers stall while advancing ticks stay healthy
	const winSample1 = parseWindowsToolTable([
		"200\t1\t2026-12-27T10:00:00.0000000Z\t1000\t2000\tcodex.exe exec",
		"201\t200\t2026-12-27T10:01:00.0000000Z\t500\t500\tpowershell.exe -Command npm test",
		"202\t201\t2026-12-27T10:01:01.0000000Z\t10000\t20000\tnode.exe npm test",
	].join("\n"));
	const winSample2Advancing = parseWindowsToolTable([
		"200\t1\t2026-12-27T10:00:00.0000000Z\t1000\t2000\tcodex.exe exec",
		"201\t200\t2026-12-27T10:01:00.0000000Z\t500\t500\tpowershell.exe -Command npm test",
		"202\t201\t2026-12-27T10:01:01.0000000Z\t25000\t45000\tnode.exe npm test",
	].join("\n"));
	const winSample3Stalled = parseWindowsToolTable([
		"200\t1\t2026-12-27T10:00:00.0000000Z\t1000\t2000\tcodex.exe exec",
		"201\t200\t2026-12-27T10:01:00.0000000Z\t500\t500\tpowershell.exe -Command npm test",
		"202\t201\t2026-12-27T10:01:01.0000000Z\t25000\t45000\tnode.exe npm test",
	].join("\n"));

	let winCurrentTable: ReadonlyMap<number, CrossPlatformProcessRow> = winSample1;
	let winReads = 0;
	const winEvents: Array<Extract<DelegateEvent, { type: "tool_activity" }>> = [];
	const winMonitor = monitorSilentTools(() => 200, ev => winEvents.push(ev), false, undefined, {
		platform: "win32",
		readProcessTable: () => { winReads++; return winCurrentTable; },
	});
	try {
		const interval = 240_000;
		winMonitor.start("win-test", "run_command", { raw: "npm test" });
		const readsBeforeOutput = winReads;
		// A chatty command reports liveness through outputDelta. Updating the
		// heartbeat must not synchronously rescan the Windows process table.
		for (let i = 0; i < 12; i++) winMonitor.update("win-test");
		assert.equal(winReads, readsBeforeOutput);
		winCurrentTable = winSample2Advancing;
		t.mock.timers.tick(interval);
		assert.equal(winEvents[0]?.descendants, 2);
		assert.equal(winEvents[0]?.cpuAdvanced, true);
		assert.equal(winEvents[0]?.cpuIdleMs, 0);
		winCurrentTable = winSample3Stalled;
		t.mock.timers.tick(interval);
		assert.equal(winEvents[1]?.cpuAdvanced, false);
		assert.equal(winEvents[1]?.cpuIdleMs, interval);
	} finally {
		winMonitor.dispose();
	}
});
