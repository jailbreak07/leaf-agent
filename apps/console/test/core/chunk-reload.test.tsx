// @vitest-environment jsdom
import {
	CHUNK_RELOAD_STORAGE_KEY,
	installVitePreloadErrorHandler,
	isChunkLoadError,
	resetChunkReloadStateForTest,
	tryReloadForChunkError,
} from "@/core/state/chunk-reload.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { act, Component, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

class MemoryStorage {
	private map = new Map<string, string>();
	getItem(key: string): string | null {
		return this.map.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.map.set(key, value);
	}
	clear(): void {
		this.map.clear();
	}
}

class TestErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
	state: { error: Error | null } = { error: null };
	static getDerivedStateFromError(error: Error) {
		return { error };
	}
	componentDidCatch() {
		// Suppress unhandled error propagation in tests
	}
	render() {
		if (this.state.error) {
			return <div data-testid="error-boundary">{this.state.error.message}</div>;
		}
		return this.props.children;
	}
}

afterEach(() => {
	resetChunkReloadStateForTest();
});

describe("isChunkLoadError", () => {
	it("detects Chrome, Safari, Firefox, and Vite dynamic import / preload failures", () => {
		expect(
			isChunkLoadError(
				new TypeError("Failed to fetch dynamically imported module: https://console.leafagent.app/assets/SettingsPage-CRrM7cl9.js"),
			),
		).toBe(true);
		expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
		expect(isChunkLoadError(new TypeError("error loading dynamically imported module: /assets/Kanban-abc.js"))).toBe(true);
		expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/SettingsPage-CRrM7cl9.css"))).toBe(true);
		expect(isChunkLoadError(new Error("'text/html' is not a valid JavaScript MIME type."))).toBe(true);
		expect(isChunkLoadError({ name: "ChunkLoadError", message: "Loading chunk 42 failed." })).toBe(true);
	});

	it("ignores normal runtime errors", () => {
		expect(isChunkLoadError(new Error("Unexpected token"))).toBe(false);
		expect(isChunkLoadError(new ReferenceError("foo is not defined"))).toBe(false);
		expect(isChunkLoadError(null)).toBe(false);
		expect(isChunkLoadError(undefined)).toBe(false);
	});
});

describe("tryReloadForChunkError", () => {
	const staleErr = new TypeError(
		"Failed to fetch dynamically imported module: https://console.leafagent.app/assets/SettingsPage-CRrM7cl9.js",
	);

	it("reloads once on first stale chunk error and blocks infinite loop on same path within guard window", () => {
		const storage = new MemoryStorage();
		const reload = vi.fn();
		let currentTime = 1_000_000;

		// First hit on /settings: triggers reload
		const first = tryReloadForChunkError(staleErr, {
			storage,
			getPath: () => "/settings",
			now: () => currentTime,
			reload,
			windowMs: 15_000,
		});
		expect(first).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);
		expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(JSON.stringify({ path: "/settings", ts: 1_000_000 }));

		// Duplicate error in the SAME page lifecycle (e.g. vite:preloadError followed by lazy() reject):
		// stays suppressed (returns true) without triggering a second reload
		const sameLifecycle = tryReloadForChunkError(staleErr, {
			storage,
			getPath: () => "/settings",
			now: () => currentTime + 5,
			reload,
			windowMs: 15_000,
		});
		expect(sameLifecycle).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);

		// Simulate fresh page lifecycle after browser reloaded, still within 15s window on same /settings path
		resetChunkReloadStateForTest();
		currentTime += 3_000;
		const secondLoad = tryReloadForChunkError(staleErr, {
			storage,
			getPath: () => "/settings",
			now: () => currentTime,
			reload,
			windowMs: 15_000,
		});
		expect(secondLoad).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		// After the 15s guard window expires, reload is allowed again
		currentTime += 15_000;
		const afterWindow = tryReloadForChunkError(staleErr, {
			storage,
			getPath: () => "/settings",
			now: () => currentTime,
			reload,
			windowMs: 15_000,
		});
		expect(afterWindow).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);
	});

	it("allows reload when navigating to a different route within the guard window", () => {
		const storage = new MemoryStorage();
		const reload = vi.fn();

		expect(
			tryReloadForChunkError(staleErr, {
				storage,
				getPath: () => "/settings",
				now: () => 10_000,
				reload,
				windowMs: 15_000,
			}),
		).toBe(true);
		resetChunkReloadStateForTest();

		expect(
			tryReloadForChunkError(staleErr, {
				storage,
				getPath: () => "/issues/I4349",
				now: () => 12_000,
				reload,
				windowMs: 15_000,
			}),
		).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);
	});

	it("refuses to reload when sessionStorage throws so it can never infinite-loop", () => {
		const brokenStorage = {
			getItem: () => {
				throw new Error("SecurityError: storage disabled");
			},
			setItem: () => {
				throw new Error("SecurityError: storage disabled");
			},
		};
		const reload = vi.fn();

		expect(
			tryReloadForChunkError(staleErr, {
				storage: brokenStorage,
				getPath: () => "/settings",
				now: () => 10_000,
				reload,
			}),
		).toBe(false);
		expect(reload).not.toHaveBeenCalled();
	});
});

describe("installVitePreloadErrorHandler", () => {
	it("reloads on first vite:preloadError without preventDefault so Vite keeps rejecting, then skips reload on loop guard hit", () => {
		const storage = new MemoryStorage();
		const reload = vi.fn();
		let now = 50_000;

		const dispose = installVitePreloadErrorHandler({
			target: window,
			storage,
			getPath: () => "/settings",
			now: () => now,
			reload,
			windowMs: 15_000,
		});

		try {
			const firstEvent = new Event("vite:preloadError", { cancelable: true }) as Event & { payload?: unknown };
			firstEvent.payload = new TypeError("Failed to fetch dynamically imported module: /assets/SettingsPage-old.js");
			window.dispatchEvent(firstEvent);

			expect(firstEvent.defaultPrevented).toBe(false);
			expect(reload).toHaveBeenCalledTimes(1);

			// Simulate post-reload page lifecycle within guard window
			resetChunkReloadStateForTest();
			now += 2_000;

			const secondEvent = new Event("vite:preloadError", { cancelable: true }) as Event & { payload?: unknown };
			secondEvent.payload = new TypeError("Failed to fetch dynamically imported module: /assets/SettingsPage-old.js");
			window.dispatchEvent(secondEvent);

			expect(secondEvent.defaultPrevented).toBe(false);
			expect(reload).toHaveBeenCalledTimes(1);
		} finally {
			dispose();
		}
	});
});

describe("lazyWithReload", () => {
	it("reloads silently and stays on Suspense fallback without flashing ErrorBoundary on first stale chunk 404", async () => {
		const storage = new MemoryStorage();
		const reload = vi.fn();
		const LazySettings = lazyWithReload(
			() =>
				Promise.reject(
					new TypeError("Failed to fetch dynamically imported module: https://console.leafagent.app/assets/SettingsPage-CRrM7cl9.js"),
				),
			{
				storage,
				getPath: () => "/settings",
				now: () => 100_000,
				reload,
				windowMs: 15_000,
			},
		);

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div data-testid="loading">loading</div>}>
							<LazySettings />
						</Suspense>
					</TestErrorBoundary>,
				);
			});

			expect(reload).toHaveBeenCalledTimes(1);
			expect(container.querySelector('[data-testid="loading"]')).not.toBeNull();
			expect(container.querySelector('[data-testid="error-boundary"]')).toBeNull();
		} finally {
			act(() => root.unmount());
		}
	});

	it("surfaces error to ErrorBoundary when anti-loop guard already tripped within window", async () => {
		const storage = new MemoryStorage();
		storage.setItem(CHUNK_RELOAD_STORAGE_KEY, JSON.stringify({ path: "/settings", ts: 100_000 }));
		const reload = vi.fn();
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const LazySettings = lazyWithReload(
			() =>
				Promise.reject(
					new TypeError("Failed to fetch dynamically imported module: https://console.leafagent.app/assets/SettingsPage-CRrM7cl9.js"),
				),
			{
				storage,
				getPath: () => "/settings",
				now: () => 102_000,
				reload,
				windowMs: 15_000,
			},
		);

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div data-testid="loading">loading</div>}>
							<LazySettings />
						</Suspense>
					</TestErrorBoundary>,
				);
			});

			expect(reload).not.toHaveBeenCalled();
			const errEl = container.querySelector('[data-testid="error-boundary"]');
			expect(errEl).not.toBeNull();
			expect(errEl?.textContent).toContain("Failed to fetch dynamically imported module");
		} finally {
			act(() => root.unmount());
			consoleErrorSpy.mockRestore();
		}
	});

	it("renders lazy component normally when module loads", async () => {
		const LazyOk = lazyWithReload(async () => ({
			default: () => <div data-testid="ok">settings-ready</div>,
		}));

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div>loading</div>}>
							<LazyOk />
						</Suspense>
					</TestErrorBoundary>,
				);
			});
			expect(container.querySelector('[data-testid="ok"]')?.textContent).toBe("settings-ready");
		} finally {
			act(() => root.unmount());
		}
	});
});

// Mirrors Vite's __vitePreload helper: swallows err and resolves to undefined if defaultPrevented.
function simulateVitePreload<T>(baseModule: () => Promise<T>): Promise<T> {
	return baseModule().catch((err: unknown) => {
		const event = new Event("vite:preloadError", { cancelable: true }) as Event & { payload?: unknown };
		event.payload = err;
		window.dispatchEvent(event);
		if (!event.defaultPrevented) throw err;
		return undefined as unknown as T;
	});
}

describe("vite:preloadError with async location.reload() must not resolve undefined into React.lazy", () => {
	it("keeps Suspense fallback without throwing TypeError on .then(m => m.KanbanBoard) during stale chunk reload", async () => {
		const storage = new MemoryStorage();
		const reload = vi.fn(); // async browser reload does not halt the current microtask queue
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const opts = { storage, getPath: () => "/board", now: () => 200_000, reload, windowMs: 15_000 };
		const dispose = installVitePreloadErrorHandler({ target: window, ...opts });
		const staleErr = new TypeError("Failed to fetch dynamically imported module: https://console.leafagent.app/assets/monitor-old.js");

		const LazyKanban = lazyWithReload(
			() => simulateVitePreload<{ KanbanBoard: () => ReactNode }>(() => Promise.reject(staleErr)).then((m) => ({ default: m.KanbanBoard })),
			opts,
		);

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div data-testid="loading">loading</div>}>
							<LazyKanban />
						</Suspense>
					</TestErrorBoundary>,
				);
			});

			expect(reload).toHaveBeenCalledTimes(1);
			expect(container.querySelector('[data-testid="loading"]')).not.toBeNull();
			expect(container.querySelector('[data-testid="error-boundary"]')).toBeNull();
		} finally {
			act(() => root.unmount());
			dispose();
			consoleErrorSpy.mockRestore();
		}
	});

	it("keeps Suspense fallback for default-export lazy routes and non-standard browser preload errors once reload is in flight", async () => {
		const storage = new MemoryStorage();
		const reload = vi.fn();
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const opts = { storage, getPath: () => "/discovery", now: () => 250_000, reload, windowMs: 15_000 };
		const dispose = installVitePreloadErrorHandler({ target: window, ...opts });
		const webkitErr = new TypeError("Load failed");

		const LazyDiscovery = lazyWithReload(
			() => simulateVitePreload<{ default: () => ReactNode }>(() => Promise.reject(webkitErr)),
			opts,
		);

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div data-testid="loading">loading</div>}>
							<LazyDiscovery />
						</Suspense>
					</TestErrorBoundary>,
				);
			});

			expect(reload).toHaveBeenCalledTimes(1);
			expect(container.querySelector('[data-testid="loading"]')).not.toBeNull();
			expect(container.querySelector('[data-testid="error-boundary"]')).toBeNull();
		} finally {
			act(() => root.unmount());
			dispose();
			consoleErrorSpy.mockRestore();
		}
	});

	it("surfaces the real chunk error (not undefined-deref TypeError) to ErrorBoundary when anti-loop guard is active", async () => {
		const storage = new MemoryStorage();
		storage.setItem(CHUNK_RELOAD_STORAGE_KEY, JSON.stringify({ path: "/board", ts: 200_000 }));
		const reload = vi.fn();
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const opts = { storage, getPath: () => "/board", now: () => 202_000, reload, windowMs: 15_000 };
		const dispose = installVitePreloadErrorHandler({ target: window, ...opts });
		const staleErr = new TypeError("Failed to fetch dynamically imported module: https://console.leafagent.app/assets/monitor-old.js");

		const LazyKanban = lazyWithReload(
			() => simulateVitePreload<{ KanbanBoard: () => ReactNode }>(() => Promise.reject(staleErr)).then((m) => ({ default: m.KanbanBoard })),
			opts,
		);

		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<TestErrorBoundary>
						<Suspense fallback={<div data-testid="loading">loading</div>}>
							<LazyKanban />
						</Suspense>
					</TestErrorBoundary>,
				);
			});

			expect(reload).not.toHaveBeenCalled();
			const errEl = container.querySelector('[data-testid="error-boundary"]');
			expect(errEl).not.toBeNull();
			expect(errEl?.textContent).toContain("Failed to fetch dynamically imported module");
		} finally {
			act(() => root.unmount());
			dispose();
			consoleErrorSpy.mockRestore();
		}
	});
});

it("offline preload and lazy failure keep the page and retry the same view after reconnect", async () => {
	const { AppErrorBoundary } = await import("@/app/App.tsx");
	const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const storage = new MemoryStorage(), reload = vi.fn();
	const dispose = installVitePreloadErrorHandler({ target: window, storage, reload });
	const load = vi.fn(async () => {
		if (!navigator.onLine) throw new TypeError("Failed to fetch dynamically imported module");
		return { default: ({ title }: { title: string }) => <div>{title}</div> };
	});
	const View = lazyWithReload(load, { storage, reload });
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		const event = new Event("vite:preloadError", { cancelable: true });
		window.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		await act(async () => root.render(<AppErrorBoundary><Suspense fallback="loading"><View title="ready" /></Suspense></AppErrorBoundary>));
		expect(load).toHaveBeenCalledTimes(1);
		expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
		const retry = () => [...container.querySelectorAll("button")].find(b => b.textContent === "重试")!.click();
		await act(async () => retry());
		expect(load).toHaveBeenCalledTimes(2);
		online.mockReturnValue(true);
		await act(async () => retry());
		expect(load).toHaveBeenCalledTimes(3);
		expect(container.textContent).toBe("ready");
		expect(reload).not.toHaveBeenCalled();
	} finally {
		act(() => root.unmount());
		dispose();
		online.mockRestore();
		errors.mockRestore();
	}
});
