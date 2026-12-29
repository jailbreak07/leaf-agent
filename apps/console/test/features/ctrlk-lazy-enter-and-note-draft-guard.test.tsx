// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { act, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushLazy, flushUntil, setFieldValue, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { startRealGatewayHarness, type RealGatewayHarness } from "../helpers/real-gateway.ts";
import type * as CommandPaletteModule from "@/features/settings/CommandPalette.tsx";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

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

function seedSearchableNote(
	gw: RealGatewayHarness,
	row: { id: string; actorId: string; text: string; createdAt: number; scope?: string; topic?: string },
): void {
	const metaStr = JSON.stringify({
		content: row.text,
		systemPin: true,
		scope: row.scope ?? "global",
		topic: row.topic ?? row.id,
		topicSource: "explicit",
		pinnedBy: row.actorId,
		sources: [],
	});
	gw.db.raw
		.prepare(
			`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
			 VALUES (?, ?, 'system', 'note', ?, 10, 0, ?, ?)`,
		)
		.run(row.id, row.actorId, row.text, row.createdAt, metaStr);
	const inserted = gw.queryOne<{ rowid: number }>(`SELECT rowid FROM messages_meta WHERE id = ?`, row.id);
	if (inserted) {
		gw.db.raw
			.prepare(`INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, 'note', ?, ?)`)
			.run(inserted.rowid, row.id, row.actorId, row.text);
	}
}

describe("Ctrl+K lazy-load Enter/navigation capture guard and Settings dirty memory note draft confirmation", () => {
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

	it("blocks Enter (plain and modifier), ArrowUp/ArrowDown, and Tab in capture phase while CommandPalette chunk is lazy-loading so underlying chat drafts never POST /api/say", async () => {
		const sayRequests: unknown[] = [];
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(String(input), window.location.origin);
			if (url.pathname === "/api/say") {
				sayRequests.push(init?.body ? JSON.parse(String(init.body)) : {});
				return jsonRes({ ok: true, id: "msg-accidental" });
			}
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
				epoch: "ep-i5601-lazy-enter",
				seq: 1,
				onboardingDone: true,
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", model: "codex-cli/gpt-5.4", updatedAt: Date.now() }],
				openIssues: [],
			}),
		);
		window.history.replaceState({}, "", "/chat");

		const hold = holdCommandPaletteLazyChunk();
		dom.render(<App />);
		await flushLazy(() => document.querySelector("textarea") !== null);
		const composer = document.querySelector<HTMLTextAreaElement>("textarea")!;
		composer.focus();
		act(() => {
			setTextareaValue(composer, "未完成草稿请勿误发");
		});
		expect(composer.value).toBe("未完成草稿请勿误发");

		// Trigger Ctrl+K while CommandPalette lazy chunk is still suspended
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		expect(document.querySelector("[data-command-palette]")).toBeNull();

		// Buffer "I42" and press Enter + modifier Enter + ArrowUp/ArrowDown/Tab while composer still holds DOM focus
		for (const ch of ["I", "3", "5", "6", "4"]) {
			const ev = new KeyboardEvent("keydown", { key: ch, bubbles: true, cancelable: true });
			act(() => {
				composer.dispatchEvent(ev);
			});
			expect(ev.defaultPrevented).toBe(true);
		}

		let composerSawBlockedKey = false;
		const onComposerKeyDown = () => {
			composerSawBlockedKey = true;
		};
		composer.addEventListener("keydown", onComposerKeyDown);

		for (const blockedInit of [
			{ key: "Enter" },
			{ key: "Enter", shiftKey: true },
			{ key: "Enter", ctrlKey: true },
			{ key: "Enter", metaKey: true },
			{ key: "ArrowDown" },
			{ key: "ArrowUp" },
			{ key: "Tab" },
			{ key: "Tab", shiftKey: true },
		] satisfies KeyboardEventInit[]) {
			const ev = new KeyboardEvent("keydown", { ...blockedInit, bubbles: true, cancelable: true });
			act(() => {
				composer.dispatchEvent(ev);
			});
			expect(ev.defaultPrevented).toBe(true);
		}
		composer.removeEventListener("keydown", onComposerKeyDown);
		expect(composerSawBlockedKey).toBe(false);
		expect(sayRequests).toEqual([]);
		expect(composer.value).toBe("未完成草稿请勿误发");

		// IME composition Enter must remain untouched by the capture layer (and ignored by ChatComposer)
		const imeEnter = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
		act(() => {
			composer.dispatchEvent(imeEnter);
		});
		expect(imeEnter.defaultPrevented).toBe(false);
		expect(sayRequests).toEqual([]);

		// Once CommandPalette chunk resolves, buffered query "I42" populates combobox and underlying draft remains intact
		act(() => {
			hold.release();
		});
		await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);
		const combobox = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
		expect(combobox.value).toBe("I3564");
		expect(composer.value).toBe("未完成草稿请勿误发");
		expect(sayRequests).toEqual([]);
	});

	it("prompts single confirmation without double-prompting when switching notes via Ctrl+K or hash navigation while a memory note draft is dirty, keeping the draft on cancel", async () => {
		const now = Date.now();
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5601-note-guard-",
			seed: (db, paths) => {
				db.raw
					.prepare(
						`INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, status_line, model, work_dir, budget_cents, spent_cents, updated_at)
						 VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'codex-cli/gpt-5.4', ?, 0, 0, ?)`,
					)
					.run(paths.workDir, now);
			},
		});
		activeHarness = gw;

		seedSearchableNote(gw, {
			id: "note1",
			actorId: "agent1",
			text: "# 第一条记忆\nnote_alpha_probe_1111 初始甲正文",
			createdAt: now - 2_000,
			topic: "第一条记忆",
		});
		seedSearchableNote(gw, {
			id: "note2",
			actorId: "agent1",
			text: "# 第二条记忆\nnote_beta_probe_2222 初始乙正文",
			createdAt: now - 1_000,
			topic: "第二条记忆",
		});

		const spiedFetch: typeof fetch = async (input, init) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(raw, gw.baseUrl);
			if (parsed.pathname === "/api/onboarding/status") {
				return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			if (parsed.pathname === "/api/onboarding/cli-models") {
				return jsonRes({ ok: true, models: [] });
			}
			if (parsed.pathname === "/api/onboarding/local-tools") {
				return jsonRes({ ok: true, codingClis: [] });
			}
			return gw.fetch(input, init);
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(spiedFetch);
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.hydrate(boot);

		window.history.replaceState({}, "", "/settings#settings-sec-memory:note1");
		dom.render(<App />);
		await flushLazy(() => {
			const ed = document.querySelector<HTMLTextAreaElement>("#settings-sec-memory textarea");
			return Boolean(ed && ed.value.includes("note_alpha_probe_1111"));
		});

		const findEditor = () => document.querySelector<HTMLTextAreaElement>("#settings-sec-memory textarea");
		const getEditor = () => findEditor()!;
		const selectPaletteNote = async (probe: string, itemId: string) => {
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
			});
			await flushLazy(() => document.querySelector('[data-command-palette] input[role="combobox"]') !== null);
			const input = document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
			act(() => setFieldValue(input, probe));
			await flushUntil(() => document.querySelector(`[data-command-item="${itemId}"]`) !== null);
			act(() => {
				document.querySelector<HTMLElement>(`[data-command-item="${itemId}"]`)!.click();
			});
		};

		// 1. Clean draft: switching note1 -> note2 via Ctrl+K succeeds immediately without confirmation
		await selectPaletteNote("note_beta_probe_2222", "message:note2");
		await flushLazy(() => Boolean(findEditor()?.value.includes("note_beta_probe_2222")));
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(confirmSpy).not.toHaveBeenCalled();

		// 2. Dirty draft + Ctrl+K jump to note1 -> single leave dialog; Cancel preserves dirty draft and current hash
		act(() => {
			setTextareaValue(getEditor(), "未保存的重要笔记修改_切勿静默丢弃");
		});
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		await selectPaletteNote("note_alpha_probe_1111", "message:note1");
		expect(document.querySelectorAll("[data-settings-leave-dialog]")).toHaveLength(1);
		expect(confirmSpy).not.toHaveBeenCalled();
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		act(() => {
			document.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click();
		});
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		// 3. Dirty draft + direct hash navigation (#settings-sec-memory:note1) -> single leave dialog; Cancel restores hash & keeps draft
		act(() => {
			window.history.replaceState(window.history.state, "", "/settings#settings-sec-memory:note1");
			window.dispatchEvent(new Event("hashchange"));
		});
		expect(document.querySelectorAll("[data-settings-leave-dialog]")).toHaveLength(1);
		expect(confirmSpy).not.toHaveBeenCalled();
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		act(() => {
			document.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click();
		});
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		// 4. Non-destructive Ctrl+K jumps (#settings-sec-timers and same-note #settings-sec-memory:note2) do not prompt or wipe dirty draft
		await selectPaletteNote("定时任务", "route:settings-timers");
		await flushLazy(() => document.querySelector<HTMLDetailsElement>("#settings-sec-timers")?.open === true);
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		await selectPaletteNote("note_beta_probe_2222", "message:note2");
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
		expect(getEditor().value).toBe("未保存的重要笔记修改_切勿静默丢弃");

		// 5. Dirty draft + Ctrl+K jump to note1 -> Confirm discards once (never double-prompting) and loads note1
		await selectPaletteNote("note_alpha_probe_1111", "message:note1");
		expect(document.querySelectorAll("[data-settings-leave-dialog]")).toHaveLength(1);
		expect(confirmSpy).not.toHaveBeenCalled();

		act(() => {
			document.querySelector<HTMLButtonElement>("[data-settings-leave-confirm]")!.click();
		});
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(confirmSpy).not.toHaveBeenCalled();
		await flushLazy(() => Boolean(findEditor()?.value.includes("note_alpha_probe_1111")));
		expect(window.location.hash).toBe("#settings-sec-memory:note1");

		// 6. Unsaved brand-new note draft ("新增记忆") is also guarded on hash switch to note2
		const backToListBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("#settings-sec-memory button")).find(
			(b) => b.textContent === "返回列表",
		)!;
		act(() => {
			backToListBtn.click();
		});
		await flushUntil(() => document.querySelector("#settings-sec-memory textarea") === null);

		const addNoteBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("#settings-sec-memory button")).find(
			(b) => b.textContent === "新增记忆",
		)!;
		act(() => {
			addNoteBtn.click();
		});
		await flushUntil(() => document.querySelector("#settings-sec-memory textarea") !== null);
		act(() => {
			setTextareaValue(getEditor(), "新建未保存的记忆草稿");
		});

		act(() => {
			window.history.replaceState(window.history.state, "", "/settings#settings-sec-memory:note2");
			window.dispatchEvent(new Event("hashchange"));
		});
		expect(document.querySelectorAll("[data-settings-leave-dialog]")).toHaveLength(1);
		expect(getEditor().value).toBe("新建未保存的记忆草稿");

		act(() => {
			document.querySelector<HTMLButtonElement>("[data-settings-leave-confirm]")!.click();
		});
		expect(document.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(confirmSpy).not.toHaveBeenCalled();
		await flushLazy(() => Boolean(findEditor()?.value.includes("note_beta_probe_2222")));
		expect(window.location.hash).toBe("#settings-sec-memory:note2");
	});
});
