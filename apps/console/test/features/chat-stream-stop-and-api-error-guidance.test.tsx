// @vitest-environment jsdom
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import type { WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_760_000_000_000;

function makeActor(id: string, overrides: Partial<WireActor> = {}): WireActor {
	return {
		id,
		name: overrides.name ?? "Master",
		kind: overrides.kind ?? "root",
		status: overrides.status ?? "idle",
		model: overrides.model ?? "api:custom/qwen-plus",
		parentId: overrides.parentId ?? null,
		issueId: overrides.issueId ?? null,
		updatedAt: overrides.updatedAt ?? NOW,
		...overrides,
	};
}

function hydrate(input: { actors?: WireActor[]; issues?: WireIssueSummary[]; messages?: WireMessage[] }): SyncStore {
	const store = new SyncStore();
	store.hydrate({
		epoch: "epoch-i5261",
		minSeq: 1,
		seq: 10,
		serverTime: NOW,
		build: "test",
		actors: input.actors ?? [makeActor("root")],
		openIssues: input.issues ?? [],
		issueDeps: [],
		recentMessages: input.messages ?? [],
		unreadRepliesCount: 0,
	});
	return store;
}

describe("ChatPane live API reply streaming, Escape stop, 401 auth hint & 5xx/disconnect status strip", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
	});

	it("renders real-time channel='reply' tokens in main chat & issue threads while hiding worklog tokens and retracting on stream_reset", async () => {
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			cb(0);
			return 1;
		});
		const liveLane = new LiveLaneStore();
		const store = hydrate({
			actors: [makeActor("root", { status: "running", updatedAt: NOW + 10 })],
			issues: [{ id: "I1", title: "工单流式", status: "doing", state: "doing", priority: 1, assigneeId: "root", updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [] }],
			messages: [
				{
					id: "inbox:1",
					seq: 1,
					threadId: "main",
					issueId: null,
					role: "user",
					senderId: "user",
					senderName: "你",
					text: "请流式回答",
					createdAt: NOW,
					receipt: { deliveredAt: NOW, wokenAt: NOW, readAt: null, repliedAt: null },
				},
			],
		});
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ settings: {}, replies: [] }), { status: 200 })) as unknown as typeof fetch;

		await act(async () => {
			root.render(<ChatPane store={store} liveLane={liveLane} issueId={null} fetchImpl={fetchImpl} />);
		});

		await act(async () => {
			liveLane.push({ actorId: "root", turnId: "t-main-1", liveSeq: 1, kind: "status", text: "running", ts: NOW + 20 });
			liveLane.push({ actorId: "root", turnId: "t-main-1", liveSeq: 2, kind: "thinking", text: "内部思考", ts: NOW + 30 });
			liveLane.push({
				actorId: "root",
				turnId: "t-main-1",
				liveSeq: 3,
				kind: "token",
				text: "内部工作日志绝不外露",
				ts: NOW + 40,
				meta: { channel: "worklog", internal: true },
			});
			liveLane.flushNow();
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("内部工作日志绝不外露");

		await act(async () => {
			liveLane.push({ actorId: "root", turnId: "t-main-1", liveSeq: 4, kind: "token", text: "[块1]", ts: NOW + 50, meta: { channel: "reply" } });
			liveLane.push({ actorId: "root", turnId: "t-main-1", liveSeq: 5, kind: "token", text: "[块2]", ts: NOW + 60, meta: { channel: "reply" } });
			liveLane.flushNow();
		});
		expect(container.querySelector("[data-streaming-preview]")?.textContent).toContain("[块1][块2]");

		// Retraction on stream_reset clears tentative preview immediately
		await act(async () => {
			liveLane.push({ actorId: "root", turnId: "t-main-1", liveSeq: 6, kind: "status", text: "stream_reset", ts: NOW + 70 });
			liveLane.flushNow();
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();

		// Issue-scoped reply stream renders in issue I1 and never leaks into main chat
		await act(async () => {
			liveLane.push({ actorId: "root", turnId: "t-issue-1", liveSeq: 1, kind: "status", text: "running", ts: NOW + 100, meta: { issueId: "I1" } });
			liveLane.push({ actorId: "root", turnId: "t-issue-1", liveSeq: 2, kind: "token", text: "工单实时流式片段", ts: NOW + 110, meta: { channel: "reply", issueId: "I1" } });
			liveLane.flushNow();
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();

		await act(async () => {
			store.applyAction({
				seq: 11,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:2",
				payload: {
					id: "inbox:2",
					seq: 2,
					threadId: "issue:I1",
					issueId: "I1",
					role: "user",
					senderId: "user",
					senderName: "你",
					text: "工单提问",
					createdAt: NOW + 90,
					receipt: { deliveredAt: NOW + 90, wokenAt: NOW + 100 },
				},
			});
			root.render(<ChatPane store={store} liveLane={liveLane} issueId="I1" fetchImpl={fetchImpl} />);
		});
		expect(container.querySelector("[data-streaming-preview]")?.textContent).toContain("工单实时流式片段");
	});

	it("Escape stops generation, preserves the parent dialog and yields to external dialogs", async () => {
		const liveLane = new LiveLaneStore();
		liveLane.push({ actorId: "root", turnId: "t-esc", liveSeq: 1, kind: "status", text: "running", ts: NOW + 10 });
		liveLane.flushNow();
		const store = hydrate({
			actors: [makeActor("root", { status: "running", updatedAt: NOW + 10 })],
			messages: [
				{
					id: "inbox:1",
					seq: 1,
					threadId: "main",
					issueId: null,
					role: "user",
					senderId: "user",
					senderName: "你",
					text: "按 Esc 停止",
					createdAt: NOW,
					receipt: { deliveredAt: NOW, wokenAt: NOW },
				},
			],
		});
		const interruptCalls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/interrupt")) {
				interruptCalls.push(url);
				return new Response(JSON.stringify({ ok: true, data: { interrupted: true } }), { status: 200 });
			}
			return new Response(JSON.stringify({ settings: {} }), { status: 200 });
		}) as unknown as typeof fetch;

		const parentModalOnEscape = vi.fn();
		const onParentKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.defaultPrevented) parentModalOnEscape();
		};
		// Register parent modal listener BEFORE ChatPane mounts/activates
		window.addEventListener("keydown", onParentKey);

		await act(async () => {
			root.render(
				<div role="dialog" aria-modal="true">
					<ChatPane store={store} liveLane={liveLane} issueId={null} fetchImpl={fetchImpl} />
				</div>,
			);
		});

		try {
			// External unrelated dialog open -> Escape must yield and NOT stop chat turn
			const extDialog = document.createElement("div");
			extDialog.setAttribute("role", "dialog");
			document.body.appendChild(extDialog);
			await act(async () => {
				document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(interruptCalls).toHaveLength(0);
			extDialog.remove();
			parentModalOnEscape.mockClear();

			const textarea = container.querySelector("textarea")!;
			const preview = document.createElement("div");
			preview.dataset.artifactsPane = "";
			container.appendChild(preview);
			await act(async () => {
				textarea.focus();
				textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(document.activeElement).not.toBe(textarea);
			expect(interruptCalls).toHaveLength(0);
			expect(parentModalOnEscape).not.toHaveBeenCalled();
			await act(async () => {
				document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(interruptCalls).toHaveLength(1);
			expect(parentModalOnEscape).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener("keydown", onParentKey);
		}
	});

	it("renders accurate Chinese API key guidance on 401 auth_error while keeping model-switch guidance for 404 / generic failures", async () => {
		const store = hydrate({ actors: [makeActor("root", { status: "idle" })] });
		const onOpenSettings = vi.fn();
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ settings: {} }), { status: 200 })) as unknown as typeof fetch;

		const failedUser: WireMessage = {
			id: "inbox:10",
			seq: 10,
			threadId: "main",
			issueId: null,
			role: "user",
			senderId: "user",
			senderName: "你",
			text: "测试 401",
			createdAt: NOW,
			receipt: { deliveredAt: NOW, failed: true },
		};
		const authAlert: WireMessage = {
			id: "inbox:11",
			seq: 11,
			threadId: "main",
			issueId: null,
			role: "system",
			kind: "alert",
			senderId: "root",
			senderName: "系统",
			text: "API 认证失败，请检查设置中的密钥和模型访问权限。已停止重试，修正后请重新发送消息。",
			createdAt: NOW + 10,
			meta: { event: "turn.retry_exhausted", tag: "auth_error", reason: "API 认证失败，请检查设置中的密钥和模型访问权限" },
		};

		await act(async () => {
			root.render(<ChatPane store={store} messages={[failedUser, authAlert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		const hint = () => container.querySelector<HTMLElement>('[data-contextual-hint="failure"]');
		expect(hint()?.textContent).toContain("API 密钥无效或已过期，请核对密钥配置。");
		expect(hint()?.textContent).toContain("检查密钥");
		expect(hint()?.textContent).not.toContain("换一个具体模型试试");

		// A stale CLI failure remains in history across login and a runtime switch.
		const cliAlert = { ...authAlert, text: "401", meta: { event: "turn.retry_exhausted", reason: "codex_cli_auth_required" } };
		const cliStore = hydrate({ actors: [makeActor("root", { status: "held", model: "codex-cli/default", holdReason: "auth_required:codex" })] });
		await act(async () => {
			root.render(<ChatPane store={cliStore} messages={[failedUser, cliAlert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		expect(container.querySelector("[data-chat-inline-reauth]")?.textContent).toBe("重新登录");
		expect(hint()).toBeNull();
		for (const model of ["codex-cli/default", "api:custom/qwen-plus"]) {
			await act(async () => {
				cliStore.applyAction({ seq: model.startsWith("api:") ? 12 : 11, op: "upsert", entityType: "actor", entityId: "root",
					payload: makeActor("root", { status: "running", model, holdReason: null }) });
			});
			expect(container.querySelector("[data-chat-inline-reauth]")).toBeNull();
			expect(hint()).toBeNull();
			expect(container.textContent).not.toContain("检查密钥");
		}

		// 403 model_access_denied shows verbatim model-permission guidance with "切换模型" (never "API 密钥无效" / "检查密钥")
		const permissionAlert: WireMessage = {
			...authAlert,
			id: "inbox:11b",
			text: "当前密钥无权调用所选模型（403），请切换其他可用模型或检查服务商后台的模型权限。已停止重试，修正后请重新发送消息。",
			meta: { event: "turn.retry_exhausted", tag: "model_access_denied", reason: "当前密钥无权调用所选模型（403）" },
		};
		await act(async () => {
			root.render(<ChatPane store={store} messages={[failedUser, permissionAlert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		expect(hint()?.textContent).toContain("当前密钥无权调用所选模型");
		expect(hint()?.textContent).toContain("密钥已通过连接校验，但服务商拒绝了该模型的对话请求（403 权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。");
		expect(hint()?.textContent).toContain("切换模型");
		expect(hint()?.textContent).not.toContain("API 密钥无效或已过期");
		expect(hint()?.textContent).not.toContain("检查密钥");

		// Raw 403 permission_error text without explicit tag also classifies as model_access_denied
		const raw403Alert: WireMessage = {
			...authAlert,
			id: "inbox:11c",
			text: "HTTP 403 permission_error: model_access_denied for demo-chat",
			meta: { event: "turn.retry_exhausted" },
		};
		await act(async () => {
			root.render(<ChatPane store={store} messages={[failedUser, raw403Alert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		expect(hint()?.textContent).toContain("当前密钥无权调用所选模型");
		expect(hint()?.textContent).toContain("切换模型");
		expect(hint()?.textContent).not.toContain("检查密钥");

		// 404 model_404 continues showing model-switch copy
		const notFoundAlert: WireMessage = {
			...authAlert,
			id: "inbox:12",
			text: "模型或聊天接口未找到（404），请检查设置中的 API 地址和模型名称。",
			meta: { event: "turn.retry_exhausted", tag: "model_404" },
		};
		await act(async () => {
			root.render(<ChatPane store={store} messages={[failedUser, notFoundAlert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		expect(hint()?.textContent).toContain("换一个具体模型试试");
		expect(hint()?.textContent).toContain("切换模型");

		// Clicking "切换模型" on 403 opens model settings directly
		await act(async () => {
			root.render(<ChatPane store={store} messages={[failedUser, permissionAlert]} onOpenSettings={onOpenSettings} fetchImpl={fetchImpl} />);
		});
		const switchBtn = [...(hint()?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === "切换模型");
		expect(switchBtn).toBeTruthy();
		await act(async () => { switchBtn!.click(); });
		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});

	it("ChatRuntimeStatusStrip suppresses automatic background retries (CLI exit_code, HTTP 500, stream disconnect) while rendering 429 rate-limit cooldown", () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);

		const strip = () => container.querySelector<HTMLElement>("[data-chat-runtime-status]");

		for (const actor of [
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "retrying",
					reason: "agy_cli_exit_code:1",
					retryAt: NOW + 1_000,
					attempt: 1,
					maxAttempts: 3,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "retrying",
					reason: "provider_error: All API key slots exhausted for custom (upstream_http_500): [default:backoff(10000ms)]; earliest retry in 10000ms",
					retryAt: NOW + 10_000,
					attempt: 2,
					maxAttempts: 3,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "provider_error: All API key slots exhausted for custom (upstream_network_error): [default:backoff(10000ms)]",
					retryAt: NOW + 10_000,
					attempt: 1,
					maxAttempts: 3,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "agy_cli_exit_code:1",
					retryAt: NOW + 25_000,
					attempt: 2,
					maxAttempts: 3,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "provider_circuit_open",
					retryAt: NOW + 25_000,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "HTTP 502 Bad Gateway",
					retryAt: NOW + 12_000,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "All API key slots exhausted; next slot ready in 12s",
					retryAt: NOW + 12_000,
					updatedAt: NOW,
				},
			}),
			makeActor("root", {
				status: "idle",
				runtimeState: {
					kind: "cooldown",
					reason: "socket hang up",
					retryAt: NOW + 8_000,
					updatedAt: NOW,
				},
			}),
		]) {
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null} messages={[]} awaitingReplySince={NOW - 500} />);
			});
			expect(strip()).toBeNull();
		}

		const actor429 = makeActor("root", {
			status: "idle",
			runtimeState: {
				kind: "cooldown",
				reason: "provider_error: All API key slots exhausted for custom (429 rate_limit)",
				retryAt: NOW + 15_000,
				attempt: 2,
				maxAttempts: 3,
				updatedAt: NOW,
			},
		});
		act(() => {
			root.render(<ChatRuntimeStatusStrip actor={actor429} allActors={[actor429]} activeIssueId={null} messages={[]} awaitingReplySince={NOW - 500} />);
		});
		expect(strip()?.textContent).toContain("限流冷却中(2/3)");
		expect(strip()?.textContent).not.toContain("All API key slots exhausted");
	});
});
