// @vitest-environment node
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import { expect, it, onTestFinished } from "vitest";
import { apiFetch, clearAuthRequiredHandler, setAuthRequiredHandler } from "@/data/api.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { startRealGatewayHarness } from "../helpers/real-gateway.ts";

async function desktop(opts: { passphrase?: string; env?: NodeJS.ProcessEnv } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
	fs.mkdirSync(path.join(dir, "project"));
	const workspaceDir = fs.realpathSync(path.join(dir, "project"));
	const start = () => startRealGatewayHarness({
		dir: path.join(dir, "data"),
		gatewayOptions: ({ dir }) => ({
			requireAuth: !!opts.passphrase, authPassphrase: opts.passphrase ?? null,
			providerKeysPath: path.join(dir, "provider-keys.json"),
			env: opts.env,
		}),
	});
	let gw: Awaited<ReturnType<typeof start>> | undefined;
	onTestFinished(async () => {
		try {
			await gw?.cleanup();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
	async function open() {
		await gw?.cleanup();
		gw = await start();
		const { baseUrl, stack } = gw;
		const bridge = createGatewayHostBridge({ apiBase: baseUrl });
		// Settings, bootstrap and channels use the Console HTTP client directly.
		const request = <T = unknown>(route: string, init?: Parameters<typeof apiFetch>[1]) =>
			apiFetch<T>(baseUrl + route, init);
		return { bridge, request, baseUrl, stack, workspaceDir, restart: open };
	}
	return open();
}

// Only the external services are fixtures. Gateway and Kernel use their normal transports.
async function upstream(handler: http.RequestListener) {
	const server = http.createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		const closed = server[Symbol.asyncDispose]();
		server.closeAllConnections();
		await closed;
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP listener");
	return `http://127.0.0.1:${address.port}`;
}

function reply(res: http.ServerResponse, body: unknown, status = 200) {
	res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

it("probes the selected custom model, commits its key and reloads settings and autopilot after a full restart", async () => {
	const apiKey = ["fixture", crypto.randomUUID()].join("-");
	const model = "second-chat";
	const models = ["first-chat", model];
	const inferences: unknown[] = [];
	const origin = await upstream(async (req, res) => {
		if (req.headers.authorization !== "Bearer " + apiKey) return reply(res, {}, 401);
		if (req.method === "GET" && req.url === "/v1/models") return reply(res, { data: models.map(id => ({ id })) });
		if (req.method === "POST" && req.url === "/v1/chat/completions") {
			inferences.push(await json(req));
			return reply(res, { choices: [{ message: { role: "assistant", content: "ok" } }] });
		}
		reply(res, {}, 404);
	});
	const { bridge, request, workspaceDir, restart, stack } = await desktop();
	expect(await request("/api/bootstrap")).toMatchObject({ onboardingDone: false, dbEpoch: expect.any(String), uiPrefs: {} });
	expect(await bridge.getOnboardingStatus!()).toMatchObject({ configured: false, configuredModels: [], onboardingCompleted: false });
	const continuous = { method: "POST", body: { action: "continuous", allowDiscovery: false } } as const;
	await expect(request("/api/autopilot", continuous)).rejects.toMatchObject({ status: 409, code: "MODEL_NOT_CONFIGURED" });
	const baseUrl = origin + "/v1";
	const custom = { mode: "custom_api", protocol: "openai", provider: "custom", workspaceDir, baseUrl, apiKey, model } as const;
	expect(await bridge.verifyConnectivity!({ ...custom, verifyInference: true })).toMatchObject({
		ok: true, gatewayOk: true, providerOk: true, models, verifiedBaseUrl: baseUrl,
	});
	expect(inferences).toMatchObject([{ model, max_tokens: 1 }]);
	const configured = {
		configured: true, onboardingCompleted: true, workspaceDir, providerBaseUrl: baseUrl,
		rootRuntime: "api", configuredModels: expect.arrayContaining([model]),
	};
	expect(await bridge.completeOnboarding!(custom)).toMatchObject({ ok: true, status: configured });
	const limits = { maxConcurrent: 7, dailyBudgetCents: 500, monthlyBudgetCents: 5000 };
	const put = (settings: object) => request("/api/settings", { method: "PUT", body: { settings } });
	await put({ ...limits, uiPrefs: { theme: "dark" } });
	await put({ uiPrefs: { hints: false } });
	await expect(put({ maxConcurrent: 65, dailyBudgetCents: 1 })).rejects.toMatchObject({ status: 400 });
	await expect(put({ monthlyBudgetCents: -1 })).rejects.toMatchObject({ status: 400 });
	const desktopControl = { panicHotkey: "Ctrl+Shift+F9" };
	expect(await bridge.saveCapabilityConfig({ desktopControl })).toMatchObject({ desktopControl });
	const autopilot = { ok: true, mode: "continuous", allowDiscovery: false };
	expect(await request("/api/autopilot", continuous)).toMatchObject(autopilot);
	const uiPrefs = { theme: "dark", hints: false };
	const persisted = { ...limits, uiPrefs, "desktop.panicHotkey": desktopControl.panicHotkey, "model.root": model };
	const disk = fs.readFileSync(stack.settingsPath, "utf8");
	expect(JSON.parse(disk)).toMatchObject(persisted);
	expect(disk).not.toContain(apiKey);

	const reopened = await restart();
	expect(await reopened.bridge.getCapabilityConfig()).toMatchObject({ desktopControl });
	const status = await reopened.bridge.getOnboardingStatus!();
	expect(status).toMatchObject(configured);
	const settings = await reopened.request("/api/settings");
	expect(settings).toMatchObject({ settings: persisted });
	expect(await reopened.request("/api/bootstrap")).toMatchObject({ onboardingDone: true, uiPrefs });
	expect(await reopened.request("/api/autopilot")).toMatchObject(autopilot);
	await reopened.request("/api/autopilot", { method: "POST", body: { action: "stop" } });
	expect(await reopened.request("/api/autopilot")).toMatchObject({ mode: "daily", autopilotUntil: null });
	const keys = await reopened.request("/api/settings/provider-keys");
	expect(keys).toMatchObject({ providers: [{ provider: "custom", configured: true, baseUrl, keyFingerprint: "****" + apiKey.slice(-4) }] });
	expect(JSON.stringify([keys, settings, status])).not.toContain(apiKey);
	expect(await reopened.request("/api/settings/provider-models", { method: "POST", body: { refresh: true } })).toMatchObject({ models });
});

it("rechecks a keyless LM Studio catalog on save and selects a chat model", async () => {
	let catalog = ["text-embedding-3-small", "local-chat"];
	const probes: (string | undefined)[] = [];
	const origin = await upstream((req, res) => {
		if (req.url !== "/v1/models") return reply(res, {}, 404);
		probes.push(req.headers.authorization);
		reply(res, { data: catalog.map(id => ({ id })) });
	});
	const { bridge, request, workspaceDir } = await desktop();
	const local = { mode: "local_tools", workspaceDir, baseUrl: origin + "/v1" } as const;
	const imports = { codingCliIds: [], modelRuntimeIds: ["rt-lmstudio"] };
	expect(await bridge.verifyConnectivity!({ ...local, selectedModelRuntimeIds: imports.modelRuntimeIds })).toMatchObject({
		ok: true, models: ["local-chat"], verifiedModelRuntimeId: "rt-lmstudio",
	});
	catalog = ["text-embedding-3-small"];
	await expect(bridge.completeOnboarding!({ ...local, imports })).rejects.toMatchObject({ code: "fail_closed" });
	expect(await request("/api/bootstrap")).toMatchObject({ onboardingDone: false });
	catalog.push("new-chat");
	expect(await bridge.completeOnboarding!({ ...local, imports })).toMatchObject({ ok: true });
	expect(probes).toEqual([undefined, undefined, undefined]);
	expect(await bridge.getOnboardingStatus!()).toMatchObject({
		configured: true, configuredModels: expect.arrayContaining(["new-chat"]), providerBaseUrl: local.baseUrl,
	});
	expect(await request("/api/settings")).toMatchObject({ settings: { "model.root": "new-chat", "desktop.imports": imports } });
});

it("validates, mounts and unbinds a channel and completes device registration over HTTP", async () => {
	const clientId = "ding_contract_bot";
	const clientSecret = ["bot", crypto.randomUUID()].join("-");
	const deviceCode = crypto.randomUUID();
	const verificationUri = "https://example.invalid/verify?user_code=123456";
	let polls = 0;
	const origin = await upstream(async (req, res) => {
		if (req.method !== "POST") return reply(res, {}, 405);
		const body = await json(req) as Record<string, unknown>;
		switch (req.url) {
			case "/v1.0/oauth2/accessToken":
				if (body.appKey !== clientId || body.appSecret !== clientSecret) return reply(res, { code: "invalidClientSecret" }, 400);
				return reply(res, { accessToken: crypto.randomUUID(), expireIn: 7200 });
			case "/v1.0/gateway/connections/open":
				// Registration and unbinding must work even while the message stream is offline.
				return reply(res, { code: "offline" }, 503);
			case "/app/registration/init":
				return reply(res, { errcode: 0, nonce: "contract-nonce" });
			case "/app/registration/begin":
				if (body.nonce !== "contract-nonce") return reply(res, {}, 400);
				return reply(res, {
					errcode: 0, device_code: deviceCode, user_code: "123456",
					verification_uri_complete: verificationUri, interval: 2, expires_in: 300,
				});
			case "/app/registration/poll":
				if (body.device_code !== deviceCode) return reply(res, {}, 400);
				return reply(res, ++polls === 1 ? { errcode: 0, status: "WAITING" } :
					{ errcode: 0, status: "SUCCESS", client_id: clientId, client_secret: clientSecret });
			default:
				reply(res, {}, 404);
		}
	});
	const { request } = await desktop({ env: {
		LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE: "1", LEAF_DINGTALK_API_BASE: origin, LEAF_DINGTALK_REGISTRATION_BASE_URL: origin,
	} });
	const channels = "/api/settings/channels";
	const channel = channels + "/dingtalk";
	const unbound = { id: "dingtalk", configured: false, mounted: false };
	const bound = {
		id: "dingtalk", configured: true, mounted: true, enabled: true, source: "vault",
		config: { clientId, hasClientSecret: true },
	};
	const checkList = async (expected: object) => {
		const result = await request<{ ok: boolean; channels: { id: string }[] }>(channels);
		expect(result.ok).toBe(true);
		expect(result.channels.map(c => c.id)).toContain("feishu");
		expect(result.channels.find(c => c.id === "dingtalk")).toMatchObject(expected);
		expect(JSON.stringify(result)).not.toContain(clientSecret);
	};
	const put = (secret: string) => request(channel, { method: "PUT", body: { config: { clientId, clientSecret: secret } } });
	await checkList(unbound);
	await expect(put(crypto.randomUUID())).rejects.toMatchObject({ status: 400, code: "CHANNEL_CREDENTIALS_INVALID" });
	await checkList(unbound);
	const saved = await put(clientSecret);
	expect(saved).toMatchObject({ ok: true, channel: bound });
	expect(JSON.stringify(saved)).not.toContain(clientSecret);
	await checkList(bound);
	expect(await request(channel, { method: "DELETE" })).toMatchObject({ ok: true, channel: unbound });
	await checkList(unbound);

	const pairing = channel + "/pairing";
	const startPairing = () => request<{ pairing: { sessionId: string } }>(pairing, { method: "POST", body: { action: "begin" } });
	const begin = await startPairing();
	expect(begin).toMatchObject({ ok: true, pairing: {
		sessionId: expect.stringMatching(/\S/), verificationUri, userCode: "123456", intervalMs: 2000, expiresAt: expect.any(Number),
	} });
	expect(JSON.stringify(begin)).not.toContain(deviceCode);
	const { sessionId } = begin.pairing;
	const poll = () => request(pairing, { method: "POST", body: { action: "poll", sessionId } });
	expect(await poll()).toMatchObject({ pairing: { status: "pending" } });
	await checkList(unbound);
	const authorized = await poll();
	expect(authorized).toMatchObject({ ok: true, pairing: {
		status: "authorized", channel: { ...bound, pairing: { command: expect.stringMatching(/^\/pair \S+$/) } },
	} });
	expect(JSON.stringify(authorized)).not.toContain(clientSecret);
	await expect(request(pairing, { method: "POST", body: { action: "commit", sessionId } }))
		.rejects.toMatchObject({ status: 410, code: "PAIRING_SESSION_EXPIRED" });
	await checkList(bound);
	await request(channel, { method: "DELETE" });
	await checkList(unbound);

	const manual = await startPairing();
	const committed = await request(pairing, {
		method: "POST", body: { action: "commit", sessionId: manual.pairing.sessionId, config: { clientId, clientSecret } },
	});
	expect(committed).toMatchObject({ ok: true, channel: bound });
	expect(JSON.stringify(committed)).not.toContain(clientSecret);
	await request(channel, { method: "DELETE" });
	await checkList(unbound);
});

it("persists local LAN settings without changing the live loopback binding", async () => {
	const { bridge, stack } = await desktop();
	await expect(bridge.updateNodeLanConfig!({ enabled: true })).rejects.toMatchObject({ code: "unavailable" });
	expect((await bridge.listPairedNodes!()).network).toMatchObject({ persistedLanEnabled: false, hasPersistedPassphrase: false });
	const passphrase = crypto.randomUUID();
	expect(await bridge.updateNodeLanConfig!({ enabled: true, passphrase })).toMatchObject({
		enabled: true, hasPassphrase: true, restartRequired: true, effectiveIsLoopback: true,
	});
	expect((await bridge.listPairedNodes!()).network).toMatchObject({
		bindHost: "127.0.0.1", port: stack.port, requireAuth: false, persistedLanEnabled: true, hasPersistedPassphrase: true,
	});
	expect(await bridge.updateNodeLanConfig!({ enabled: false })).toMatchObject({ enabled: false, restartRequired: false });
	expect((await bridge.listPairedNodes!()).network).toMatchObject({ persistedLanEnabled: false, restartRequired: false });
});

it("pairs two desktops through their bridges, revokes the credential and clears both identities", async () => {
	const host = await desktop();
	const child = await desktop();
	expect(await host.request("/api/session")).toMatchObject({ signedIn: true, role: "local" });
	expect(await host.bridge.listPairedNodes!()).toMatchObject({
		nodes: [], network: { requireAuth: false, isLoopback: true, port: host.stack.port },
	});
	await expect(host.request("/api/nodes/pair/start", {
		method: "POST", headers: { Origin: child.baseUrl }, body: {},
	})).rejects.toMatchObject({ status: 403, code: "CSRF_ORIGIN_DENIED" });
	const deviceLabel = "studio";
	const pair = await host.bridge.createNodePairCode!({ deviceLabel, ttlMs: 60_000 });
	expect(pair).toMatchObject({ pairId: expect.stringMatching(/\S/), deviceLabel });
	expect(pair.expiresAt - pair.createdAt).toBe(60_000);
	const joined = await child.bridge.joinHostAsNode!({ url: host.baseUrl, code: pair.code, deviceLabel });
	expect(joined).toMatchObject({ ok: true, identitySaved: true, credentialId: expect.stringMatching(/\S/), baseUrl: host.baseUrl });
	const { nodeId, pairedAt } = joined;
	expect(await child.bridge.listPairedNodes!()).toMatchObject({ remoteNode: { nodeId, pairedAt, baseUrl: host.baseUrl } });
	expect((await host.bridge.listPairedNodes!()).nodes).toMatchObject([{ nodeId, deviceLabel, connected: false, credentialStatus: "active" }]);
	await expect(host.bridge.removePairedNode!(nodeId)).rejects.toMatchObject({ code: "unavailable" });
	expect(await host.bridge.revokePairedNode!(nodeId)).toEqual({ ok: true, nodeId, revoked: true });
	expect((await host.bridge.listPairedNodes!()).nodes).toMatchObject([{ nodeId, credentialStatus: "revoked" }]);
	expect(await host.bridge.removePairedNode!(nodeId)).toMatchObject({ ok: true, nodeId, deletedCredential: true });
	expect((await host.bridge.listPairedNodes!()).nodes).toEqual([]);
	await child.bridge.leaveHostAsNode!({ nodeId, pairedAt });
	expect((await child.bridge.listPairedNodes!()).remoteNode).toBeNull();
});

it("requires an owner session, enforces Origin and refreshes the cookie on LAN passphrase rotation", async () => {
	const passphrase = crypto.randomUUID();
	const { bridge, baseUrl, request, stack } = await desktop({ passphrase });
	let prompts = 0;
	setAuthRequiredHandler(() => { prompts++; });
	onTestFinished(() => clearAuthRequiredHandler());
	expect(await request("/api/session")).toMatchObject({ signedIn: false, needSignIn: true });
	await expect(bridge.listPairedNodes!()).rejects.toMatchObject({ name: "HostBridgeError", code: "unavailable" });
	expect(prompts).toBe(1);

	// Node fetch has no cookie jar. Attach only the Gateway's own cookie on credentialed requests.
	let cookie = "";
	const sessionFetch: typeof fetch = async (input, init) => {
		const req = new Request(input, init);
		if (new URL(req.url).origin !== baseUrl || req.credentials !== "include") throw new Error("Expected credentialed Gateway request");
		req.headers.set("origin", baseUrl);
		if (cookie) req.headers.set("cookie", cookie);
		const response = await fetch(req);
		const next = response.headers.get("set-cookie");
		if (next) cookie = next.split(";")[0]!;
		return response;
	};
	const login = await request<{ token: string }>("/api/session", { method: "POST", body: { passphrase }, fetchImpl: sessionFetch });
	expect(login).toMatchObject({ ok: true, session: { role: "owner" }, token: expect.stringMatching(/\S/) });
	expect(cookie).toBeTruthy();
	const bearer = () => request("/api/nodes", { headers: { authorization: "Bearer " + login.token }, reauth: false });
	expect(await bearer()).toMatchObject({ network: { requireAuth: true } });
	const owner = createGatewayHostBridge({ apiBase: baseUrl, fetchImpl: sessionFetch });
	const oldCookie = cookie;
	expect(await owner.createNodePairCode!({ deviceLabel: "laptop" })).toMatchObject({ deviceLabel: "laptop", code: expect.stringMatching(/\S/) });
	await expect(request("/api/nodes/lan-config", {
		method: "POST", headers: { cookie, origin: "https://example.invalid" }, body: { enabled: true, passphrase },
	})).rejects.toMatchObject({ status: 403, code: "CSRF_ORIGIN_DENIED" });
	expect((await owner.listPairedNodes!()).network).toMatchObject({ requireAuth: true, persistedLanEnabled: false, isLoopback: true });
	const nextPass = crypto.randomUUID();
	expect(await owner.updateNodeLanConfig!({ enabled: true, passphrase: nextPass })).toMatchObject({
		ok: true, enabled: true, hasPassphrase: true, restartRequired: true, effectiveIsLoopback: true, port: stack.port,
	});
	expect(cookie).not.toBe(oldCookie);
	await expect(bearer()).rejects.toMatchObject({ status: 401 });
	const updated = await owner.listPairedNodes!();
	expect(updated.network).toMatchObject({ persistedLanEnabled: true, hasPersistedPassphrase: true, restartRequired: true });
	expect(JSON.stringify(updated)).not.toContain(nextPass);
	expect(await owner.updateNodeLanConfig!({ enabled: false })).toMatchObject({ enabled: false, restartRequired: false });
	expect(prompts).toBe(1);
	await request("/api/session", { method: "DELETE", fetchImpl: sessionFetch });
	await expect(owner.listPairedNodes!()).rejects.toMatchObject({ code: "unavailable" });
	expect(prompts).toBe(2);
});
