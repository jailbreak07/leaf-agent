import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { resolveIpcEndpoint } from "../../platform/src/index.ts";
import { createDelegateAdapter, createExecdClient, createExecdDaemon, createSandboxDriver, SandboxUnavailableError } from "../src/index.ts";
import { PortLeaseManager, preferredPortBlock, worktreePorts } from "../src/sandbox/port-lease.ts";
import { waitFor } from "./helpers/async.ts";
import { gitSync, initGitRepoSync } from "./helpers/git.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

function fixture(t: TestContext): string {
	const tmp = fs.realpathSync.native(makeTempDir("leaf-ports-"));
	t.after(() => {
		rmTempDir(tmp);
		worktreePorts.sweep();
	});
	return tmp;
}

// Force collisions on the first candidate, regardless of the random temp directory.
function collidingRoots(parent: string, count: number): string[] {
	const buckets = new Map<number, string[]>();
	for (let i = 0; ; i++) {
		const root = path.join(parent, `worker-${i}`);
		const block = preferredPortBlock(root);
		const bucket = buckets.get(block) ?? [];
		buckets.set(block, bucket);
		bucket.push(root);
		if (bucket.length === count) {
			for (const dir of bucket) fs.mkdirSync(dir, { recursive: true });
			return bucket;
		}
	}
}

function expected(base: number, port = String(base)) {
	return { PORT: port, LEAF_PORT: String(base), LEAF_PORT_RANGE: `${base}-${base + 9}` };
}

it("reserves 20 colliding worktrees concurrently before any server binds and coalesces same-root requests", async t => {
	const manager = new PortLeaseManager();
	const roots = collidingRoots(fixture(t), 20);
	const leases = await Promise.all([...roots, ...roots].map(dir => manager.acquire(dir)));
	const used = new Set<number>();
	for (const [i, lease] of leases.slice(0, 20).entries()) {
		const base = lease.basePort;
		assert.ok(base >= 18_100 && base <= 28_990);
		assert.deepEqual(lease.env, expected(base));
		assert.equal(leases[i + 20]!.basePort, base);
		for (let port = base; port < base + 10; port++) used.add(port);
	}
	assert.equal(used.size, 200);
	for (const lease of leases) lease.release();
	for (const root of roots) manager.evict(root);
});

it("skips a block when only its final loopback port is busy", async t => {
	const root = fixture(t);
	const manager = new PortLeaseManager();
	const first = await manager.acquire(root);
	first.release();
	manager.evict(root);
	const listener = net.createServer();
	listener.listen(first.basePort + 9, "127.0.0.1");
	await once(listener, "listening");
	t.after(() => { listener.close(); });
	const next = await manager.acquire(root);
	assert.notEqual(next.basePort, first.basePort);
	next.release();
	manager.evict(root);
});

it("canonicalizes directory aliases and releases a failed probe's provisional reservation", async t => {
	const tmp = fixture(t);
	const root = path.join(tmp, "root");
	const alias = path.join(tmp, "alias");
	fs.mkdirSync(root);
	fs.symlinkSync(root, alias, "junction");
	const manager = new PortLeaseManager();
	const original = await manager.acquire(root);
	original.release();
	manager.evict(root);
	const failure = Object.assign(new Error("unavailable"), { code: "EMFILE" });
	const listen = t.mock.method(net.Server.prototype, "listen", () => { throw failure; });
	await assert.rejects(manager.acquire(root), failure);
	listen.mock.restore();
	const [direct, viaAlias] = await Promise.all([manager.acquire(root), manager.acquire(alias)]);
	assert.equal(direct.basePort, original.basePort);
	assert.equal(direct.basePort, viaAlias.basePort);
	direct.release();
	viaAlias.release();
	manager.evict(alias);
});

it("releases leases after aborts and failed strict setup in the default worktree container", async t => {
	const tmp = fixture(t);
	const roots = collidingRoots(path.join(tmp, "worktrees"), 2);
	const root = roots[0]!;
	const env = { PATH: process.env.PATH, LEAF_DATA_DIR: tmp };
	const req = { cwd: root, command: "exit 1", policy: { worktreeRoot: root, writeScope: ["."] } };
	const aborted = await createSandboxDriver({ mode: "lightweight", env }).exec({ ...req, signal: AbortSignal.abort() });
	assert.equal(aborted.aborted, true);
	assert.ok(aborted.allocatedPort);
	const unsupported = createSandboxDriver({ mode: "strict", platform: "aix", env });
	await assert.rejects(unsupported.exec(req), SandboxUnavailableError);
	worktreePorts.evict(root);
	const next = await worktreePorts.acquire(roots[1]!);
	assert.equal(next.basePort, aborted.allocatedPort);
	next.release();
});

it("reclaims deleted and expired worktrees but pins running children through explicit teardown", async t => {
	const [a, b, c, d, e, f] = collidingRoots(fixture(t), 6) as [string, string, string, string, string, string];
	const manager = new PortLeaseManager();
	const first = await manager.acquire(a);
	first.release();
	const second = await manager.acquire(b);
	assert.notEqual(second.basePort, first.basePort);
	fs.rmdirSync(a);
	manager.sweep();
	const third = await manager.acquire(c);
	assert.equal(third.basePort, first.basePort);
	third.release();
	const future = Date.now() + 60 * 60_000;
	t.mock.method(Date, "now", () => future);
	manager.sweep();
	const fourth = await manager.acquire(d);
	assert.equal(fourth.basePort, first.basePort);
	const otherChild = await manager.acquire(d);
	manager.evict(d);
	fourth.release();
	fourth.release();
	const fifth = await manager.acquire(e);
	assert.notEqual(fifth.basePort, first.basePort);
	assert.notEqual(fifth.basePort, second.basePort);
	otherChild.release();
	const sixth = await manager.acquire(f);
	assert.equal(sixth.basePort, first.basePort);
	for (const lease of [second, fifth, sixth]) lease.release();
	for (const root of [b, e, f]) manager.evict(root);
});

const readPorts = "const { PORT, LEAF_PORT, LEAF_PORT_RANGE } = process.env; const ports = { PORT, LEAF_PORT, LEAF_PORT_RANGE };";

it("recognizes a linked checkout outside managed containers and leaves main and ordinary directories alone", async t => {
	const tmp = fixture(t);
	const repo = path.join(tmp, "repo");
	const linked = path.join(tmp, "linked");
	initGitRepoSync(repo, { files: { "ports.cjs": readPorts + "console.log(JSON.stringify(ports));" } });
	gitSync(repo, ["worktree", "add", "-q", "--detach", linked]);
	const driver = createSandboxDriver({ mode: "local", env: { PATH: process.env.PATH, PORT: "3100" } });
	const run = (root: string) => driver.exec({
		cwd: root, policy: { worktreeRoot: root, writeScope: ["."] },
		command: "node ports.cjs", env: { LEAF_WORKTREE_ROOT: root },
	});
	fs.copyFileSync(path.join(repo, "ports.cjs"), path.join(tmp, "ports.cjs"));
	for (const dir of [repo, tmp]) {
		const result = await run(dir);
		assert.equal(result.exitCode, 0, result.stderr);
		assert.equal(result.allocatedPort, undefined);
		assert.deepEqual(JSON.parse(result.stdout), { PORT: "3100" });
	}
	const leased = await run(linked);
	assert.equal(leased.exitCode, 0, leased.stderr);
	assert.ok(leased.allocatedPort);
	assert.deepEqual(JSON.parse(leased.stdout), expected(leased.allocatedPort));
});

it("shares a live dev server's block with execd command and delegate RPCs, respecting explicit PORT", async t => {
	const tmp = fixture(t);
	const baseDir = path.join(tmp, "managed");
	const roots = collidingRoots(baseDir, 2);
	const root = roots[0]!;
	const cwd = path.join(root, "src");
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(cwd, "ports.cjs"), readPorts + "console.log(JSON.stringify(ports));");
	fs.writeFileSync(path.join(cwd, "server.cjs"), readPorts + `
		require("node:net").createServer().listen(Number(PORT), "127.0.0.1", () => console.log(JSON.stringify(ports)));
	`);
	const cli = path.join(tmp, "delegate.cjs");
	fs.writeFileSync(cli, readPorts + `
		console.log(JSON.stringify({ type: "result", subtype: "success", result: JSON.stringify(ports) }));
	`);
	const socketPath = resolveIpcEndpoint({ dataDir: tmp, role: "execd" }).address;
	const env = {
		PATH: process.env.PATH, HOME: tmp, LEAF_WORKTREE_BASE_DIR: baseDir,
		LEAF_DELEGATE_CLAUDE_BIN: process.execPath, LEAF_DELEGATE_CLAUDE_ARGS: JSON.stringify([cli, "{{prompt}}"]),
	};
	const daemon = createExecdDaemon({
		socketPath, env, sandboxMode: "local", worktreeGc: false, log: () => {}, admissionOptions: IDLE_PSI_PATHS,
	});
	await daemon.start();
	const client = createExecdClient({ socketPath });
	const ctx = { worktreeRoot: root, workDir: cwd, actorId: "worker-ports" };
	const command = async (runtimeEnv?: Record<string, string>, cmd = "node ports.cjs") => {
		const result = await client.execute({ tool: "bash", args: { command: cmd } }, { ...ctx, runtimeEnv });
		assert.equal(result.exitCode, 0, result.text);
		return JSON.parse(result.text);
	};
	try {
		const base = Number((await command()).LEAF_PORT);
		assert.ok(base > 0);
		const adapter = createDelegateAdapter(env);
		try {
			const local = await adapter.run({ provider: "claude", prompt: "read ports", cwd: root });
			assert.equal(local.exitCode, 0, local.error ?? local.stderr);
			assert.deepEqual(JSON.parse(local.text), expected(base));
		} finally {
			await adapter.dispose();
		}
		const driver = createSandboxDriver({ mode: "lightweight", env });
		const bg = await driver.spawnBackgroundable!({
			cwd, policy: { worktreeRoot: root, writeScope: ["."] }, command: "node server.cjs", timeoutMs: 50,
		});
		assert.equal(bg.kind, "wait_timeout");
		try {
			bg.handle.promoteToBackground();
			await waitFor(() => bg.handle.readOutput().stdout.includes("\n"));
			assert.deepEqual(JSON.parse(bg.handle.readOutput().stdout), expected(base));
			assert.deepEqual(await command(), expected(base));
			assert.deepEqual(await command({ PORT: "3005" }), expected(base, "3005"));
			if (process.platform !== "win32") {
				assert.deepEqual(await command({}, "PORT=3006 node ports.cjs"), expected(base, "3006"));
			}
			for (const port of [undefined, "3007"]) {
				const res = await client.runDelegate({
					...ctx, provider: "claude", prompt: "read ports", ephemeralHome: true,
					runtimeEnv: port ? { PORT: port } : {},
				});
				assert.equal(res.exitCode, 0, res.error ?? res.stderr);
				assert.deepEqual(JSON.parse(res.text), expected(base, port));
			}
			await client.evictWorktree(root);
			assert.deepEqual(await command(), expected(base));
		} finally {
			bg.handle.kill();
			await bg.handle.exitPromise;
		}
		const reused = await worktreePorts.acquire(roots[1]!);
		assert.equal(reused.basePort, base);
		reused.release();
	} finally {
		await client.close();
		await daemon.close();
	}
});
