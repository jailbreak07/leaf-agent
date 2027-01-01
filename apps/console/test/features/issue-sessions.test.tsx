// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ColdCache } from "@/data/cold-cache.ts";
import { CandidatePromotion } from "@/features/artifacts/CandidatePromotion.tsx";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";

afterEach(() => { cleanup(); localStorage.clear(); });

const issue = makeIssue({
	state: "doing", leadActorId: "writer", leadEpoch: 2,
	issueSessions: [{ id: "writer", role: "lead", model: "delegate:codex", usedPct: 37 }],
});
const leadLabel = "本单持久会话 · Codex";
const leadHint = "直接回复本单持久会话（保留完整上下文）…";
const rootHint = "回复主控（跨单协调或切换方案）…";

it("opens the session pill and routes a single reply to the coordinator", async () => {
	const send = vi.fn(async (_payload: ChatSendPayload) => {});
	const store = makeStore({ openIssues: [issue] });
	const { container } = render(<ChatPane store={store} issueId={issue.id} messages={[]} undoWindowMs={0} onSendMessage={send} />);
	const selectRoot = () => {
		fireEvent.click(screen.getByText(leadLabel));
		expect(screen.getByText("codex · 上下文 37%")).toBeTruthy();
		expect(screen.getByRole("link", { name: "查看完整轨迹" }).getAttribute("href")).toContain("/traces?issue=I1&actor=writer");
		fireEvent.click(screen.getByText("本轮转交主控"));
	};
	expect(screen.getByPlaceholderText(leadHint)).toBeTruthy();
	selectRoot();
	expect(screen.getByPlaceholderText(rootHint)).toBeTruthy();
	fireEvent.click(screen.getByText("当前发往主控"));
	fireEvent.click(screen.getByText("切回本单持久会话"));
	expect(screen.getByPlaceholderText(leadHint)).toBeTruthy();
	selectRoot();
	fireEvent.change(screen.getByPlaceholderText(rootHint), { target: { value: "Coordinate" } });
	fireEvent.click(container.querySelector("[data-chat-send]")!);
	await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	expect(send.mock.calls[0]![0]).toMatchObject({ route: "root", issueId: issue.id });
	expect(screen.getByPlaceholderText(leadHint)).toBeTruthy();
});

it("renders all three transition dividers and clears the session pill after fallback", () => {
	const history = makeIssue({ state: "doing", leadActorId: null, leadEpoch: 3, sessionEvents: [
		{ epoch: 1, at: 100, kind: "promotion" },
		{ epoch: 2, at: 200, kind: "handoff", model: "delegate:claude" },
		{ epoch: 3, at: 300, kind: "fallback" },
	] });
	render(<ChatPane store={makeStore({ openIssues: [history] })} issueId={history.id} messages={[]} />);
	expect(screen.queryByText(leadLabel)).toBeNull();
	expect(screen.getByText("已切换至该方案的原装会话继续推进")).toBeTruthy();
	expect(screen.getByText("已带原话与既有产物交接至新会话（Claude）")).toBeTruthy();
	expect(screen.getByText("原会话无法继续恢复，已挂载历史原话与产物转交主控接手")).toBeTruthy();
});

it("promotes only the viewed draft's candidate and collapses immediately on success", async () => {
	const candidates = makeIssue({ issueSessions: [{ id: "left", role: "candidate" }, { id: "right", role: "candidate" }] });
	const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: true }));
	const props = { issueId: candidates.id, issue: candidates, store: makeStore(), cache: new ColdCache(), fetchImpl };
	const tab = { id: "draft", kind: "html" as const, label: "draft", path: "draft.html" };
	const { rerender } = render(<CandidatePromotion {...props} tab={tab} />);
	const label = "选定此方案继续改";
	expect(screen.queryByText(label)).toBeNull();
	rerender(<CandidatePromotion {...props} tab={{ ...tab, producedByActorId: "right" }} />);
	expect(screen.getByText("切到产出当前样稿的原装会话接着推进，其余候选自动收起")).toBeTruthy();
	fireEvent.click(screen.getByText(label));
	await waitFor(() => expect(screen.queryByText(label)).toBeNull());
	expect(fetchImpl).toHaveBeenCalledTimes(1);
	const [url, init] = fetchImpl.mock.calls[0]!;
	expect(String(url)).toContain("/api/issues/I1/lead");
	expect(init?.method).toBe("POST");
	expect(JSON.parse(String(init?.body))).toMatchObject({ actorId: "right" });
});
