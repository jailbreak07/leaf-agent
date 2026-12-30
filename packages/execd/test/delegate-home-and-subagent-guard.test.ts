import { commitForReuse } from "./helpers/session-watermark.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { type ControlOutcome, createHarnessSession, type HarnessCapabilities, type HarnessSessionSpi, MockHarnessDriver, prepareSeededHome, type RawRecord, type RawSubscribeOptions, resolveHarnessExecutionPlan, sweepStalePersistentHomes } from "../../harness/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon, filterRuntimeEnv } from "../src/daemon.ts";
import { collectActivePersistentHomeDirs } from "../src/delegate/home-gc.ts";
import { buildPersistentDelegateKey, PersistentDelegateSessionPool, type RetainedDelegateSession } from "../src/delegate/persistent-pool.ts";
import { type ActiveDelegateEntry, createDelegateAdapter, type DelegateAdapter, type DelegateEvent, runExecdDelegate, sweepExecdDelegateHomes } from "../src/delegate/rpc-runner.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

// --- Consolidated delegate persistent home tests ---
async function writeStatefulMockAgy(scriptPath: string): Promise<void> {
	const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const chunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) chunks.push(c);
}
const raw = Buffer.concat(chunks).toString("utf8").trim();
let prompt = raw;
try { prompt = JSON.parse(raw)?.message?.content ?? raw; } catch {}

const resumeIdx = args.indexOf("--resume");
const resumeId = resumeIdx !== -1 ? args[resumeIdx + 1] : null;
const home = process.env.HOME || "";
const profileIndex = args.indexOf("--gemini_dir");
const profile = profileIndex < 0 ? path.join(home, ".gemini") : args[profileIndex + 1];
const convDir = path.join(profile, "antigravity-cli", "conversations");
const authPath = path.join(home, ".gemini", "oauth_creds.json");
const authRaw = fs.existsSync(authPath) ? fs.readFileSync(authPath, "utf8") : "";

if (resumeId) {
  const convFile = path.join(convDir, resumeId + ".json");
  if (!fs.existsSync(convFile)) {
    const errMsg = \`conversation "\${resumeId}" not found\`;
    console.log(JSON.stringify({
      event: "result",
      result: { conversation_id: resumeId, status: "ERROR", response: "", error: errMsg },
    }));
    console.error(errMsg);
    process.exit(1);
  }
  const prior = JSON.parse(fs.readFileSync(convFile, "utf8"));
  prior.turns.push(prompt);
  fs.writeFileSync(convFile, JSON.stringify(prior));
  console.log(JSON.stringify({ event: "init", conversation_id: resumeId, resumed: true }));
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: resumeId,
      status: "SUCCESS",
      response: JSON.stringify({ resumed: true, turns: prior.turns, home, authRaw }),
      usage: { input_tokens: 120, output_tokens: 40, cache_read_tokens: 9500, total_tokens: 160 },
    },
  }));
  process.exit(0);
}

const sid = "sid-" + (process.env.LEAF_ACTOR_ID || "anon") + "-001";
fs.mkdirSync(convDir, { recursive: true });
fs.writeFileSync(path.join(convDir, sid + ".json"), JSON.stringify({ id: sid, turns: [prompt] }));
console.log(JSON.stringify({ event: "init", conversation_id: sid }));
console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: sid,
    status: "SUCCESS",
    response: JSON.stringify({ resumed: false, turns: [prompt], home, profile, authRaw }),
    usage: { input_tokens: 4000, output_tokens: 60, cache_read_tokens: 0, total_tokens: 4060 },
  },
}));
`;
	await fsp.writeFile(scriptPath, script, { mode: 0o755 });
}

describe("execd persistent per-actor delegate home & cross-turn reuse", () => {
	it("local agy receives only the daemon profile login and Leaf policies", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-agy-local-"));
		try {
			const mockAgy = path.join(tmp, "mock-agy.mjs");
			await writeStatefulMockAgy(mockAgy);
			const profile = path.join(tmp, "profile");
			await fsp.mkdir(path.join(profile, "antigravity-cli"), { recursive: true });
			await fsp.writeFile(path.join(profile, "antigravity-cli", "auth.json"), "login");
			for (const mode of ["local", "desktop"]) {
				const adapter = createDelegateAdapter({
					PATH: process.env.PATH, LEAF_MODE: mode, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json",
					HOME: tmp, GEMINI_HOME: profile, LEAF_DATA_DIR: tmp,
				});
				const run = await adapter.run({
					provider: "agy", prompt: "run", actorId: mode, cwd: tmp,
					...(mode === "desktop" ? { customSpec: { promptMode: "arg" as const } } : {}),
					env: { HOME: path.join(tmp, "untrusted"), GEMINI_HOME: tmp },
				});
				assert.equal(run.exitCode, 0, run.stderr);
				assert.ok(run.persistentHomeDir?.startsWith(path.join(fs.realpathSync(tmp), "agy-homes") + path.sep));
				const home = run.persistentHomeDir!;
				assert.equal(JSON.parse(run.finalText!).home, tmp);
				assert.equal(JSON.parse(run.finalText!).profile, path.join(home, ".gemini"));
				assert.equal(fs.readFileSync(path.join(home, ".gemini", "antigravity-cli", "auth.json"), "utf8"), "login");
				assert.ok(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")));
			}
			assert.equal(fs.existsSync(path.join(tmp, ".gemini")), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("persists per-actor home across turns, refreshes credentials without wiping session state, isolates actors/slots, and keeps anonymous/ephemeral runs ephemeral", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3541-execd-"));
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "delegate-homes");
		const seedHome = path.join(tmp, "seed-home");
		const mockAgy = path.join(tmp, "mock-agy.mjs");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(path.join(seedHome, ".gemini"), { recursive: true });
		await fsp.writeFile(path.join(seedHome, ".gemini", "oauth_creds.json"), '{"token":"tok-v1"}');
		await writeStatefulMockAgy(mockAgy);

		try {
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockAgy,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
				LEAF_DELEGATE_HOMES_DIR: homesRoot,
			});

			// Turn 1: creates persistent home and writes session file
			const t1 = await adapter.run({
				provider: "agy",
				prompt: "turn-1-work",
				cwd: worktree,
				actorId: "del-sim-alpha",
				runtimeId: "slot-a",
				seedHomeDir: seedHome,
				env: { LEAF_ACTOR_ID: "del-sim-alpha" },
			});
			assert.equal(t1.exitCode, 0, t1.stderr);
			assert.equal(t1.ephemeralHomeDir, undefined);
			assert.ok(t1.persistentHomeDir, "expected persistentHomeDir on named actor turn");
			assert.equal(fs.existsSync(t1.persistentHomeDir), true, "persistent home must survive Turn 1");
			if (process.platform !== "win32") {
				assert.equal(fs.lstatSync(t1.persistentHomeDir).mode & 0o777, 0o700);
			}
			const t1Payload = JSON.parse(t1.finalText ?? t1.text) as {
				resumed: boolean; turns: string[]; home: string; authRaw: string;
			};
			assert.equal(t1Payload.resumed, false);
			assert.equal(t1Payload.authRaw, '{"token":"tok-v1"}');
			assert.equal(t1.conversationId, "sid-del-sim-alpha-001");

			// Refresh seed credential between Turn 1 and Turn 2
			await fsp.writeFile(path.join(seedHome, ".gemini", "oauth_creds.json"), '{"token":"tok-v2"}');

			// Turn 2: reuses exact same homeDir, finds Turn 1 session file, hits warm cache, sees refreshed cred
			const t2 = await adapter.run({
				provider: "agy",
				prompt: "turn-2-followup",
				cwd: worktree,
				actorId: "del-sim-alpha",
				runtimeId: "slot-a",
				conversationId: t1.conversationId,
				seedHomeDir: seedHome,
				env: { LEAF_ACTOR_ID: "del-sim-alpha" },
			});
			assert.equal(t2.exitCode, 0, t2.stderr);
			assert.equal(t2.persistentHomeDir, t1.persistentHomeDir, "Turn 2 must reuse Turn 1 homeDir");
			const t2Payload = JSON.parse(t2.finalText ?? t2.text) as {
				resumed: boolean; turns: string[]; home: string; authRaw: string;
			};
			assert.equal(t2Payload.resumed, true);
			assert.deepEqual(t2Payload.turns, ["turn-1-work", "turn-2-followup"]);
			assert.equal(t2Payload.authRaw, '{"token":"tok-v2"}');
			assert.equal(t2.usage?.cacheReadTokens, 9500);

			// Distinct actorId gets strictly isolated 0700 home and CANNOT resume Actor A's session
			const otherActor = await adapter.run({
				provider: "agy",
				prompt: "cross-actor-probe",
				cwd: worktree,
				actorId: "del-sim-beta",
				runtimeId: "slot-a",
				conversationId: t1.conversationId,
				seedHomeDir: seedHome,
				env: { LEAF_ACTOR_ID: "del-sim-beta" },
			});
			assert.equal(otherActor.exitCode, 1, "Actor B must not find Actor A's conversation");
			assert.notEqual(otherActor.persistentHomeDir, t1.persistentHomeDir);

			// Different runtimeId (slot switch) isolates Account B's home from Account A's
			const switchedSlot = await adapter.run({
				provider: "agy",
				prompt: "slot-b-turn",
				cwd: worktree,
				actorId: "del-sim-alpha",
				runtimeId: "slot-b",
				seedHomeDir: seedHome,
				env: { LEAF_ACTOR_ID: "del-sim-alpha" },
			});
			assert.equal(switchedSlot.exitCode, 0);
			assert.notEqual(switchedSlot.persistentHomeDir, t1.persistentHomeDir);

			// Malicious actorIds ('../escape', 'a/b') stay strictly contained inside homesRoot with zero collisions
			const mal1 = await adapter.run({
				provider: "agy",
				prompt: "mal-1",
				cwd: worktree,
				actorId: "../escape",
				env: { LEAF_ACTOR_ID: "mal1" },
			});
			const mal2 = await adapter.run({
				provider: "agy",
				prompt: "mal-2",
				cwd: worktree,
				actorId: "a/b",
				env: { LEAF_ACTOR_ID: "mal2" },
			});
			const benignAb = await adapter.run({
				provider: "agy",
				prompt: "benign-ab",
				cwd: worktree,
				actorId: "a_b",
				env: { LEAF_ACTOR_ID: "ab" },
			});
			const realHomesRoot = fs.realpathSync(homesRoot);
			for (const r of [mal1, mal2, benignAb]) {
				assert.equal(r.exitCode, 0);
				assert.ok(r.persistentHomeDir);
				assert.ok(
					fs.realpathSync(r.persistentHomeDir!).startsWith(`${realHomesRoot}${path.sep}`),
					`malicious actorId escaped homesRoot: ${r.persistentHomeDir}`,
				);
			}
			assert.notEqual(mal2.persistentHomeDir, benignAb.persistentHomeDir);

			// NUL-byte actorId rejected
			await assert.rejects(
				() => adapter.run({ provider: "agy", prompt: "nul", cwd: worktree, actorId: "bad\0id" }),
				/NUL byte/,
			);

			// Anonymous run (no actorId) with seedHomeDir stays ephemeral and cleans up on exit
			const anon = await adapter.run({
				provider: "agy",
				prompt: "anon-one-shot",
				cwd: worktree,
				seedHomeDir: seedHome,
			});
			assert.equal(anon.exitCode, 0);
			assert.ok(anon.ephemeralHomeDir, "anonymous run with seedHome must use ephemeral home");
			assert.equal(anon.persistentHomeDir, undefined);
			assert.equal(fs.existsSync(anon.ephemeralHomeDir), false, "anonymous ephemeral home must be wiped on exit");

			// Explicit ephemeralHome: true stays ephemeral even with actorId
			const explicitEph = await adapter.run({
				provider: "agy",
				prompt: "explicit-eph",
				cwd: worktree,
				actorId: "del-sim-alpha",
				seedHomeDir: seedHome,
				ephemeralHome: true,
			});
			assert.equal(explicitEph.exitCode, 0);
			assert.ok(explicitEph.ephemeralHomeDir);
			assert.equal(explicitEph.persistentHomeDir, undefined);
			assert.equal(fs.existsSync(explicitEph.ephemeralHomeDir), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("sweeps expired persistent delegate homes on ExecdDaemon startup after a dry run", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3541-gc-"));
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "delegate-homes");
		const sockPath = path.join(tmp, "execd.sock");
		const mockAgy = path.join(tmp, "mock-agy.mjs");
		await fsp.mkdir(worktree, { recursive: true });
		await writeStatefulMockAgy(mockAgy);

		const staleDir = path.join(homesRoot, "agy", "del-sim-expired-old");
		const recentDir = path.join(homesRoot, "agy", "del-sim-recent");
		await fsp.mkdir(path.join(staleDir, ".gemini"), { recursive: true, mode: 0o700 });
		await fsp.mkdir(path.join(recentDir, ".gemini"), { recursive: true, mode: 0o700 });
		const oldTime = new Date(Date.now() - 10 * 3_600_000);
		await fsp.utimes(path.join(staleDir, ".gemini"), oldTime, oldTime);
		await fsp.utimes(staleDir, oldTime, oldTime);

		const dryReport = await sweepStalePersistentHomes({
			roots: [homesRoot],
			ttlMs: 3_600_000,
			dryRun: true,
		});
		assert.equal(dryReport.removed, 1);
		assert.equal(dryReport.skippedRecent, 1);
		assert.equal(fs.existsSync(staleDir), true);

		// ExecdDaemon startup sweeps expired persistent homes while keeping recent ones
		const logs: Record<string, unknown>[] = [];
		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			env: {
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockAgy,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
				LEAF_DELEGATE_HOMES_DIR: homesRoot,
				LEAF_DELEGATE_HOME_TTL_HOURS: "1",
			},
			log: (e) => logs.push(e),
		});
		const client = createExecdClient({ socketPath: sockPath });
		try {
			await daemon.start();
			assert.equal(fs.existsSync(staleDir), false, "ExecdDaemon startup must evict expired persistent home");
			assert.equal(fs.existsSync(recentDir), true, "ExecdDaemon startup must keep recent persistent home");
			assert.equal(
				logs.some((l) => l.event === "execd.persistent_homes_swept" && l.removed === 1),
				true,
			);

			// Anonymous RPC call (blank actorId) stays ephemeral and leaves no persistent home behind
			const anonRpc = await client.runDelegate({
				provider: "agy",
				prompt: "anon-rpc",
				worktreeRoot: worktree,
				actorId: "",
			});
			assert.equal(anonRpc.exitCode, 0);
			assert.ok(anonRpc.ephemeralHomeDir);
			assert.equal(fs.existsSync(anonRpc.ephemeralHomeDir), false);
		} finally {
			await client.close().catch(() => {});
			await daemon.close("test_done").catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("Defect 5: resolves persistent root strictly from daemon env (ignoring caller LEAF_DATA_DIR), runs periodic GC even when worktreeGc is false, and protects waking expired actor mid-startup", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3541-defect5-"));
		const worktree = path.join(tmp, "wt");
		const daemonDataDir = path.join(tmp, "daemon-data");
		const callerDataDir = path.join(tmp, "caller-divergent-data");
		const sockPath = path.join(tmp, "execd.sock");
		const mockAgy = path.join(tmp, "mock-agy.mjs");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(daemonDataDir, { recursive: true });
		await fsp.mkdir(callerDataDir, { recursive: true });
		await writeStatefulMockAgy(mockAgy);

		const daemonEnv: NodeJS.ProcessEnv = { ...process.env };
		delete daemonEnv.LEAF_DELEGATE_EPHEMERAL_HOME;
		daemonEnv.LEAF_DELEGATE_HOMES_DIR = path.join(daemonDataDir, "delegate-homes");
		daemonEnv.LEAF_DATA_DIR = daemonDataDir;
		daemonEnv.LEAF_DELEGATE_AGY_BIN = mockAgy;
		daemonEnv.LEAF_HARNESS_DRIVER = "agy-stream-json";
		daemonEnv.LEAF_DELEGATE_HOME_TTL_MS = "1000";

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			worktreeGc: false,
			delegateHomeGcIntervalMs: 40,
			env: daemonEnv,
			log: () => {},
		});
		const client = createExecdClient({ socketPath: sockPath });

		try {
			await daemon.start();

			// 1. Caller passes divergent runtimeEnv.LEAF_DATA_DIR -> execd MUST ignore it and use daemon's root
			const r1 = await client.runDelegate({
				provider: "agy",
				prompt: "turn-1-divergent",
				worktreeRoot: worktree,
				actorId: "del-divergent-1",
				runtimeEnv: { LEAF_DATA_DIR: callerDataDir },
			});
			assert.equal(r1.exitCode, 0, r1.stderr);
			assert.ok(r1.persistentHomeDir);
			const expectedDaemonRoot = path.join(fs.realpathSync(daemonDataDir), "delegate-homes");
			assert.ok(
				fs.realpathSync(r1.persistentHomeDir).startsWith(`${expectedDaemonRoot}${path.sep}`),
				`persistent home must live under daemon root (${expectedDaemonRoot}), got ${r1.persistentHomeDir}`,
			);
			assert.equal(
				fs.existsSync(path.join(callerDataDir, "delegate-homes")),
				false,
				"caller LEAF_DATA_DIR must never create an unswept persistent home root",
			);

			// 2. Periodic persistent-home GC runs independently even with worktreeGc: false!
			const postStartupStale = path.join(expectedDaemonRoot, "agy", "del-periodic-stale");
			await fsp.mkdir(path.join(postStartupStale, ".gemini"), { recursive: true, mode: 0o700 });
			const oldTime = new Date(Date.now() - 60_000);
			await fsp.utimes(path.join(postStartupStale, ".gemini"), oldTime, oldTime);
			await fsp.utimes(postStartupStale, oldTime, oldTime);

			const deadline = Date.now() + 2_000;
			while (fs.existsSync(postStartupStale) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(
				fs.existsSync(postStartupStale),
				false,
				"periodic persistent home GC must reclaim stale homes even when worktreeGc is false",
			);

			// Stop the 40ms periodic daemon GC timer before Part 3 tests runExecdDelegate directly
			// against an isolated local activeDelegates Map (otherwise daemon's empty activeDelegates
			// timer races with the -72h utimes backdate below).
			await client.close();
			await daemon.close("part2_done");

			// 3. Mid-startup TOCTOU race: backdate del-divergent-1 (>48h), delay admission.acquire,
			// and run sweepExecdDelegateHomes DURING admission before prepareSeededHome even starts!
			const wakingHome = r1.persistentHomeDir;
			const convFile = path.join(wakingHome, ".gemini", "antigravity-cli", "conversations", `${r1.conversationId}.json`);
			assert.equal(fs.existsSync(convFile), true);
			const expired = new Date(Date.now() - 72 * 3_600_000);
			await fsp.utimes(path.join(wakingHome, ".gemini"), expired, expired);
			await fsp.utimes(wakingHome, expired, expired);

			const activeDelegates = new Map<string, ActiveDelegateEntry>();
			const baseAdmission = createAdmissionController({ ...IDLE_PSI_PATHS, env: daemonEnv });
			let releaseAdmission!: () => void;
			let admissionEntered!: () => void;
			const admissionEnteredP = new Promise<void>((r) => { admissionEntered = r; });
			const admissionGateP = new Promise<void>((r) => { releaseAdmission = r; });
			const delayedAdmission = {
				...baseAdmission,
				async acquire(runId: string, opts?: Parameters<typeof baseAdmission.acquire>[1]) {
					admissionEntered();
					await admissionGateP;
					return baseAdmission.acquire(runId, opts);
				},
			};

			const turn2P = runExecdDelegate({
				rawParams: {
					provider: "agy",
					prompt: "turn-2-waking",
					worktreeRoot: worktree,
					actorId: "del-divergent-1",
					conversationId: r1.conversationId,
				},
				env: daemonEnv,
				socketPath: sockPath,
				sandbox: createSandboxDriver({ mode: "local", env: daemonEnv }),
				admission: delayedAdmission as typeof baseAdmission,
				activeDelegates,
				validateWorktree: (wt, wd) => ({ realWorktreeRoot: fs.realpathSync(wt), realWorkDir: fs.realpathSync(wd) }),
				filterEnv: filterRuntimeEnv,
				onEvent: () => {},
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			});

			// Wait until runExecdDelegate is paused inside admission.acquire (BEFORE prepareSeededHome!)
			await admissionEnteredP;
			const sweepDuringStartup = await sweepExecdDelegateHomes(daemonEnv, activeDelegates);
			assert.equal(sweepDuringStartup.persistent.removed, 0, "pre-registered waking home must NOT be deleted mid-startup");
			assert.equal(sweepDuringStartup.persistent.skippedActive, 1);
			assert.equal(fs.existsSync(convFile), true, "Turn 1 conversation file must survive sweep during Turn 2 startup");

			releaseAdmission();
			const r2 = await turn2P;
			baseAdmission.close();
			assert.equal(r2.exitCode, 0, r2.stderr);
			const r2Payload = JSON.parse(r2.finalText ?? r2.text) as { resumed: boolean; turns: string[] };
			assert.equal(r2Payload.resumed, true, "waking actor must resume cleanly after surviving concurrent sweep");
			assert.deepEqual(r2Payload.turns, ["turn-1-divergent", "turn-2-waking"]);
		} finally {
			await client.close().catch(() => {});
			await daemon.close("test_done").catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated delegate subagent agentpath guard tests ---
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function createControlledOarSession(opts: {
	rootSessionId: string;
	cwd: string;
	onPrompt?: (inputId: string, text: string, promptCount: number) => void;
}) {
	let disposed = false;
	let seq = 0;
	let promptCount = 0;
	const records: RawRecord[] = [];
	const observers = new Set<(rec: RawRecord) => void>();

	type PendingRecord<T extends RawRecord> = T extends RawRecord ? Omit<T, "seq" | "receivedAt"> & { receivedAt?: number } : never;
	const emit = (rec: PendingRecord<RawRecord>) => {
		const full = {
			...rec,
			seq: ++seq,
			receivedAt: rec.receivedAt ?? Date.now(),
		} as RawRecord;
		records.push(full);
		for (const obs of [...observers]) obs(full);
	};

	const caps: HarnessCapabilities = {
		transport: "in-process",
		supportsPersistentSession: true,
		supportsResume: true,
		supportsFork: false,
		supportsSteer: "cancel_resend",
		supportsInteractiveApprovals: false,
		supportsUserQuestions: false,
		supportsArtifacts: false,
		attribution: "none",
		queue: { durable: false },
		refusedOptions: {},
	};

	const spi: HarnessSessionSpi = {
		driverId: "oar-codex",
		rootSessionId: opts.rootSessionId,
		get externalSessionId() {
			return opts.rootSessionId;
		},
		capabilities: caps,
		setInteractionHandler() {},
		records: () => [...records],
		subscribeRaw(observer: (rec: RawRecord) => void, subOpts?: RawSubscribeOptions) {
			const afterSeq = subOpts?.afterSeq ?? 0;
			for (const r of records) {
				if (r.seq > afterSeq) observer(r);
			}
			observers.add(observer);
			return () => {
				observers.delete(observer);
			};
		},
		async prompt(input): Promise<ControlOutcome> {
			promptCount += 1;
			opts.onPrompt?.(input.inputId, input.text, promptCount);
			return { ok: true, requestId: input.inputId };
		},
		async queue(input): Promise<ControlOutcome> {
			return { ok: false, code: "unsupported", message: "unsupported", requestId: input.inputId };
		},
		async withdraw(inputId): Promise<ControlOutcome> {
			return { ok: false, code: "not_queued", message: "not_queued", requestId: inputId };
		},
		async abort(): Promise<ControlOutcome> {
			return { ok: true, requestId: "abort" };
		},
		async dispose(): Promise<void> {
			disposed = true;
		},
	};

	const session = createHarnessSession(spi, { cwd: opts.cwd, rootSessionId: opts.rootSessionId });
	return {
		session,
		emit,
		getPromptCount: () => promptCount,
		isDisposed: () => disposed || session.isSealed,
	};
}

function retainStubCodexSession(
	adapter: DelegateAdapter,
	opts: {
		actorId: string;
		cwd: string;
		session: ReturnType<typeof createHarnessSession>;
	},
): Promise<RetainedDelegateSession> {
	const spec = adapter.resolveSpec("codex");
	const plan = resolveHarnessExecutionPlan({
		spec,
		prompt: "",
		cwd: opts.cwd,
	});
	assert.equal(plan.isPersistentOar, true, "codex must resolve to persistent OAR route");
	const key = buildPersistentDelegateKey({
		actorId: opts.actorId,
		provider: spec.provider,
		worktreeRoot: opts.cwd,
		cwd: opts.cwd,
		sandboxMode: plan.sandboxMode ?? "native",
		permissionMode: plan.permissionMode,
		interactionMode: plan.interactionMode,
		bin: spec.bin,
		extraArgs: plan.route === "oar" ? plan.args : undefined,
	});
	const entry: RetainedDelegateSession = {
		key,
		actorId: opts.actorId,
		provider: spec.provider,
		worktreeRoot: opts.cwd,
		cwd: opts.cwd,
		session: opts.session,
		persistedSessionWatermark: "wm-stub",
		seededHome: null,
		lastUsedAt: Date.now(),
		inUse: false,
		onDispose: [],
	};
	return adapter.persistentPool.retain(entry).then(() => entry);
}

describe("execd DelegateAdapter guards root turn state against non-root RawRecord.agentPath frames", () => {
	it("keeps trusted root readings beyond 256 events and bills stale usage without settling stale context", async () => {
		const tmp = makeTempDir("leaf-i4722-");
		const adapter = createDelegateAdapter({ PATH: process.env.PATH, HOME: tmp });
		try {
			for (const fresh of [true, false]) {
				const actorId = "w-" + fresh;
				const sessionId = "sid-" + fresh;
				const streamed: DelegateEvent[] = [];
				const ctrl = createControlledOarSession({
					rootSessionId: sessionId, cwd: tmp,
					onPrompt(inputId) {
						ctrl.emit({
							kind: "frame", sessionId, agentPath: [], frameType: "oar/usage", native: { total_cost_usd: 0.09 },
							events: [
								{ type: "turn_started", inputId },
								...Array.from({ length: 260 }, () => ({ type: "thinking_delta" as const, text: "x" })),
								...(fresh ? [{
									type: "usage_updated" as const, contextTokens: 12_000, contextWindow: 258_400,
									usage: { inputTokens: 0, outputTokens: 0 },
								}] : []),
								{ type: "usage_updated", stale: true, contextWindow: 32_000, contextTokens: 99_000,
									usage: { inputTokens: 500, cacheReadTokens: 200, outputTokens: 100, costCents: 9, contextTokens: 99_000 } },
								{ type: "compaction_updated", phase: "completed", beforeTokens: 99_000, afterTokens: 12_000 },
								{ type: "turn_ended", outcome: "completed", finalText: "ok" },
							],
						});
					},
				});
				await retainStubCodexSession(adapter, { actorId, cwd: tmp, session: ctrl.session });
				const res = await adapter.run({
					provider: "codex", prompt: "test", cwd: tmp, actorId, conversationId: sessionId,
					persistedSessionWatermark: "wm-stub", ephemeralHome: false, onEvent: (ev) => streamed.push(ev),
				});
				assert.equal(res.exitCode, 0);
				assert.equal(res.events.some((e) => e.type === "usage"), false);
				assert.ok(res.events.some((e) => e.type === "compaction_updated" && e.afterTokens === 12_000));
				assert.ok(streamed.some((e) => e.type === "usage" && e.stale && e.contextWindow === 32_000 && e.usage.contextTokens === 99_000));
				assert.equal(res.usage?.contextTokens, fresh ? 12_000 : undefined);
				assert.equal(res.usage?.contextWindow, fresh ? 258_400 : undefined);
				assert.equal(res.usage?.inputTokens, 500);
				assert.equal(res.usage?.cacheReadTokens, 200);
				assert.equal(res.usage?.costUsd, 0.09);
			}
		} finally {
			await adapter.dispose();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("bills child usage while retaining root-only text, context, lifecycle and session identity", async () => {
		const tmp = makeTempDir("leaf-i4278-root-guard-");
		const adapter = createDelegateAdapter({ PATH: process.env.PATH, HOME: tmp });
		try {
			let resolvePromptDispatched!: (inputId: string) => void;
			const promptDispatched = new Promise<string>((r) => {
				resolvePromptDispatched = r;
			});

			const ctrl = createControlledOarSession({
				rootSessionId: "root-conv-1",
				cwd: tmp,
				onPrompt: (inputId) => resolvePromptDispatched(inputId),
			});
			const entry = await retainStubCodexSession(adapter, {
				actorId: "worker-i4278-main",
				cwd: tmp,
				session: ctrl.session,
			});

			const streamed: DelegateEvent[] = [];
			let retainCallbackCount = 0;
			let settled = false;

			const runPromise = adapter
				.run({
					provider: "codex",
					prompt: "coordinate subagent and report",
					cwd: tmp,
					actorId: "worker-i4278-main",
					conversationId: "root-conv-1",
					persistedSessionWatermark: "wm-stub",
					ephemeralHome: false,
					onEvent: (ev) => streamed.push(ev),
					onSessionRetained: () => {
						retainCallbackCount += 1;
					},
				})
				.finally(() => {
					settled = true;
				});

			const rootInputId = await promptDispatched;

			// Root starts turn, opens root session, streams partial text & root step usage.
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-1",
				agentPath: [],
				frameType: "oar/turn_started",
				native: {},
				events: [
					{ type: "turn_started", inputId: rootInputId },
					{ type: "session_opened", externalSessionId: "root-conv-1", resumed: true },
					{ type: "text_delta", text: "ROOT_PART_1 " },
				],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-1",
				agentPath: [],
				frameType: "oar/usage",
				native: {},
				events: [
					{
						type: "usage_updated",
						usageKind: "step",
						contextTokens: 12_000, contextWindow: 258_400,
						usage: {
							inputTokens: 10_000,
							outputTokens: 200,
							cacheReadTokens: 2_000,
							contextTokens: 12_000,
							totalTokens: 12_200,
							usageKind: "step",
						},
					},
				],
			});

			// Subagent emits every dangerous frame type while root is STILL in-flight.
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				frameType: "oar/session_opened",
				native: {},
				events: [{ type: "session_opened", externalSessionId: "sub-conv-999", resumed: false }],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				frameType: "oar/sub_output",
				native: {},
				events: [
					{ type: "compaction_updated", phase: "completed" },
					{ type: "thinking_delta", text: "SUBAGENT_THINKING" },
					{ type: "text_delta", text: "SUBAGENT_NOISE" },
					{ type: "tool_started", callId: "sub-call-1", toolName: "bash", input: { raw: { cmd: "echo hi" } } },
					{ type: "tool_updated", callId: "sub-call-1", progress: "running" },
					{ type: "tool_ended", callId: "sub-call-1", toolName: "bash", output: { raw: "hi", stdout: "hi", isError: false } },
					{ type: "artifact_produced", artifact: { id: "sub-art", kind: "file", path: "/tmp/sub-art.txt" } },
					{ type: "stderr_chunk", text: "SUBAGENT_STDERR_NOISE" },
				],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1", "sub-2"],
				frameType: "oar/usage",
				native: { total_cost_usd: 7.77 },
				events: [
					{
						type: "usage_updated",
						usageKind: "step",
						contextTokens: 999_999, contextWindow: 32_000,
						usage: {
							inputTokens: 900_000,
							outputTokens: 50_000,
							cacheReadTokens: 99_999,
							cacheWriteTokens: 12_345,
							contextTokens: 999_999,
							totalTokens: 1_062_344,
							costCents: 777,
							usageKind: "step",
						},
					},
				],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				frameType: "stream-json/turn_ended",
				native: { exitCode: 137, signal: "SIGKILL", is_error: true },
				events: [
					{
						type: "turn_ended",
						outcome: "failed",
						finalText: "SUBAGENT_FAILED_FINAL",
						failure: {
							kind: "account_fatal",
							code: "http_403",
							httpStatus: 403,
							message: "subagent account fatal 403",
							retryable: false,
						},
					},
				],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				frameType: "oar/turn_ended",
				native: {},
				events: [{ type: "turn_ended", outcome: "completed", finalText: "SUBAGENT_COMPLETED_FINAL" }],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				frameType: "agy/step_update",
				native: { step_update: { step_type: "thinking", state: "RUNNING" } },
				events: [],
			});
			ctrl.emit({
				kind: "response",
				sessionId: "sub-conv-999",
				agentPath: ["sub-1"],
				requestId: "sub-exit-req",
				body: { status: "exited", exitCode: 2, signal: "SIGTERM" },
			});

			// Give the event loop time to settle if a bug prematurely ended the root turn.
			await sleep(40);

			assert.equal(settled, false, "subagent turn_ended/exited must NOT prematurely settle root turn");
			assert.equal(retainCallbackCount, 0, "still-running persistent OAR session must NOT be retained early");
			assert.equal(entry.inUse, true, "persistent OAR pool entry must remain checked out while root is running");
			assert.equal(ctrl.session.isSealed, false, "persistent OAR session must NOT be sealed mid-flight");
			assert.equal(ctrl.isDisposed(), false, "persistent OAR session must NOT be disposed mid-flight");

			// Observability: subagent activity forwards lightweight step_update keepalive via onEvent,
			// without leaking subagent session/text/usage/tool/error/account_fatal events.
			const keepalives = streamed.filter(
				(e): e is Extract<DelegateEvent, { type: "step_update" }> =>
					e.type === "step_update" && e.stepType === "subagent_activity",
			);
			assert.ok(keepalives.length >= 6, `expected subagent_activity liveness keepalives, got ${keepalives.length}`);
			assert.ok(
				keepalives.some((e) => e.state === "exited"),
				"expected subagent exited keepalive signal",
			);
			assert.equal(streamed.some((e) => e.type === "session" && e.conversationId === "sub-conv-999"), false);
			assert.equal(streamed.some((e) => e.type === "text_delta" && e.text.includes("SUBAGENT")), false);
			assert.equal(streamed.some((e) => e.type === "thinking" && e.text.includes("SUBAGENT")), false);
			assert.equal(streamed.some((e) => e.type === "usage" && e.usage.contextTokens === 999_999), false);
			assert.equal(streamed.some((e) => e.type === "tool_use" || e.type === "tool_updated" || e.type === "tool_result"), false);
			assert.equal(streamed.some((e) => e.type === "artifact" || e.type === "stderr"), false);
			assert.equal(streamed.some((e) => e.type === "error" || e.type === "account_fatal" || e.type === "final_text"), false);

			// Now root finishes its real turn cleanly.
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-1",
				agentPath: [],
				frameType: "oar/root_end",
				native: {},
				events: [
					{ type: "text_delta", text: "ROOT_PART_2" },
					{ type: "turn_ended", outcome: "completed", finalText: "ROOT_PART_1 ROOT_PART_2" },
				],
			});

			const res = await runPromise;

			assert.equal(res.exitCode, 0);
			assert.equal(res.signal, null);
			assert.equal(res.aborted, false);
			assert.equal(res.timedOut, false);
			assert.equal(res.conversationId, "root-conv-1");
			assert.equal(res.sessionId, "root-conv-1");
			assert.equal(res.text, "ROOT_PART_1 ROOT_PART_2");
			assert.equal(res.finalText, "ROOT_PART_1 ROOT_PART_2");
			assert.equal(res.text.includes("SUBAGENT"), false);
			assert.equal(res.error, undefined);
			assert.equal(res.accountFatal, undefined);
			assert.equal(res.stderr, "");
			assert.deepEqual(res.artifacts, []);
			assert.ok(res.usage, "expected root usage to be preserved");
			assert.equal(res.usage.contextTokens, 12_000);
			assert.equal(res.usage.contextWindow, 258_400);
			assert.equal(streamed.some((e) => e.type === "compaction_updated"), false);
			assert.equal(res.usage.inputTokens, 910_000);
			assert.equal(res.usage.outputTokens, 50_200);
			assert.equal(res.usage.cacheReadTokens, 101_999);
			assert.equal(res.usage.cacheWriteTokens, 12_345);
			assert.equal(res.usage.costUsd, 7.77);
			assert.equal(
				res.events.some((e) => e.type === "step_update" && e.stepType === "subagent_activity"),
				false,
				"subagent liveness keepalives must not pollute or crowd out result.events",
			);
			assert.equal(retainCallbackCount, 1, "persistent OAR session must be retained once after root completes");
			assert.equal(entry.inUse, false, "persistent OAR entry must be idle in pool after root completes");
			assert.equal(ctrl.session.isSealed, false);
			assert.equal(adapter.persistentPool.size, 1);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("bills a child-only turn once and reuses the persistent OAR session without carrying usage", async () => {
		const tmp = makeTempDir("leaf-i4278-usage-reuse-");
		const adapter = createDelegateAdapter({ PATH: process.env.PATH, HOME: tmp });
		try {
			const promptWaiters: Array<(inputId: string) => void> = [];
			const nextPrompt = () =>
				new Promise<string>((resolve) => {
					promptWaiters.push(resolve);
				});

			const ctrl = createControlledOarSession({
				rootSessionId: "root-conv-usage",
				cwd: tmp,
				onPrompt: (inputId) => {
					promptWaiters.shift()?.(inputId);
				},
			});
			await retainStubCodexSession(adapter, {
				actorId: "worker-i4278-usage",
				cwd: tmp,
				session: ctrl.session,
			});

			// Turn 1: subagent emits usage + turn_ended + exited, root emits only text + turn_ended (no usage).
			const p1Ready = nextPrompt();
			const turn1Promise = adapter.run({
				provider: "codex",
				prompt: "turn 1",
				cwd: tmp,
				actorId: "worker-i4278-usage",
				conversationId: "root-conv-usage",
				persistedSessionWatermark: "wm-stub",
				ephemeralHome: false,
			});
			const input1 = await p1Ready;

			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-usage",
				agentPath: [],
				frameType: "oar/turn_started",
				native: {},
				events: [{ type: "turn_started", inputId: input1 }],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-only-usage",
				agentPath: ["sub-u1"],
				frameType: "oar/usage",
				native: { total_cost_usd: 1.5 },
				events: [
					{
						type: "usage_updated",
						usageKind: "step",
						contextTokens: 55_000,
						usage: {
							inputTokens: 50_000,
							outputTokens: 5_000,
							cacheReadTokens: 4_000,
							cacheWriteTokens: 1_000,
							contextTokens: 55_000,
							costCents: 150,
							usageKind: "step",
						},
					},
					{ type: "turn_ended", outcome: "completed", finalText: "SUB_DONE" },
				],
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-only-usage",
				agentPath: ["sub-u1"],
				frameType: "claude/result",
				native: { total_cost_usd: 2.25 },
				events: [
					{
						type: "usage_updated",
						usageKind: "turn_total",
						contextTokens: 888_888,
						usage: {
							inputTokens: 800_000,
							outputTokens: 88_888,
							contextTokens: 888_888,
							costCents: 225,
							usageKind: "turn_total",
						},
					},
				],
			});
			ctrl.emit({
				kind: "response",
				sessionId: "sub-only-usage",
				agentPath: ["sub-u1"],
				requestId: "sub-u1-exit",
				body: { status: "exited", exitCode: 0, signal: null },
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-usage",
				agentPath: [],
				frameType: "oar/root_end",
				native: {},
				events: [
					{ type: "text_delta", text: "ROOT_TURN_1" },
					{ type: "turn_ended", outcome: "completed", finalText: "ROOT_TURN_1" },
				],
			});

			const res1 = await turn1Promise;
			assert.equal(res1.exitCode, 0);
			assert.equal(res1.text, "ROOT_TURN_1");
			assert.equal(res1.conversationId, "root-conv-usage");
			assert.equal(res1.usage?.totalTokens, 888_888);
			assert.equal(res1.usage?.costUsd, 2.25);
			assert.equal(res1.usage?.contextTokens, undefined);
			assert.equal(res1.usage?.contextWindow, undefined);
			assert.equal(ctrl.getPromptCount(), 1);

			// Turn 2: reuses the exact same retained persistent session cleanly.
			const p2Ready = nextPrompt();
			const turn2Promise = adapter.run({
				provider: "codex",
				prompt: "turn 2",
				cwd: tmp,
				actorId: "worker-i4278-usage",
				conversationId: "root-conv-usage",
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4278-usage", res1),
				ephemeralHome: false,
			});
			const input2 = await p2Ready;
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-usage",
				agentPath: [],
				frameType: "oar/turn_2",
				native: {},
				events: [
					{ type: "turn_started", inputId: input2 },
					{ type: "text_delta", text: "ROOT_TURN_2" },
					{ type: "turn_ended", outcome: "completed", finalText: "ROOT_TURN_2" },
				],
			});

			const res2 = await turn2Promise;
			assert.equal(res2.exitCode, 0);
			assert.equal(res2.text, "ROOT_TURN_2");
			assert.equal(res2.usage, undefined);
			assert.equal(ctrl.getPromptCount(), 2, "second turn must reuse the retained persistent session");
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("does not seal a non-retainable session mid-flight on subagent completion/exit, and still terminates on root exited", async () => {
		const tmp = makeTempDir("leaf-i4278-no-midflight-seal-");
		const adapter = createDelegateAdapter({ PATH: process.env.PATH, HOME: tmp });
		try {
			let resolvePromptDispatched!: (inputId: string) => void;
			const promptDispatched = new Promise<string>((r) => {
				resolvePromptDispatched = r;
			});

			const ctrl = createControlledOarSession({
				rootSessionId: "root-conv-seal",
				cwd: tmp,
				onPrompt: (inputId) => resolvePromptDispatched(inputId),
			});
			const entry = await retainStubCodexSession(adapter, {
				actorId: "worker-i4278-seal",
				cwd: tmp,
				session: ctrl.session,
			});

			const streamed: DelegateEvent[] = [];
			let settled = false;
			const runPromise = adapter
				.run({
					provider: "codex",
					prompt: "run until root exits",
					cwd: tmp,
					actorId: "worker-i4278-seal",
					conversationId: "root-conv-seal",
					persistedSessionWatermark: "wm-stub",
					ephemeralHome: false,
					onEvent: (ev) => streamed.push(ev),
				})
				.finally(() => {
					settled = true;
				});

			const rootInputId = await promptDispatched;
			// Mark evictOnRelease mid-turn (e.g. concurrent closeActor) so session seals on turn end.
			entry.evictOnRelease = true;

			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-seal",
				agentPath: [],
				frameType: "oar/turn_started",
				native: {},
				events: [{ type: "turn_started", inputId: rootInputId }],
			});

			// Non-root request + non-exited response + turn_ended + exited must NOT seal or resolve root.
			ctrl.emit({
				kind: "request",
				sessionId: "sub-seal-1",
				agentPath: ["sub-seal"],
				id: "sub-req-1",
				direction: "toRuntime",
				body: { op: "prompt", inputId: "sub-in-1", text: "sub prompt" },
			});
			ctrl.emit({
				kind: "response",
				sessionId: "sub-seal-1",
				agentPath: ["sub-seal"],
				requestId: "sub-req-1",
				body: { status: "accepted" },
			});
			ctrl.emit({
				kind: "frame",
				sessionId: "sub-seal-1",
				agentPath: ["sub-seal"],
				frameType: "oar/turn_ended",
				native: {},
				events: [{ type: "turn_ended", outcome: "completed", finalText: "SUB_EARLY_END" }],
			});
			ctrl.emit({
				kind: "response",
				sessionId: "sub-seal-1",
				agentPath: ["sub-seal"],
				requestId: "sub-exit-1",
				body: { status: "exited", exitCode: 1, signal: "SIGTERM" },
			});

			await sleep(40);
			assert.equal(settled, false, "non-root turn_ended/exited must NOT terminate root turn");
			assert.equal(ctrl.session.isSealed, false, "session must NOT be sealed mid-flight when subagent exits");
			assert.equal(ctrl.isDisposed(), false);

			// Only frame + exited response emit subagent_activity keepalives (request / accepted response do not).
			const keepalives = streamed.filter(
				(e): e is Extract<DelegateEvent, { type: "step_update" }> =>
					e.type === "step_update" && e.stepType === "subagent_activity",
			);
			assert.equal(keepalives.length, 2, "expected keepalives only for subagent frame and exited response");

			// Root streams its real output, then root process exits cleanly (without turn_ended).
			ctrl.emit({
				kind: "frame",
				sessionId: "root-conv-seal",
				agentPath: [],
				frameType: "oar/delta",
				native: {},
				events: [{ type: "text_delta", text: "ROOT_BEFORE_EXIT" }],
			});
			ctrl.emit({
				kind: "response",
				sessionId: "root-conv-seal",
				agentPath: [],
				requestId: "root-exit",
				body: { status: "exited", exitCode: 0, signal: null },
			});

			const res = await runPromise;
			assert.equal(res.exitCode, 0);
			assert.equal(res.signal, null);
			assert.equal(res.text, "ROOT_BEFORE_EXIT");
			assert.equal(ctrl.session.isSealed, true, "evictOnRelease session must seal after root turn finishes");
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("Execd warm-pool HOME protection", () => {
	it("protects persistent HOME directories retained in PersistentDelegateSessionPool during periodic sweepExecdDelegateHomes", async (t) => {
		const root = makeTempDir("leaf-w2-warm-pool-gc-");
		t.after(() => rmTempDir(root));
		const expiredDate = new Date(Date.now() - 48 * 3_600_000);

		const warmHome = await prepareSeededHome({
			mode: "persistent",
			persistentRootDir: root,
			slotId: "agy",
			actorId: "del-warm-actor",
		});
		// Release the on-disk lease to prove in-memory persistentPool protection alone protects the warm HOME
		await warmHome.cleanup();
		fs.utimesSync(warmHome.homeDir, expiredDate, expiredDate);

		const staleHome = await prepareSeededHome({
			mode: "persistent",
			persistentRootDir: root,
			slotId: "agy",
			actorId: "del-stale-actor",
		});
		await staleHome.cleanup();
		fs.utimesSync(staleHome.homeDir, expiredDate, expiredDate);

		const pool = new PersistentDelegateSessionPool(60_000);
		const stubSession = createHarnessSession(await new MockHarnessDriver().open({ cwd: process.cwd() }));

		await pool.retain({
			key: "warm-key-1",
			actorId: "del-warm-actor",
			provider: "agy",
			session: stubSession,
			seededHome: warmHome,
			lastUsedAt: Date.now(),
		});

		try {
			const activeDelegates = new Map<string, ActiveDelegateEntry>();
			const collected = collectActivePersistentHomeDirs(activeDelegates, pool);
			assert.ok(collected.includes(warmHome.homeDir));

			const env: NodeJS.ProcessEnv = {
				LEAF_DELEGATE_HOMES_DIR: root,
				LEAF_DELEGATE_HOME_TTL_MS: String(12 * 3_600_000),
			};
			const report = await sweepExecdDelegateHomes(env, activeDelegates, undefined, pool);
			assert.equal(report.persistent.skippedActive, 1);
			assert.equal(report.persistent.removed, 1);
			assert.equal(fs.existsSync(warmHome.homeDir), true, "warm pooled session HOME must NOT be evicted by 30m GC");
			assert.equal(fs.existsSync(staleHome.homeDir), false, "unretained stale HOME must be evicted");
		} finally {
			await pool.disposeAll();
		}
	});

	it("preserves host HOME and custom CODEX_HOME/CLAUDE_CONFIG_DIR in local mode without creating empty persistent delegate homes", async (t) => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-local-cli-env-"));
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const worktree = path.join(tmp, "wt");
		const hostHome = path.join(tmp, "host-home");
		const customCodexHome = path.join(tmp, "custom-codex");
		const customClaudeDir = path.join(tmp, "custom-claude");
		const dataDir = path.join(tmp, "data");
		const mockClaude = path.join(tmp, "mock-claude.mjs");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(hostHome, { recursive: true });
		await fsp.mkdir(customCodexHome, { recursive: true });
		await fsp.mkdir(customClaudeDir, { recursive: true });
		await fsp.mkdir(dataDir, { recursive: true });
		await fsp.writeFile(
			mockClaude,
			`#!/usr/bin/env node
const payload = JSON.stringify({
  HOME: process.env.HOME ?? null,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
  CODEX_HOME: process.env.CODEX_HOME ?? null,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? null,
});
console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: payload }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", result: payload, is_error: false }));
`,
			{ mode: 0o755 },
		);

		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: hostHome,
			LEAF_MODE: "local",
			LEAF_DATA_DIR: dataDir,
			CLAUDE_CONFIG_DIR: customClaudeDir,
			CODEX_HOME: customCodexHome,
			CARGO_TARGET_DIR: path.join(tmp, "cargo-target"),
		});
		let preparedHome: string | null = null;
		try {
			const res = await adapter.run({
				provider: "claude",
				prompt: "check env",
				cwd: worktree,
				actorId: "del-local-claude-1",
				customSpec: { bin: mockClaude },
				onHomePrepared: (homeDir) => {
					preparedHome = homeDir;
				},
			});
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(preparedHome, null, "local non-agy non-strict delegate must inherit host HOME without creating empty persistent home");
			const observed = JSON.parse(res.finalText ?? res.text) as Record<string, string | null>;
			assert.equal(observed.HOME, hostHome);
			assert.equal(observed.CLAUDE_CONFIG_DIR, customClaudeDir, "must honor baseEnv CLAUDE_CONFIG_DIR instead of overwriting with $HOME/.claude");
			assert.equal(observed.CODEX_HOME, customCodexHome);
			assert.equal(observed.CARGO_TARGET_DIR, path.join(tmp, "cargo-target"));
		} finally {
			await adapter.dispose();
		}
	});

	it("preserves all five custom CLI config dirs in local non-strict agy worktree turns over execd while isolating .gemini and keeping strict mode isolated", async (t) => {
		const tmp = await makeTempDir("leaf-agy-cli-dirs-");
		t.after(() => rmTempDir(tmp));
		const realTmp = fs.realpathSync(tmp);
		const worktree = path.join(realTmp, "wt");
		const hostHome = path.join(realTmp, "host-home");
		const hostXdg = path.join(realTmp, "host-xdg");
		const hostProfile = path.join(realTmp, "host-gemini");
		const dataDir = path.join(realTmp, "data");
		const customDirs = {
			CODEX_HOME: path.join(realTmp, "cfg-codex"),
			CLAUDE_CONFIG_DIR: path.join(realTmp, "cfg-claude"),
			KIMI_CODE_HOME: path.join(realTmp, "cfg-kimi"),
			OPENCODE_CONFIG_DIR: path.join(realTmp, "cfg-opencode"),
			PI_CODING_AGENT_DIR: path.join(realTmp, "cfg-pi"),
		} as const;
		const customOarPiDir = path.join(realTmp, "cfg-oar-pi");

		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(hostHome, { recursive: true });
		await fsp.mkdir(hostXdg, { recursive: true });
		await fsp.mkdir(path.join(hostProfile, "antigravity-cli"), { recursive: true });
		await fsp.writeFile(path.join(hostProfile, "antigravity-cli", "auth.json"), "local-login");
		await fsp.mkdir(dataDir, { recursive: true });
		await fsp.mkdir(customOarPiDir, { recursive: true });
		for (const [key, dir] of Object.entries(customDirs)) {
			await fsp.mkdir(dir, { recursive: true });
			await fsp.writeFile(path.join(dir, "marker.txt"), `marker:${key}`);
		}

		const mockAgy = path.join(realTmp, "mock-agy-env.mjs");
		await fsp.writeFile(
			mockAgy,
			`#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const chunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) chunks.push(c);
}
const profileIdx = args.indexOf("--gemini_dir");
const geminiDirFlag = profileIdx >= 0 ? args[profileIdx + 1] : null;
const childCode = \`
const fs = require("node:fs");
const path = require("node:path");
const keys = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "OPENCODE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OAR_PI_AGENT_DIR"];
const env = {};
const markers = {};
for (const k of keys) {
  env[k] = process.env[k] ?? null;
  if (process.env[k]) {
    const p = path.join(process.env[k], "marker.txt");
    markers[k] = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  } else {
    markers[k] = null;
  }
}
process.stdout.write(JSON.stringify({
  HOME: process.env.HOME ?? null,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
  GEMINI_HOME: process.env.GEMINI_HOME ?? null,
  GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME ?? null,
  AGY_HOME: process.env.AGY_HOME ?? null,
  env,
  markers,
}));
\`;
const observed = JSON.parse(execFileSync(process.execPath, ["-e", childCode], { encoding: "utf8" }));
observed.geminiDirFlag = geminiDirFlag;
const payload = JSON.stringify(observed);
console.log(JSON.stringify({ event: "init", conversation_id: "sid-env-check" }));
console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: "sid-env-check",
    status: "SUCCESS",
    response: payload,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  },
}));
`,
			{ mode: 0o755 },
		);

		const agyHomesPrefix = path.join(dataDir, "agy-homes") + path.sep;
		const daemonEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: hostHome,
			XDG_CONFIG_HOME: hostXdg,
			GEMINI_HOME: hostProfile,
			LEAF_MODE: "local",
			LEAF_DATA_DIR: dataDir,
			LEAF_DELEGATE_AGY_BIN: mockAgy,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
			...customDirs,
			OAR_PI_AGENT_DIR: customOarPiDir,
		};

		// 1. Local non-strict worktree turn via real execd daemon RPC (persistent + ephemeral)
		const sockPath = path.join(realTmp, "execd.sock");
		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			worktreeGc: false,
			env: daemonEnv,
			log: () => {},
		});
		const client = createExecdClient({ socketPath: sockPath });
		try {
			await daemon.start();
			for (const ephemeralHome of [false, true]) {
				const run = await client.runDelegate({
					provider: "agy",
					prompt: "inspect cli config dirs",
					worktreeRoot: worktree,
					workDir: worktree,
					cwd: worktree,
					actorId: ephemeralHome ? "worker-local-eph" : "worker-local-persist",
					ephemeralHome,
					runtimeEnv: {
						HOME: path.join(realTmp, "untrusted-home"),
						GEMINI_HOME: path.join(realTmp, "untrusted-gemini"),
					},
				});
				assert.equal(run.exitCode, 0, run.stderr);
				const observed = JSON.parse(run.finalText ?? run.text) as {
					HOME: string | null;
					XDG_CONFIG_HOME: string | null;
					GEMINI_HOME: string | null;
					GEMINI_CLI_HOME: string | null;
					AGY_HOME: string | null;
					geminiDirFlag: string | null;
					env: Record<string, string | null>;
					markers: Record<string, string | null>;
				};
				const isolatedHome = ephemeralHome ? run.ephemeralHomeDir : run.persistentHomeDir;
				assert.ok(isolatedHome, `expected isolated agy home for ephemeralHome=${ephemeralHome}`);
				if (!ephemeralHome) {
					assert.ok(isolatedHome.startsWith(agyHomesPrefix), `expected agy-homes prefix, got ${isolatedHome}`);
				}
				const expectedGeminiDir = path.join(isolatedHome, ".gemini");
				assert.equal(observed.HOME, hostHome, "local non-strict agy must preserve host HOME");
				assert.equal(observed.XDG_CONFIG_HOME, hostXdg, "local non-strict agy must preserve host XDG_CONFIG_HOME");
				assert.equal(observed.GEMINI_HOME, expectedGeminiDir, "local agy must keep GEMINI_HOME isolated");
				assert.equal(observed.GEMINI_CLI_HOME, expectedGeminiDir, "local agy must keep GEMINI_CLI_HOME isolated");
				assert.equal(observed.AGY_HOME, path.join(expectedGeminiDir, "antigravity-cli"));
				assert.equal(observed.geminiDirFlag, expectedGeminiDir, "local agy must pass isolated --gemini_dir");
				for (const [key, dir] of Object.entries(customDirs)) {
					assert.equal(observed.env[key], dir, `local non-strict agy must preserve ${key} instead of rewriting into agy-homes`);
					assert.equal(observed.markers[key], `marker:${key}`, `subcommand must read marker from host ${key}`);
				}
				assert.equal(observed.env.OAR_PI_AGENT_DIR, customOarPiDir, "local non-strict agy must preserve OAR_PI_AGENT_DIR");
				if (!ephemeralHome) {
					assert.equal(fs.readFileSync(path.join(expectedGeminiDir, "antigravity-cli", "auth.json"), "utf8"), "local-login");
					assert.ok(fs.existsSync(path.join(expectedGeminiDir, "config", "hooks.json")));
					assert.ok(fs.existsSync(path.join(expectedGeminiDir, "config", "AGENTS.md")));
				}
			}
			assert.equal(fs.existsSync(path.join(hostHome, ".gemini")), false, "host HOME/.gemini must remain untouched");
		} finally {
			await daemon.close("test_done").catch(() => {});
		}

		// 2. When host does not set the 5 CLI config vars, local non-strict agy must not fabricate agy-homes overrides
		const unsetAdapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: hostHome,
			GEMINI_HOME: hostProfile,
			LEAF_MODE: "local",
			LEAF_DATA_DIR: dataDir,
			LEAF_DELEGATE_AGY_BIN: mockAgy,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
		});
		try {
			const res = await unsetAdapter.run({
				provider: "agy",
				prompt: "inspect unset cli dirs",
				cwd: worktree,
				actorId: "worker-local-unset",
			});
			assert.equal(res.exitCode, 0, res.stderr);
			const observed = JSON.parse(res.finalText ?? res.text) as { env: Record<string, string | null>; HOME: string | null; GEMINI_HOME: string | null };
			assert.equal(observed.HOME, hostHome);
			assert.ok(observed.GEMINI_HOME?.startsWith(agyHomesPrefix));
			for (const key of Object.keys(customDirs)) {
				assert.equal(observed.env[key], null, `unset ${key} must stay unset rather than pointing into agy-homes`);
			}
			assert.equal(observed.env.OAR_PI_AGENT_DIR, null);
		} finally {
			await unsetAdapter.dispose();
		}

		// 3. Default OAR ACP agy route over real execd daemon RPC in local non-strict mode
		const mockAgyAcp = path.join(realTmp, "mock-agy-acp-env.mjs");
		await fsp.writeFile(
			mockAgyAcp,
			`#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "acp-env-1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    const childCode = \`
const fs = require("node:fs");
const path = require("node:path");
const keys = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "OPENCODE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OAR_PI_AGENT_DIR"];
const env = {};
const markers = {};
for (const k of keys) {
  env[k] = process.env[k] ?? null;
  markers[k] = process.env[k] && fs.existsSync(path.join(process.env[k], "marker.txt"))
    ? fs.readFileSync(path.join(process.env[k], "marker.txt"), "utf8") : null;
}
process.stdout.write(JSON.stringify({
  HOME: process.env.HOME ?? null,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
  GEMINI_HOME: process.env.GEMINI_HOME ?? null,
  AGY_HOME: process.env.AGY_HOME ?? null,
  env,
  markers,
}));
\`;
    const observed = JSON.parse(execFileSync(process.execPath, ["-e", childCode], { encoding: "utf8" }));
    observed.argv = process.argv.slice(2);
    send({ method: "session/update", params: { sessionId: "acp-env-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(observed) } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
			{ mode: 0o755 },
		);
		const acpSockPath = path.join(realTmp, "execd-acp.sock");
		const acpDaemonEnv: NodeJS.ProcessEnv = { ...daemonEnv, LEAF_DELEGATE_AGY_BIN: mockAgyAcp };
		delete acpDaemonEnv.LEAF_HARNESS_DRIVER;
		const acpDaemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: acpSockPath,
			sandboxMode: "local",
			worktreeGc: false,
			env: acpDaemonEnv,
			log: () => {},
		});
		const acpClient = createExecdClient({ socketPath: acpSockPath });
		try {
			await acpDaemon.start();
			const run = await acpClient.runDelegate({
				provider: "agy",
				prompt: "inspect acp cli dirs",
				worktreeRoot: worktree,
				workDir: worktree,
				cwd: worktree,
				actorId: "worker-local-acp",
			});
			assert.equal(run.exitCode, 0, run.error ?? run.stderr);
			assert.ok(run.persistentHomeDir?.startsWith(agyHomesPrefix));
			const expectedGeminiDir = path.join(run.persistentHomeDir!, ".gemini");
			const observed = JSON.parse(run.finalText ?? run.text) as {
				argv: string[];
				HOME: string | null;
				XDG_CONFIG_HOME: string | null;
				GEMINI_HOME: string | null;
				AGY_HOME: string | null;
				env: Record<string, string | null>;
				markers: Record<string, string | null>;
			};
			assert.equal(observed.argv[0], "acp");
			assert.equal(observed.HOME, hostHome);
			assert.equal(observed.XDG_CONFIG_HOME, hostXdg);
			assert.equal(observed.GEMINI_HOME, expectedGeminiDir);
			assert.equal(observed.AGY_HOME, path.join(expectedGeminiDir, "antigravity-cli"));
			for (const [key, dir] of Object.entries(customDirs)) {
				assert.equal(observed.env[key], dir, `default OAR ACP agy must preserve ${key}`);
				assert.equal(observed.markers[key], `marker:${key}`, `OAR ACP subcommand must read marker from host ${key}`);
			}
			assert.equal(observed.env.OAR_PI_AGENT_DIR, customOarPiDir);
		} finally {
			await acpClient.close().catch(() => {});
			await acpDaemon.close("test_done").catch(() => {});
		}

		// 4. Strict mode (via LEAF_SANDBOX_MODE=strict) must keep HOME, XDG, and all 5 CLI config dirs isolated inside agy-homes
		const strictAdapter = createDelegateAdapter({
			...daemonEnv,
			LEAF_SANDBOX_MODE: "strict",
		});
		try {
			const res = await strictAdapter.run({
				provider: "agy",
				prompt: "inspect strict cli dirs",
				cwd: worktree,
				actorId: "worker-strict-mode",
			});
			assert.equal(res.exitCode, 0, res.stderr);
			assert.ok(res.persistentHomeDir?.startsWith(agyHomesPrefix));
			const isolatedHome = res.persistentHomeDir!;
			const observed = JSON.parse(res.finalText ?? res.text) as {
				HOME: string | null;
				XDG_CONFIG_HOME: string | null;
				GEMINI_HOME: string | null;
				env: Record<string, string | null>;
			};
			assert.equal(observed.HOME, isolatedHome, "strict agy must isolate HOME");
			assert.equal(observed.XDG_CONFIG_HOME, path.join(isolatedHome, ".config"), "strict agy must isolate XDG_CONFIG_HOME");
			assert.equal(observed.GEMINI_HOME, path.join(isolatedHome, ".gemini"), "strict agy must isolate GEMINI_HOME");
			assert.equal(observed.env.CODEX_HOME, path.join(isolatedHome, ".codex"));
			assert.equal(observed.env.CLAUDE_CONFIG_DIR, path.join(isolatedHome, ".claude"));
			assert.equal(observed.env.KIMI_CODE_HOME, path.join(isolatedHome, ".kimi-code"));
			assert.equal(observed.env.OPENCODE_CONFIG_DIR, path.join(isolatedHome, ".config", "opencode"));
			assert.equal(observed.env.PI_CODING_AGENT_DIR, path.join(isolatedHome, ".pi", "agent"));
			assert.equal(observed.env.OAR_PI_AGENT_DIR, null, "strict agy must scrub OAR_PI_AGENT_DIR");
		} finally {
			await strictAdapter.dispose();
		}
	});
});
