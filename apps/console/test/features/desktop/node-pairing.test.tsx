// @vitest-environment jsdom
import "./setup.ts";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Badge } from "@/ui/desktop/primitives.tsx";
import { NodePairingSection } from "@/features/settings/onboarding/NodePairingSection.tsx";
import { createAutoDesktopHostBridge, createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";
import { jsonRes as jsonResponse } from "./helpers/http.ts";

afterEach(() => { vi.restoreAllMocks(); });

describe("multi-machine node pairing UI & GatewayHostBridge", () => {
	it.each(["Win32", "Linux x86_64"])("shows pairing help and copies a guarded PowerShell command on %s", async platform => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
		vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
		const user = userEvent.setup();
		const bridge = createGatewayHostBridge({
			eventSourceImpl: null,
			fetchImpl: async input => String(input).endsWith("/pair/start")
				? jsonResponse({ ok: true, pairId: "pair", code: "lp_SAMPLE", expiresAt: Date.now() + 60_000, createdAt: Date.now() })
				: jsonResponse({ ok: true, nodes: [], network: {
					bindHost: "0.0.0.0", isLoopback: false, port: 17820, lanAddresses: ["192.168.1.88"],
				} }),
		});
		render(<NodePairingSection bridge={bridge} />);
		await screen.findByText("已开启局域网接入");
		await user.click(screen.getByText("如何在另一台电脑上通过命令行接入？"));
		expect(screen.getByText("在待接入的电脑上运行以下命令完成配对：")).toBeVisible();
		expect(screen.queryByText(/zsh/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "复制连接命令" }));
		expect(await navigator.clipboard.readText()).toBe("leaf node connect");
		await user.click(screen.getByRole("button", { name: /配对新设备/ }));
		const select = await screen.findByRole("combobox", { name: /目标机器系统/ });
		expect(select).toHaveValue(platform === "Win32" ? "windows" : "unix");
		if (platform !== "Win32") await user.selectOptions(select, "windows");
		await user.click(screen.getByRole("button", { name: "复制连接命令" }));
		expect(await navigator.clipboard.readText()).toBe("leaf node pair --url http://192.168.1.88:17820 --code lp_SAMPLE; if ($?) { leaf node connect }");
		await user.selectOptions(select, "unix");
		expect(screen.getByRole("button", { name: "复制连接命令" })).toBeEnabled();
	});

	it("only reports an empty device list after a successful read, including on retry", async () => {
		const fetchImpl = vi.fn()
			.mockResolvedValueOnce(new Response("<html></html>"))
			.mockResolvedValueOnce(jsonResponse({ ok: true, nodes: [], network: null }));
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();
		render(<NodePairingSection bridge={bridge} />);

		expect(screen.getByText("正在读取设备列表…")).toBeInTheDocument();
		expect(await screen.findByText("无法读取设备列表")).toBeInTheDocument();
		expect(screen.queryByText(/还没有配对|\/api\/nodes/)).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "刷新已配对设备列表" }));
		expect(await screen.findByText("还没有配对其他设备。")).toBeInTheDocument();
		expect(screen.queryByText("无法读取设备列表")).not.toBeInTheDocument();
	});

	it("refreshes connection and heartbeat state while open and stops after unmount", async () => {
		vi.useFakeTimers();
		try {
			let connected = true, status = "online";
			const fetchImpl = vi.fn(async () => jsonResponse({
				ok: true, nodes: [{ nodeId: "test", connected, status, capabilities: [], runtimes: [] }],
			}));
			const bridge = createGatewayHostBridge({ apiBase: "http://127.0.0.1:17820", fetchImpl, eventSourceImpl: null });
			const view = render(<NodePairingSection bridge={bridge} />);
			const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
			await advance(0);
			const row = view.container.querySelector("[data-paired-node]");
			expect(row).toHaveAttribute("data-status", "在线");
			connected = false;
			await advance(5000);
			expect(row).toHaveAttribute("data-status", "离线");
			connected = true;
			status = "offline";
			await advance(5000);
			expect(row).toHaveAttribute("data-status", "离线");
			status = "online";
			await advance(5000);
			expect(row).toHaveAttribute("data-status", "在线");
			view.unmount();
			await advance(5000);
			expect(fetchImpl).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows loopback guidance + LAN toggle when Gateway is bound to 127.0.0.1, blocks 127.0.0.1 pair minting, and revokes a paired node", async () => {
		let revoked = false;
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [
						{
							nodeId: "node-win-01",
							deviceLabel: "家中 Windows 台式机",
							os: "win32",
							arch: "x64",
							status: revoked ? "offline" : "online",
							connected: !revoked,
							credentialStatus: revoked ? "revoked" : "active",
							capabilities: ["shell", "browser", "coding_cli", "fs"],
							runtimes: ["node24"],
							lastHeartbeatAt: "2026-12-19T12:00:00.000Z",
							revokedAt: revoked ? "2026-12-19T12:05:00.000Z" : null,
						},
					],
					network: {
						bindHost: "127.0.0.1",
						port: 17820,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.88"],
						persistedLanEnabled: false,
						hasPersistedPassphrase: false,
						restartRequired: false,
					},
					remoteNode: null,
				});
			}

			if (url.endsWith("/api/nodes/node-win-01/revoke") && method === "POST") {
				revoked = true;
				return jsonResponse({
					ok: true,
					nodeId: "node-win-01",
					revoked: true,
				});
			}

			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});

		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" now={() => 1_700_000_000_000} />);

		// 1. Loopback guidance, in-app LAN toggle & paired node rendered
		expect(await screen.findByText("当前仅允许本机访问（127.0.0.1）")).toBeInTheDocument();
		expect(container.querySelector('[data-node-network-mode="loopback"]')).toBeInTheDocument();
		expect(container.querySelector("[data-lan-config-section]")).toBeInTheDocument();
		const nodeRow = await screen.findByText("家中 Windows 台式机");
		expect(nodeRow).toBeInTheDocument();
		expect(screen.getByText(/Windows \/ x64/)).toBeInTheDocument();
		expect(screen.getByText("编程工具")).toBeVisible();
		expect(screen.getByText("文件同步")).toBeVisible();
		expect(nodeRow.closest("li")?.textContent).not.toMatch(/win32|coding_cli|\bfs\b/);
		expect(screen.getByText("shell")).toBeInTheDocument();

		// 2. Loopback mode blocks minting misleading 127.0.0.1 pairing commands
		const mintBtn = screen.getByRole("button", { name: /配对新设备（生成配对码）/ });
		expect(mintBtn).toBeDisabled();
		expect(container.querySelector("[data-loopback-pair-blocked]")).toBeInTheDocument();
		expect(calls.some((c) => c.url.endsWith("/api/nodes/pair/start"))).toBe(false);

		// 3. Revoke the paired node
		await user.click(screen.getByRole("button", { name: "吊销设备 家中 Windows 台式机" }));
		expect(calls.some((c) => c.url.endsWith("/revoke"))).toBe(false);
		await user.click(screen.getByRole("button", { name: "取消" }));
		expect(calls.some((c) => c.url.endsWith("/revoke"))).toBe(false);
		await user.click(screen.getByRole("button", { name: "吊销设备 家中 Windows 台式机" }));
		await user.click(screen.getByRole("button", { name: "确认吊销" }));
		const list = screen.getByRole("list", { name: "已配对设备" });
		expect(await within(list).findByText("已吊销")).toBeInTheDocument();
		expect(calls.some((c) => c.url.endsWith("/api/nodes/node-win-01/revoke") && c.method === "POST")).toBe(true);
	});

		it("Badge primitive forwards data-* and common HTML attributes without clobbering ldk-badge or data-tone", () => {
		const { container } = render(
			<Badge
				tone="ok"
				id="badge-lan"
				title="局域网状态"
				aria-label="局域网接入已开启"
				className="custom-badge"
				data-node-network-mode="lan"
				data-testid="lan-badge"
			>
				局域网接入已开启
			</Badge>,
		);
		const el = container.querySelector("#badge-lan");
		expect(el).toBeInTheDocument();
		expect(el).toHaveClass("ldk-badge", "custom-badge");
		expect(el).toHaveAttribute("data-tone", "ok");
		expect(el).toHaveAttribute("data-node-network-mode", "lan");
		expect(el).toHaveAttribute("data-testid", "lan-badge");
		expect(el).toHaveAttribute("title", "局域网状态");
		expect(el).toHaveAttribute("aria-label", "局域网接入已开启");
	});

	it("hides Revoke for credential-less nodes (preventing 404) and allows removing revoked and offline credential-less nodes", async () => {
		let nodesState = [
			{
				nodeId: "node-revoked-01",
				deviceLabel: "已吊销旧 Mac",
				os: "darwin",
				arch: "arm64",
				status: "offline",
				connected: false,
				credentialStatus: "revoked",
				capabilities: [],
				runtimes: [],
				lastHeartbeatAt: "2026-12-19T10:00:00.000Z",
				revokedAt: "2026-12-19T11:00:00.000Z",
			},
			{
				nodeId: "node-nocred-offline",
				deviceLabel: "无凭据离线节点",
				os: "linux",
				arch: "x64",
				status: "offline",
				connected: false,
				credentialStatus: null,
				capabilities: [],
				runtimes: [],
				lastHeartbeatAt: "2026-12-19T09:00:00.000Z",
				revokedAt: null,
			},
			{
				nodeId: "node-nocred-online",
				deviceLabel: "无凭据在线节点",
				os: "linux",
				arch: "x64",
				status: "online",
				connected: true,
				credentialStatus: null,
				capabilities: [],
				runtimes: [],
				lastHeartbeatAt: "2026-12-19T12:00:00.000Z",
				revokedAt: null,
			},
		];
		const calls: Array<{ url: string; method: string }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({ ok: true, nodes: nodesState, network: null });
			}
			const delMatch = url.match(/\/api\/nodes\/([^/]+)$/);
			if (delMatch && method === "DELETE") {
				const id = decodeURIComponent(delMatch[1]!);
				nodesState = nodesState.filter((n) => n.nodeId !== id);
				return jsonResponse({ ok: true, nodeId: id, deletedNode: true, deletedCredential: id === "node-revoked-01" });
			}
			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});
		const user = userEvent.setup();
		render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		expect(await screen.findByText("已吊销旧 Mac")).toBeInTheDocument();
		expect(screen.getByText("无凭据离线节点")).toBeInTheDocument();
		expect(screen.getByText("无凭据在线节点")).toBeInTheDocument();

		// None of these 3 nodes should show a Revoke button (avoids guaranteed 404 on credentialStatus === null)
		expect(screen.queryByRole("button", { name: /^吊销设备/ })).not.toBeInTheDocument();
		// Online credential-less node cannot be removed while online
		expect(screen.queryByRole("button", { name: "移除设备 无凭据在线节点" })).not.toBeInTheDocument();

		// Remove revoked node
		await user.click(screen.getByRole("button", { name: "移除设备 已吊销旧 Mac" }));
		expect(calls.some((c) => c.method === "DELETE")).toBe(false);
		await user.click(screen.getByRole("button", { name: "确认移除" }));
		expect(await screen.findByText("无凭据离线节点")).toBeInTheDocument();
		expect(screen.queryByText("已吊销旧 Mac")).not.toBeInTheDocument();
		expect(calls.some((c) => c.url.endsWith("/api/nodes/node-revoked-01") && c.method === "DELETE")).toBe(true);

		// Remove offline credential-less node
		await user.click(screen.getByRole("button", { name: "移除设备 无凭据离线节点" }));
		await user.click(screen.getByRole("button", { name: "确认移除" }));
		expect(screen.queryByText("无凭据离线节点")).not.toBeInTheDocument();
		expect(calls.some((c) => c.url.endsWith("/api/nodes/node-nocred-offline") && c.method === "DELETE")).toBe(true);
	});
});

describe("pure-desktop multi-machine node pairing closure", () => {
	it("uses the HTTPS Console origin for pairing over a loopback-bound proxy", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Linux");
		const publicOrigin = "https://console.leafagent.app";
		const bridge = createGatewayHostBridge({
			apiBase: publicOrigin,
			eventSourceImpl: null,
			fetchImpl: async (input, init) => {
				if (String(input).endsWith("/api/nodes/pair/start") && init?.method === "POST") {
					return jsonResponse({ ok: true, code: "lp_TEST1234" });
				}
				return jsonResponse({
					ok: true,
					nodes: [{ nodeId: "mac", os: "darwin", arch: "arm64", connected: true, desktopBuildStatus: "desktop.build 未就绪，请升级子节点 CLI" }],
					network: {
						bindHost: "127.0.0.1", port: 8790, isLoopback: true, publicOrigin,
						requireAuth: true, lanAddresses: ["85.155.178.170"], persistedLanEnabled: false,
					},
				});
			},
		});
		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);
		expect(await screen.findByText("公网接入已就绪")).toBeInTheDocument();
		expect(screen.getByText(/desktop.build 未就绪，请升级子节点 CLI/)).toBeVisible();
		expect(container.querySelector("[data-lan-config-section], [data-loopback-pair-blocked], [data-node-join-section]")).toBeNull();
		const mint = screen.getByRole("button", { name: /配对新设备（生成配对码）/ });
		expect(mint).toBeEnabled();
		await user.click(mint);
		const expectedCommand = `if leaf node pair --url ${publicOrigin} --code lp_TEST1234; then leaf node connect; fi`;
		expect(await screen.findByText(expectedCommand)).toBeInTheDocument();
		expect(container.querySelector("[data-node-pair-url]")).toHaveTextContent(publicOrigin);
		expect(screen.getByText(/Linux 电脑.*设置 → 节点与工具 → 多机节点 → 管理 → 作为子节点加入另一台电脑/)).toBeVisible();
		await user.click(screen.getByRole("button", { name: "仅复制配对码" }));
		expect(await navigator.clipboard.readText()).toBe("lp_TEST1234");
		const command = screen.getByText(expectedCommand);
		expect(command).not.toBeVisible();
		await user.click(screen.getByText("如何在另一台电脑上通过命令行接入？"));
		expect(command).toBeVisible();
		await user.click(screen.getByRole("button", { name: "复制连接命令" }));
		expect(await navigator.clipboard.readText()).toBe(command.textContent);
		expect(container.textContent).not.toMatch(/127\.0\.0\.1|85\.155\.178\.170|局域网配对/);
	});

	it("Host side: validates >=16-char passphrase, enables LAN pairing in-app, prompts restart, and blocks 127.0.0.1 pairing commands", async () => {
		let persistedLanEnabled = false;
		let hasPersistedPassphrase = false;
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "127.0.0.1",
						port: 17820,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.88"],
						persistedLanEnabled,
						hasPersistedPassphrase,
						restartRequired: persistedLanEnabled,
					},
					remoteNode: null,
				});
			}

			if (url.endsWith("/api/nodes/lan-config") && method === "POST") {
				persistedLanEnabled = Boolean(body?.enabled);
				if (typeof body?.passphrase === "string" && body.passphrase.length >= 16) {
					hasPersistedPassphrase = true;
				}
				return jsonResponse({
					ok: true,
					enabled: persistedLanEnabled,
					hasPassphrase: hasPersistedPassphrase,
					restartRequired: persistedLanEnabled,
					effectiveIsLoopback: true,
					port: 17820,
					lanAddresses: ["192.168.1.88"],
				});
			}

			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});

		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		// 1. Loopback mode disables pair-code button so no 127.0.0.1 command can be generated
		expect(await screen.findByText("当前仅允许本机访问（127.0.0.1）")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /配对新设备（生成配对码）/ })).toBeDisabled();
		expect(screen.queryByText(/leaf node pair --url http:\/\/127\.0\.0\.1/)).not.toBeInTheDocument();

		// 2. Short passphrase (<16 chars) is rejected client-side without calling backend
		const passInput = container.querySelector("[data-lan-passphrase-input]") as HTMLInputElement;
		expect(passInput).toBeInTheDocument();
		await user.type(passInput, "short-pass");
		await user.click(screen.getByRole("button", { name: "开启局域网配对" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/至少需要 16 位/);
		expect(calls.some((c) => c.url.endsWith("/api/nodes/lan-config"))).toBe(false);

		// 3. Valid >=16-char passphrase persists LAN config and shows restart-required prompt
		await user.clear(passInput);
		await user.type(passInput, "my-strong-lan-passphrase-2026");
		await user.click(screen.getByRole("button", { name: "开启局域网配对" }));

		expect(await screen.findByText("已保存，重启应用后生效")).toBeVisible();
		expect(screen.queryByText(/已开启局域网/)).toBeNull();
		expect(screen.getByRole("button", { name: /配对新设备/ })).toBeDisabled();
		const lanCall = calls.find((c) => c.url.endsWith("/api/nodes/lan-config") && c.method === "POST");
		expect(lanCall?.body).toEqual({
			enabled: true,
			passphrase: "my-strong-lan-passphrase-2026",
		});

		// 4. Disabling LAN config writes enabled: false
		await user.click(screen.getByRole("button", { name: "取消并关闭局域网配对" }));
		const disableCalls = calls.filter((c) => c.url.endsWith("/api/nodes/lan-config") && c.method === "POST");
		expect(disableCalls[disableCalls.length - 1]?.body).toEqual({ enabled: false });
	});

	it("drops the earlier restart notice when the refreshed listener is already active", async () => {
		let enabled = false;
		const bridge = createGatewayHostBridge({
			eventSourceImpl: null,
			fetchImpl: async input => {
				if (String(input).endsWith("/lan-config")) {
					enabled = true;
					return jsonResponse({ ok: true, enabled, hasPassphrase: true, effectiveIsLoopback: true, restartRequired: true });
				}
				return jsonResponse({ ok: true, nodes: [], network: {
					bindHost: enabled ? "0.0.0.0" : "127.0.0.1", port: 17820, lanAddresses: ["192.168.1.88"],
					isLoopback: !enabled, persistedLanEnabled: enabled, hasPersistedPassphrase: true, restartRequired: false,
				} });
			},
		});
		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} />);
		await user.click(await screen.findByRole("button", { name: "开启局域网配对" }));
		expect(await screen.findByText("已开启局域网接入")).toBeVisible();
		expect(container.textContent).not.toContain("重启");
		expect(screen.getByRole("button", { name: /配对新设备/ })).toBeEnabled();
	});

	it("Child side (Computer B): joins a host in-app via POST /api/nodes/pair/join without requiring global leaf CLI", async () => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		let savedRemote: {
			nodeId: string;
			baseUrl: string;
			wsUrl: string;
			deviceLabel: string | null;
			pairedAt: number;
		} | null = null;
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "127.0.0.1",
						port: 17820,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.99"],
						persistedLanEnabled: false,
						hasPersistedPassphrase: false,
						restartRequired: false,
					},
					remoteNode: savedRemote,
				});
			}

			if (url.endsWith("/api/nodes/pair/leave") && method === "POST") {
				savedRemote = null;
				return jsonResponse({ ok: true });
			}

			if (url.endsWith("/api/nodes/pair/join") && method === "POST") {
				savedRemote = {
					nodeId: "macbook-child-01",
					baseUrl: String(body?.url ?? ""),
					wsUrl: "ws://192.168.1.88:17820/ws/node",
					deviceLabel: typeof body?.deviceLabel === "string" ? body.deviceLabel : null,
					pairedAt: 1_700_000_000_000,
				};
				return jsonResponse({
					ok: true,
					nodeId: savedRemote.nodeId,
					credentialId: "cred-join-1",
					baseUrl: savedRemote.baseUrl,
					wsUrl: savedRemote.wsUrl,
					deviceLabel: savedRemote.deviceLabel,
					pairedAt: savedRemote.pairedAt,
					identitySaved: true,
				});
			}

			return jsonResponse({ ok: true });
		});

		vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
		const bridge = createAutoDesktopHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});

		vi.unstubAllGlobals();
		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		expect(await screen.findByText("作为子节点加入另一台电脑")).toBeInTheDocument();

		const urlInput = container.querySelector("[data-join-url-input]") as HTMLInputElement;
		const codeInput = container.querySelector("[data-join-code-input]") as HTMLInputElement;
		const labelInput = container.querySelector("[data-join-label-input]") as HTMLInputElement;

		await user.click(urlInput);
		await user.paste("  http://192.168.1.88:17820\n");
		await user.tab();
		expect(urlInput.value).toBe("http://192.168.1.88:17820");
		await user.type(codeInput, "leaf node pair --code lp_TEST1234");
		await user.click(screen.getByRole("button", { name: /配对并保存节点配置/ }));
		expect(screen.getByText(/配对码中间不能有空白/)).toBeVisible();
		expect(calls.some((c) => c.url.endsWith("/api/nodes/pair/join"))).toBe(false);
		await user.clear(codeInput);
		await user.type(codeInput, "  LEAF-PAIR-7788  ");
		await user.tab();
		expect(codeInput.value).toBe("LEAF-PAIR-7788");
		await user.click(screen.getByText("如何在另一台电脑上通过命令行接入？"));
		await user.click(screen.getByRole("button", { name: "复制" }));
		const command = await navigator.clipboard.readText();
		expect(command).toContain('rt="/Applications/Leaf Agent.app/Contents/Resources/resources/runtime"');
		expect(command).toContain('bin="$rt/node/bin/node"; [[ -x "$bin" ]] || bin=node');
		expect(command).toContain('"$bin" "$rt/bin/leaf.mjs" "$@"');
		await user.type(labelInput, "客厅 MacBook");
		await user.click(screen.getByRole("button", { name: /配对并保存节点配置/ }));

		expect(await screen.findByText("正在连接主机…")).toBeVisible();
		expect(container.textContent).not.toMatch(/是否在线或已被吊销/);
		expect((await screen.findByText("正在连接主机…")).closest('[role="status"]')).toHaveAttribute("data-tone", "neutral");
		expect(container.querySelectorAll("[data-node-join-section] .ldk-notice")).toHaveLength(1);
		expect(container.textContent).not.toMatch(/配对成功，已保存子节点配置|本机已保存子节点配置/);
		expect(screen.getAllByText("macbook-child-01").length).toBeGreaterThanOrEqual(1);
		expect(container.querySelector("[data-join-url-input]")).toBeNull();
		expect(container.querySelector("[data-join-code-input]")).toBeNull();

		const joinCall = calls.find((c) => c.url.endsWith("/api/nodes/pair/join") && c.method === "POST");
		expect(joinCall?.body).toEqual({
			url: "http://192.168.1.88:17820",
			code: "LEAF-PAIR-7788",
			deviceLabel: "客厅 MacBook",
		});

		expect(container.textContent).not.toMatch(/将自动连接主机|会自动接入该主机/);
		await user.click(screen.getByRole("button", { name: "退出主机" }));
		await user.click(screen.getByRole("button", { name: "取消" }));
		expect(calls.some((c) => c.url.endsWith("/pair/leave"))).toBe(false);
		await user.click(screen.getByRole("button", { name: "退出主机" }));
		await user.click(screen.getByRole("button", { name: "确认退出主机" }));
		expect(calls.find((c) => c.url.endsWith("/pair/leave"))?.body).toEqual({
			nodeId: "macbook-child-01",
			pairedAt: 1_700_000_000_000,
		});
		expect(screen.queryByText("本机已保存主机配置")).toBeNull();
		expect(screen.queryByText("macbook-child-01")).toBeNull();
		expect((container.querySelector("[data-join-code-input]") as HTMLInputElement).value).toBe("");
	});

	it("shows '作为子节点加入另一台电脑' in local loopback browser mode (bridge.kind === 'gateway', network.isLoopback === true)", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "127.0.0.1",
						port: 13425,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.50"],
						persistedLanEnabled: false,
						hasPersistedPassphrase: false,
						restartRequired: false,
					},
					remoteNode: null,
				});
			}
			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:13425",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});
		expect(bridge.kind).toBe("gateway");

		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);
		expect(await screen.findByText("当前仅允许本机访问（127.0.0.1）")).toBeInTheDocument();
		const joinSection = container.querySelector("[data-node-join-section]");
		expect(joinSection).toBeInTheDocument();
		expect(joinSection).toHaveAttribute("data-node-join-mode", "browser");
		expect(screen.getByText("作为子节点加入另一台电脑")).toBeVisible();
	});

	it("browser / leaf up mode avoids claiming no-CLI auto-online and provides copyable leaf node connect & leave guidance", async () => {
		let savedRemote: {
			nodeId: string;
			baseUrl: string;
			wsUrl: string;
			deviceLabel: string | null;
			pairedAt: number;
		} | null = null;
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "127.0.0.1",
						port: 13910,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.50"],
						persistedLanEnabled: false,
						hasPersistedPassphrase: false,
						restartRequired: false,
					},
					remoteNode: savedRemote,
				});
			}

			if (url.endsWith("/api/nodes/pair/join") && method === "POST") {
				savedRemote = {
					nodeId: "browser-child-01",
					baseUrl: String(body?.url ?? ""),
					wsUrl: "ws://192.168.1.88:17820/ws/node",
					deviceLabel: typeof body?.deviceLabel === "string" ? body.deviceLabel : null,
					pairedAt: 1_700_000_000_000,
				};
				return jsonResponse({
					ok: true,
					nodeId: savedRemote.nodeId,
					credentialId: "cred-browser-1",
					baseUrl: savedRemote.baseUrl,
					wsUrl: savedRemote.wsUrl,
					deviceLabel: savedRemote.deviceLabel,
					pairedAt: savedRemote.pairedAt,
					identitySaved: true,
				});
			}

			if (url.endsWith("/api/nodes/pair/leave") && method === "POST") {
				savedRemote = null;
				return jsonResponse({ ok: true });
			}

			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:13910",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});
		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		const joinSection = await screen.findByText("作为子节点加入另一台电脑");
		expect(joinSection).toBeVisible();
		const hint = container.querySelector("[data-node-join-hint]");
		expect(hint).toHaveTextContent(/浏览器 \/ leaf up 模式/);
		expect(hint).toHaveTextContent(/leaf node connect/);
		expect(hint?.textContent ?? "").not.toMatch(/无需安装全局/);

		const urlInput = container.querySelector("[data-join-url-input]") as HTMLInputElement;
		const codeInput = container.querySelector("[data-join-code-input]") as HTMLInputElement;
		await user.type(urlInput, "http://192.168.1.88:17820");
		await user.type(codeInput, "lp_BROWSER_91");
		await user.click(screen.getByRole("button", { name: /配对并保存节点配置/ }));

		const statusTitle = await screen.findByText(/本机已保存主机配置（需在终端运行 leaf node connect 上线）/);
		expect(statusTitle.closest('[role="status"]')).toHaveAttribute("data-tone", "warn");
		const connectCmd = container.querySelector("[data-node-connect-command]");
		expect(connectCmd).toHaveTextContent("leaf node connect");
		await user.click(within(statusTitle.closest<HTMLElement>('[role="status"]')!).getByRole("button", { name: "复制连接命令" }));
		expect(await navigator.clipboard.readText()).toBe("leaf node connect");

		await user.click(screen.getByRole("button", { name: "退出主机" }));
		expect(screen.getByText(/如果终端中仍在运行 leaf node connect，请同时手动停止该进程/)).toBeVisible();
		await user.click(screen.getByRole("button", { name: "确认退出主机" }));
		expect(calls.find((c) => c.url.endsWith("/api/nodes/pair/leave"))?.body).toEqual({
			nodeId: "browser-child-01",
			pairedAt: 1_700_000_000_000,
		});
		expect(screen.queryByText(/本机已保存主机配置/)).toBeNull();
	});

	it("preserves appVersion and nodeSha through listPairedNodes, displays node version/SHA, and highlights lagging or legacy nodes against host version", async () => {
		let macVersion: string | null = "0.1.1";
		let macSha: string | null = "20261220sha";
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					appVersion: "0.1.2",
					buildCommit: "9796b76d",
					nodes: [
						{
							nodeId: "mac-mini-lagging",
							deviceLabel: "书房 Mac mini",
							os: "darwin",
							arch: "arm64",
							appVersion: macVersion,
							nodeSha: macSha,
							status: "online",
							connected: true,
							credentialStatus: "active",
							capabilities: ["macos"],
							runtimes: ["codex"],
							lastHeartbeatAt: "2026-12-21T12:00:00.000Z",
						},
						{
							nodeId: "win-legacy",
							deviceLabel: "旧版 Windows 节点",
							os: "win32",
							arch: "x64",
							appVersion: null,
							nodeSha: null,
							status: "online",
							connected: true,
							credentialStatus: "active",
							capabilities: [],
							runtimes: ["codex"],
							lastHeartbeatAt: "2026-12-21T12:00:00.000Z",
						},
					],
					network: {
						bindHost: "0.0.0.0",
						port: 17820,
						isLoopback: false,
						requireAuth: true,
						lanAddresses: ["192.168.1.88"],
					},
					remoteNode: null,
				});
			}
			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});

		const snap = await bridge.listPairedNodes!();
		expect(snap).toMatchObject({
			appVersion: "0.1.2",
			buildCommit: "9796b76d",
		});
		expect(snap.nodes[0]).toMatchObject({
			nodeId: "mac-mini-lagging",
			appVersion: "0.1.1",
			nodeSha: "20261220sha",
		});

		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);
		await screen.findByText("书房 Mac mini");

		const macRow = container.querySelector('[data-paired-node="mac-mini-lagging"]') as HTMLElement;
		expect(macRow).toHaveTextContent("macOS / arm64");
		expect(macRow).toHaveTextContent("v0.1.1 (20261220sha)");
		expect(macRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "amber");
		expect(macRow.querySelector("[data-node-version-warning]")).toHaveTextContent(/版本不一致.*v0\.1\.2 \(9796b76d\)/);

		const legacyRow = container.querySelector('[data-paired-node="win-legacy"]') as HTMLElement;
		expect(legacyRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "amber");
		expect(legacyRow.querySelector("[data-node-version-warning]")).toHaveTextContent(/旧版未上报版本.*v0\.1\.2 \(9796b76d\)/);

		// Upgrade mac-mini-lagging to match host 0.1.2+9796b76d and refresh
		macVersion = "0.1.2";
		macSha = "9796b76d";
		await user.click(screen.getByRole("button", { name: "刷新已配对设备列表" }));
		await vi.waitFor(() => {
			expect(macRow).toHaveTextContent("v0.1.2 (9796b76d)");
			expect(macRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "ok");
			expect(macRow.querySelector("[data-node-version-warning]")).toBeNull();
		});
	});

	it("Desktop child node renders live connection status (connected / reconnecting / disconnected), collapses paired form by default, and expands on 重新配对 or 退出主机", async () => {
		const hostOrigin = "https://console.leafagent.app";
		let savedRemote: {
			nodeId: string;
			baseUrl: string;
			wsUrl: string;
			deviceLabel: string | null;
			pairedAt: number;
		} | null = {
			nodeId: "dev-macbook.local-a1b2c3",
			baseUrl: hostOrigin,
			wsUrl: "wss://console.leafagent.app/ws/node",
			deviceLabel: "Example MacBook",
			pairedAt: 1_700_000_000_000,
		};

		let childConn: {
			state: "connected" | "connecting" | "reconnecting" | "disconnected";
			nodeId: string;
			baseUrl?: string;
			wsUrl: string;
			owner?: "desktop" | "cli";
			reason?: string | null;
		} | null = {
			state: "connected",
			nodeId: "dev-macbook.local-a1b2c3",
			baseUrl: hostOrigin,
			wsUrl: "wss://console.leafagent.app/ws/node",
			owner: "desktop",
		};

		const eventListeners = new Set<(payload: unknown) => void>();
		const { createInvokeHostBridge } = await import("@/data/desktop/invoke-bridge.ts");
		const nativeBridge = createInvokeHostBridge({
			kind: "tauri",
			invoke: async (cmd) => {
				if (cmd === "leaf_desktop_get_node_status") {
					return {
						nodeId: "dev-macbook.local-a1b2c3",
						nodeName: "Example MacBook",
						paused: false,
						online: childConn?.state === "connected",
						activeTaskCount: 0,
						childConnection: childConn,
					};
				}
				return undefined;
			},
			listen: (_ch, handler) => {
				eventListeners.add(handler);
				return () => {
					eventListeners.delete(handler);
				};
			},
		});

		const gwBridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			eventSourceImpl: null,
			fetchImpl: async (input, init) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
				if (url.endsWith("/api/nodes") && method === "GET") {
					return jsonResponse({
						ok: true,
						nodes: [],
						network: {
							bindHost: "127.0.0.1",
							port: 17820,
							isLoopback: true,
							requireAuth: false,
							lanAddresses: ["192.168.1.99"],
							persistedLanEnabled: false,
							hasPersistedPassphrase: false,
							restartRequired: false,
						},
						remoteNode: savedRemote,
					});
				}
				if (url.endsWith("/api/nodes/pair/join") && method === "POST") {
					savedRemote = {
						nodeId: "repaired-mac",
						baseUrl: String(body?.url ?? ""),
						wsUrl: "wss://console.leafagent.app/ws/node",
						deviceLabel: typeof body?.deviceLabel === "string" ? body.deviceLabel : "Example MacBook",
						pairedAt: 1_700_000_005_000,
					};
					// IPC still reports the revoked previous identity while the new socket starts.
					return jsonResponse({
						ok: true,
						nodeId: savedRemote.nodeId,
						credentialId: "cred-repair-1",
						baseUrl: savedRemote.baseUrl,
						wsUrl: savedRemote.wsUrl,
						deviceLabel: savedRemote.deviceLabel,
						pairedAt: savedRemote.pairedAt,
						identitySaved: true,
					});
				}
				if (url.endsWith("/api/nodes/pair/leave") && method === "POST") {
					savedRemote = null;
					childConn = null;
					return jsonResponse({ ok: true });
				}
				return jsonResponse({ ok: true });
			},
		});

		const bridge = {
			...nativeBridge,
			listPairedNodes: gwBridge.listPairedNodes,
			createNodePairCode: gwBridge.createNodePairCode,
			revokePairedNode: gwBridge.revokePairedNode,
			removePairedNode: gwBridge.removePairedNode,
			updateNodeLanConfig: gwBridge.updateNodeLanConfig,
			joinHostAsNode: gwBridge.joinHostAsNode,
			leaveHostAsNode: gwBridge.leaveHostAsNode,
		};

		const emitRuntime = () => {
			for (const cb of eventListeners) {
				cb({
					type: "runtime",
					status: {
						nodeId: "dev-macbook.local-a1b2c3",
						nodeName: "Example MacBook",
						paused: false,
						online: childConn?.state === "connected",
						activeTaskCount: 0,
						childConnection: childConn,
					},
				});
			}
		};

		const user = userEvent.setup();
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		// 1. Live connected state: green Notice "已连接至主机", NO defensive copy, form collapsed by default
		const connectedTitle = await screen.findByText("已连接至主机");
		expect(connectedTitle.closest('[role="status"]')).toHaveAttribute("data-tone", "ok");
		expect(screen.getByText(hostOrigin)).toBeVisible();
		expect(screen.getByText("dev-macbook.local-a1b2c3")).toBeVisible();
		expect(container.textContent).not.toMatch(/是否在线或已被吊销/);
		expect(container.querySelector("[data-join-url-input]")).toBeNull();
		expect(container.querySelector("[data-join-code-input]")).toBeNull();

		// 2. Push runtime event: reconnecting with network error ECONNREFUSED
		act(() => {
			childConn = {
				state: "reconnecting",
				nodeId: "dev-macbook.local-a1b2c3",
				baseUrl: hostOrigin,
				wsUrl: "wss://console.leafagent.app/ws/node",
				owner: "desktop",
				reason: "ECONNREFUSED",
			};
			emitRuntime();
		});
		const reconnectingTitle = await screen.findByText("正在重连主机…");
		expect(reconnectingTitle.closest('[role="status"]')).toHaveAttribute("data-tone", "warn");
		expect(screen.getByText(/ECONNREFUSED/)).toBeVisible();

		// 3. Push runtime event: disconnected due to credential_revoked
		act(() => {
			childConn = {
				state: "disconnected",
				nodeId: "dev-macbook.local-a1b2c3",
				baseUrl: hostOrigin,
				wsUrl: "wss://console.leafagent.app/ws/node",
				owner: "desktop",
				reason: "credential_revoked:http_401",
			};
			emitRuntime();
		});
		const disconnectedTitle = await screen.findByText("与主机连接已断开");
		expect(disconnectedTitle.closest('[role="status"]')).toHaveAttribute("data-tone", "danger");
		expect(screen.getByText(/配对凭据已被主机吊销或失效/)).toBeVisible();

		await user.click(screen.getByRole("button", { name: "退出主机" }));
		expect(screen.getByText("将清除本机保存的旧配对凭据；如需重新接入，请在主机端生成新配对码。")).toBeVisible();
		expect(screen.queryByText(/主机上的授权需在主机端吊销/)).toBeNull();

		// Re-pairing dismisses the leave confirmation and pre-fills the host URL.
		await user.click(screen.getByRole("button", { name: "重新配对" }));
		expect(screen.queryByRole("button", { name: "确认退出主机" })).toBeNull();
		const urlInput = container.querySelector("[data-join-url-input]") as HTMLInputElement;
		const codeInput = container.querySelector("[data-join-code-input]") as HTMLInputElement;
		expect(urlInput).toBeVisible();
		expect(urlInput.value).toBe(hostOrigin);
		await user.type(codeInput, "lp_REPAIR_2026");
		await user.click(screen.getByRole("button", { name: /配对并保存节点配置/ }));
		expect(await screen.findByText("正在连接主机…")).toBeVisible();
		expect(screen.getByText("repaired-mac")).toBeVisible();
		expect(container.textContent).not.toMatch(/暂未获取后台节点实时连接状态|已被主机吊销/);

		// A late event for the same node ID on a different host is also stale.
		act(() => {
			childConn = { state: "connected", nodeId: "repaired-mac", wsUrl: "wss://old.example/ws/node" };
			emitRuntime();
		});
		expect(screen.getByText("正在连接主机…")).toBeVisible();
		act(() => {
			childConn = { state: "connected", nodeId: "repaired-mac", wsUrl: savedRemote!.wsUrl };
			emitRuntime();
		});
		expect(await screen.findByText("已连接至主机")).toBeVisible();
		expect(container.querySelector("[data-join-url-input]")).toBeNull();

		// 5. Leave host -> clears paired status and automatically expands pairing form
		await user.click(screen.getByRole("button", { name: "退出主机" }));
		await user.click(screen.getByRole("button", { name: "确认退出主机" }));
		expect(screen.queryByText("已连接至主机")).toBeNull();
		expect(container.querySelector("[data-join-url-input]")).toBeVisible();
	});

	it("Browser / leaf up mode displays live CLI connection status when GET /api/nodes reports remoteNode.connection", async () => {
		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:13910",
			eventSourceImpl: null,
			fetchImpl: async () =>
				jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "127.0.0.1",
						port: 13910,
						isLoopback: true,
						requireAuth: false,
						lanAddresses: ["192.168.1.50"],
					},
					remoteNode: {
						nodeId: "cli-child-01",
						baseUrl: "https://console.leafagent.app",
						wsUrl: "wss://console.leafagent.app/ws/node",
						deviceLabel: "构建机 Mac",
						pairedAt: 1_700_000_000_000,
						connection: { state: "connected", owner: "cli" },
					},
				}),
		});
		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);
		const title = await screen.findByText("已连接至主机（由本机 CLI 节点接管在线）");
		expect(title.closest('[role="status"]')).toHaveAttribute("data-tone", "ok");
		expect(container.querySelector("[data-node-connect-command]")).toBeNull();
		expect(container.querySelector("[data-join-url-input]")).toBeNull();
	});
});

describe("node pairing copy failure feedback and expired pairing code guard", () => {
	it("shows clear error feedback when clipboard copy fails and recovers on retry", async () => {
		const user = userEvent.setup();
		const origClipboard = navigator.clipboard;
		const origExecCommand = document.execCommand;
		let allowCopy = false;
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		const written: string[] = [];
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: vi.fn(async (text: string) => {
					if (!allowCopy) throw new DOMException("Clipboard permission denied", "NotAllowedError");
					written.push(text);
				}),
			},
		});
		Object.defineProperty(document, "execCommand", {
			configurable: true,
			value: vi.fn(() => false),
		});

		try {
			const bridge = createGatewayHostBridge({
				apiBase: "http://192.168.1.88:17820",
				eventSourceImpl: null,
				fetchImpl: async (input, init) => {
					if (String(input).endsWith("/api/nodes/pair/start") && init?.method === "POST") {
						return jsonResponse({
							ok: true,
							pairId: "pair-copy-fail",
							code: "lp_COPYFAIL_01",
							createdAt: 1_700_000_000_000,
							expiresAt: 1_700_000_120_000,
						});
					}
					return jsonResponse({
						ok: true,
						nodes: [],
						network: {
							bindHost: "0.0.0.0",
							port: 17820,
							isLoopback: false,
							requireAuth: true,
							lanAddresses: ["192.168.1.88"],
						},
					});
				},
			});
			const { container } = render(
				<NodePairingSection bridge={bridge} timeZone="UTC" now={() => 1_700_000_000_000} />,
			);

			expect(await screen.findByText("已开启局域网接入")).toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: /配对新设备（生成配对码）/ }));
			expect(await screen.findByText("lp_COPYFAIL_01")).toBeInTheDocument();

			// 1. Copy host URL fails -> shows failure state & alert, never reports copied
			const urlBtn = screen.getByRole("button", { name: "复制主机地址" });
			await user.click(urlBtn);
			expect(urlBtn).toHaveTextContent("复制失败，请手动复制");
			expect(urlBtn).toHaveAttribute("data-copy-state", "failed");
			expect(screen.queryByText("已复制主机地址")).toBeNull();
			expect(screen.getByRole("alert")).toHaveTextContent(/无法写入剪贴板/);
			expect(written).toEqual([]);

			// 2. Copy pairing code fails -> shows failure state & alert
			const codeBtn = screen.getByRole("button", { name: "仅复制配对码" });
			await user.click(codeBtn);
			expect(codeBtn).toHaveTextContent("复制失败，请手动复制");
			expect(codeBtn).toHaveAttribute("data-copy-state", "failed");
			expect(screen.queryByText("已复制配对码")).toBeNull();
			expect(screen.getByRole("alert")).toHaveTextContent(/无法写入剪贴板/);

			// 3. Copy terminal command fails -> shows failure state & alert
			await user.click(screen.getByText("如何在另一台电脑上通过命令行接入？"));
			const cmdBtn = screen.getByRole("button", { name: "复制连接命令" });
			await user.click(cmdBtn);
			expect(cmdBtn).toHaveTextContent("复制失败，请手动复制");
			expect(cmdBtn).toHaveAttribute("data-copy-state", "failed");

			// 4. Copy macOS leaf CLI entry fails -> shows failure state & alert
			const cliBtn = screen.getByRole("button", { name: "复制" });
			await user.click(cliBtn);
			expect(cliBtn).toHaveTextContent("复制失败，请手动复制");
			expect(cliBtn).toHaveAttribute("data-copy-state", "failed");
			expect(container.querySelector("[data-copy-error]")).toHaveTextContent(/无法写入剪贴板/);

			// 5. Clipboard recovers -> retrying host URL clears alert and shows copied label
			allowCopy = true;
			await user.click(urlBtn);
			expect(urlBtn).toHaveTextContent("已复制主机地址");
			expect(urlBtn).toHaveAttribute("data-copy-state", "copied");
			expect(screen.queryByRole("alert")).toBeNull();
			expect(written).toEqual(["http://192.168.1.88:17820"]);
		} finally {
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
			Object.defineProperty(document, "execCommand", { configurable: true, value: origExecCommand });
		}
	});

	it("shows copy failure feedback for child-node leaf node connect command in browser mode", async () => {
		const user = userEvent.setup();
		const origClipboard = navigator.clipboard;
		const origExecCommand = document.execCommand;
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: vi.fn(async () => { throw new Error("blocked"); }) },
		});
		Object.defineProperty(document, "execCommand", {
			configurable: true,
			value: vi.fn(() => false),
		});

		try {
			const bridge = createGatewayHostBridge({
				apiBase: "http://127.0.0.1:13910",
				eventSourceImpl: null,
				fetchImpl: async () =>
					jsonResponse({
						ok: true,
						nodes: [],
						network: {
							bindHost: "127.0.0.1",
							port: 13910,
							isLoopback: true,
							requireAuth: false,
							lanAddresses: ["192.168.1.50"],
						},
						remoteNode: {
							nodeId: "child-copy-01",
							baseUrl: "https://console.leafagent.app",
							wsUrl: "wss://console.leafagent.app/ws/node",
							deviceLabel: null,
							pairedAt: 1_700_000_000_000,
						},
					}),
			});
			render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

			const connectBtn = within((await screen.findByText(/本机已保存主机配置/)).closest<HTMLElement>('[role="status"]')!).getByRole("button", { name: "复制连接命令" });
			await user.click(connectBtn);
			expect(connectBtn).toHaveTextContent("复制失败，请手动复制");
			expect(connectBtn).toHaveAttribute("data-copy-state", "failed");
			expect(screen.getByRole("alert")).toHaveTextContent(/无法写入剪贴板/);
		} finally {
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
			Object.defineProperty(document, "execCommand", { configurable: true, value: origExecCommand });
		}
	});

	it("disables code/command copy on expiry, clears stale copied state, guides regeneration, and guards sub-tick expired clicks", async () => {
		vi.useFakeTimers();
		const origClipboard = navigator.clipboard;
		const written: string[] = [];
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: vi.fn(async (text: string) => {
					written.push(text);
				}),
			},
		});

		try {
			let currentNow = 1_700_000_000_000;
			let mintCount = 0;
			const bridge = createGatewayHostBridge({
				apiBase: "http://192.168.1.88:17820",
				eventSourceImpl: null,
				fetchImpl: async (input, init) => {
					if (String(input).endsWith("/api/nodes/pair/start") && init?.method === "POST") {
						mintCount += 1;
						return jsonResponse({
							ok: true,
							pairId: `pair-exp-${mintCount}`,
							code: mintCount === 1 ? "lp_EXPIRING_01" : "lp_FRESH_02",
							createdAt: currentNow,
							expiresAt: currentNow + (mintCount === 1 ? 2_000 : 120_000),
						});
					}
					return jsonResponse({
						ok: true,
						nodes: [],
						network: {
							bindHost: "0.0.0.0",
							port: 17820,
							isLoopback: false,
							requireAuth: true,
							lanAddresses: ["192.168.1.88"],
						},
					});
				},
			});

			const { container } = render(
				<NodePairingSection bridge={bridge} timeZone="UTC" now={() => currentNow} />,
			);
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			expect(screen.getByText("已开启局域网接入")).toBeInTheDocument();

			// 1. Mint short-lived code and copy it while valid
			await act(async () => {
				screen.getByRole("button", { name: /配对新设备（生成配对码）/ }).click();
			});
			expect(screen.getByText("lp_EXPIRING_01")).toBeInTheDocument();
			const codeBtn = screen.getByRole("button", { name: "仅复制配对码" });
			const cmdBtn = screen.getByRole("button", { name: "复制连接命令" });
			const urlBtn = screen.getByRole("button", { name: "复制主机地址" });
			expect(codeBtn).toBeEnabled();
			expect(cmdBtn).toBeEnabled();

			await act(async () => { codeBtn.click(); });
			expect(written).toEqual(["lp_EXPIRING_01"]);
			expect(codeBtn).toHaveTextContent("已复制配对码");

			// 2. Expire the code -> stale copied label clears immediately, copy buttons disable, regenerate guidance shows
			currentNow += 2_000;
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(container.querySelector("[data-node-pair-countdown]")).toHaveTextContent("已过期，请重新生成");
			expect(container.querySelector("[data-node-pair-result]")).toHaveAttribute("data-expired", "true");
			expect(codeBtn).toBeDisabled();
			expect(codeBtn).toHaveTextContent("仅复制配对码");
			expect(cmdBtn).toBeDisabled();
			expect(urlBtn).toBeEnabled();
			expect(screen.getByText("配对码已过期")).toBeInTheDocument();
			const regenBtn = screen.getByRole("button", { name: "重新生成配对码" });
			expect(regenBtn).toBeEnabled();

			// Attempting to click disabled buttons writes nothing
			await act(async () => { codeBtn.click(); cmdBtn.click(); });
			expect(written).toEqual(["lp_EXPIRING_01"]);

			// 3. Regenerate from expiry guidance -> fresh code, enabled buttons, expired notice gone
			await act(async () => { regenBtn.click(); });
			expect(screen.getByText("lp_FRESH_02")).toBeInTheDocument();
			expect(screen.queryByText("配对码已过期")).toBeNull();
			expect(codeBtn).toBeEnabled();
			expect(cmdBtn).toBeEnabled();

			await act(async () => { codeBtn.click(); });
			expect(written).toEqual(["lp_EXPIRING_01", "lp_FRESH_02"]);

			// 4. Sub-second expiry race: clock passes expiresAt before 1s interval ticks -> click must NOT copy expired code
			currentNow += 120_000;
			await act(async () => { cmdBtn.click(); });
			expect(written).toEqual(["lp_EXPIRING_01", "lp_FRESH_02"]);
			expect(container.querySelector("[data-node-pair-countdown]")).toHaveTextContent("已过期，请重新生成");
			expect(codeBtn).toBeDisabled();
			expect(cmdBtn).toBeDisabled();
			expect(screen.getByRole("button", { name: "重新生成配对码" })).toBeEnabled();
		} finally {
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
			vi.useRealTimers();
		}
	});

	it("displays version mismatch warning for offline paired nodes (no longer hidden by !isActiveOnline) and maps unsupported_protocol_version on child nodes", async () => {
		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			eventSourceImpl: null,
			fetchImpl: async (input) => {
				const url = String(input);
				if (url.endsWith("/api/nodes")) {
					return jsonResponse({
						ok: true,
						appVersion: "0.1.5",
						buildCommit: "abcd1234",
						nodes: [
							{
								nodeId: "offline-lagging-mac",
								deviceLabel: "离线旧版 Mac",
								os: "darwin",
								arch: "arm64",
								appVersion: "0.1.4",
								nodeSha: "99990000",
								status: "offline",
								connected: false,
								credentialStatus: "active",
								capabilities: ["macos"],
								runtimes: ["claude"],
								lastHeartbeatAt: "2026-12-21T10:00:00.000Z",
							},
							{
								nodeId: "brand-new-never-connected",
								deviceLabel: "刚配对尚未首次连接设备",
								os: null,
								arch: null,
								appVersion: null,
								nodeSha: null,
								status: "offline",
								connected: false,
								credentialStatus: "active",
								capabilities: [],
								runtimes: [],
								lastHeartbeatAt: null,
								connectedAt: null,
							},
							{
								nodeId: "revoked-old-node",
								deviceLabel: "已吊销旧设备",
								os: "darwin",
								arch: "arm64",
								appVersion: "0.1.2",
								nodeSha: "11112222",
								status: "offline",
								connected: false,
								credentialStatus: "revoked",
								revokedAt: "2026-12-22T00:00:00.000Z",
								capabilities: [],
								runtimes: [],
								lastHeartbeatAt: "2026-12-20T10:00:00.000Z",
							},
						],
						network: {
							bindHost: "127.0.0.1",
							port: 17820,
							isLoopback: true,
							requireAuth: false,
							lanAddresses: ["192.168.1.88"],
						},
						remoteNode: {
							nodeId: "child-self",
							baseUrl: "http://192.168.1.88:17820",
							wsUrl: "ws://192.168.1.88:17820/ws/node",
							deviceLabel: "本机子节点",
							pairedAt: 1_700_000_000_000,
							connection: {
								state: "reconnecting",
								owner: "cli",
								reason: "unsupported_protocol_version",
							},
						},
					});
				}
				return jsonResponse({ ok: true });
			},
		});

		const { container } = render(<NodePairingSection bridge={bridge} timeZone="UTC" />);
		await screen.findByText("离线旧版 Mac");

		const offlineLaggingRow = container.querySelector('[data-paired-node="offline-lagging-mac"]') as HTMLElement;
		expect(offlineLaggingRow).toHaveAttribute("data-status", "离线");
		expect(offlineLaggingRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "amber");
		expect(offlineLaggingRow.querySelector("[data-node-version-warning]")).toHaveTextContent(
			/版本不一致，请升级后重连.*v0\.1\.5 \(abcd1234\)/,
		);

		const brandNewRow = container.querySelector('[data-paired-node="brand-new-never-connected"]') as HTMLElement;
		expect(brandNewRow.querySelector("[data-node-version-warning]")).toBeNull();
		expect(brandNewRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "muted");

		const revokedRow = container.querySelector('[data-paired-node="revoked-old-node"]') as HTMLElement;
		expect(revokedRow.querySelector("[data-node-version-warning]")).toBeNull();
		expect(revokedRow.querySelector(".ldk-dot")).toHaveAttribute("data-tone", "red");

		expect(screen.getByText(/节点版本与主机不兼容，请升级 Leaf 后重连/)).toBeVisible();
	});

	it("non-loopback 0.0.0.0 host without persisted disable override shows active LAN status and only warns after explicit disable", async () => {
		let persistedLanEnabled = false;
		let restartRequired = false;
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonResponse({
					ok: true,
					nodes: [],
					network: {
						bindHost: "0.0.0.0",
						port: 17820,
						isLoopback: false,
						requireAuth: true,
						lanAddresses: ["192.168.1.88"],
						persistedLanEnabled,
						hasPersistedPassphrase: true,
						restartRequired,
					},
					remoteNode: null,
				});
			}

			if (url.endsWith("/api/nodes/lan-config") && method === "POST") {
				persistedLanEnabled = Boolean(body?.enabled);
				restartRequired = !persistedLanEnabled;
				return jsonResponse({
					ok: true,
					enabled: persistedLanEnabled,
					hasPassphrase: true,
					restartRequired,
					effectiveIsLoopback: false,
					port: 17820,
					lanAddresses: ["192.168.1.88"],
				});
			}

			return jsonResponse({ ok: true });
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://192.168.1.88:17820",
			fetchImpl: fetchImpl as unknown as typeof fetch,
			eventSourceImpl: null,
		});

		const user = userEvent.setup();
		render(<NodePairingSection bridge={bridge} timeZone="UTC" />);

		// 1. Server/env-configured non-loopback host without desktop-lan-bind.json:
		//    must show active LAN status, NOT the false "LAN pairing disabled, restart required" warning.
		expect(await screen.findByText("已开启局域网接入")).toBeInTheDocument();
		expect(screen.queryByText(/已保存，重启应用后生效/)).not.toBeInTheDocument();
		expect(screen.queryByText(/将恢复仅本机监听（127\.0\.0\.1）/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "关闭局域网配对" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "重新开启局域网配对" })).not.toBeInTheDocument();

		// 2. Explicitly disabling LAN writes enabled=false (restartRequired=true) -> warning + re-enable button appear.
		await user.click(screen.getByRole("button", { name: "关闭局域网配对" }));
		expect(await screen.findByText("已保存，重启应用后生效")).toBeInTheDocument();
		expect(screen.getByText(/已保存关闭配置，重启 Leaf Agent 服务后将恢复仅本机监听（127\.0\.0\.1）/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "重新开启局域网配对" })).toBeInTheDocument();

		// 3. Re-enabling clears the restart warning and restores the active LAN notice.
		await user.click(screen.getByRole("button", { name: "重新开启局域网配对" }));
		expect(await screen.findByText("已开启局域网接入")).toBeInTheDocument();
		expect(screen.queryByText(/已保存，重启应用后生效/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "关闭局域网配对" })).toBeInTheDocument();
		const lanCalls = calls.filter((c) => c.url.endsWith("/api/nodes/lan-config") && c.method === "POST");
		expect(lanCalls.map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
	});
});
