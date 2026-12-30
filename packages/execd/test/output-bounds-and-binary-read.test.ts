import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import {
	createExecdClient,
	createExecdDaemon,
	createSandboxDriver,
	runBash,
	runRead,
	type SharedToolRuntimeContext,
} from "../src/index.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string): string {
	const dir = makeTempDir(prefix);
	tempDirs.push(dir);
	return dir;
}

describe("foreground output tail preservation, binary/JSON frame safety, and bounded file reads", () => {
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmTempDir(dir);
		}
	});

	it("preserves head, FATAL_TAIL_MARKER, and truncation notice for >16 MiB foreground runBash output", async () => {
		const root = createTempWorkspace("leaf-fg-tail-");
		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: root,
			cwd: root,
			writeScope: ["."],
			sandbox: createSandboxDriver({ mode: "local" }),
			actorId: "test-fg-tail",
			useWorkerCapabilityProxy: false,
		};

		const script = [
			'process.stdout.write("HEAD_START_MARKER\\n");',
			'const chunk = Buffer.alloc(64 * 1024, 0x61);',
			'for (let i = 0; i < 272; i += 1) process.stdout.write(chunk);', // 17 MiB
			'process.stdout.write("\\nFATAL_TAIL_MARKER: build failed\\n");',
		].join(" ");

		const res = await runBash(
			{ command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`, timeoutMs: 15_000 },
			ctx,
		);
		assert.equal(res.isError, false);
		assert.ok(res.text.startsWith("HEAD_START_MARKER\n"), "expected head marker to be preserved");
		assert.ok(res.text.includes("FATAL_TAIL_MARKER: build failed"), "expected trailing error marker to be preserved");
		assert.match(res.text, /\.\.\.\[omitted \d+ bytes\]\.\.\./, "expected explicit omitted-bytes truncation notice");
		assert.ok(Buffer.byteLength(res.text, "utf8") < 512 * 1024, "expected bounded foreground snapshot");
	});

	it("suppresses 16 MiB of NUL bytes and caps 6x-escaped control/combined floods over shared ExecdClient UDS without FRAME_TOO_LARGE", async () => {
		const root = createTempWorkspace("leaf-nul-frame-");
		const sockPath = path.join(root, "execd.sock");
		const worktree = path.join(root, "wt");
		fs.mkdirSync(worktree, { recursive: true });

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			log: () => {},
		});
		const client = createExecdClient({ socketPath: sockPath });

		try {
			await daemon.start();
			await client.ping();

			const siblingPromise = client.execute(
				{
					callId: "sibling-ping-1",
					tool: "bash",
					args: { command: "sleep 0.2 && printf 'sibling-ok'" },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-sibling" },
			);

			// 1. 16 MiB of raw 0x00 NUL bytes (would expand 6x to 96 MiB in JSON without protection)
			const nulScript = 'const z = Buffer.alloc(64 * 1024, 0); for (let i = 0; i < 256; i += 1) process.stdout.write(z);';
			const nulRes = await client.execute(
				{
					callId: "nul-flood-1",
					tool: "bash",
					args: { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(nulScript)}`, timeoutMs: 15_000 },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-nul" },
			);
			assert.equal(nulRes.isError, false);
			assert.match(nulRes.text, /Binary output suppressed: 16777216 bytes/);
			assert.equal(nulRes.text.includes("\0"), false);

			// 2. 16 MiB of non-NUL 0x1b ESC bytes (6x \u001b JSON expansion = 96 MiB without wire-budget cap)
			const escScript = [
				'const e = Buffer.alloc(64 * 1024, 0x1b);',
				'for (let i = 0; i < 256; i += 1) process.stdout.write(e);',
				'process.stdout.write("ESC_TAIL_MARKER");',
			].join(" ");
			const escRes = await client.execute(
				{
					callId: "esc-flood-1",
					tool: "bash",
					args: { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(escScript)}`, timeoutMs: 15_000 },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-esc" },
			);
			assert.equal(escRes.isError, false);
			assert.ok(escRes.text.includes("ESC_TAIL_MARKER"), "expected tail marker preserved on JSON-budget overflow");
			assert.match(escRes.text, /\.\.\.\[omitted \d+ bytes\]\.\.\./);

			// 3. Combined 10 MiB stdout + 10 MiB stderr stays safely below ExecdDaemon's 16 MiB frame limit
			const bothScript = [
				'const a = Buffer.alloc(64 * 1024, 0x41);',
				'const b = Buffer.alloc(64 * 1024, 0x42);',
				'for (let i = 0; i < 160; i += 1) { process.stdout.write(a); process.stderr.write(b); }',
				'process.stderr.write("\\nSTDERR_COMBINED_TAIL\\n");',
			].join(" ");
			const bothRes = await client.execute(
				{
					callId: "both-flood-1",
					tool: "bash",
					args: { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(bothScript)}`, timeoutMs: 15_000 },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-both" },
			);
			assert.equal(bothRes.isError, false);
			assert.ok(bothRes.text.includes("STDERR_COMBINED_TAIL"));
			assert.match(bothRes.text, /\.\.\.\[omitted \d+ bytes\]\.\.\./);

			// 4. Shared UDS socket stayed healthy throughout and sibling call completed intact
			const siblingRes = await siblingPromise;
			assert.equal(siblingRes.isError, false);
			assert.equal(siblingRes.text.trim(), "sibling-ok");
			const pong = await client.ping();
			assert.equal(pong.ok, true);
		} finally {
			await client.close();
			await daemon.close();
		}
	});

	it("rejects 1 MiB ELF/NUL binaries with metadata and streams/caps >30 MiB text files in runRead without U+FFFD flood or FRAME_TOO_LARGE", async () => {
		const root = createTempWorkspace("leaf-read-bounds-");
		const sockPath = path.join(root, "execd.sock");
		const worktree = path.join(root, "wt");
		fs.mkdirSync(worktree, { recursive: true });

		// 1 MiB synthetic ELF binary with invalid UTF-8 bytes and NULs
		const elfBuf = Buffer.alloc(1024 * 1024, 0xff);
		elfBuf[0] = 0x7f;
		elfBuf[1] = 0x45; // E
		elfBuf[2] = 0x4c; // L
		elfBuf[3] = 0x46; // F
		elfBuf[16] = 0x00;
		const elfPath = path.join(worktree, "app.elf");
		await fsp.writeFile(elfPath, elfBuf);

		// 1 MiB pure NUL binary
		const nulPath = path.join(worktree, "zeros.bin");
		await fsp.writeFile(nulPath, Buffer.alloc(1024 * 1024, 0x00));

		// >30 MiB text log file (500,000 lines * ~64 bytes = ~32 MiB)
		const bigLogPath = path.join(worktree, "huge.log");
		const totalLines = 500_000;
		const fh = await fsp.open(bigLogPath, "w");
		try {
			const batchSize = 5_000;
			for (let start = 1; start <= totalLines; start += batchSize) {
				const lines: string[] = [];
				const end = Math.min(totalLines, start + batchSize - 1);
				for (let n = start; n <= end; n += 1) {
					lines.push(`line-${String(n).padStart(6, "0")}: payload-0123456789abcdefghijklmnopqrstuvwxyz0123456789`);
				}
				await fh.write(`${lines.join("\n")}\n`);
			}
		} finally {
			await fh.close();
		}
		const bigLogSize = fs.statSync(bigLogPath).size;
		assert.ok(bigLogSize > 30 * 1024 * 1024, `expected >30 MiB log, got ${bigLogSize}`);

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: worktree,
			cwd: worktree,
			writeScope: ["."],
			sandbox: createSandboxDriver({ mode: "local" }),
			actorId: "test-read-bounds",
		};

		// Direct runRead on 1 MiB ELF binary: clean rejection with metadata, zero U+FFFD flood
		const elfRes = await runRead({ path: "app.elf" }, ctx);
		assert.equal(elfRes.isError, true);
		assert.match(elfRes.text, /application\/x-elf/);
		assert.match(elfRes.text, /1048576 bytes/);
		assert.equal(elfRes.text.includes("\uFFFD"), false);
		assert.ok(elfRes.text.length < 512);

		// Direct runRead on 1 MiB pure-NUL binary
		const nulRes = await runRead({ path: "zeros.bin" }, ctx);
		assert.equal(nulRes.isError, true);
		assert.match(nulRes.text, /application\/octet-stream/);
		assert.match(nulRes.text, /1048576 bytes/);
		assert.equal(nulRes.text.includes("\0"), false);

		// End-to-end over ExecdDaemon + ExecdClient on >30 MiB text file (unbounded & deep offset/limit)
		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			log: () => {},
		});
		const client = createExecdClient({ socketPath: sockPath });
		try {
			await daemon.start();
			const cappedRes = await client.execute(
				{ callId: "read-huge-1", tool: "read", args: { path: "huge.log" } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-read" },
			);
			assert.equal(cappedRes.isError, false);
			assert.ok(cappedRes.text.startsWith("line-000001:"));
			assert.match(cappedRes.text, /\.\.\.\[truncated: output capped at \d+ bytes of \d+-byte file/);
			assert.ok(Buffer.byteLength(cappedRes.text, "utf8") <= 4 * 1024 * 1024 + 512);

			// Deep line-range read near end of >30 MiB file succeeds without OOM or truncation
			const tailRangeRes = await client.execute(
				{ callId: "read-huge-2", tool: "read", args: { path: "huge.log", offset: 499_998, limit: 3 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-read" },
			);
			assert.equal(tailRangeRes.isError, false);
			const tailLines = tailRangeRes.text.split("\n");
			assert.equal(tailLines.length, 3);
			assert.ok(tailLines[0]!.startsWith("line-499998:"));
			assert.ok(tailLines[1]!.startsWith("line-499999:"));
			assert.ok(tailLines[2]!.startsWith("line-500000:"));

			// Shared socket remains completely healthy
			assert.equal((await client.ping()).ok, true);
		} finally {
			await client.close();
			await daemon.close();
		}
	});
});
