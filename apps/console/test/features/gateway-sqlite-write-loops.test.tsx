// @vitest-environment jsdom
import type { BootstrapResponse, WireActor } from "@/core/protocol/types.ts";
import { notifySettingsUpdated, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { apiFetch } from "@/data/api.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushLazy, flushUntil, setTextareaValue } from "../helpers/dom.ts";
import {
	type CliOnboardingActionRunner,
	type RealGatewayHarness,
	startRealGatewayHarness,
} from "../helpers/real-gateway.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

function writeJsonFile(filePath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function makeFakeBin(dir: string, binName: string): string {
	const binDir = path.join(dir, "fake-bin");
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(binDir, binName), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return binDir;
}

describe("Step 2: real in-process Gateway + Kernel + SQLite high-risk write loops", () => {
	let dom: DomHarness;
	let activeHarness: RealGatewayHarness | null = null;

	beforeEach(() => {
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		dom = createDomHarness();
	});

	afterEach(async () => {
		dom.unmount();
		if (activeHarness) {
			await activeHarness.cleanup();
			activeHarness = null;
		}
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("Loop 1: POST /api/actors/:id/resume unholds fault-held root in real SQLite and syncs to SyncStore", async () => {
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5234-loop1-",
			seed: (db, paths) => {
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'held', 'circuit_breaker', ?, " +
						"'agy-cli/default', ?, 0, 0, ?)",
				).run("[turn_failed] auth_required:agy: CLI 'agy' authentication required; log in and resume",
					paths.workDir, Date.now());
			},
		});
		activeHarness = gw;

		// Verify real /api/bootstrap projects held status into Console SyncStore
		const store = new SyncStore();
		const bootBefore = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		store.hydrate(bootBefore);
		expect(store.actors.get("agent1")?.status).toBe("held");
		expect(gw.getActor("agent1")?.status).toBe("held");

		// Trigger real POST /api/actors/:id/resume via Console apiFetch
		const resumed = await apiFetch<{
			ok: boolean; resumed: boolean; actorId: string; status: string; previousStatus: string;
		}>("/api/actors/agent1/resume", { method: "POST", body: {}, fetchImpl: gw.fetch });

		expect(resumed.ok).toBe(true);
		expect(resumed.resumed).toBe(true);
		expect(resumed.actorId).toBe("agent1");
		expect(resumed.status).toBe("idle");
		expect(resumed.previousStatus).toBe("held");

		// Verify real SQLite state transitioned cleanly to idle
		const row = gw.getActor("agent1");
		expect(row?.status).toBe("idle");
		expect(row?.hold_reason).toBeNull();
		expect(row?.status_line).toBeNull();

		// Verify subsequent /api/bootstrap reflects idle in Console SyncStore
		const bootAfter = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		store.hydrate(bootAfter);
		expect(store.actors.get("agent1")?.status).toBe("idle");

		// Idempotent second resume returns resumed: false
		const second = await apiFetch<{ ok: boolean; resumed: boolean; status: string }>(
			"/api/actors/agent1/resume",
			{ method: "POST", body: {}, fetchImpl: gw.fetch },
		);
		expect(second.ok).toBe(true);
		expect(second.resumed).toBe(false);
		expect(second.status).toBe("idle");
	});

	it(
		"Loop 2: PATCH /api/settings and SettingsPage model save auto-unhold fault-held root while " +
			"preserving manual user hold",
		async () => {
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5234-loop2-",
			seed: (db, paths) => {
				const now = Date.now();
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'held', 'circuit_breaker', ?, " +
						"'agy-cli/default', ?, 0, 0, ?)",
				).run("[turn_failed] auth_required:agy: CLI 'agy' authentication required", paths.workDir, now);
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('worker-manual', 'worker', 'Manual Worker', 'agent1', NULL, 'held', 'user', " +
						"NULL, 'agy-cli/default', ?, 0, 0, ?)",
				).run(paths.workDir, now);
				writeJsonFile(paths.settingsPath, {
					onboardingCompleted: true,
					rootRuntime: "agy-cli",
					projectRuntime: "agy-cli",
					providerKind: "local_cli",
					activeProviderKind: "local_cli",
					"desktop.imports": {
						codingCliIds: ["cli-antigravity", "cli-codex"],
						primaryCodingCliId: "cli-antigravity",
					},
				});
			},
			gatewayOptions: (paths) => {
				const providerKeysPath = path.join(paths.dir, "provider-keys.json");
				writeJsonFile(providerKeysPath, {
					version: 1,
					defaultProvider: "openai",
					providers: {
						openai: {
							provider: "openai",
							apiKey: "sk-test-i5234-openai-key-1234567890",
							defaultModel: "gpt-5",
							updatedAt: Date.now(),
						},
					},
				});
				return {
					providerKeysPath,
					scanLocalOnboardingTools: async () => ({
						ok: true,
						platform: "linux",
						scannedAt: new Date().toISOString(),
						scanLatencyMs: 2,
						codingClis: [
							{
								id: "cli-codex",
								name: "Codex CLI",
								binaryPath: "/usr/local/bin/codex",
								version: "0.98.0",
								readiness: "ready",
								credential: { kind: "oauth_session", locator: "codex", uploaded: false },
							},
							{
								id: "cli-antigravity",
								name: "Antigravity",
								binaryPath: "/usr/local/bin/agy",
								version: "1.0.0",
								readiness: "needs_sign_in",
								credential: null,
							},
						],
						localModels: [],
					}),
				};
			},
		});
		activeHarness = gw;

		// 1. UI-only PATCH /api/settings MUST NOT auto-unhold fault-held root
		const themeRes = await apiFetch<{ ok: boolean }>("/api/settings", {
			method: "PATCH",
			body: { theme: "dark" },
			fetchImpl: gw.fetch,
		});
		expect(themeRes.ok).toBe(true);
		expect(gw.getActor("agent1")?.status).toBe("held");

		// 2. Runtime-switching PATCH /api/settings auto-unholds fault-held root & keeps manual worker hold
		const patchRes = await apiFetch<{ ok: boolean }>("/api/settings", {
			method: "PATCH",
			body: {
				rootRuntime: "codex-cli",
				projectRuntime: "codex-cli",
				"desktop.imports": {
					codingCliIds: ["cli-antigravity", "cli-codex"],
					primaryCodingCliId: "cli-codex",
				},
			},
			fetchImpl: gw.fetch,
		});
		expect(patchRes.ok).toBe(true);
		expect(gw.getActor("agent1")).toMatchObject({
			status: "idle",
			hold_reason: null,
			status_line: null,
			model: "codex-cli/default",
		});
		expect(gw.getActor("worker-manual")).toMatchObject({ status: "held", hold_reason: "user" });

		// 3. Re-hold root with fault, then drive real <SettingsPage /> to switch to API and click Save
		gw.db.raw.prepare(
			"UPDATE actors SET status = 'held', hold_reason = 'circuit_breaker', status_line = " +
				"'[turn_failed] auth_required:codex' WHERE id = 'agent1'",
		).run();
		expect(gw.getActor("agent1")?.status).toBe("held");

		dom.render(
			<SettingsPage
				theme="system"
				fontSize="md"
				onSkinChange={() => {}}
				onThemeChange={() => {}}
				onFontSizeChange={() => {}}
				showDesktopCapabilities={false}
				fetchImpl={gw.fetch}
			/>,
		);
		await flushUntil(() => dom.container.querySelector('[data-settings-dirty="false"]') !== null, 60, 25);

		const apiPill = dom.container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]');
		expect(apiPill).not.toBeNull();
		act(() => { apiPill!.click(); });

		const saveBtn = dom.container.querySelector<HTMLButtonElement>("[data-settings-save]");
		expect(saveBtn?.disabled).toBe(false);
		act(() => { saveBtn!.click(); });

		await flushUntil(() => dom.container.querySelector("[data-settings-saved]") !== null, 60, 25);
		expect(gw.getActor("agent1")).toMatchObject({
			status: "idle",
			hold_reason: null,
		});
		expect(gw.getActor("agent1")?.model).not.toBe("codex-cli/default");
		expect(gw.getActor("worker-manual")).toMatchObject({ status: "held", hold_reason: "user" });

		// 4. Manual user hold on root itself MUST NOT be auto-unheld by PATCH /api/settings
		gw.db.raw.prepare(
			`UPDATE actors SET status = 'held', hold_reason = 'user', status_line = NULL WHERE id = 'agent1'`,
		).run();
		const userHoldPatch = await apiFetch<{ ok: boolean }>("/api/settings", {
			method: "PATCH",
			body: { rootRuntime: "codex-cli", projectRuntime: "codex-cli" },
			fetchImpl: gw.fetch,
		});
		expect(userHoldPatch.ok).toBe(true);
		expect(gw.getActor("agent1")).toMatchObject({ status: "held", hold_reason: "user" });
	});

	it(
		"Loop 3a: ChatRuntimeStatusStrip under all halted_fatal slots from real Gateway opens fallback " +
			"guidance dialog without deadlocking",
		async () => {
		const now = Date.now();
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5234-loop3-halted-",
			seed: (db, paths) => {
				writeJsonFile(path.join(paths.dir, "runtime-state.json"), {
					version: 1,
					stateRevision: 1,
					updatedAt: now,
					pools: { agy: ["agy-1"] },
					runtimes: {
						"agy-1": {
							cooldownUntil: null,
							consecutive429s: 0,
							lastUsedAt: now - 5_000,
							last429At: null,
						},
					},
				});
				writeJsonFile(path.join(paths.dir, "locks", "runtime-halted-agy-1.json"), {
					runtimeId: "agy-1",
					agentType: "agy",
					haltedAt: now - 1_000,
					reason: "HTTP 403 account suspended",
					errorCode: "ACCOUNT_FATAL_403",
				});
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'held', 'circuit_breaker', ?, " +
						"'agy-cli/default', ?, 0, 0, ?)",
				).run("[turn_failed] auth_required:agy: CLI 'agy' authentication required", paths.workDir, now);
			},
		});
		activeHarness = gw;

		// Hydrate real actor directly from real /api/bootstrap (no hand-crafted WireActor)
		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		const realRoot = boot.actors.find((a): a is WireActor => a.id === "agent1");
		expect(realRoot?.status).toBe("held");

		dom.render(
			<>
				<ToastHost />
				<ChatRuntimeStatusStrip
					actor={realRoot!}
					allActors={boot.actors}
					activeIssueId={null}
					messages={[]}
					awaitingReplySince={null}
					fetchImpl={gw.fetch}
				/>
			</>,
		);

		const reauthBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]");
		expect(reauthBtn).not.toBeNull();
		act(() => { reauthBtn!.click(); });

		await flushLazy(() => dom.container.querySelector("[data-reauth-terminal-fallback]") !== null, 4_000);

		expect(gw.requests.some((r) => r.method === "GET" && r.pathname === "/api/runtime-pools" &&
			r.status === 200)).toBe(true);
		expect(dom.container.querySelector("[data-chat-auth-recovery-error]")).toBeNull();
		const fallback = dom.container.querySelector("[data-reauth-terminal-fallback]");
		expect(fallback?.getAttribute("data-reauth-halted")).toBe("true");
		expect(fallback?.textContent).toContain("agy-1");
		expect(fallback?.textContent).toContain("HTTP 403 account suspended");
		expect(fallback?.textContent).toContain("agy acp --login");
	});

	it(
		"Loop 3b: ChatRuntimeStatusStrip triggers real in-place reauth -> real poll -> real resume and " +
			"unholds SQLite to idle",
		async () => {
		const now = Date.now();
		let finishAction: ((ok: boolean) => void) | null = null;
		const runner: CliOnboardingActionRunner = (_spec, _opts, callbacks) => {
			callbacks.onOutput("Open https://auth.openai.com/codex/device\nEnter this one-time code: REAL-5234\n");
			finishAction = (ok) => callbacks.onFinish({ ok, exitCode: ok ? 0 : 1 });
			return { cancel: () => undefined };
		};

		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5234-loop3-reauth-",
			seed: (db, paths) => {
				const seedHome = path.join(paths.dir, "seed-codex");
				fs.mkdirSync(seedHome, { recursive: true });
				writeJsonFile(path.join(paths.dir, "slot-pools.json"), {
					pools: { codex: { slots: [{ id: "codex:default", enabled: true, seedHomeDir: seedHome }] } },
				});
				writeJsonFile(path.join(paths.dir, "runtime-state.json"), {
					version: 1,
					stateRevision: 1,
					updatedAt: now,
					pools: { codex: ["codex:default"] },
					runtimes: {
						"codex:default": {
							cooldownUntil: null,
							consecutive429s: 0,
							lastUsedAt: now - 5_000,
							last429At: null,
							authQuarantinedAt: now - 2_000,
							authQuarantinedUntil: now + 3_600_000,
							authQuarantineReason: "401 Unauthorized",
							authQuarantineErrorCode: "AUTH_REQUIRED",
						},
					},
				});
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'held', 'circuit_breaker', ?, " +
						"'codex-cli/default', ?, 0, 0, ?)",
				).run("[turn_failed] auth_required:codex: CLI 'codex' authentication required", paths.workDir, now);
			},
			gatewayOptions: (paths) => ({
				env: {
					PATH: makeFakeBin(paths.dir, "codex"),
					LEAF_SLOT_POOLS_FILE: path.join(paths.dir, "slot-pools.json"),
				},
				runCliOnboardingAction: runner,
			}),
		});
		activeHarness = gw;

		const onAuthRecovered = vi.fn();
		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		const realRoot = boot.actors.find((a): a is WireActor => a.id === "agent1");
		expect(realRoot?.status).toBe("held");

		dom.render(
			<ChatRuntimeStatusStrip
				actor={realRoot!}
				allActors={boot.actors}
				activeIssueId={null}
				messages={[]}
				awaitingReplySince={null}
				fetchImpl={gw.fetch}
				onAuthRecovered={onAuthRecovered}
			/>,
		);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!.click();
		});

		await flushLazy(() => dom.container.querySelector("[data-reauth-device-code]") !== null, 4_000);
		expect(dom.container.querySelector("[data-reauth-device-code]")?.textContent).toBe("REAL-5234");
		expect(finishAction).not.toBeNull();

		// Finish real CLI auth job -> real poll detects succeeded -> Gateway auto-unholds & Strip invokes /resume
		finishAction!(true);

		await flushUntil(
			() => dom.container.querySelector("[data-reauth-succeeded]") !== null && gw.getActor("agent1")?.status === "idle",
			80,
			50,
		);

		expect(dom.container.querySelector("[data-reauth-succeeded]")).not.toBeNull();
		expect(gw.requests.some((r) => r.method === "POST" && r.pathname === "/api/actors/agent1/resume" &&
			r.status === 200)).toBe(true);
		expect(onAuthRecovered).toHaveBeenCalled();

		// Close modal -> recovered banner appears and SQLite matches idle
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-reauth-done]")!.click(); });
		expect(dom.container.querySelector("[data-chat-auth-recovered]")?.textContent).toContain("登录已恢复，正在继续刚才的任务");
		expect(gw.getActor("agent1")).toMatchObject({ status: "idle", hold_reason: null, status_line: null });
	});

	it(
		"Loop 4: holdRoute simulates slow network & out-of-order concurrent write responses while " +
			"preserving frontend/SQLite consistency",
		async () => {
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5234-loop4-reorder-",
			seed: (db, paths) => {
				const now = Date.now();
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'codex-cli/" +
						"default', ?, 0, 0, ?)",
				).run(paths.workDir, now);
				writeJsonFile(paths.settingsPath, {
					onboardingCompleted: true,
					rootRuntime: "codex-cli",
					projectRuntime: "codex-cli",
					providerKind: "local_cli",
					activeProviderKind: "local_cli",
					"desktop.imports": {
						codingCliIds: ["cli-codex"],
						primaryCodingCliId: "cli-codex",
					},
				});
			},
			gatewayOptions: (paths) => {
				const providerKeysPath = path.join(paths.dir, "provider-keys.json");
				writeJsonFile(providerKeysPath, {
					version: 1,
					defaultProvider: "openai",
					providers: {
						openai: {
							provider: "openai",
							apiKey: "sk-test-i5234-reorder-key-1234567890",
							defaultModel: "gpt-5",
							updatedAt: Date.now(),
						},
					},
				});
				return { providerKeysPath };
			},
		});
		activeHarness = gw;

		// Part A: Slow /api/say + out-of-order concurrent POST /api/say responses vs ChatPane + SyncStore + SQLite inbox
		const store = new SyncStore();
		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		store.hydrate(boot);
		dom.render(<ChatPane store={store} fetchImpl={gw.fetch} />);

		const sayHold = gw.holdRoute("POST", "/api/say", { phase: "response" });

		// Send Message 1 via real ChatPane composer -> persists in SQLite while response is held
		const textarea = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(textarea).not.toBeNull();
		act(() => { setTextareaValue(textarea, "第一条慢网消息"); });
		act(() => {
			dom.container.querySelector<HTMLButtonElement>("button[data-chat-send]")!.click();
		});

		const heldFirst = await sayHold.waitForRequest(0);
		expect(gw.listInbox({ targetActorId: "agent1" })).toHaveLength(1);
		expect(dom.container.textContent).toContain("第一条慢网消息");

		// Concurrently fire Message 2 while Message 1's response is still in flight
		const secondPromise = apiFetch<{ ok: boolean; inboxSeq: number }>("/api/say", {
			method: "POST",
			body: { text: "第二条并发乱序消息", clientMutationId: "cmid-i5234-second" },
			fetchImpl: gw.fetch,
		});
		const heldSecond = await sayHold.waitForRequest(1);
		expect(gw.listInbox({ targetActorId: "agent1" })).toHaveLength(2);

		// Release responses strictly OUT OF ORDER: Message 2 returns BEFORE Message 1
		heldSecond.release();
		const secondRes = await secondPromise;
		expect(secondRes.ok).toBe(true);

		heldFirst.release();
		sayHold.dispose();

		// Wait for optimistic confirmation and resync from real /api/bootstrap
		await flushUntil(
			() => store.getThreadMessages("main").some((m) => m.text === "第一条慢网消息" && !m.pending),
			60,
			25,
		);
		const bootSynced = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		act(() => { store.hydrate(bootSynced); });

		// Real SQLite inbox and Console DOM must match exact server order with 0 pending / 0 duplicates
		const inboxRows = gw.listInbox({ targetActorId: "agent1" });
		expect(inboxRows).toHaveLength(2);
		const inboxTexts = inboxRows.map((r) => (JSON.parse(r.payload) as { text: string }).text);
		expect(inboxTexts).toEqual(["第一条慢网消息", "第二条并发乱序消息"]);

		const renderedUserTexts = store.getThreadMessages("main").filter((m) => m.role === "user").map((m) => m.text);
		expect(renderedUserTexts).toEqual(["第一条慢网消息", "第二条并发乱序消息"]);
		expect(store.getThreadMessages("main").every((m) => !m.pending)).toBe(true);

		// Part B: Out-of-order stale GET /api/settings returning AFTER a newer SettingsPage PUT /api/settings save
		dom.unmount();
		dom = createDomHarness();
		dom.render(
			<SettingsPage
				theme="system"
				fontSize="md"
				onSkinChange={() => {}}
				onThemeChange={() => {}}
				onFontSizeChange={() => {}}
				showDesktopCapabilities={false}
				fetchImpl={gw.fetch}
			/>,
		);
		await flushUntil(() => dom.container.querySelector('[data-settings-dirty="false"]') !== null, 60, 25);

		// Hold SettingsPage's OWN background GET /api/settings (carrying older codex-cli snapshot) at response phase
		const getSettingsHold = gw.holdRoute("GET", "/api/settings", { phase: "response" });
		act(() => { notifySettingsUpdated(); });
		const heldStaleGet = await getSettingsHold.waitForRequest(0);

		// Meanwhile user switches runtime to API and saves via SettingsPage (real PUT /api/settings)
		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]')!.click(); });
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-settings-saved]") !== null, 60, 25);

		// Now release the stale GET /api/settings response AFTER PUT already completed
		await act(async () => {
			heldStaleGet.release();
			getSettingsHold.dispose();
			await new Promise((r) => setTimeout(r, 30));
		});

		// Frontend must drop the stale out-of-order GET response and stay converged with real SQLite
		expect(dom.container.querySelector('[data-runtime-badge="rootRuntime"]')?.textContent).toContain("API");
		expect(gw.getActor("agent1")?.model).not.toBe("codex-cli/default");
		const freshSettings = await apiFetch<{ settings: { rootRuntime?: string } }>("/api/settings",
			{ fetchImpl: gw.fetch });
		expect(freshSettings.settings.rootRuntime).toBe("api");
	});
});
