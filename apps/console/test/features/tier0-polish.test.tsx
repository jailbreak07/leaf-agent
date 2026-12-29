// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import {
	COLLABORATOR_ACTOR_LABEL,
	describeActorContext,
	displayActorName,
	isInternalActorId,
	ROOT_ACTOR_LABEL,
	scrubRootName,
} from "@/core/state/actor-label.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { InboxRail, TopBar } from "@/features/workbench/index.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);

function issue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
  return {
    title: `工单 ${overrides.id}`,
    state: "in_progress",
    priority: 1,
    assigneeId: "user",
    updatedAt: NOW - 60_000,
    bodyPreview: "这是一段灰色的正文预览，不应该出现在收件箱里",
    hasArtifacts: false,
    artifactCount: 0,
    sources: [],
    ...overrides,
  };
}

function bootstrap(issues: WireIssueSummary[]): BootstrapResponse {
  return {
    epoch: "tier0",
    minSeq: 1,
    seq: 1,
    serverTime: NOW,
    build: "test",
    actors: [
      { id: "agent1", name: "Master", kind: "root", status: "running", updatedAt: NOW },
      { id: "agent32", name: "token-cost", kind: "project", status: "idle", updatedAt: NOW },
      { id: "agent45", name: "商业模式", kind: "project", status: "idle", updatedAt: NOW },
    ],
    openIssues: issues,
    issueDeps: [],
    recentMessages: [
      { id: "m1", threadId: "main", role: "agent", senderId: "agent1", senderName: "Master",
      	text: "已收到，开始执行。", createdAt: NOW - 5_000 },
    ],
    unreadRepliesCount: 0,
  };
}

const ISSUES = [
  issue({ id: "I3471", title: "新变现双赛道：确认 Apify 与 Atlassian 大陆个人收款门禁", projectId: "agent32",
  	hasArtifacts: true, artifactCount: 2 }),
  issue({ id: "I3260", title: "过目：知识盲区对齐地图", projectId: "agent1" }),
  issue({ id: "I3302", title: "到期前移除或按 PR 拆分结果", assigneeId: "agent1" }),
  issue({ id: "I3421", title: "旭海封号实证复盘", assigneeId: "agent32", column: "doing" }),
  issue({ id: "I3284", title: "PR 门禁选测漏选两项跟进", assigneeId: "agent45", column: "doing" }),
];

/** Letter-circle avatars: a leaf element whose whole text is 1–2 initials and that is styled as a round badge. */
function findLetterAvatars(rootEl: ParentNode): Element[] {
  return Array.from(rootEl.querySelectorAll("span, div")).filter((el) => {
    if (el.children.length > 0) return false;
    const text = (el.textContent ?? "").trim();
    const cls = typeof el.className === "string" ? el.className : "";
    return /^(?:[A-Z?]{1,2}|[\u3400-\u9fff])$/.test(text) && /rounded-(?:pill|full)/.test(cls) &&
    	/size-[456]/.test(cls);
  });
}

describe("Tier 0 polish: actor display names", () => {
  it("maps internal root vocabulary to the public label", () => {
    expect(displayActorName("Master")).toBe(ROOT_ACTOR_LABEL);
    expect(displayActorName("master", "agent1")).toBe(ROOT_ACTOR_LABEL);
    expect(displayActorName("agent1", "agent1")).toBe(ROOT_ACTOR_LABEL);
    expect(displayActorName(undefined, "agent1")).toBe(ROOT_ACTOR_LABEL);
    expect(displayActorName("Master · Opus")).toBe("Leaf Agent · Opus");
    expect(displayActorName("token-cost", "agent32")).toBe("token-cost");
    expect(displayActorName("Mastery")).toBe("Mastery");
  });

  it("masks raw delegate/worker internal actor IDs instead of exposing them to users", () => {
    expect(isInternalActorId("agy:del-sim-f705fc36")).toBe(true);
    expect(isInternalActorId("codex:del-model-1234abcd")).toBe(true);
    expect(isInternalActorId("del-sim-f705fc36")).toBe(true);
    expect(isInternalActorId("fork-a1b2c3d4")).toBe(true);
    expect(isInternalActorId("dream-agent1-c4")).toBe(true);
    expect(isInternalActorId("dream-proj-1-c12")).toBe(true);
    expect(isInternalActorId("BuildWorker")).toBe(false);
    expect(isInternalActorId("dream-team")).toBe(false);
    expect(displayActorName("agy:del-sim-f705fc36", "del-sim-f705fc36")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName("codex:del-1234abcd", "del-1234abcd")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName("del-sim-f705fc36", "del-sim-f705fc36")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName("dream-agent1-c4", "dream-agent1-c4")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName(undefined, "dream-proj-1-c12")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName(undefined, "del-sim-f705fc36")).toBe(COLLABORATOR_ACTOR_LABEL);
    expect(displayActorName("BuildWorker", "del-sim-f705fc36")).toBe("BuildWorker");
  });

  it("normalizes actors and message senders at the sync-store boundary", () => {
    const store = new SyncStore();
    store.hydrate(bootstrap(ISSUES));
    expect(store.actors.get("agent1")?.name).toBe(ROOT_ACTOR_LABEL);
    expect(store.getRecentMessages()[0]?.senderName).toBe(ROOT_ACTOR_LABEL);
    store.applyAction({
      seq: 2,
      entityType: "actor",
      entityId: "agent1",
      op: "upsert",
      payload: { id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
    } as Parameters<SyncStore["applyAction"]>[0]);
    expect(store.actors.get("agent1")?.name).toBe(ROOT_ACTOR_LABEL);
  });
});

describe("Tier 0 polish: rendered surfaces", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: SyncStore;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = new SyncStore();
    store.hydrate(bootstrap(ISSUES));
    seedOwnerRail(store, {
      pending: [
        railItemFromIssue(ISSUES.find((i) => i.id === "I3471")!, { attentionKind: "needs_reply", openRequestCount: 1 }),
        railItemFromIssue(ISSUES.find((i) => i.id === "I3260")!, { attentionKind: "needs_reply", openRequestCount: 1 }),
      ],
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("TopBar shows a frameless, theme-adaptive leaf mark", () => {
    act(() => root.render(<TopBar store={store} theme="light" />));
    const logo = container.querySelector("[data-leaf-logo]");
    expect(logo).not.toBeNull();
    expect(logo?.getAttribute("class")).toContain("text-accent");
    expect(logo?.getAttribute("fill")).toBe("currentColor");
    // No boxed tile around the mark: its parent is the brand button itself, with no background fill.
    const parent = logo?.parentElement;
    expect(parent?.tagName).toBe("BUTTON");
    expect(parent?.className).not.toMatch(/\bbg-(?:sig|ink|black)\b/);
    expect(container.textContent).not.toContain("Master");
  });

  it("main chat is titled 「主对话」 and never leaks `Master` or letter avatars", () => {
    act(() => root.render(<ChatPane store={store} issueId={null} />));
    expect(container.querySelector("[data-chat-binding-label]")?.textContent).toBe("主对话");
    expect(container.textContent).not.toContain("Master");
    expect(container.textContent).toContain(ROOT_ACTOR_LABEL);
    expect(findLetterAvatars(container)).toEqual([]);
  });

	it("inbox rows drop the body preview and collapsed mode retains the active issue", () => {
    act(() => root.render(<InboxRail store={store} selectedIssueId="I3471" onSelectIssue={() => {}}
    	onToggleCollapse={() => {}} />));
    expect(container.querySelector("[data-inbox-preview]")).toBeNull();
    expect(container.textContent).not.toContain("灰色的正文预览");
    const expandedRow = container.querySelector("[data-inbox-item='I3471']")?.parentElement as HTMLElement;
    const scrollerBefore = container.querySelector("[role='listbox']");
		expect(expandedRow.style.height).toBe("62px");

    act(() => root.render(<InboxRail store={store} selectedIssueId="I3471" onSelectIssue={() => {}}
    	onToggleCollapse={() => {}} collapsed />));
		expect(container.querySelector("[data-inbox-strip-item='I3471']")).not.toBeNull();
		expect(container.querySelectorAll("[data-inbox-strip-item]")).toHaveLength(2);
	    // The listbox remains mounted while the rail switches to top-level controls.
    expect(container.querySelector("[role='listbox']")).toBe(scrollerBefore);
  });

  it("reports the ordered inbox issue ids for Prev / Next stepping (Owner-relevant only)", () => {
    const onOrderChange = vi.fn();
    act(() => root.render(<InboxRail store={store} selectedIssueId={null} onSelectIssue={() => {}}
    	onOrderChange={onOrderChange} />));
    const last = onOrderChange.mock.calls.at(-1)?.[0] as string[];
    const domOrder = Array.from(container.querySelectorAll("[data-inbox-item]")).map((el) =>
    	el.getAttribute("data-inbox-item"));
    expect(last).toEqual(domOrder);
    // Only Owner-relevant issues belong in InboxRail; internal agent doing issues stay on Kanban Board.
    expect([...last].sort()).toEqual(["I3260", "I3471"]);
  });

  it("issue header keeps chrome clean and supports [ / ] and Alt+Arrow keyboard stepping", async () => {
    const onSelectIssue = vi.fn();
    const fetchImpl: typeof fetch = vi.fn(async () => new Response(JSON.stringify({ id: "I3260",
    	title: "过目", status: "open", body: "正文" }), { status: 200 }));
    const order = ["I3471", "I3260", "I3302"];
    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3260" issueOrder={order} onSelectIssue={onSelectIssue}
        	store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
    });
    expect(container.querySelector("[data-issue-sticky-header]")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
    });
    expect(onSelectIssue).toHaveBeenLastCalledWith("I3302");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }));
    });
    expect(onSelectIssue).toHaveBeenLastCalledWith("I3471");

    // `[` typed inside a text field is text, not navigation.
    const callsBefore = onSelectIssue.mock.calls.length;
    const input = document.createElement("textarea");
    container.appendChild(input);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
    });
    expect(onSelectIssue.mock.calls.length).toBe(callsBefore);
    expect(container.textContent).not.toContain("Master");
    expect(findLetterAvatars(container)).toEqual([]);
  });

  it("ignores `[` shortcut on the first issue of the queue and steps forward on `]`", async () => {
    const onSelectIssue = vi.fn();
    const fetchImpl: typeof fetch = vi.fn(async () => new Response(JSON.stringify({ id: "I3471",
    	title: "x", status: "open", body: "" }), { status: 200 }));
    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3471" issueOrder={["I3471", "I3260"]} onSelectIssue={onSelectIssue}
        	store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
    });
    expect(onSelectIssue).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
    });
    expect(onSelectIssue).toHaveBeenLastCalledWith("I3260");
  });

  it("deliverable card actions are restrained, weak CTAs (never solid black) that still show hover / focus feedback",
  	() => {
    act(() => root.render(<MarkdownView source={"![[/workspace/LeafAgent/deliver/report.html]]"}
    	onRefClick={() => {}} />));
    const openPane = container.querySelector<HTMLElement>("[data-ref-action='open-pane']");
    const openTab = container.querySelector<HTMLElement>("[data-ref-action='open-tab']");
    expect(openPane?.textContent).toContain("预览");
    expect(openPane?.textContent).not.toContain("右侧预览");
    expect(openTab?.textContent).toContain("新标签页打开");
    for (const el of [openPane, openTab]) {
      const cls = el?.className ?? "";
      expect(cls).not.toMatch(/\bbg-sig\b/);
      expect(cls).not.toMatch(/\btext-sig-ink\b/);
      expect(cls).not.toMatch(/\bshadow-xs\b/);
      expect(cls).toMatch(/focus-visible:outline/);
      expect(cls).toMatch(/hover:/);
    }
    expect(openPane?.className).not.toContain("border");
    expect(openPane?.className).toContain("hover:bg-hover");
    expect(openPane?.className).toContain("text-ink-2");
  });

  it("scrubs Master/用户 prose without mutating filesystem paths", () => {
    expect(scrubRootName("hold 项目被 Master/用户放行后")).toBe("hold 项目被 Leaf Agent/用户放行后");
    for (const workDir of ["/projects/team/Master", "D:\\spaces\\Master"]) {
      const report = `${workDir}/deliverables/I12/report.md`;
      expect(scrubRootName(report)).toBe(report);
      const context = describeActorContext({ ...bootstrap([]).actors[0]!, workDir });
      expect(context.title).toBe(ROOT_ACTOR_LABEL);
      expect(context.branchLabel).toBe("Master");
    }
  });
});
