// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

let dom: DomHarness;
const issue = makeIssue({ id: "I4903", assigneeId: "root", state: "doing" });
const query = (selector: string) => dom.container.querySelector<HTMLElement>(selector);
beforeEach(() => { dom = createDomHarness(); });
afterEach(() => {
	dom.unmount();
	coldCache.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps reconnect and inline runtime reauth available in the shared composer without loading a duplicate thread", async () => {
	const store = makeStore({ openIssues: [issue], actors: [{ id: "root", kind: "root", name: "Master", status: "error", model: "codex", statusLine: "invalid_grant: codex token auth_expired", updatedAt: Date.now() }] });
	store.setConnectionStatus("reconnecting");
	const reconnect = vi.spyOn(syncEngine, "resync").mockResolvedValue(undefined);
	const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => Response.json({ ok: true, slots: [] }));
	dom.render(<ChatPane store={store} issueId={issue.id} messages={[]} inlineOffline fetchImpl={fetchImpl} />);
	expect(query("[data-chat-offline-banner]")?.textContent).toContain("正在后台重连");
	expect(query("[data-chat-runtime-status]")).toBeNull();
	act(() => query("[data-chat-reconnect]")!.click());
	expect(reconnect).toHaveBeenCalledOnce();
	act(() => store.setConnectionStatus("open"));
	expect(query("[data-chat-offline-banner]")).toBeNull();
	expect(query("[data-chat-auth-recovery]")?.textContent).toContain("重新登录");
	expect(query("[data-message-list]")).toBeTruthy();
	expect(fetchImpl).not.toHaveBeenCalled();
	await act(async () => query("[data-chat-inline-reauth]")!.click());
	await act(async () => { await vi.dynamicImportSettled(); });
	expect(fetchImpl).toHaveBeenCalledTimes(2);
	expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/api/runtime-pools");
	expect(String(fetchImpl.mock.calls[1]?.[0])).toContain("/api/runtime-pools/local/codex%3Adefault/reauth");
});

it("keeps the chat height limits", () => {
	const store = makeStore({ openIssues: [issue] });
	dom.render(<ChatPane store={store} issueId={issue.id} messages={[]} />);
	const fullPane = query("[data-chat-pane]")!;
	const fullBar = query("[data-chat-composer-bar]")!;
	expect(fullPane.className).toContain("h-full");
	expect(fullBar.className).toContain("max-h-[75%]");
});
