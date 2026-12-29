// @vitest-environment jsdom
import "./setup.ts";
import { renderAdvanced } from "./helpers/render-advanced.ts";
/**
 * Regression test suite for desktop root-cause fixes:
 *   - P0-1: Native bridge onboarding transitions in-app instead of /chat navigation
 *   - P1-16: LocalToolsImportWizard rescan and unmount race guards
 *   - P1-17: /healthz JSON ok===true fail-closed validation
 *   - P2-6/7/8: ColdStart workspace race guards and Gateway cross-event sync.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { LocalToolsImportWizard } from "@/features/settings/onboarding/LocalToolsImportWizard.tsx";
import {
	type CapabilityConfig,
	type HostBridgeEvent,
	type LeafDesktopHostBridge,
	type NodeScanSnapshot,
	type OnboardingStatus,
} from "@/data/desktop/contracts.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { clearAuthRequiredHandler, setAuthRequiredHandler } from "@/data/api.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { deferred } from "./helpers/async.ts";
import { createKernelClient, startRealGatewayHarness } from "./helpers/real-gateway.ts";
import { jsonRes } from "./helpers/http.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

/* ─────────────────────────── P1-16: Disconnect Recovery & Rescan ─────────────────────────── */

describe("P1-16: LocalToolsImportWizard rescan and unmount race guards", () => {
	it("LocalToolsImportWizard shows '重新扫描' in review stage, disables it during importing, and guards unmounted completions", async () => {
		const mock = createMockHostBridge();
		const scanGate = deferred<NodeScanSnapshot>();
		const importGate = deferred<CapabilityConfig>();
		let scanCount = 0;
		const bridge: LeafDesktopHostBridge = {
			...mock,
			scanLocalTools: async () => {
				scanCount += 1;
				if (scanCount === 2) return scanGate.promise;
				return mock.scanLocalTools();
			},
			saveCapabilityConfig: async () => importGate.promise,
		};

		const user = userEvent.setup();
		const onSnapshot = vi.fn();
		const onImported = vi.fn();
		const { unmount } = render(<LocalToolsImportWizard bridge={bridge} onSnapshot={onSnapshot} onImported={onImported} />);

		await user.click(screen.getByRole("button", { name: /扫描工具/ }));
		await screen.findByText(/共发现/);
		const rescanBtn = screen.getByRole("button", { name: "重新扫描" });
		expect(rescanBtn).toBeEnabled();

		// Trigger import -> rescan button must be disabled while importing
		await user.click(screen.getByRole("button", { name: /保存所选/ }));
		expect(screen.getByRole("button", { name: "重新扫描" })).toBeDisabled();

		// Unmount while import is in flight -> late resolve must NOT fire onImported
		unmount();
		await act(async () => importGate.resolve(await mock.getCapabilityConfig()));
		expect(onImported).not.toHaveBeenCalled();

		// Also verify rescan button triggers a fresh scan and unmount suppresses late onSnapshot
		const onSnapshot2 = vi.fn();
		const view2 = render(<LocalToolsImportWizard bridge={bridge} onSnapshot={onSnapshot2} />);
		// scanCount was 1, so next scan (scanCount === 2) will wait on scanGate
		await user.click(screen.getByRole("button", { name: /扫描工具/ }));
		expect(scanCount).toBe(2);
		view2.unmount();
		await act(async () => scanGate.resolve(await mock.scanLocalTools()));
		expect(onSnapshot2).not.toHaveBeenCalled();
	});
});

describe("P1-17: /healthz fail-closed JSON validation", () => {
	it("fails closed on /healthz 200 HTML, invalid JSON, or JSON without ok===true, and passes only on JSON ok===true", async () => {
		let nextHealthRes: () => Response = () =>
			new Response("<!doctype html><html><body>SPA</body></html>", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		const fetchImpl = vi.fn(async () => nextHealthRes()) as unknown as typeof fetch;
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });

		// 1. 200 OK HTML (SPA fallback)
		const htmlRes = await bridge.verifyConnectivity!({ workspaceDir: "/Users/alice/dev", mode: "local_tools" });
		expect(htmlRes.ok).toBe(false);
		expect(htmlRes.gatewayOk).toBe(false);

		// 2. 200 OK malformed JSON
		nextHealthRes = () =>
			new Response("not-json", { status: 200, headers: { "content-type": "application/json" } });
		const badJsonRes = await bridge.verifyConnectivity!({ workspaceDir: "/Users/alice/dev", mode: "local_tools" });
		expect(badJsonRes.ok).toBe(false);
		expect(badJsonRes.gatewayOk).toBe(false);

		// 3. 200 OK JSON with ok: false
		nextHealthRes = () => jsonRes({ ok: false });
		const falseOkRes = await bridge.verifyConnectivity!({ workspaceDir: "/Users/alice/dev", mode: "local_tools" });
		expect(falseOkRes.ok).toBe(false);
		expect(falseOkRes.gatewayOk).toBe(false);

		// 4. 200 OK JSON with ok: true
		nextHealthRes = () => jsonRes({ ok: true });
		const goodRes = await bridge.verifyConnectivity!({ workspaceDir: "/Users/alice/dev", mode: "local_tools" });
		expect(goodRes.ok).toBe(true);
		expect(goodRes.gatewayOk).toBe(true);
	});

	});

/* ─────────────────────────── P2-6/7/8: Races & Cross-Event Sync ─────────────────────────── */

describe("P2-6/7/8: Async race guards & Gateway cross-event sync", () => {
				it("ColdStartOnboardingWizard never lets late initial getOnboardingStatus() overwrite user-typed or picked workspace path", async () => {
		const mock = createMockHostBridge();
		const statusGate = deferred<OnboardingStatus>();
		const bridge: LeafDesktopHostBridge = {
			...mock,
			getOnboardingStatus: () => statusGate.promise,
		};

		const user = userEvent.setup();
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="macos" />);
		const input = screen.getByLabelText("工作目录");
		await user.clear(input);
		await user.type(input, "/Users/alice/my-chosen-repo");

		await act(async () =>
			statusGate.resolve({
				configured: false,
				workspaceDir: "/Users/alice/stale-server-default",
				configuredRuntimeCount: 0,
				configuredModels: [],
				providerKind: null,
				providerBaseUrl: null,
				onboardingCompleted: false,
				platform: "macos",
			}),
		);
		expect(screen.getByLabelText("工作目录")).toHaveValue("/Users/alice/my-chosen-repo");
	});

	it("ColdStartOnboardingWizard never lets late getOnboardingStatus() overwrite a picked workspace directory", async () => {
		const mock = createMockHostBridge();
		const statusGate = deferred<OnboardingStatus>();
		const bridge: LeafDesktopHostBridge = {
			...mock,
			getOnboardingStatus: () => statusGate.promise,
			pickWorkspaceDirectory: async () => "/Users/alice/picked-dir",
		};
		const user = userEvent.setup();
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="macos" />);
		await user.click(screen.getByRole("button", { name: "更换目录" }));
		expect(await screen.findByDisplayValue("/Users/alice/picked-dir")).toBeInTheDocument();

		await act(async () =>
			statusGate.resolve({
				configured: false,
				workspaceDir: "/Users/alice/late-default",
				configuredRuntimeCount: 0,
				configuredModels: [],
				providerKind: null,
				providerBaseUrl: null,
				onboardingCompleted: false,
				platform: "macos",
			}),
		);
		expect(screen.getByLabelText("工作目录")).toHaveValue("/Users/alice/picked-dir");
	});

	it("GatewayHostBridge emits config updates for panic confirmation and node pause", async () => {
		const drains: unknown[] = [];
		const gw = await startRealGatewayHarness({
			gatewayOptions: { onUpdateDrainChange: (change: unknown) => { drains.push(change); } },
		});
		const bridge = createGatewayHostBridge({ fetchImpl: gw.fetch, eventSourceImpl: null });
		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe((e) => events.push(e));

		try {
			await bridge.pauseNode({ paused: true });
			expect(events.some((e) => e.type === "runtime" && e.status.paused === true)).toBe(true);
			expect(events.some((e) => e.type === "config" && e.config.paused === true)).toBe(true);

			events.length = 0;
			await bridge.panicStop({ source: "panel" });
			expect(events.some((e) => e.type === "config" && e.config.panic.engaged === true)).toBe(true);
			expect(
				events.some((e) => e.type === "config" && e.config.panic.localAbort === "confirmed"),
			).toBe(true);
			expect(gw.requests.some(r => r.pathname === "/api/approvals")).toBe(false);
			await bridge.pauseNode({ paused: false });
			expect(drains).toEqual([
				{ draining: true, reason: "node_paused" },
				{ draining: true, reason: "panic_stop" },
				{ draining: false, reason: "desktop_execution_gate" },
			]);
		} finally {
			unsub();
			await gw.cleanup();
		}
	});
});

describe("GatewayHostBridge local turn abort", () => {
	it("gates dispatch before stopping active and queued actors across real Gateway pages with browser Origin + dbEpoch", async () => {
		const drains: unknown[] = [];
		const gw = await startRealGatewayHarness({
			browserOrigin: true,
			gatewayOptions: { onUpdateDrainChange: (change: unknown) => { drains.push(change); } },
		});
		const client = createKernelClient(gw.stack.socketPath);
		const prevEpoch = window.localStorage.getItem("leaf.workspace.dbEpoch");
		try {
			const boot = await (await gw.fetch("/api/bootstrap")).json() as { dbEpoch?: string };
			expect(typeof boot.dbEpoch).toBe("string");
			window.localStorage.setItem("leaf.workspace.dbEpoch", boot.dbEpoch!);
			await client.connect();
			const interrupts: string[] = [];
			client.onNotify((n: { event: string; actorId: string; reason: string }) => {
				if (n.event === "interrupt") interrupts.push(n.actorId + "/" + n.reason);
			});
			for (const kind of ["root", "worker"] as const) {
				gw.seedActor({ id: kind, kind, name: kind, status: "idle" });
				const lease = await client.request({ op: "turn.acquire", actorId: kind, turnId: "busy-" + kind });
				expect(lease.ok).toBe(true);
			}
			gw.seedActor({ id: "queued", kind: "worker", name: "Queued", status: "idle" });
			gw.db.raw.prepare(`INSERT INTO inbox(target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
				VALUES ('queued','user','user_message','{"text":"queued"}','normal',1,1)`).run();
			gw.seedActor({ id: "worker-wait", kind: "worker", name: "Waiting", status: "waiting" });
			// Waiting root coordinators fill the first activity page but must not be interrupted.
			for (const [kind, status, count] of [["root", "waiting", 100], ["worker", "exited", 210]] as const) {
				gw.db.raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
					INSERT INTO actors(id, name, kind, status, updated_at)
					SELECT ?||i, ?||i, ?, ?, ? FROM n`).run(count, status, status, kind, status, Date.now() + 1000);
			}
			const first = await (await gw.fetch("/api/agents")).json();
			expect(first.more).toBe(true);
			expect(first.agents).toHaveLength(100);
			expect(first.agents.every((a: { status: string }) => a.status === "exited")).toBe(true);
			gw.requests.length = 0;
			const fetchImpl = vi.fn(gw.fetch);
			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const cfg = await bridge.panicStop({ source: "panel" });
			expect(drains).toEqual([{ draining: true, reason: "panic_stop" }]);
			expect(cfg.panic).toMatchObject({ engaged: true, source: "panel", localAbort: "confirmed" });
			const pages = fetchImpl.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith("/api/agents?"));
			expect(pages).toHaveLength(2);
			for (const url of pages) {
				const params = new URL(url, gw.baseUrl).searchParams;
				expect(params.get("activeOnly")).toBe("1");
				expect(params.get("view")).toBe("activity");
			}
			expect(new URL(pages[1]!, gw.baseUrl).searchParams.get("cursor")).toBeTruthy();
			expect(gw.requests.filter(r => r.pathname !== "/api/nodes").slice(0, 3).map(r => r.pathname)).toEqual([
				"/api/settings", "/api/desktop/update-drain", "/api/agents",
			]);
			expect(gw.requests.filter(r => r.method === "POST").map(r => r.pathname).sort()).toEqual([
				"/api/agents/queued/interrupt", "/api/agents/root/interrupt",
				"/api/agents/worker-wait/stop", "/api/agents/worker/stop",
			]);
			expect(gw.requests.every(r => r.status === 200)).toBe(true);
			expect(interrupts).toEqual(expect.arrayContaining(["root/panic_stop:panel"]));
			expect(gw.listInbox({ targetActorId: "queued" })[0]?.drained_at).toEqual(expect.any(Number));
			expect(gw.getActor("worker")?.status).toBe("killed");
		} finally {
			if (prevEpoch === null) window.localStorage.removeItem("leaf.workspace.dbEpoch");
			else window.localStorage.setItem("leaf.workspace.dbEpoch", prevEpoch);
			await client.close();
			await gw.cleanup();
		}
	});

	it("still stops discovered workers but reports the failed dispatch gate", async () => {
		const gw = await startRealGatewayHarness({
			gatewayOptions: { onUpdateDrainChange: () => { throw new Error("runner unavailable"); } },
		});
		const bridge = createGatewayHostBridge({ fetchImpl: gw.fetch, eventSourceImpl: null });
		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe(event => events.push(event));
		try {
			gw.seedActor({ id: "worker", kind: "worker", name: "Worker", status: "waiting" });
			await expect(bridge.panicStop({ source: "panel" })).rejects.toMatchObject({ code: "unavailable" });
			expect(gw.getActor("worker")?.status).toBe("killed");
			expect(events).toContainEqual(expect.objectContaining({
				type: "config", config: expect.objectContaining({
					panic: expect.objectContaining({ engaged: true, localAbort: "unconfirmed" }),
				}),
			}));
		} finally {
			unsub();
			await gw.cleanup();
		}
	});

	it("GatewayHostBridge.pauseNode persists the execution hold and clears it on resume", async () => {
		let savedSettings: Record<string, unknown> = {};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> };
				savedSettings = { ...savedSettings, ...body.settings };
				return jsonRes({ ok: true, settings: savedSettings, models: [] });
			}
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, settings: savedSettings, models: [] });
			}
			if (url.endsWith("/api/nodes")) {
				return jsonRes({ ok: true, nodes: [] });
			}
			if (url.endsWith("/api/resources")) {
				return jsonRes({ sampledAt: Date.now(), blocks: { projects: { runningWorkers: { value: 0 } } } });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		expect((await bridge.pauseNode({ paused: true })).paused).toBe(true);
		expect(savedSettings["desktop.paused"]).toBe(true);
		expect((await bridge.pauseNode({ paused: false })).paused).toBe(false);
		expect(savedSettings).toMatchObject({ "desktop.paused": false, "desktop.panicEngaged": false });
	});

	it("accepts fenced, no_active_turn, and interruptedCount local interrupt responses and notifies auth on 401", async () => {
		const interruptPayloads: Array<Record<string, unknown>> = [
			{ ok: true, data: { interrupted: false, reason: "cancelled", cancelled: 0, fenced: 1 } },
			{ ok: true, data: { interrupted: false, reason: "no_active_turn" } },
			{ ok: true, interruptedCount: 1, data: { interrupted: false } },
		];
		for (const interruptBody of interruptPayloads) {
			const seenHeaders: Array<Record<string, string>> = [];
			window.localStorage.setItem("leaf.workspace.dbEpoch", "ep-panic-1");
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const hdrs: Record<string, string> = {};
				new Headers(init?.headers).forEach((v, k) => { hdrs[k] = v; });
				if ((init?.method ?? "GET").toUpperCase() !== "GET") seenHeaders.push(hdrs);
				if (url.endsWith("/api/settings")) {
					return jsonRes({ ok: true, settings: { "desktop.panicEngaged": true, "desktop.tier2Enabled": false }, models: [] });
				}
				if (url.endsWith("/api/desktop/update-drain")) return jsonRes({ ok: true });
				if (url.startsWith("/api/agents?")) {
					return jsonRes({ agents: [{ id: "root", kind: "root", status: "running" }], more: false });
				}
				if (url.endsWith("/api/agents/root/interrupt")) return jsonRes(interruptBody);
				if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const cfg = await bridge.panicStop({ source: "panel" });
			expect(cfg.panic.localAbort).toBe("confirmed");
			expect(seenHeaders.every((h) => h["x-leaf-db-epoch"] === "ep-panic-1")).toBe(true);
		}
		window.localStorage.removeItem("leaf.workspace.dbEpoch");

		const authReasons: Array<string | undefined> = [];
		setAuthRequiredHandler((reason) => authReasons.push(reason));
		try {
			const bridge401 = createGatewayHostBridge({
				fetchImpl: vi.fn(async () => jsonRes({ ok: false, reason: "session_expired" }, 401)) as unknown as typeof fetch,
				eventSourceImpl: null,
			});
			await expect(bridge401.getCapabilityConfig()).rejects.toMatchObject({ code: "unavailable" });
			expect(authReasons).toContain("session_expired");
		} finally {
			clearAuthRequiredHandler();
		}
	});
});
