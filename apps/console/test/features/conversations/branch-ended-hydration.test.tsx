// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WireActor } from "@/core/protocol/types.ts";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForThread, readDraft, readDraftState, writeDraft, writeDraftQuote } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { flushUntil, setTextareaValue } from "../../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeStore } from "../../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../../helpers/render.ts";

const actor: WireActor = {
	id: "branch", name: "Branch", kind: "worker", status: "running", delegatedAt: 100, updatedAt: 200,
};
const ended: WireActor = { ...actor, status: "exited", updatedAt: 300 };
const main = draftKeyForThread();
let dom: DomHarness;
const get = (selector: string) => dom.container.querySelector<HTMLElement>(selector)!;
const type = (value: string) => act(() => setTextareaValue(dom.container.querySelector("textarea")!, value));
beforeEach(() => { dom = createDomHarness(); });
afterEach(() => {
	dom.unmount();
	coldCache.clear();
	resetWorkspaceDrafts(true);
	window.history.replaceState(null, "", "/");
	vi.restoreAllMocks();
});

it.each(["running", "idle"] as const)("keeps the 409 notice over a retained %s actor until revival", async status => {
	const store = makeStore({ actors: [{ ...actor, status }] });
	const lane = new LiveLaneStore();
	let finish!: (value: Response) => void;
	const detail = new Promise<Response>(resolve => { finish = resolve; });
	let requested = false;
	vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
		const url = String(input);
		if (url.includes("/api/say")) return jsonRes({ code: "ACTOR_TERMINATED", error: "terminal actor" }, 409);
		if (url.includes("/api/agents/branch")) { requested = true; return detail; }
		return jsonRes({ agent: actor.id, rounds: [] });
	});
	dom.render(<ConversationsPage store={store} actorId={actor.id} onSelectActor={vi.fn()} onOpenIssue={vi.fn()}
		renderConversation={ctx => <BranchConversation actor={ctx.actor} store={store} liveLane={lane} />} />);
	type("keep");
	act(() => get("[data-chat-send]").click());
	await flushUntil(() => !!get("[data-ended-race-notice]"));
	const assertEnded = () => {
		expect(get("[data-ended-race-notice]")).toBeTruthy();
		expect(get("[data-ended-draft]")?.textContent).toBe("keep");
		expect(get("textarea")).toBeNull();
	};
	assertEnded();
	act(() => store.hydrate(makeBootstrap({ actors: [], seq: 11 })));
	await flushUntil(() => requested);
	expect(requested).toBe(true);
	assertEnded();
	await act(async () => finish(jsonRes({ agent: ended })));
	assertEnded();
	const revived = { ...actor, delegatedAt: 400, updatedAt: 400 };
	act(() => store.hydrate(makeBootstrap({ actors: [revived], seq: 12 })));
	expect(get("[data-ended-race-notice]")).toBeNull();
	expect(dom.container.querySelector("textarea")?.value).toBe("keep");
});

it("transfers both a separate failure and live draft just once on a double click", async () => {
	const store = makeStore({ actors: [actor] }), lane = new LiveLaneStore();
	let fail!: (error: Error) => void;
	const send = new Promise<Response>((_, reject) => { fail = reject; });
	vi.spyOn(globalThis, "fetch").mockImplementation(async input =>
		String(input).includes("/api/say") ? send : jsonRes({ agent: actor.id, rounds: [] }));
	dom.render(<BranchConversation actor={actor} store={store} liveLane={lane} />);
	const scopeKey = draftKeyForThread("actor:branch");
	act(() => { writeDraftQuote(scopeKey, {
		scopeKey, sourceMessageId: "msg:previous", authorLabel: "Branch", excerpt: "Earlier",
	}); });
	type("first");
	act(() => get("[data-chat-send]").click());
	type("second");
	await act(async () => fail(new TypeError("Failed to fetch")));
	await flushUntil(() => !!get("[data-composer-error]"));
	dom.render(<BranchConversation actor={ended} store={store} liveLane={lane} />);
	expect(get("[data-ended-failed-send]")).toBeTruthy();
	const transfer = get("[data-ended-draft-transfer]");
	act(() => { transfer.click(); transfer.click(); });
	expect(readDraft(main)).toBe("first\n\nsecond");
	expect(readDraft(draftKeyForThread("actor:branch"))).toBe("");
});

it("appends one trailing quote with space to continue writing outside it", async () => {
	writeDraft(main, "existing");
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
		agent: actor.id,
		rounds: [{ id: 1, at: 200, reply: { ref: "msg:1", from: actor.id, at: 200, text: "excerpt" } }],
	}));
	dom.render(<BranchConversation actor={ended} store={makeStore({ actors: [ended] })} liveLane={new LiveLaneStore()} />);
	await flushUntil(() => !!get("[data-message-quote]"));
	act(() => get("[data-message-quote]").click());
	const once = readDraft(main);
	expect(once).toMatch(/^existing\n\n> .+\n> excerpt\n\n$/);
	expect(once).toContain("(#message-msg:1/thread:actor:branch)");
	act(() => get("[data-message-quote]").click());
	expect(readDraft(main)).toBe(once);
});

it("opens the original branch from a forwarded quote and loads its older round before highlighting", async () => {
	const store = makeStore({ actors: [ended] }), lane = new LiveLaneStore();
	const scopeKey = draftKeyForThread("actor:branch");
	const limits: number[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
		const url = new URL(String(input), location.href);
		if (!url.pathname.endsWith("/rounds")) return jsonRes({});
		const limit = Number(url.searchParams.get("limit"));
		limits.push(limit);
		return jsonRes({ agent: actor.id, more: limit === 80, rounds: limit === 80 ? [] : [
			{ id: 2, at: 200, reply: { ref: "msg:old", from: actor.id, at: 200, text: "earlier" } },
		] });
	});
	writeDraftQuote(scopeKey, { scopeKey, sourceMessageId: "msg:old", authorLabel: "Branch", excerpt: "earlier" });
	const branch = <BranchConversation actor={ended} store={store} liveLane={lane} />;
	dom.render(branch);
	act(() => get("[data-ended-draft-transfer]").click());
	expect(readDraftState(main).quote).toMatchObject({ scopeKey: main, sourceScopeKey: scopeKey, sourceMessageId: "msg:old" });
	dom.render(<ChatPane store={store} liveLane={lane} />);
	act(() => get("[data-quote-jump]").click());
	expect(location.pathname).toBe("/conversations/branch");
	dom.render(branch);
	await flushUntil(() => !!get("[data-quote-highlighted]"));
	expect(limits).toContain(160);
	expect(get("[data-quote-highlighted]")?.dataset.messageId).toBe("msg:old");
	expect(location.hash).toBe("");
});
