// @vitest-environment jsdom
import "./setup.ts";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEEP_LINK_COMMANDS, DEEP_LINK_EVENT_CHANNEL } from "@/data/desktop/invoke-bridge.ts";
import {
	DEEP_LINK_DOM_EVENT,
	normalizeDesktopDeepLink,
	resolveDesktopDeepLink,
	type ResolvedDesktopDeepLink,
} from "@/data/desktop/deep-link.ts";
import { NativeDeepLinkBridge } from "@/features/desktop/NativeDeepLinkBridge.tsx";
import { NativeRuntimeRecoveryBanner } from "@/features/desktop/NativeRuntimeRecoveryBanner.tsx";
import { type DesktopDeepLinkPayload } from "@/data/desktop/contracts.ts";
import { deferred } from "./helpers/async.ts";

afterEach(() => {
	window.history.replaceState({}, "", "/");
	vi.restoreAllMocks();
});
describe("desktop leaf:// deep-link validation and route resolution", () => {
	it("maps all whitelisted actions to safe relative Console paths and safe route views without leaking OAuth secrets", () => {
		const cases: Array<{
			input: DesktopDeepLinkPayload;
			consolePath: string;
			previewView: ResolvedDesktopDeepLink["previewView"];
			issueId: string | null;
		}> = [
			{
				input: { action: "issue", targetPath: "i73", query: { tab: "comments" }, source: "startup_args" },
				consolePath: "/issue/I73",
				previewView: "import",
				issueId: "I73",
			},
			{
				input: { action: "issues", targetPath: "", query: { id: "I42" } },
				consolePath: "/issue/I42",
				previewView: "import",
				issueId: "I42",
			},
			{
				input: { action: "issues", targetPath: "", query: {} },
				consolePath: "/board",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "workbench", targetPath: "active", query: { panel: "issues" } },
				consolePath: "/board",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "workbench", targetPath: "services", query: {} },
				consolePath: "/resources",
				previewView: "services",
				issueId: null,
			},
			{
				input: { action: "workbench", targetPath: "chat", query: {} },
				consolePath: "/chat",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "onboarding", targetPath: "", query: {} },
				consolePath: "/settings",
				previewView: "onboarding",
				issueId: null,
			},
			{
				input: { action: "pair", targetPath: "", query: {} },
				consolePath: "/settings#settings-sec-nodes",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "pairing", targetPath: "", query: {} },
				consolePath: "/settings#settings-sec-nodes",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "settings", targetPath: "", query: { window: "7d" } },
				consolePath: "/settings?window=7d",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "settings", targetPath: "nodes", query: {} },
				consolePath: "/settings#settings-sec-nodes",
				previewView: "import",
				issueId: null,
			},
			{
				input: { action: "open", targetPath: "issue/I73", query: {} },
				consolePath: "/issue/I73",
				previewView: "import",
				issueId: "I73",
			},
			{
				input: { action: "open", targetPath: "", query: {} },
				consolePath: "/",
				previewView: "import",
				issueId: null,
			},
		];

		for (const c of cases) {
			const normalized = normalizeDesktopDeepLink(c.input);
			expect(normalized).not.toBeNull();
			const resolved = resolveDesktopDeepLink(normalized!);
			expect(resolved.consolePath).toBe(c.consolePath);
			expect(resolved.previewView).toBe(c.previewView);
			expect(resolved.issueId).toBe(c.issueId);
		}

		// OAuth callback never leaks code or state into consolePath or visible notice text
		const oauth = resolveDesktopDeepLink(
			normalizeDesktopDeepLink({
				action: "oauth",
				targetPath: "callback",
				query: { code: "secret_oauth_code_999", state: "opaque_state_abc" },
			})!,
		);
		expect(oauth.consolePath).toBe("/settings");
		expect(oauth.previewView).toBe("onboarding");
		expect(oauth.consolePath).not.toContain("secret_oauth_code_999");
		expect(oauth.noticeMessage).not.toContain("secret_oauth_code_999");
		expect(oauth.noticeMessage).not.toContain("opaque_state_abc");
	});

	it("rejects untrusted actions, path traversal, forbidden redirect params, and external schemes fail-closed", () => {
		for (const bad of [
			{ action: "exec", targetPath: "sh", query: {} },
			{ action: "issue", targetPath: "../etc/passwd", query: {} },
			{ action: "issue", targetPath: "I1/../../etc", query: {} },
			{ action: "open", targetPath: "", query: { redirect: "ok" } },
			{ action: "open", targetPath: "", query: { next: "/settings" } },
			{ action: "open", targetPath: "", query: { note: "https://evil.example/phish" } },
			{ action: "open", targetPath: "", query: { note: "javascript:alert(1)" } },
			{ action: "open", targetPath: "", query: { note: "//evil.example/pwn" } },
			{ action: "open", targetPath: "a/b/c/d/e", query: {} },
			{ action: "open", targetPath: "", query: JSON.parse('{"__proto__":"polluted"}') },
		]) {
			expect(normalizeDesktopDeepLink(bad)).toBeNull();
		}
	});
});
describe("NativeDeepLinkBridge & NativeRuntimeRecoveryBanner Console consumer", () => {
	it("subscribes to leaf-desktop://deep-link before draining queued cold-start links and drives SPA popstate navigation", async () => {
		const callOrder: string[] = [];
		const listeners = new Map<string, (payload: unknown) => void>();
		const listenGate = deferred<() => void>();
		const unlistenSpy = vi.fn();

		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			callOrder.push(`listen:${channel}`);
			listeners.set(channel, handler);
			if (channel === DEEP_LINK_EVENT_CHANNEL) {
				return listenGate.promise;
			}
			return () => {
				listeners.delete(channel);
			};
		});

		const invoke = vi.fn(async (cmd: string) => {
			callOrder.push(`invoke:${cmd}`);
			if (cmd === DEEP_LINK_COMMANDS.takePending) {
				return [
					{ action: "issue", targetPath: "I73", query: { tab: "comments" }, source: "startup_args" },
				];
			}
			return null;
		});

		const popStates: string[] = [];
		const domEvents: ResolvedDesktopDeepLink[] = [];
		const onPop = () => popStates.push(`${window.location.pathname}${window.location.search}${window.location.hash}`);
		const onDomDeepLink = (ev: Event) => domEvents.push((ev as CustomEvent<ResolvedDesktopDeepLink>).detail);
		window.addEventListener("popstate", onPop);
		window.addEventListener(DEEP_LINK_DOM_EVENT, onDomDeepLink);

		try {
			const { unmount } = render(<NativeRuntimeRecoveryBanner invoke={invoke} listen={listen} />);

			// Pull command MUST wait until the live event listener finishes registering
			expect(callOrder).toContain(`listen:${DEEP_LINK_EVENT_CHANNEL}`);
			expect(callOrder).not.toContain(`invoke:${DEEP_LINK_COMMANDS.takePending}`);

			await act(async () => {
				listenGate.resolve(unlistenSpy);
				await Promise.resolve();
				await Promise.resolve();
			});

			await waitFor(() => {
				expect(window.location.pathname).toBe("/issue/I73");
			});
			expect(callOrder.indexOf(`listen:${DEEP_LINK_EVENT_CHANNEL}`)).toBeLessThan(
				callOrder.indexOf(`invoke:${DEEP_LINK_COMMANDS.takePending}`),
			);
			expect(popStates).toEqual(["/issue/I73"]);
			expect(domEvents.map((e) => e.consolePath)).toEqual(["/issue/I73"]);

			// Subsequent live single_instance event navigates cleanly without reload
			act(() => {
				listeners.get(DEEP_LINK_EVENT_CHANNEL)?.({
					action: "pair",
					targetPath: "",
					query: {},
					source: "single_instance",
				});
			});
			expect(`${window.location.pathname}${window.location.hash}`).toBe("/settings#settings-sec-nodes");
			expect(popStates).toEqual(["/issue/I73", "/settings#settings-sec-nodes"]);

			// Malformed event is dropped and does not navigate
			act(() => {
				listeners.get(DEEP_LINK_EVENT_CHANNEL)?.({
					action: "open",
					targetPath: "",
					query: { redirect: "https://evil.example" },
				});
			});
			expect(`${window.location.pathname}${window.location.hash}`).toBe("/settings#settings-sec-nodes");

			unmount();
			expect(unlistenSpy).toHaveBeenCalledTimes(1);
		} finally {
			window.removeEventListener("popstate", onPop);
			window.removeEventListener(DEEP_LINK_DOM_EVENT, onDomDeepLink);
		}
	});

	it("cleans up late listen resolution safely if unmounted before subscribe completes", async () => {
		const listenGate = deferred<() => void>();
		const unlistenSpy = vi.fn();
		const invoke = vi.fn(async () => [{ action: "settings", targetPath: "", query: {} }]);
		const listen = vi.fn(() => listenGate.promise);
		const onDeepLink = vi.fn();

		const { unmount } = render(<NativeDeepLinkBridge invoke={invoke} listen={listen} onDeepLink={onDeepLink} />);
		unmount();

		await act(async () => {
			listenGate.resolve(unlistenSpy);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(unlistenSpy).toHaveBeenCalledTimes(1);
		expect(invoke).not.toHaveBeenCalled();
		expect(onDeepLink).not.toHaveBeenCalled();
	});
});
