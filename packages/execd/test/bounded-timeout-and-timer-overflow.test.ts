import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
	MAX_SAFE_TIMEOUT_MS,
	parseBoundedTimeoutMs,
	spawnBackgroundableProcess,
} from "../src/sandbox/background-process.ts";
import { LightweightSandboxDriver } from "../src/sandbox/driver.ts";
import { BackgroundTaskRegistry } from "../src/tools/background-tasks.ts";
import { runBash } from "../src/tools/exec-tools.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

async function captureTimeoutWarnings<T>(fn: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
	const warnings: string[] = [];
	const onWarning = (warning: Error) => {
		if (warning.name === "TimeoutOverflowWarning" || warning.message.includes("32-bit signed integer")) {
			warnings.push(`${warning.name}: ${warning.message}`);
		}
	};
	process.on("warning", onWarning);
	try {
		const result = await fn();
		// Yield a macrotask so any asynchronously dispatched process warning is captured.
		await new Promise((resolve) => setTimeout(resolve, 10));
		return { result, warnings };
	} finally {
		process.off("warning", onWarning);
	}
}

describe("Bounded timeout parsing and 32-bit timer overflow protection", () => {
	it("parseBoundedTimeoutMs accepts valid positive integers up to 2^31 - 1 and rejects invalid or overflowing values", () => {
		assert.equal(MAX_SAFE_TIMEOUT_MS, 2_147_483_647);
		assert.equal(parseBoundedTimeoutMs(1, "waitMs"), 1);
		assert.equal(parseBoundedTimeoutMs(30_000, "timeoutMs"), 30_000);
		assert.equal(parseBoundedTimeoutMs(MAX_SAFE_TIMEOUT_MS, "timeoutMs"), MAX_SAFE_TIMEOUT_MS);
		assert.equal(parseBoundedTimeoutMs(500, "waitMs", 1_000), 500);

		const invalidValues: unknown[] = [
			0,
			-1,
			-30_000,
			0.5,
			12.5,
			1.0001,
			NaN,
			Infinity,
			-Infinity,
			2_147_483_648,
			1e20,
			Number.MAX_SAFE_INTEGER,
			Number.MAX_VALUE,
			"5000",
			true,
			{},
			[],
			Symbol("timeout"),
		];
		for (const bad of invalidValues) {
			assert.throws(
				() => parseBoundedTimeoutMs(bad, "waitMs"),
				(err: unknown) =>
					err instanceof RangeError &&
					err.message.includes('"waitMs"') &&
					err.message.includes(String(MAX_SAFE_TIMEOUT_MS)),
				`expected parseBoundedTimeoutMs(${String(bad)}) to throw RangeError`,
			);
		}

		assert.throws(
			() => parseBoundedTimeoutMs(1_001, "waitMs", 1_000),
			(err: unknown) => err instanceof RangeError && err.message.includes("[1, 1000]"),
		);
	});

	it("spawnBackgroundableProcess rejects overflowing/invalid timeoutMs before spawning and runs cleanup cleanly", async (t) => {
		const cwd = makeTempDir("leaf-timeout-guard-");
		t.after(() => rmTempDir(cwd));
		const markerFile = path.join(cwd, "should-not-exist");

		const { warnings } = await captureTimeoutWarnings(async () => {
			for (const badTimeout of [1e20, 2_147_483_648, 0, -50, NaN, Infinity, 1.5]) {
				let cleanupCalls = 0;
				await assert.rejects(
					() =>
						spawnBackgroundableProcess(
							process.execPath,
							["-e", `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'spawned')`],
							{
								cwd,
								env: process.env,
								timeoutMs: badTimeout,
								sandboxed: false,
								mode: "local",
								backend: "lightweight",
								onCloseCleanup: () => {
									cleanupCalls += 1;
								},
							},
						),
					(err: unknown) => err instanceof RangeError && err.message.includes('"timeoutMs"'),
					`expected spawnBackgroundableProcess to reject timeoutMs=${String(badTimeout)}`,
				);
				assert.equal(cleanupCalls, 1, `onCloseCleanup must run once for timeoutMs=${String(badTimeout)}`);
			}
		});

		assert.deepEqual(warnings, [], "invalid timeoutMs must never trigger TimeoutOverflowWarning");
		assert.equal(fs.existsSync(markerFile), false, "child process must not spawn when timeoutMs is invalid");
	});

	it("spawnBackgroundableProcess allows MAX_SAFE_TIMEOUT_MS without overflowing to 1ms and clamps kill graceMs", async (t) => {
		const cwd = makeTempDir("leaf-timeout-max-");
		t.after(() => rmTempDir(cwd));

		const { result: outcome, warnings } = await captureTimeoutWarnings(() =>
			spawnBackgroundableProcess(
				process.execPath,
				["-e", "setTimeout(() => console.log('completed-cleanly'), 60)"],
				{
					cwd,
					env: process.env,
					timeoutMs: MAX_SAFE_TIMEOUT_MS,
					sandboxed: false,
					mode: "local",
					backend: "lightweight",
				},
			),
		);

		assert.deepEqual(warnings, [], "MAX_SAFE_TIMEOUT_MS must not emit TimeoutOverflowWarning");
		assert.equal(outcome.kind, "exited");
		assert.equal(outcome.result.exitCode, 0);
		assert.equal(outcome.result.stdout.trim(), "completed-cleanly");

		// Also verify handle.kill() clamps extreme or NaN graceMs without emitting TimeoutOverflowWarning.
		const { warnings: killWarnings } = await captureTimeoutWarnings(async () => {
			const sleeper = await spawnBackgroundableProcess(
				process.execPath,
				["-e", "setTimeout(() => {}, 10_000)"],
				{
					cwd,
					env: process.env,
					timeoutMs: 40,
					sandboxed: false,
					mode: "local",
					backend: "lightweight",
				},
			);
			assert.equal(sleeper.kind, "wait_timeout");
			sleeper.handle.kill(1e20);
			sleeper.handle.kill(NaN);
			sleeper.handle.kill(50);
			await sleeper.handle.exitPromise;
		});
		assert.deepEqual(killWarnings, [], "handle.kill must not emit TimeoutOverflowWarning");
	});

	it("runBash consistently rejects overflowing, negative, zero, float, and non-numeric waitMs/timeoutMs across foreground and background paths", async (t) => {
		const cwd = makeTempDir("leaf-bash-timeout-");
		t.after(() => rmTempDir(cwd));
		const markerFile = path.join(cwd, "ran-command");
		const sandbox = new LightweightSandboxDriver({ mode: "lightweight" });
		const registry = new BackgroundTaskRegistry({ maxActiveTasks: 4 });
		t.after(async () => {
			await registry.close();
		});

		const baseCtx = {
			sandbox,
			cwd,
			worktreeRoot: cwd,
			writeScope: ["."],
			actorId: "worker-timeout-test",
			useWorkerCapabilityProxy: false,
			backgroundTasks: registry,
		};

		const writeMarkerCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`)}`;

		const cases: Array<{ label: string; args: Record<string, unknown>; expectedField: string }> = [
			{ label: "bg waitMs 1e20", args: { command: writeMarkerCmd, waitMs: 1e20 }, expectedField: '"waitMs"' },
			{ label: "bg waitMs 2^31", args: { command: writeMarkerCmd, waitMs: 2_147_483_648 }, expectedField: '"waitMs"' },
			{ label: "fg timeoutMs 1e20", args: { command: writeMarkerCmd, timeoutMs: 1e20, killOnTimeout: true }, expectedField: '"timeoutMs"' },
			{ label: "fg timeoutMs 2^31", args: { command: writeMarkerCmd, timeoutMs: 2_147_483_648, killOnTimeout: true }, expectedField: '"timeoutMs"' },
			{ label: "waitMs zero", args: { command: writeMarkerCmd, waitMs: 0 }, expectedField: '"waitMs"' },
			{ label: "waitMs negative", args: { command: writeMarkerCmd, waitMs: -100 }, expectedField: '"waitMs"' },
			{ label: "timeoutMs NaN", args: { command: writeMarkerCmd, timeoutMs: NaN }, expectedField: '"timeoutMs"' },
			{ label: "timeoutMs Infinity", args: { command: writeMarkerCmd, timeoutMs: Infinity }, expectedField: '"timeoutMs"' },
			{ label: "waitMs float", args: { command: writeMarkerCmd, waitMs: 12.5 }, expectedField: '"waitMs"' },
			{ label: "timeoutMs string", args: { command: writeMarkerCmd, timeoutMs: "5000" }, expectedField: '"timeoutMs"' },
			{ label: "valid waitMs + overflowing timeoutMs", args: { command: writeMarkerCmd, waitMs: 500, timeoutMs: 1e20 }, expectedField: '"timeoutMs"' },
		];

		const { warnings } = await captureTimeoutWarnings(async () => {
			for (const tc of cases) {
				const res = await runBash(tc.args, baseCtx);
				assert.equal(res.isError, true, `${tc.label}: expected isError=true`);
				assert.equal(res.exitCode, 2, `${tc.label}: expected exitCode=2`);
				assert.equal(res.backgrounded, undefined, `${tc.label}: must not background on invalid timeout`);
				assert.ok(res.text.includes(tc.expectedField), `${tc.label}: expected error mentioning ${tc.expectedField}, got: ${res.text}`);
			}

			// Invalid defaultTimeoutMs on context is also rejected cleanly.
			const badDefaultRes = await runBash(
				{ command: writeMarkerCmd },
				{ ...baseCtx, defaultTimeoutMs: 1e20 },
			);
			assert.equal(badDefaultRes.isError, true);
			assert.equal(badDefaultRes.exitCode, 2);
			assert.ok(badDefaultRes.text.includes('"defaultTimeoutMs"'), badDefaultRes.text);
		});

		assert.deepEqual(warnings, [], "rejected runBash calls must never emit TimeoutOverflowWarning");
		assert.equal(fs.existsSync(markerFile), false, "command must not execute when wait/timeout validation fails");
		assert.equal(registry.listActiveTasks().activeCount, 0, "no background task should be registered on invalid waitMs/timeoutMs");
	});

	it("runBash allows MAX_SAFE_TIMEOUT_MS and null/omitted waitMs without premature 1ms backgrounding", async (t) => {
		const cwd = makeTempDir("leaf-bash-valid-max-");
		t.after(() => rmTempDir(cwd));
		const sandbox = new LightweightSandboxDriver({ mode: "lightweight" });
		const registry = new BackgroundTaskRegistry({ maxActiveTasks: 4 });
		t.after(async () => {
			await registry.close();
		});

		const baseCtx = {
			sandbox,
			cwd,
			worktreeRoot: cwd,
			writeScope: ["."],
			actorId: "worker-valid-timeout",
			useWorkerCapabilityProxy: false,
			backgroundTasks: registry,
		};

		const shortSleepCmd = `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('ok-max'), 60)"`;

		const { result: maxRes, warnings } = await captureTimeoutWarnings(() =>
			runBash({ command: shortSleepCmd, waitMs: MAX_SAFE_TIMEOUT_MS }, baseCtx),
		);
		assert.deepEqual(warnings, []);
		assert.equal(maxRes.isError, false, maxRes.text);
		assert.equal(maxRes.exitCode, 0);
		assert.equal(maxRes.backgrounded, undefined);
		assert.equal(maxRes.text.trim(), "ok-max");
		assert.equal(registry.listActiveTasks().activeCount, 0);

		const fallbackRes = await runBash(
			{ command: `${JSON.stringify(process.execPath)} -e "console.log('ok-default')"`, waitMs: null },
			{ ...baseCtx, defaultTimeoutMs: 5_000 },
		);
		assert.equal(fallbackRes.isError, false, fallbackRes.text);
		assert.equal(fallbackRes.text.trim(), "ok-default");
	});
});
