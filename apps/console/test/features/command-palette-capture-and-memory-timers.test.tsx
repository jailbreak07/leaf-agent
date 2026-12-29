// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import { createColdRecordPreviewLoader } from "@/app/ref-resolvers.ts";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { openRefTarget } from "@/features/workbench/open-ref.ts";
import { act, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushLazy, flushMicrotasks, flushUntil, setFieldValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { type RealGatewayHarness, startRealGatewayHarness } from "../helpers/real-gateway.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import type * as CommandPaletteModule from "@/features/settings/CommandPalette.tsx";

let paletteChunkHold: { promise: Promise<void>; release: () => void } | null = null;

function holdCommandPaletteLazyChunk(): { release: () => void } {
	let releaseFn!: () => void;
	const promise = new Promise<void>((resolve) => {
		releaseFn = () => {
			paletteChunkHold = null;
			resolve();
		};
	});
	paletteChunkHold = { promise, release: releaseFn };
	return { release: releaseFn };
}

vi.mock("@/features/settings/CommandPalette.tsx", async (importOriginal) => {
	const actual = await importOriginal<typeof CommandPaletteModule>();
	return {
		...actual,
		CommandPalette: (props: ComponentProps<typeof actual.CommandPalette>) => {
			if (paletteChunkHold) throw paletteChunkHold.promise;
			return <actual.CommandPalette {...props} />;
		},
	};
});

function seedSearchableMessage(
	gw: RealGatewayHarness,
	row: {
		id: string;
		actorId: string;
		role: string;
		kind: string;
		summary: string;
		createdAt: number;
		meta: Record<string, unknown>;
	},
): void {
	const metaStr = JSON.stringify(row.meta);
	gw.db.raw
		.prepare(
			`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
			 VALUES (?, ?, ?, ?, ?, 10, 0, ?, ?)`,
		)
		.run(row.id, row.actorId, row.role, row.kind, row.summary, row.createdAt, metaStr);
	const inserted = gw.queryOne<{ rowid: number }>(`SELECT rowid FROM messages_meta WHERE id = ?`, row.id);
	if (inserted) {
		const fullText = `${row.summary} ${typeof row.meta.content === "string" ? row.meta.content : ""}`.trim();
		gw.db.raw
			.prepare(`INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, ?, ?, ?)`)
			.run(inserted.rowid, row.id, row.kind, row.actorId, fullText);
	}
}

describe(
	"Ctrl+K lazy capture Esc/401/re-entry/IME guards, sub-agent & note routing, memory scope/re-pin, and timer # links",
	() => {
	let dom: DomHarness;
	let activeHarness: RealGatewayHarness | null = null;

	beforeEach(() => {
		paletteChunkHold = null;
		localStorage.clear();
		coldCache.clear();
		window.history.replaceState({}, "", "/");
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
				this.setAttribute("open", "");
			});
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
				this.removeAttribute("open");
			});
		}
		dom = createDomHarness();
	});

	afterEach(async () => {
		if (paletteChunkHold) paletteChunkHold.release();
		dom.unmount();
		syncEngine.stop();
		syncStore.reset();
		if (activeHarness) {
			await activeHarness.cleanup();
			activeHarness = null;
		}
		localStorage.clear();
		coldCache.clear();
		window.history.replaceState({}, "", "/");
		vi.restoreAllMocks();
	});

	it(
		"releases Ctrl+K lazy-load window capture on Escape and 401 LoginGate transition, ignores IME " +
			"composition, and keeps combobox unlocked on [data-rail-search] re-entry",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(String(input), window.location.origin);
			if (url.pathname === "/api/onboarding/status") {
				return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			if (url.pathname === "/api/feed") {
				return jsonRes({ at: Date.now(), feed: [], issues: [], quotes: {} });
			}
			if (url.pathname === "/api/artifacts") {
				return jsonRes({ items: [] });
			}
			if (url.pathname === "/api/issues") {
				return jsonRes({ issues: [] });
			}
			if (url.pathname === "/api/search") {
				return jsonRes({ hits: [] });
			}
			return jsonRes({ ok: true, settings: {}, pools: [], breakdown: [], destinations: [] });
		});

		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.hydrate(
			makeBootstrap({
				epoch: "ep-i5513",
				seq: 1,
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
				openIssues: [],
			}),
		);
		window.history.replaceState({}, "", "/chat");

		// Hold CommandPalette lazy chunk so paletteOpenRef=true && !paletteMountedRef stays active
		const hold1 = holdCommandPaletteLazyChunk();
		dom.render(<App />);
		await flushLazy(() => document.querySelector("textarea") !== null);
		const composer = document.querySelector<HTMLTextAreaElement>("textarea")!;
		composer.focus();

		// 1. Trigger Ctrl+K while CommandPalette chunk is suspended
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		expect(document.querySelector("[data-command-palette]")).toBeNull();

		// 1a. IME composition events (isComposing: true or keyCode: 229) must NEVER be intercepted or preventDefault'd
		let composerSawImeComposing = false;
		let composerSawIme229 = false;
		composer.addEventListener("keydown", () => { composerSawImeComposing = true; }, { once: true });
		const imeEv1 = new KeyboardEvent("keydown", { key: "n", isComposing: true, bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(imeEv1); });
		expect(imeEv1.defaultPrevented).toBe(false);
		expect(composerSawImeComposing).toBe(true);

		composer.addEventListener("keydown", () => { composerSawIme229 = true; }, { once: true });
		const imeEv2 = new KeyboardEvent("keydown", { key: "i", keyCode: 229, bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(imeEv2); });
		expect(imeEv2.defaultPrevented).toBe(false);
		expect(composerSawIme229).toBe(true);

		// Non-IME key during pending lazy load IS buffered by the capture layer
		const bufferedKey = new KeyboardEvent("keydown", { key: "q", bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(bufferedKey); });
		expect(bufferedKey.defaultPrevented).toBe(true);

		// 1b. Pressing Escape while CommandPalette chunk is still suspended releases capture immediately
		const escPending = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(escPending); });
		expect(escPending.defaultPrevented).toBe(true);

		let composerSawChar = false;
		let composerSawBackspace = false;
		composer.addEventListener("keydown", () => { composerSawChar = true; }, { once: true });
		const afterEscChar = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(afterEscChar); });
		expect(afterEscChar.defaultPrevented).toBe(false);
		expect(composerSawChar).toBe(true);

		composer.addEventListener("keydown", () => { composerSawBackspace = true; }, { once: true });
		const afterEscBs = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
		act(() => { composer.dispatchEvent(afterEscBs); });
		expect(afterEscBs.defaultPrevented).toBe(false);
		expect(composerSawBackspace).toBe(true);

		// 1c. Re-trigger Ctrl+K while still suspended, then hit 401 -> LoginGate password input must NOT be hijacked
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		act(() => {
			syncStore.setAuthState({ checked: true, authenticated: false, reason: "登录状态已失效，请重新登录" });
		});
		await flushUntil(() => document.querySelector('input[name="password"]') !== null);
		const passInput = document.querySelector<HTMLInputElement>('input[name="password"]')!;
		let passSawKey = false;
		let passSawBackspace = false;
		passInput.addEventListener("keydown", () => { passSawKey = true; }, { once: true });
		const passChar = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true });
		act(() => { passInput.dispatchEvent(passChar); });
		expect(passChar.defaultPrevented).toBe(false);
		expect(passSawKey).toBe(true);

		passInput.addEventListener("keydown", () => { passSawBackspace = true; }, { once: true });
		const passBs = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
		act(() => { passInput.dispatchEvent(passBs); });
		expect(passBs.defaultPrevented).toBe(false);
		expect(passSawBackspace).toBe(true);

		// 2. Restore authenticated session, release CommandPalette chunk, open palette, and re-click [data-rail-search]
		act(() => {
			hold1.release();
			syncStore.setAuthState({ checked: true, authenticated: true });
		});
		await flushLazy(() => document.querySelector("[data-inbox-expand]") !== null);
		act(() => { document.querySelector<HTMLButtonElement>("[data-inbox-expand]")!.click(); });
		const railSearchBtn = document.querySelector<HTMLButtonElement>("[data-rail-search]")!;
		act(() => { railSearchBtn.click(); });
		await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);

		const combobox = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
		expect(combobox.value).toBe("");

		// Blur combobox, then click [data-rail-search] again while palette is ALREADY mounted & open
		railSearchBtn.focus();
		act(() => { railSearchBtn.click(); });
		expect(document.activeElement).toBe(combobox);

		let comboboxSawKey = false;
		let comboboxSawBs = false;
		combobox.addEventListener("keydown", () => { comboboxSawKey = true; }, { once: true });
		const reEntryChar = new KeyboardEvent("keydown", { key: "m", bubbles: true, cancelable: true });
		act(() => { combobox.dispatchEvent(reEntryChar); });
		expect(reEntryChar.defaultPrevented).toBe(false);
		expect(comboboxSawKey).toBe(true);

		combobox.addEventListener("keydown", () => { comboboxSawBs = true; }, { once: true });
		const reEntryBs = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
		act(() => { combobox.dispatchEvent(reEntryBs); });
		expect(reEntryBs.defaultPrevented).toBe(false);
		expect(comboboxSawBs).toBe(true);
	});

	it(
		"routes Ctrl+K sub-agent messages (with feed_seq) to /conversations/:actorId without main-feed " +
			"error, routes notes to expanded Settings memory editor, and expands Settings timers card",
		async () => {
		const now = Date.now();
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5474-routing-",
			seed: (db, paths) => {
				db.raw
					.prepare(
						"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
							"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
							"\t\t\t\t\t\t VALUES\n" +
							"\t\t\t\t\t\t   ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'agy-cli/default', " +
							"?, 0, 0, ?),\n" +
							"\t\t\t\t\t\t   ('del-worker-42', 'worker', '检索排查子助手', 'agent1', NULL, 'exited', NULL, NULL, " +
							"'agy-cli/default', ?, 0, 0, ?)",
					)
					.run(paths.workDir, now, paths.workDir, now);
			},
		});
		activeHarness = gw;

		// Seed sub-agent report/say message (projected with feed_seq = rowid by /api/search?view=console)
		seedSearchableMessage(gw, {
			id: "msg-sub-42",
			actorId: "del-worker-42",
			role: "assistant",
			kind: "say",
			summary: "subagent_anchor_probe_9876 已定位子助手独立执行结论",
			createdAt: now - 2_000,
			meta: { kind: "report", content: "subagent_anchor_probe_9876 已定位子助手独立执行结论" },
		});
		// Seed pinned memory note with multi-role JSON scope
		seedSearchableMessage(gw, {
			id: "note7",
			actorId: "agent1",
			role: "system",
			kind: "note",
			summary: "# 隔离数据库红线\nmemory_note_probe_7788 严禁工作树直连正式库",
			createdAt: now - 1_000,
			meta: {
				content: "# 隔离数据库红线\nmemory_note_probe_7788 严禁工作树直连正式库",
				systemPin: true,
				scope: '[{"roles":["root","worker"]}]',
				topic: "隔离数据库红线",
				topicSource: "explicit",
				pinnedBy: "agent1",
				sources: [],
			},
		});

		// Verify real /api/search indeed projects feed_seq > 0 on the sub-agent hit and message_kind="note" on note7
		const subSearch = await apiFetch<{ hits: Array<{ id: string; actor_id?: string; feed_seq?: number }> }>(
			"/api/search?q=subagent_anchor_probe_9876&scope=issues,messages,inbox,deliverables&view=console",
			{ fetchImpl: gw.fetch },
		);
		expect(subSearch.hits.find((h) => h.id === "msg-sub-42")?.feed_seq).toBeGreaterThan(0);

		const mainAroundRequests: string[] = [];
		const spiedFetch: typeof fetch = async (input, init) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(raw, gw.baseUrl);
			if (parsed.pathname === "/api/feed" && parsed.searchParams.get("scope") === "main" &&
				parsed.searchParams.has("around")) {
				mainAroundRequests.push(parsed.search);
			}
			if (parsed.pathname === "/api/onboarding/status") {
				return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			if (parsed.pathname === "/api/onboarding/cli-models") {
				return jsonRes({ ok: true, models: [] });
			}
			if (parsed.pathname === "/api/onboarding/local-tools") {
				return jsonRes({ ok: true, tools: {} });
			}
			return gw.fetch(input, init);
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(spiedFetch);
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.hydrate(boot);

		dom.render(<App />);
		await flushLazy(() => document.querySelector("[data-inbox-expand]") !== null);

		// 1. Open Ctrl+K -> search sub-agent message -> click -> navigates to /conversations/del-worker-42 with ZERO
		// main-feed around lookup or red error
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);
		const input1 = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
		act(() => setFieldValue(input1, "subagent_anchor_probe_9876"));
		await flushUntil(() => document.querySelector('[data-command-item="message:msg-sub-42"]') !== null);

		act(() => { document.querySelector<HTMLElement>('[data-command-item="message:msg-sub-42"]')!.click(); });
		await flushUntil(() => window.location.pathname === "/conversations/del-worker-42");
		expect(window.location.pathname).toBe("/conversations/del-worker-42");
		expect(mainAroundRequests).toEqual([]);
		expect(document.body.textContent).not.toContain("未能定位这条历史消息");

		// 2. Open Ctrl+K -> search note7 -> renders "笔记" badge (not "对话") -> click -> opens /
		// settings#settings-sec-memory:note7, auto-expands Memory card & loads note7 editor
		await flushLazy(() => document.querySelector("[data-chat-page-shell]") !== null);
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);
		const input2 = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
		act(() => setFieldValue(input2, "memory_note_probe_7788"));
		await flushUntil(() => document.querySelector('[data-command-item="message:note7"]') !== null);

		const noteItem = document.querySelector<HTMLElement>('[data-command-item="message:note7"]')!;
		expect(noteItem.textContent).toContain("笔记");
		expect(noteItem.textContent).not.toContain("对话");

		act(() => { noteItem.click(); });
		await flushLazy(() => {
			const editor = document.querySelector<HTMLTextAreaElement>("#settings-sec-memory textarea");
			return Boolean(editor && editor.value.includes("memory_note_probe_7788"));
		});
		expect(window.location.pathname).toBe("/settings");
		expect(window.location.hash).toBe("#settings-sec-memory:note7");
		expect(document.querySelector<HTMLDetailsElement>("#settings-sec-memory-card")?.open).toBe(true);
		expect(document.querySelector('[data-note-scope="note7"]')?.textContent).toBe("主助手与子助手");

		// 3. Open Ctrl+K -> search "定时任务" -> click route:settings-timers -> auto-expands #settings-sec-timers
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);
		const input3 = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
		act(() => setFieldValue(input3, "定时任务"));
		await flushUntil(() => document.querySelector('[data-command-item="route:settings-timers"]') !== null);
		act(() => { document.querySelector<HTMLElement>('[data-command-item="route:settings-timers"]')!.click(); });
		await flushLazy(() => document.querySelector<HTMLDetailsElement>("#settings-sec-timers")?.open === true);
		expect(window.location.hash).toBe("#settings-sec-timers");
	});

	it(
		"displays natural Chinese visibility scopes (zero raw JSON), recovers unpinned notes with " +
			"one-click re-pin preserving worker ownership/scope, and links timer # to issues",
		async () => {
		const now = Date.now();
		const futureAt = now + 3_600_000;
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5474-memory-timers-",
			seed: (db, paths) => {
				db.raw
					.prepare(
						"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
							"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
							"\t\t\t\t\t\t VALUES\n" +
							"\t\t\t\t\t\t   ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'agy-cli/default', " +
							"?, 0, 0, ?),\n" +
							"\t\t\t\t\t\t   ('del-worker-dead', 'worker', '已结束子助手', 'agent1', NULL, 'exited', NULL, NULL, " +
							"'agy-cli/default', ?, 0, 0, ?)",
					)
					.run(paths.workDir, now, paths.workDir, now);

				// Seed pinned notes across global, root+worker JSON scope, root-only JSON scope, and targeted worker scope
				db.raw
					.prepare(
						`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
						 VALUES
						   ('note1', 'agent1', 'system', 'note', '# 全局规范', 10, 0, ?, ?),
						   ('note2', 'del-worker-dead', 'system', 'note', '# 协作红线', 10, 0, ?, ?),
						   ('note3', 'agent1', 'system', 'note', '# 主控备忘', 10, 0, ?, ?),
						   ('note4', 'del-worker-dead', 'system', 'note', '# 专项约束', 10, 0, ?, ?)`,
					)
					.run(
						now - 400,
						JSON.stringify({ content: "# 全局规范\n所有环境统一执行", systemPin: true, scope: "global", pinnedBy: "agent1" }),
						now - 300,
						JSON.stringify({
							content: "# 协作红线\n子助手与主助手共同遵守",
							systemPin: true,
							scope: '[{"roles":["root","worker"]}]',
							topic: "协作红线专题",
							topicSource: "explicit",
							pinnedBy: "del-worker-dead",
						}),
						now - 200,
						JSON.stringify({ content: "# 主控备忘\n仅主对话参考", systemPin: true, scope: '[{"roles":["root"]}]', pinnedBy: "agent1" }),
						now - 100,
						JSON.stringify({ content: "# 专项约束\n仅特定子助手可见", systemPin: true, scope: "actor:del-worker-dead",
							pinnedBy: "del-worker-dead" }),
					);

				// Seed scheduled issue-linked inbox alarm timer with ref_id = ''
				db.raw
					.prepare(
						`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
						 VALUES ('agent1', 'agent1', 'alarm', 'I5474', ?, 'now', ?, ?)`,
					)
					.run(JSON.stringify({ text: "复查回归测试与产物状态", to: ["agent1"] }), futureAt, now);
			},
		});
		activeHarness = gw;

		await apiFetch("/api/issues", {
			method: "POST",
			body: { id: "I5474", num: 5474, title: "记忆与定时器关联工单修复", body: "工单详情正文" },
			fetchImpl: gw.fetch,
		});

		// Verify /api/timers includes refId: ""
		const timersData = await apiFetch<{ timers: Array<{ id: string; refId?: string | null;
			text: string }> }>("/api/timers", {
			fetchImpl: gw.fetch,
		});
		expect(timersData.timers).toHaveLength(1);
		expect(timersData.timers[0]?.refId).toBe("I5474");

		const fastGwFetch: typeof fetch = async (input, init) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(raw, gw.baseUrl);
			if (parsed.pathname === "/api/onboarding/status") {
				return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			if (parsed.pathname === "/api/onboarding/cli-models") {
				return jsonRes({ ok: true, models: [] });
			}
			if (parsed.pathname === "/api/onboarding/local-tools") {
				return jsonRes({ ok: true, tools: {} });
			}
			return gw.fetch(input, init);
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(fastGwFetch);
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.hydrate(boot);

		window.history.replaceState({}, "", "/settings#settings-sec-memory");
		dom.render(<App />);
		await flushLazy(() => document.querySelector('[data-note-scope="note1"]') !== null);

		// 1. Human-readable Chinese scope labels (zero raw JSON leaked anywhere!)
		const memCard = document.querySelector<HTMLElement>("#settings-sec-memory")!;
		expect(memCard.querySelector('[data-note-scope="note1"]')?.textContent).toBe("全局可见");
		expect(memCard.querySelector('[data-note-scope="note2"]')?.textContent).toBe("主助手与子助手");
		expect(memCard.querySelector('[data-note-scope="note3"]')?.textContent).toBe("仅主对话");
		expect(memCard.querySelector('[data-note-scope="note4"]')?.textContent).toBe("指定子助手（已结束）");
		expect(memCard.textContent).not.toContain('[{"roles"');
		expect(memCard.textContent).not.toContain("actor:del-worker-dead");

		// 2. Unpin worker-authored note2 ("移出记忆") -> find it in "已移出（历史笔记）" -> one-click "重新加入记忆"
		const note2Btn = Array.from(memCard.querySelectorAll("li button")).find((b) => b.textContent ===
			"协作红线") as HTMLButtonElement;
		act(() => { note2Btn.click(); });
		await flushUntil(() => memCard.querySelector("textarea") !== null);

		const removeBtn = Array.from(memCard.querySelectorAll("button")).find((b) => b.textContent ===
			"移出记忆") as HTMLButtonElement;
		act(() => { removeBtn.click(); });
		act(() => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
		await flushUntil(
			() =>
				memCard.querySelector("textarea") === null &&
				memCard.querySelector("[data-toggle-unpinned-notes]") !== null &&
				memCard.querySelector('[data-note-scope="note2"]') === null,
		);

		// Toggle "已移出（历史笔记） (1)"
		const toggleUnpinnedBtn = memCard.querySelector<HTMLButtonElement>("[data-toggle-unpinned-notes]")!;
		expect(toggleUnpinnedBtn.textContent).toContain("已移出（历史笔记） (1)");
		act(() => { toggleUnpinnedBtn.click(); });
		await flushUntil(() => memCard.querySelector('[data-unpinned-note="note2"]') !== null);
		expect(memCard.querySelector('[data-unpinned-note-scope="note2"]')?.textContent).toBe("主助手与子助手");

		// Click "重新加入记忆" directly from unpinned list
		act(() => { memCard.querySelector<HTMLButtonElement>('[data-repin-note="note2"]')!.click(); });
		await flushUntil(() => memCard.querySelector('[data-note-scope="note2"]') !== null);
		expect(memCard.querySelector('[data-note-scope="note2"]')?.textContent).toBe("主助手与子助手");
		expect(memCard.querySelector('[data-unpinned-note="note2"]')).toBeNull();

		// Verify SQLite preserved worker actor_id, normalized scope, and explicit topic on re-pin
		const repinnedRow = gw.queryOne<{ actor_id: string; meta: string }>(
			`SELECT actor_id, meta FROM messages_meta WHERE id = 'note2'`);
		expect(repinnedRow?.actor_id).toBe("del-worker-dead");
		const repinnedMeta = JSON.parse(repinnedRow!.meta) as Record<string, unknown>;
		expect(repinnedMeta.systemPin).toBe(true);
		expect(repinnedMeta.scope).toBe('[{"roles":["root","worker"]}]');
		expect(repinnedMeta.topic).toBe("协作红线专题");

		// Also verify opening an unpinned note in the draft editor and re-pinning from draft view
		const note3Btn = Array.from(memCard.querySelectorAll("li button")).find((b) => b.textContent ===
			"主控备忘") as HTMLButtonElement;
		act(() => { note3Btn.click(); });
		await flushUntil(() => memCard.querySelector("textarea") !== null);
		act(() => { (Array.from(memCard.querySelectorAll("button")).find((b) => b.textContent ===
			"移出记忆") as HTMLButtonElement).click(); });
		act(() => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
		await flushUntil(() => memCard.querySelector('[data-unpinned-note="note3"]') !== null);
		act(() => { memCard.querySelector<HTMLButtonElement>('[data-unpinned-note="note3"] button')!.click(); });
		await flushUntil(() => memCard.querySelector("textarea") !== null && memCard.querySelector(
			'[data-repin-note="note3"]') !== null);
		expect(memCard.textContent).toContain("已移出（历史笔记）");
		act(() => { memCard.querySelector<HTMLButtonElement>('[data-repin-note="note3"]')!.click(); });
		await flushUntil(() => memCard.querySelector('[data-note-scope="note3"]') !== null);
		expect(memCard.querySelector('[data-note-scope="note3"]')?.textContent).toBe("仅主对话");

		// 3. Open Timers card -> verify # tag & cancel confirm -> click # navigates directly to /issue
		const timersDetails = document.querySelector<HTMLDetailsElement>("#settings-sec-timers")!;
		act(() => { timersDetails.querySelector("summary")!.click(); });
		await flushUntil(() => timersDetails.querySelector('[data-timer-issue="I5474"]') !== null);

		const issueTag = timersDetails.querySelector<HTMLAnchorElement>('[data-timer-issue="I5474"]')!;
		expect(issueTag.textContent).toBe("#I5474");
		expect(issueTag.getAttribute("href")).toBe("/issue/I5474");

		const cancelTimerBtn = Array.from(timersDetails.querySelectorAll("li button")).find((b) =>
			b.textContent === "取消") as HTMLButtonElement;
		act(() => { cancelTimerBtn.click(); });
		expect(timersDetails.textContent).toContain("将取消：#I5474");

		act(() => { issueTag.click(); });
		await flushUntil(() => window.location.pathname === "/issue/I5474");
		expect(window.location.pathname).toBe("/issue/I5474");
	});

	it(
		"openRefTarget handles numeric and slugged note refs, and createColdRecordPreviewLoader falls " +
			"back to /api/notes/:id on 404",
		async () => {
		const selectIssue = vi.fn();
		const openArtifacts = vi.fn();

		expect(openRefTarget("note7", { selectIssue, openArtifacts })).toBe(true);
		expect(openArtifacts).toHaveBeenLastCalledWith([
			{ id: "record:note7", kind: "record", label: "笔记 #7", recordId: "note7" },
		]);

		expect(openRefTarget("note-arch-rule", { selectIssue, openArtifacts })).toBe(true);
		expect(openArtifacts).toHaveBeenLastCalledWith([
			{ id: "record:note-arch-rule", kind: "record", label: "笔记 note-arch-rule", recordId: "note-arch-rule" },
		]);

		expect(openRefTarget("mem-legacy-1", { selectIssue, openArtifacts })).toBe(true);
		expect(openArtifacts).toHaveBeenLastCalledWith([
			{ id: "record:mem-legacy-1", kind: "record", label: "笔记 mem-legacy-1", recordId: "mem-legacy-1" },
		]);

		expect(openRefTarget("note:custom.1", { selectIssue, openArtifacts })).toBe(true);
		expect(openArtifacts).toHaveBeenLastCalledWith([
			{ id: "record:custom.1", kind: "record", label: "笔记 custom.1", recordId: "custom.1" },
		]);

		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(String(input), window.location.origin);
			if (url.pathname === "/api/record/note77") {
				return jsonRes({ code: "NOT_FOUND", error: "Record not found" }, 404);
			}
			if (url.pathname === "/api/notes/note77") {
				return jsonRes({
					note: {
						id: "note77",
						actor_id: "agent1",
						text: "# 长期记忆标题\n来自 /api/notes 回退读取的完整内容",
						summary: "# 长期记忆标题",
						sources: [],
						trace_id: null,
						created_at: 1_765_000_000_000,
					},
				});
			}
			return jsonRes({ error: "unexpected" }, 500);
		});

		const loader = createColdRecordPreviewLoader(new ColdCache());
		const preview = await loader("note77");
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(preview).toMatchObject({
			id: "note77",
			expired: false,
		});
		expect(preview?.summary).toContain("来自 /api/notes 回退读取的完整内容");
		await flushMicrotasks();
	});
});
