// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";

describe("VirtualList upward prepend scroll-anchor stability", () => {
	function mockScrollMetrics(
		scrollEl: HTMLDivElement,
		getScrollHeight: () => number,
		clientHeight: number,
	) {
		let top = 0;
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => clientHeight });
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: getScrollHeight });
		Object.defineProperty(scrollEl, "scrollTop", {
			configurable: true,
			get: () => top,
			set: (v: number) => {
				const maxTop = Math.max(0, getScrollHeight() - clientHeight);
				top = Math.max(0, Math.min(maxTop, v));
			},
		});
		scrollEl.scrollTo = options => { if (typeof options === "object") scrollEl.scrollTop = options.top!; };
		scrollEl.getBoundingClientRect = () =>
			({
				width: 320,
				height: clientHeight,
				top: 0,
				left: 0,
				right: 320,
				bottom: clientHeight,
				x: 0,
				y: 0,
				toJSON() {},
			}) as DOMRect;
	}

	describe("VirtualList prepend scroll-anchor scoping", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			viewMemory.scroll.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			viewMemory.scroll.clear();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		function observeResizes() {
			const resize = new Map<Element, () => void>();
			vi.stubGlobal("ResizeObserver", class {
				constructor(private callback: ResizeObserverCallback) {}
				observe(target: Element) { resize.set(target, () => this.callback([{ target } as ResizeObserverEntry], this)); }
				unobserve(target: Element) { resize.delete(target); }
				disconnect() {}
			});
			return resize;
		}

		it("updates the jump button as content resizes without moving a reader in a short viewport", async () => {
			const resize = observeResizes();
			const render = (items: string[]) => act(() => root.render(
				<VirtualList items={items} getKey={id => id} renderItem={id => id} stickToBottom initialViewportHeight={360} />
			));
			render([]);
			const el = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			let height = 1440;
			mockScrollMetrics(el, () => height, 360);
			render(Array.from({ length: 20 }, (_, i) => String(i)));
			act(() => {
				el.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true }));
				el.scrollTop -= 10;
				el.dispatchEvent(new Event("scroll"));
			});
			const top = el.scrollTop;
			const resizeTo = async (distance: number) => {
				height = top + el.clientHeight + distance;
				await act(async () => {
					resize.get(el.lastElementChild!)!();
					await new Promise(requestAnimationFrame);
				});
				expect(el.scrollTop).toBe(top);
				return container.querySelector("[data-jump-latest]");
			};
			expect(await resizeTo(90)).toBeNull();
			const button = await resizeTo(91);
			expect(button).not.toBeNull();
			expect(await resizeTo(89)).toBe(button);
			expect(await resizeTo(37)).toBe(button);
			expect(await resizeTo(36)).toBeNull();
			expect(await resizeTo(37)).toBeNull();
		});

		it("holds the same text in view when older rows resize during upward scrolling", () => {
			const resize = observeResizes();
			const rows = Array.from({ length: 80 }, (_, i) => String(i));
			const renderItem = vi.fn((id: string) => <button aria-expanded="false">{id}</button>);
			const render = (items: string[]) => act(() => root.render(
				<VirtualList items={items} getKey={id => id} renderItem={renderItem} stickToBottom initialViewportHeight={360} />
			));
			render([]);
			const el = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(el, () => parseFloat((el.lastElementChild as HTMLElement)?.style.height || "0"), 360);
			const scrollUp = (top: number) => act(() => {
				el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
				el.scrollTop = top;
				el.dispatchEvent(new Event("scroll"));
			});
			const measure = (id: string, height: number) => {
				const row = el.querySelector<HTMLElement>(`[data-row-key="${id}"]`)!;
				row.getBoundingClientRect = () => new DOMRect(0, 0, 320, height);
				act(() => resize.get(row)!());
			};
			render(rows.slice(40));
			scrollUp(60);
			renderItem.mockClear();
			render(rows);
			// Measuring the new first page at the old offset would invalidate the prepend delta before paint.
			expect(renderItem).not.toHaveBeenCalledWith("0", 0);
			expect(el.scrollTop).toBe(40 * 72 + 60);
			measure("39", 200);
			expect(el.scrollTop).toBe(39 * 72 + 200 + 60);
			scrollUp(el.scrollTop - 40);
			measure("39", 480);
			expect(el.scrollTop).toBe(39 * 72 + 480 + 20);
			measure("40", 320); // The partially visible row itself must not shift the viewport.
			expect(el.scrollTop).toBe(39 * 72 + 480 + 20);

			// An explicit expansion above the clicked control moves that control
			// inside a long row. Keep it at the same point on the screen.
			const row = el.querySelector<HTMLElement>('[data-row-key="40"]')!;
			const toggle = row.querySelector("button")!;
			let top = 292;
			toggle.getBoundingClientRect = () => new DOMRect(0, top, 80, 28);
			const before = el.scrollTop;
			act(() => toggle.click());
			top += 400;
			measure("40", 720);
			expect(el.scrollTop).toBe(before + 400);
			measure("40", 824);
			expect(el.scrollTop).toBe(before + 400);
			scrollUp(el.scrollTop - 10);
			const anchorTop = el.scrollTop;
			render(rows.slice(10));
			expect(el.scrollTop).toBe(anchorTop - 10 * 72);
		});

		it("detaches on a small upward movement or disclosure and sticks again only on return", () => {
			const history = vi.fn(), rows = Array.from({ length: 40 }, (_, i) => String(i));
			const render = (items: string[]) => act(() => root.render(
				<VirtualList items={items} getKey={id => id} renderItem={id => <button aria-expanded="false">{id}</button>}
					stickToBottom initialViewportHeight={360} onHistoryViewingChange={history} />
			));
			render([]);
			const el = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(el, () => parseFloat((el.lastElementChild as HTMLElement)?.style.height || "0"), 360);
			render(rows);
			const move = (delta: number) => act(() => {
				el.dispatchEvent(new WheelEvent("wheel", { deltaY: delta, bubbles: true }));
				el.scrollTop += delta;
				el.dispatchEvent(new Event("scroll"));
			});
			move(-10);
			expect(history).toHaveBeenLastCalledWith(true);
			const position = el.scrollTop;
			render([...rows, "next"]);
			expect(el.scrollTop).toBe(position);
			move(50);
			expect(history).toHaveBeenLastCalledWith(true);
			move(15);
			expect(history).toHaveBeenLastCalledWith(false);
			const disclosure = el.querySelector<HTMLButtonElement>("[aria-expanded]")!;
			act(() => disclosure.click());
			expect(history).toHaveBeenLastCalledWith(true);
		});

		it("detaches on a direct upward scroll even after interaction signals expire", () => {
			const rows = Array.from({ length: 40 }, (_, i) => String(i));
			act(() => root.render(
				<VirtualList items={rows} getKey={id => id} renderItem={id => id} stickToBottom initialViewportHeight={360} />,
			));
			const el = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(el, () => rows.length * 72, 360);
			const bottom = rows.length * 72 - 360;
			act(() => { el.scrollTop = bottom; el.dispatchEvent(new Event("scroll")); });
			const readerTop = bottom - 450;
			act(() => { el.scrollTop = readerTop; el.dispatchEvent(new Event("scroll")); });
			expect(el.scrollTop).toBe(readerTop);
			act(() => root.render(
				<VirtualList items={[...rows, "new"]} getKey={id => id} renderItem={id => id} stickToBottom initialViewportHeight={360} />,
			));
			expect(el.scrollTop).toBe(readerTop);
		});

		it(
			"top-down VirtualList (stickToBottom=false, no onReachTop) keeps scrollTop=0 and renders new index-0 items visibly",
			() => {
			const ROW_H = 72;
			const VIEWPORT_H = 360;
			let items: string[] = [];

			const renderList = (list: string[]) => {
				act(() => {
					root.render(
						<VirtualList
							items={list}
							getKey={(id) => id}
							renderItem={(id) => <div data-testid={`row-${id}`}>{id}</div>}
							estimateSize={ROW_H}
							overscan={1}
							initialViewportHeight={VIEWPORT_H}
							scrollKey="inbox:pending"
							persistScroll
						/>,
					);
				});
			};

			renderList(items);
			const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(scrollEl, () => items.length * ROW_H, VIEWPORT_H);

			items = Array.from({ length: 20 }, (_, i) => `I${String(20 - i).padStart(3, "0")}`);
			renderList(items);
			expect(scrollEl.scrollTop).toBe(0);

			// Simulate SSE arrival of a new pending issue at index 0
			items = ["I021", ...items];
			renderList(items);

			expect(scrollEl.scrollTop).toBe(0);
			expect(viewMemory.scroll.get("inbox:pending")).toBeUndefined();
			const firstRow = container.querySelector<HTMLElement>('[data-row-key="I021"]');
			expect(firstRow).not.toBeNull();
			expect(firstRow?.dataset.index).toBe("0");
			expect(firstRow?.style.top).toBe("0px");

			// Second consecutive SSE prepend at index 0 also stays pinned at top
			items = ["I022", ...items];
			renderList(items);

			expect(scrollEl.scrollTop).toBe(0);
			const newestRow = container.querySelector<HTMLElement>('[data-row-key="I022"]');
			expect(newestRow).not.toBeNull();
			expect(newestRow?.dataset.index).toBe("0");
			expect(newestRow?.style.top).toBe("0px");
		});

		it(
			"bottom-up VirtualList (stickToBottom=true, scrolled up) preserves scroll anchor and syncs " +
				"TanStack Virtual offset on older prepend",
			() => {
			const ROW_H = 72;
			const VIEWPORT_H = 360;
			let items: string[] = [];

			const renderList = (list: string[]) => {
				act(() => {
					root.render(
						<VirtualList
							items={list}
							getKey={(id) => id}
							renderItem={(id) => <div data-testid={`row-${id}`}>{id}</div>}
							estimateSize={ROW_H}
							overscan={1}
							initialViewportHeight={VIEWPORT_H}
							stickToBottom
							scrollKey="chat:history"
						/>,
					);
				});
			};

			renderList(items);
			const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(scrollEl, () => items.length * ROW_H, VIEWPORT_H);

			items = Array.from({ length: 30 }, (_, i) => `msg-${i + 20}`);
			renderList(items);

			// User scrolls up from bottom so stickToBottom detaches (stuckRef=false)
			act(() => {
				scrollEl.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -400 }));
				scrollEl.scrollTop = 144;
				scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
			});
			expect(scrollEl.scrollTop).toBe(144);
			expect(container.querySelector('[data-row-key="msg-22"]')).not.toBeNull();

			// Prepend 5 older history items at index 0 (delta = 5 * 72 = 360)
			const older = Array.from({ length: 5 }, (_, i) => `msg-${i + 15}`);
			items = [...older, ...items];
			renderList(items);

			// Scroll anchor shifts by delta (144 + 360 = 504) and virtualizer syncs synchronously
			expect(scrollEl.scrollTop).toBe(504);
			expect(container.querySelector('[data-row-key="msg-22"]')).not.toBeNull();
			expect(container.querySelector('[data-row-key="msg-26"]')).not.toBeNull();
			expect(container.querySelector('[data-row-key="msg-15"]')).toBeNull();
		});

		it(
			"history-prepend VirtualList (stickToBottom=false, onReachTop provided) preserves scroll " +
				"anchor and syncs virtualizer offset",
			() => {
			const ROW_H = 72;
			const VIEWPORT_H = 360;
			const onReachTop = vi.fn();
			let items: string[] = [];

			const renderList = (list: string[]) => {
				act(() => {
					root.render(
						<VirtualList
							items={list}
							getKey={(id) => id}
							renderItem={(id) => <div data-testid={`row-${id}`}>{id}</div>}
							estimateSize={ROW_H}
							overscan={1}
							initialViewportHeight={VIEWPORT_H}
							stickToBottom={false}
							onReachTop={onReachTop}
							scrollKey="history:feed"
						/>,
					);
				});
			};

			renderList(items);
			const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			mockScrollMetrics(scrollEl, () => items.length * ROW_H, VIEWPORT_H);

			items = Array.from({ length: 30 }, (_, i) => `hist-${i + 20}`);
			renderList(items);

			act(() => {
				scrollEl.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 72 }));
				scrollEl.scrollTop = 72;
				scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
			});
			expect(scrollEl.scrollTop).toBe(72);

			// Prepend 4 older items at index 0 (delta = 4 * 72 = 288)
			const older = Array.from({ length: 4 }, (_, i) => `hist-${i + 16}`);
			items = [...older, ...items];
			renderList(items);

			expect(scrollEl.scrollTop).toBe(360);
			expect(container.querySelector('[data-row-key="hist-21"]')).not.toBeNull();
			expect(container.querySelector('[data-row-key="hist-25"]')).not.toBeNull();
			expect(container.querySelector('[data-row-key="hist-16"]')).toBeNull();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("VirtualList Shift+Tab focus sticky-scroll pause", () => {
	const ROW_H = 96;

	const VIEWPORT_H = 400;

	const VIEWPORT_TOP = 56;

	interface RowItem {
		id: string;
		replyId?: string;
	}

	function attachVirtualGeometry(scrollEl: HTMLDivElement, getCount: () => number) {
		let top = 0;
		const getHeight = () => getCount() * ROW_H;
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => VIEWPORT_H });
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: getHeight });
		Object.defineProperty(scrollEl, "scrollTop", {
			configurable: true,
			get: () => top,
			set: (v: number) => {
				top = Math.max(0, Math.min(Math.max(0, getHeight() - VIEWPORT_H), v));
			},
		});
		scrollEl.scrollTo = options => {
			if (typeof options === "object" && typeof options.top === "number") scrollEl.scrollTop = options.top;
		};
		scrollEl.getBoundingClientRect = () =>
			new DOMRect(0, VIEWPORT_TOP, 600, VIEWPORT_H);

		const bindButtonRect = (btn: HTMLButtonElement, index: number) => {
			btn.getBoundingClientRect = () => {
				const y = VIEWPORT_TOP + index * ROW_H + 8 - top;
				return new DOMRect(500, y, 28, 28);
			};
		};
		return { bindButtonRect };
	}

	describe("VirtualList keyboard Shift+Tab focus pauses stickToBottom and reveals focused button", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-12-22T07:00:00Z"));
			sessionStorage.clear();
			localStorage.clear();
			resetReadingMemory(true);
			viewMemory.scroll.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			resetReadingMemory(true);
			viewMemory.scroll.clear();
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		function mountList(initialCount = 20) {
			const initialItems: RowItem[] = Array.from({ length: initialCount }, (_, i) => ({
				id: `msg-${1000 + i}`,
				replyId: i % 2 === 1 ? `msg-${1000 + i}` : undefined,
			}));
			let items: RowItem[] = [];
			const jumpRef = createRef<() => void>();
			const render = (list: RowItem[]) => {
				items = list;
				act(() => {
					root.render(
						<div>
							<VirtualList
								items={items}
								getKey={item => item.id}
								getReplyId={item => item.replyId}
								estimateSize={ROW_H}
								overscan={6}
								stickToBottom
								persistScroll="anchor"
								scrollKey="main"
								initialViewportHeight={VIEWPORT_H}
								jumpToBottomRef={jumpRef}
								renderItem={item => (
									<article data-message-id={item.id}>
										<button type="button" data-message-quote={item.id}>引用</button>
									</article>
								)}
							/>
							<textarea data-composer="" />
						</div>,
					);
				});
			};
			render([]);
			const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			const geom = attachVirtualGeometry(scrollEl, () => items.length);
			render(initialItems);
			const composer = container.querySelector<HTMLTextAreaElement>("[data-composer]")!;
			const bindAllButtons = () => {
				for (const row of scrollEl.querySelectorAll<HTMLElement>("[data-index]")) {
					const idx = Number(row.dataset.index);
					const btn = row.querySelector<HTMLButtonElement>("[data-message-quote]");
					if (btn) geom.bindButtonRect(btn, idx);
				}
			};
			bindAllButtons();
			return {
				scrollEl,
				composer,
				jumpRef,
				getItems: () => items,
				render: (next: RowItem[]) => { render(next); bindAllButtons(); },
				bindAllButtons,
			};
		}

		it("keeps an offscreen overscan button revealed on Shift+Tab instead of snapping scrollTop back to bottom", () => {
			const { scrollEl, composer } = mountList(20);
			const bottomTop = 20 * ROW_H - VIEWPORT_H; // 1520
			expect(scrollEl.scrollTop).toBe(bottomTop);

			// Simulate focusing composer and resting longer than USER_INTERACT_WINDOW_MS (1200ms)
			act(() => composer.focus());
			vi.advanceTimersByTime(1500);

			// msg-1013 is rendered in overscan above the visible viewport (13 * 96 = 1248 < 1520)
			const offscreenBtn = scrollEl.querySelector<HTMLButtonElement>('[data-message-quote="msg-1013"]')!;
			expect(offscreenBtn).not.toBeNull();
			expect(offscreenBtn.getBoundingClientRect().bottom).toBeLessThan(VIEWPORT_TOP);

			// Shift+Tab moves focus to the offscreen button; browser scrolls to reveal it and fires scroll
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
				offscreenBtn.focus();
				scrollEl.scrollTop = 1150;
				scrollEl.dispatchEvent(new Event("scroll"));
			});

			expect(scrollEl.scrollTop).toBeLessThanOrEqual(13 * ROW_H);
			expect(scrollEl.scrollTop).not.toBe(bottomTop);
			const rect = offscreenBtn.getBoundingClientRect();
			expect(rect.top).toBeGreaterThanOrEqual(VIEWPORT_TOP);
			expect(rect.bottom).toBeLessThanOrEqual(VIEWPORT_TOP + VIEWPORT_H);
			expect(container.querySelector("[data-jump-latest]")).not.toBeNull();
		});

		it("actively scrolls an offscreen focused button into view even when the browser has not scrolled yet", () => {
			const { scrollEl, composer } = mountList(20);
			const bottomTop = 20 * ROW_H - VIEWPORT_H;
			expect(scrollEl.scrollTop).toBe(bottomTop);

			act(() => composer.focus());
			vi.advanceTimersByTime(1500);

			// msg-1015 button sits just above the top clipping edge (y = 56 + 15*96 + 8 - 1520 = -16 < 56)
			const clippedBtn = scrollEl.querySelector<HTMLButtonElement>('[data-message-quote="msg-1015"]')!;
			expect(clippedBtn).not.toBeNull();
			expect(clippedBtn.getBoundingClientRect().top).toBeLessThan(VIEWPORT_TOP);

			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
				clippedBtn.focus();
			});

			const rect = clippedBtn.getBoundingClientRect();
			expect(rect.top).toBeGreaterThanOrEqual(VIEWPORT_TOP);
			expect(rect.bottom).toBeLessThanOrEqual(VIEWPORT_TOP + VIEWPORT_H);
		});

		it(
			"pauses auto-stick while keyboard focus stays in a message so incoming SSE replies do not " +
				"push the focused button offscreen",
			() => {
			const { scrollEl, composer, getItems, render } = mountList(20);
			const bottomTop = 20 * ROW_H - VIEWPORT_H;
			expect(scrollEl.scrollTop).toBe(bottomTop);

			act(() => composer.focus());
			vi.advanceTimersByTime(1500);

			// Focus a button near the top of the current viewport (still within BOTTOM_THRESHOLD_PX of bottom)
			const visibleBtn = scrollEl.querySelector<HTMLButtonElement>('[data-message-quote="msg-1016"]')!;
			expect(visibleBtn).not.toBeNull();
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
				visibleBtn.focus();
				scrollEl.dispatchEvent(new Event("scroll"));
			});

			const topBeforeSse = scrollEl.scrollTop;
			// Append 6 new SSE messages (576px of new content below)
			const appended = Array.from({ length: 6 }, (_, i) => ({
				id: `msg-${1020 + i}`,
				replyId: `msg-${1020 + i}`,
			}));
			render([...getItems(), ...appended]);

			// Must NOT yank scrollTop to the new bottom (2096) and push msg-1016 offscreen
			expect(scrollEl.scrollTop).toBe(topBeforeSse);
			const rect = visibleBtn.getBoundingClientRect();
			expect(rect.top).toBeGreaterThanOrEqual(VIEWPORT_TOP);
			expect(rect.bottom).toBeLessThanOrEqual(VIEWPORT_TOP + VIEWPORT_H);
			expect(container.querySelector("[data-jump-latest]")?.textContent).toContain("有新回复");
		});

		it("resumes stickToBottom when keyboard focus returns to the composer near bottom, while keeping mouse clicks sticky",
			() => {
			const { scrollEl, composer, getItems, render } = mountList(20);
			const bottomTop = 20 * ROW_H - VIEWPORT_H;
			expect(scrollEl.scrollTop).toBe(bottomTop);

			// 1. Shift+Tab into last message, then Tab back to composer while still near bottom
			const lastBtn = scrollEl.querySelector<HTMLButtonElement>('[data-message-quote="msg-1019"]')!;
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
				lastBtn.focus();
			});
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
				composer.focus();
			});

			// SSE reply arrives while composer is focused -> must follow bottom
			render([...getItems(), { id: "msg-1020", replyId: "msg-1020" }]);
			expect(scrollEl.scrollTop).toBe(21 * ROW_H - VIEWPORT_H);

			// 2. Mouse pointer click on a visible button at the bottom must NOT pause stickToBottom
			const newestBtn = scrollEl.querySelector<HTMLButtonElement>('[data-message-quote="msg-1020"]')!;
			act(() => {
				scrollEl.dispatchEvent(new Event("pointerdown", { bubbles: true }));
				newestBtn.focus();
				window.dispatchEvent(new Event("pointerup"));
			});

			render([...getItems(), { id: "msg-1021", replyId: "msg-1021" }]);
			expect(scrollEl.scrollTop).toBe(22 * ROW_H - VIEWPORT_H);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
