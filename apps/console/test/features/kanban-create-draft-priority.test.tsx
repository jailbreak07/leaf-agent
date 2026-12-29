// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { draftKeyForIssue, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { MemoryAndTimers } from "@/features/settings/MemoryAndTimers.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { dispatchQuickMessage } from "@/features/settings/quick-dispatch.ts";
import { ReceiptBadge } from "@/ui/feedback/ReceiptBadge.tsx";
import { flushUntil, setInputValue, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

describe("Kanban create draft priority + 4 copy & drawer cleanups", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
		delete (window as unknown as { __LEAF_DESKTOP_HOST__?: unknown }).__LEAF_DESKTOP_HOST__;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("preserves selected priority (P0) across cancel and reopen, and resets to P2 only after successful create",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const posted: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/issues" && init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
				posted.push(body);
				return jsonRes({
					ok: true,
					seq: 20,
					issue: makeIssue({ id: "I5077A", title: String(body.title ?? ""), priority: Number(body.priority ?? 2) }),
				}, 201);
			}
			return jsonRes({ issues: [] });
		}) as unknown as typeof fetch;

		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));

		// Open modal, fill title, body, and choose P0
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		const titleInput = container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const bodyInput = container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		act(() => {
			setInputValue(titleInput, "紧急故障排查");
			setTextareaValue(bodyInput, "需要先复现再修复");
			container.querySelector<HTMLButtonElement>('[data-create-issue-priority="0"]')!.click();
		});
		expect(container.querySelector('[data-create-issue-priority="0"]')?.getAttribute("aria-checked")).toBe("true");

		// Click 取消 -> reopen -> title, body, and P0 MUST all survive
		const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("dialog button"))
			.find((b) => b.textContent === "取消")!;
		act(() => cancelBtn.click());
		expect(container.querySelector("dialog[open]")).toBeNull();

		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		expect(container.querySelector<HTMLInputElement>("[data-create-issue-title]")?.value).toBe("紧急故障排查");
		expect(container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")?.value).toBe("需要先复现再修复");
		expect(container.querySelector('[data-create-issue-priority="0"]')?.getAttribute("aria-checked")).toBe("true");

		// Submit -> creates with P0 -> reopen resets cleanly to P2
		act(() => container.querySelector<HTMLButtonElement>("[data-create-issue-save]")!.click());
		await flushUntil(() => posted.length === 1);
		expect(posted[0]).toMatchObject({ title: "紧急故障排查", priority: 0, body: "需要先复现再修复" });

		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		expect(container.querySelector<HTMLInputElement>("[data-create-issue-title]")?.value).toBe("");
		expect(container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")?.value).toBe("");
		expect(container.querySelector('[data-create-issue-priority="2"]')?.getAttribute("aria-checked")).toBe("true");
	});

	it(
		"detects pasted secrets without false positives, scrubs localStorage drafts, and directs main " +
			"chat, issue replies, and quick dispatch solely to 设置",
		async () => {
		const samples = [
			"my key is sk-proj-" + "abcdefghijklmnop123456",
			"sk-ant-" + "api03-1234567890abcdef",
			"bare key sk-" + "1234567890abcdef1234",
			"aws: AKIA" + "IOSFODNN7EXAMPLE",
			"aliyun: LTAI" + "5tAbCdEfGhIjKlMnOpQr",
			"github: ghp_" + "1234567890abcdef1234567890abcdef",
			"github fine: github_pat_" + "1234567890abcdef123456",
			"slack: xoxb-" + "123456789012-1234567890123-abcdefghijklmnop",
			"google oauth: ya29." + "a0AfH6SMC1234567890abcdef",
			"google api: AI" + "zaSyD-1234567890abcdef",
			"Authorization: Bearer eyJ" + "hbGciOiJIUzI1NiJ9.payload.sig",
			"db: postgres://admin:s3cr3tpass@db.example.com:5432/prod",
			"STRIPE_API_KEY=live_abcdef1234567890",
			"MY_APP_SECRET=supersecretvalue123",
			"-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA",
		];
		for (const sample of samples) {
			const hit = detectAccidentalSecret(sample);
			expect(hit, `expected detection for ${sample.slice(0, 24)}`).not.toBeNull();
			expect(hit!).not.toContain("AKIA" + "IOSFODNN7EXAMPLE");
			expect(hit!).not.toContain("sk-proj-");
			expect(hit!).not.toContain("LTAI5t");
			expect(hit!).not.toContain("s3cr3tpass");
		}
		for (const safe of [
			"",
			"Normal issue discussion about auth flow.",
			"sk-this-is-normal-english-prose-with-hyphens",
			"This is a well-known-multi-word-english-phrase in prose.",
			"Bearer token should be passed via header.",
			"OPENAI_API_KEY=${OPENAI_API_KEY}",
		]) {
			expect(detectAccidentalSecret(safe), `unexpected false positive for: ${safe}`).toBeNull();
		}

		// LocalStorage zero-leak scrub
		const draftKey = draftKeyForIssue("I5077-scrub");
		expect(writeDraft(draftKey, "normal draft text")).toBe(true);
		expect(window.localStorage.getItem(draftKey)).toBe("normal draft text");
		expect(writeDraft(draftKey, "oops pasted sk-proj-" + "abcdefghijklmnop123456")).toBe(false);
		expect(window.localStorage.getItem(draftKey)).toBeNull();
		window.localStorage.setItem(draftKey, "postgres://admin:s3cr3tpass@host/db");
		expect(readDraft(draftKey)).toBe("");
		expect(window.localStorage.getItem(draftKey)).toBeNull();

		const secret = "sk-proj-" + "1234567890abcdef123456";
		const ref = createRef<HTMLTextAreaElement>();
		const onSend = vi.fn();

		// 1. Main chat: directs solely to 设置, blocks send until explicit bypass
		act(() => {
			root.render(<ChatComposer textareaRef={ref} draft={secret} issueTag={null} error={null}
				onDraftChange={() => {}} onSend={onSend} />);
		});
		const mainWarn = container.querySelector("[data-secret-warning]")?.textContent ?? "";
		expect(mainWarn).toContain("疑似明文密钥");
		expect(mainWarn).toContain("「设置」");
		expect(mainWarn).not.toContain("密钥输入框");
		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		expect(sendBtn.disabled).toBe(true);
		act(() => sendBtn.click());
		expect(onSend).not.toHaveBeenCalled();
		act(() => container.querySelector<HTMLButtonElement>("[data-secret-bypass]")!.click());
		expect(sendBtn.disabled).toBe(false);
		act(() => sendBtn.click());
		expect(onSend).toHaveBeenCalledTimes(1);

		// 2. Issue thread via ChatPane: directs solely to 设置 and never mentions retired issue secret box
		const store = new SyncStore();
		const plainIssue = makeIssue({ id: "I5077B", title: "普通工单" });
		store.hydrate(makeBootstrap({ openIssues: [plainIssue] }));
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, messages: [], hasMore: false })) as unknown as typeof fetch;

		act(() => {
			root.render(
				<ChatPane
					selectedIssue={plainIssue}
					issueId={plainIssue.id}
					store={store}
					liveLane={new LiveLaneStore()}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		act(() => setTextareaValue(container.querySelector("textarea")!, secret));
		const issueWarn = container.querySelector("[data-secret-warning]")?.textContent ?? "";
		expect(issueWarn).toContain("疑似明文密钥");
		expect(issueWarn).toContain("「设置」");
		expect(issueWarn).not.toContain("密钥输入框");

		// 3. Quick dispatch blocks plaintext secrets and directs solely to 设置
		const qdFetch = vi.fn() as unknown as typeof fetch;
		const qdRes = await dispatchQuickMessage({
			target: { id: "issue:I5077B", kind: "issue", label: "#I5077B", issueId: "I5077B" },
			text: secret,
			store,
			fetchImpl: qdFetch,
		});
		expect(qdRes.ok).toBe(false);
		if (!qdRes.ok) {
			expect(qdRes.message).toContain("疑似明文密钥");
			expect(qdRes.message).toContain("「设置」");
			expect(qdRes.message).not.toContain("密钥输入框");
		}
		expect(qdFetch).not.toHaveBeenCalled();
	});

	it("aligns MemoryAndTimers remove button and confirmation copy without contradictory delete/history wording",
		async () => {
		const fetchImpl = vi.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonRes({ notes: [{ id: "note1", text: "保持极简" }] }))
			.mockResolvedValueOnce(jsonRes({ ok: true }))
			.mockResolvedValueOnce(jsonRes({ notes: [] }));

		await act(async () => root.render(<MemoryAndTimers cardCls="" fetchImpl={fetchImpl} />));
		const summary = Array.from(container.querySelectorAll("summary")).find((el) => el.textContent?.includes("记忆"))!;
		await act(async () => summary.click());
		await flushUntil(() => container.textContent?.includes("保持极简") === true);

		const noteBtn = Array.from(container.querySelectorAll("li button")).find((el) => el.textContent ===
			"保持极简") as HTMLButtonElement;
		await act(async () => noteBtn.click());

		const buttons = Array.from(container.querySelectorAll("button")).map((b) => b.textContent);
		expect(buttons).not.toContain("删除");
		expect(buttons).toContain("移出记忆");

		const removeBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "移出记忆")!;
		await act(async () => removeBtn.click());
		const prompt = document.querySelector("[data-confirm-popover]")?.textContent;
		expect(prompt).toContain("移出记忆");
		expect(prompt).not.toContain("删除");
		expect(prompt).not.toContain("保留在历史记录");
	});

	it("replaces internal ReceiptBadge jargon (已叫醒 / 叫醒 / 你回过) with plain Chinese", () => {
		const now = Date.now();
		act(() => {
			root.render(
				<div>
					<ReceiptBadge variant="pill" receipt={{ deliveredAt: now, readerName: "Master" }} />
					<ReceiptBadge variant="inline" receipt={{ deliveredAt: now - 5_000, wokenAt: now, readerName: "Master" }} />
				</div>,
			);
		});
		const pill = container.querySelector("[data-receipt-pill]")!;
		expect(pill.textContent).toBe("已回复");
		expect(pill.textContent).not.toContain("你回过");

		const woken = container.querySelector("[data-receipt-inline]")!;
		expect(woken.getAttribute("data-receipt-stage")).toBe("woken");
		expect(woken.textContent).toBe("已接收");
		expect(woken.textContent).not.toContain("叫醒");
		expect(woken.getAttribute("title") ?? "").not.toContain("叫醒");
	});

	it("auto-scans local CLI drawer without misplaced 最近操作 tab and keeps CLI list visible after saving", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					settings: {
						rootRuntime: "codex-cli",
						projectRuntime: "codex-cli",
						"desktop.imports": { codingCliIds: ["cli-codex"], primaryCodingCliId: "cli-codex" },
					},
					models: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				return jsonRes({ ok: true, settings: { rootRuntime: "codex-cli", projectRuntime: "codex-cli" }, models: [] });
			}
			if (url.split("?")[0]?.endsWith("/api/onboarding/local-tools")) {
				return jsonRes({
					ok: true,
					platform: "linux",
					codingClis: [
						{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/bin/codex", readiness: "ready",
							credential: { kind: "oauth_session", locator: "codex", uploaded: false } },
						{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/bin/claude", readiness: "ready",
							credential: { kind: "oauth_session", locator: "claude", uploaded: false } },
					],
					localModels: [],
				});
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushUntil(() => container.querySelector("[data-settings-toggle-capabilities]") !== null);

		act(() => container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click());
		await flushUntil(() => container.querySelector('[data-import-primary-cli="cli-codex"]') !== null);

		const drawer = container.querySelector("[data-settings-capabilities-drawer]")!;
		expect(drawer.textContent).not.toContain("最近操作");
		expect(drawer.querySelectorAll('[role="tab"]')).toHaveLength(0);
		expect(drawer.textContent).not.toContain("扫描工具");

		// Saving keeps the CLI list visible alongside the saved confirmation instead of collapsing it
		const saveBtn = Array.from(drawer.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
			b.textContent?.includes("保存并切换到"))!;
		act(() => saveBtn.click());
		await flushUntil(() => drawer.textContent?.includes("已保存选择") === true);
		expect(drawer.querySelector('[data-import-primary-cli="cli-codex"]')).not.toBeNull();
		expect(drawer.querySelector('[data-import-primary-cli="cli-claude-code"]')).not.toBeNull();
	});
});
