// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { useConnectionNotice } from "@/data/connection-notice.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeBootstrap } from "../helpers/fixtures.ts";

function Probe({ store }: { store: SyncStore }) {
	return <output data-connection-notice="">{useConnectionNotice(store)}</output>;
}

describe("ConnectionNotice reconnect grace", () => {
	let root: Root | null = null;
	let container: HTMLDivElement | null = null;

	afterEach(() => {
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;
		vi.useRealTimers();
	});

	function mount(store: SyncStore): HTMLElement {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => root?.render(<Probe store={store} />));
		return container.querySelector("[data-connection-notice]")!;
	}

	it("keeps the hook snapshot open while heartbeat recovery succeeds within 45 seconds", () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ epoch: "notice-open", seq: 1 }));
		store.setConnectionStatus("open");
		const output = mount(store);

		act(() => store.setConnectionStatus("reconnecting"));
		expect(output.textContent).toBe("open");
		act(() => { vi.advanceTimersByTime(30_000); store.setConnectionStatus("resetting"); });
		expect(output.textContent).toBe("open");
		act(() => { vi.advanceTimersByTime(14_999); store.setConnectionStatus("reconnecting"); });
		expect(output.textContent).toBe("open");
		act(() => store.setConnectionStatus("open"));
		act(() => vi.advanceTimersByTime(45_000));
		expect(output.textContent).toBe("open");
	});

	it("reveals reconnecting after 45 seconds and keeps it stable through later retries", () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ epoch: "notice-lost", seq: 1 }));
		store.setConnectionStatus("open");
		const output = mount(store);

		act(() => store.setConnectionStatus("reconnecting"));
		act(() => { vi.advanceTimersByTime(20_000); store.setConnectionStatus("resetting"); });
		act(() => { vi.advanceTimersByTime(20_000); store.setConnectionStatus("reconnecting"); });
		expect(output.textContent).toBe("open");
		act(() => vi.advanceTimersByTime(5_000));
		expect(output.textContent).toBe("reconnecting");
		act(() => store.setConnectionStatus("resetting"));
		act(() => vi.advanceTimersByTime(60_000));
		act(() => store.setConnectionStatus("reconnecting"));
		expect(output.textContent).toBe("reconnecting");
	});
});
