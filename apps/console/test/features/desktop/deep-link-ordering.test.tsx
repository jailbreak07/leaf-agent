// @vitest-environment jsdom
import "./setup.ts";
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEEP_LINK_COMMANDS, DEEP_LINK_EVENT_CHANNEL } from "@/data/desktop/invoke-bridge.ts";
import { applyConsoleDeepLinkNavigation, subscribeDesktopDeepLinks } from "@/data/desktop/deep-link.ts";
import { deferred, flush } from "./helpers/async.ts";

const issueLink = (id: string, source = "single_instance", sequence?: number) => ({
	action: "issue",
	targetPath: id,
	query: {},
	source,
	...(sequence === undefined ? {} : { sequence }),
});

afterEach(() => {
	window.history.replaceState({}, "", "/");
	vi.restoreAllMocks();
});

describe("cold-start deep-link ordering", () => {
	it("applies the initial I1 batch before an in-flight live I2 and leaves I2 active", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const initial = deferred<unknown>();
		const popStates: string[] = [];
		const onPop = () => popStates.push(window.location.pathname);
		window.addEventListener("popstate", onPop);

		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => listeners.delete(channel);
		});
		const invoke = vi.fn(async (command: string) => {
			expect(command).toBe(DEEP_LINK_COMMANDS.takePending);
			return initial.promise;
		});
		const stop = subscribeDesktopDeepLinks({
			invoke,
			listen,
			onDeepLink: applyConsoleDeepLinkNavigation,
		});

		try {
			await flush();
			expect(listeners.has(DEEP_LINK_EVENT_CHANNEL)).toBe(true);
			expect(invoke).toHaveBeenCalledTimes(1);

			// Rust has marked the queue ready, but the initial invoke has not returned yet.
			act(() => listeners.get(DEEP_LINK_EVENT_CHANNEL)?.(issueLink("I2")));
			expect(window.location.pathname).toBe("/");
			expect(popStates).toEqual([]);

			await act(async () => {
				initial.resolve([issueLink("I1", "startup_args", 1)]);
				await initial.promise;
			});
			await flush();
			expect(popStates).toEqual(["/issue/I1", "/issue/I2"]);
			expect(window.location.pathname).toBe("/issue/I2");
		} finally {
			stop();
			window.removeEventListener("popstate", onPop);
		}
	});

	it("deduplicates duplicate and replayed initial payloads", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const initial = deferred<unknown>();
		const delivered: string[] = [];
		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => listeners.delete(channel);
		});
		const invoke = vi.fn(async () => initial.promise);
		const stop = subscribeDesktopDeepLinks({
			invoke,
			listen,
			onDeepLink: (resolved) => delivered.push(resolved.consolePath),
		});

		try {
			await flush();
			act(() => listeners.get(DEEP_LINK_EVENT_CHANNEL)?.(issueLink("I1")));
			await act(async () => {
				initial.resolve([
					issueLink("I1", "startup_args"),
					issueLink("I1", "startup_args"),
				]);
				await initial.promise;
			});
			await flush();
			expect(delivered).toEqual(["/issue/I1"]);
		} finally {
			stop();
		}
	});

	it("delivers ordinary post-ready live deep links in arrival order", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const delivered: string[] = [];
		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => listeners.delete(channel);
		});
		const invoke = vi.fn(async () => []);
		const stop = subscribeDesktopDeepLinks({
			invoke,
			listen,
			onDeepLink: (resolved) => delivered.push(resolved.consolePath),
		});

		try {
			await flush();
			act(() => {
				const listener = listeners.get(DEEP_LINK_EVENT_CHANNEL);
				listener?.(issueLink("I2", "single_instance", 2));
				listener?.(issueLink("I3", "single_instance", 3));
			});
			expect(delivered).toEqual(["/issue/I2", "/issue/I3"]);
		} finally {
			stop();
		}
	});
});
