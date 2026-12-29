// @vitest-environment jsdom
import { readingSessions } from "@/core/state/reading-memory.ts";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { FakeEventSource, jsonRes } from "../../helpers/fixtures.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, railItemFromIssue, seedOwnerRail } from "../../helpers/owner-rail.ts";
import { InboxRail, TopBar, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  const now = Date.UTC(2026, 11, 6, 4, 0, 0);
  const issues: WireIssueSummary[] = [
    {
      id: "I3501",
      title: "带交付物的控制台改版方案",
      state: "in_progress",
      priority: 1,
      assigneeId: "user",
      updatedAt: now - 10_000,
      bodyPreview: "包含可视化报告与架构对比",
      hasArtifacts: true,
      artifactCount: 2,
      artifactTabs: [
        { id: "tab-html", kind: "html", label: "preview.html", path: "preview.html" },
        { id: "tab-md", kind: "md", label: "report.md", path: "report.md" },
      ],
      latestReceipt: {
        replyId: "msg1",
        deliveredAt: now - 120_000,
        wokenAt: now - 60_000,
        readAt: Date.UTC(2026, 11, 6, 3, 23, 0),
        readerName: "凭据与接入",
      },
      sources: [],
    },
    {
      id: "I3502",
      title: "无交付物的普通确认单",
      state: "blocked",
      priority: 2,
      assigneeId: "agent1",
      ownerSignal: "notify",
      updatedAt: now - 20_000,
      bodyPreview: "等待上游依赖解除",
      hasArtifacts: false,
      artifactCount: 0,
      sources: [],
    },
    {
      id: "I3503",
      title: "已完成的历史工单",
      state: "closed",
      priority: 0,
      assigneeId: "agent1",
      updatedAt: now - 60 * 60 * 1000,
      hasArtifacts: false,
      artifactCount: 0,
      sources: [],
    },
  ];

  return {
    epoch: "e1",
    minSeq: 1,
    seq: 10,
    serverTime: now,
    build: "test",
    actors: [
      { id: "agent1", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now },
      { id: "agent2", name: "调度线", kind: "project", status: "running", updatedAt: now },
      { id: "worker1", name: "前端巡检 Worker", kind: "worker", status: "running", updatedAt: now },
      { id: "worker2", name: "闲置 Worker", kind: "worker", status: "idle", updatedAt: now - 5_000 },
    ],
    openIssues: issues,
    issueDeps: [],
    recentMessages: [],
    unreadRepliesCount: 1,
    ...overrides,
  };
}

describe("W3 Workbench features", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: SyncStore;

  beforeEach(() => {
    readingSessions.clear();
    // Overview view memory is module-scoped by design (survives remounts); isolate tests from each other.
    viewMemory.inboxTab = "pending";
    viewMemory.inboxQuery = "";
    viewMemory.scroll.clear();
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = new SyncStore();
    const boot = makeBootstrap();
    store.hydrate(boot);
    seedOwnerRail(store, {
      pending: [railItemFromIssue(boot.openIssues[0]!, { attentionKind: "needs_reply", openRequestCount: 1 })],
      recent: [railItemFromIssue(boot.openIssues[1]!, { section: "recent", attentionKind: null, isUnread: false })],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("TopBar renders Leaf Agent brand, todo count, search, and mobile theme toggle without retired desktop nav", () => {
    const onNavChange = vi.fn();
    const onOpenCmd = vi.fn();
    const onThemeChange = vi.fn();

    act(() => {
      root.render(
        <TopBar
          theme="light"
          store={store}
          onNavChange={onNavChange}
          onOpenCommandPalette={onOpenCmd}
          onThemeChange={onThemeChange}
        />,
      );
    });

    expect(container.textContent).toContain("Leaf Agent");
    expect(container.textContent).not.toContain("Master");
    expect(container.textContent).not.toContain("实时同步");
    expect(container.querySelector("[data-top-nav]")).toBeNull();

    expect(container.querySelector("[data-todo-count]")?.textContent).toBe("1");
    expect(container.querySelector("[data-theme-toggle]")?.className).not.toContain("max-md:hidden");
    const leafLogo = container.querySelector<SVGSVGElement>("[data-leaf-logo]");
    expect(leafLogo).not.toBeNull();
    expect(leafLogo?.getAttribute("viewBox")).toBe("-360 18 850 982");
    expect(leafLogo?.getAttribute("fill")).toBe("currentColor");
    expect(leafLogo?.querySelectorAll("path").length).toBe(2);

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="返回工作台首页"]')?.click();
      container.querySelector<HTMLButtonElement>("[data-cmd-k]")?.click();
      container.querySelector<HTMLButtonElement>("[data-theme-toggle]")?.click();
    });

    expect(onNavChange).toHaveBeenCalledWith("overview");
    expect(onOpenCmd).toHaveBeenCalledTimes(1);
    expect(onThemeChange).toHaveBeenCalledWith("dark");
  });

  it("TopBar defers /healthz until connected and shows only Feishu disconnection and backlog", async () => {
    vi.useFakeTimers();
    const probe = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonRes({ channels: { feishu: { status: "stopped" } } }))
      .mockResolvedValueOnce(jsonRes({ channels: { feishu: { status: "degraded" } }, outbound: { pendingUserInboxCount: 2 } }))
      .mockResolvedValueOnce(jsonRes({ channels: { feishu: { status: "ready" } }, outbound: { pendingUserInboxCount: 2 } }))
      .mockResolvedValueOnce(jsonRes({ channels: {} }))
      .mockImplementation(() => new Promise<Response>(() => {}));
    const warning = () => container.querySelector("[data-external-channel-warning]")?.textContent;
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    act(() => root.render(<TopBar store={store} theme="light" />));
    await advance(30_000);
    act(() => store.setConnectionStatus("open"));
    await advance(1_499);
    expect(probe).not.toHaveBeenCalled();
    await advance(1);
    expect(probe).toHaveBeenCalledExactlyOnceWith("/healthz", expect.objectContaining({ method: "GET", credentials: "include" }));
    expect(warning()).toBe("飞书连接已中断");
    await advance(29_999);
    expect(probe).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(warning()).toBe("飞书连接已中断（有待补发消息）");
    await advance(30_000);
    expect(warning()).toBeUndefined();
    await advance(30_000);
    expect(warning()).toBeUndefined();
    await advance(30_000);
    act(() => store.setConnectionStatus("offline"));
    expect(probe.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    await advance(30_000);
    expect(probe).toHaveBeenCalledTimes(5);
    act(() => store.setConnectionStatus("open"));
    await advance(1_500);
    expect(probe).toHaveBeenCalledTimes(6);
    act(() => root.render(null));
    expect(probe.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  });

  it("WorkbenchShell on a phone uses Mobile Push Stack with zero 56px rail strip and no PaneSwitcher", () => {
    act(() => {
      root.render(
        <WorkbenchShell
          store={store}
          viewportWidth={390}
          issueDetailPanel={(ctx) => <div data-detail-id={ctx.selectedIssueId ?? ""} />}
          chatPanel={<div data-test-chat="" />}
        />,
      );
    });

    const shell = () => container.querySelector("[data-workbench-shell]");
    expect(container.querySelector("[data-pane-switcher]")).toBeNull();
    expect(shell()?.getAttribute("data-mobile-stack")).toBe("true");
    // Root Inbox is full-screen on phones, never the 56px strip.
    expect(shell()?.getAttribute("data-compact-pane")).toBe("inbox");
    expect(container.querySelector("[data-inbox-collapsed='false']")).not.toBeNull();
    expect(container.querySelector("[data-inbox-collapsed='true']")).toBeNull();

    // Picking a pending request pushes its chat to the front; phones never auto-open the artifact pane.
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-inbox-item='I3501']")?.click();
    });
    expect(shell()?.getAttribute("data-compact-pane")).toBe("chat");
    expect(shell()?.getAttribute("data-layout")).toBe("three_pane");
    expect(container.querySelector("[data-detail-id='I3501']")).not.toBeNull();
  });

  it("WorkbenchShell on desktop renders no compact pane switcher", () => {
    act(() => {
      root.render(<WorkbenchShell store={store} viewportWidth={1440} chatPanel={<div />} />);
    });
    expect(container.querySelector("[data-pane-switcher]")).toBeNull();
  });

  it("updates the open drawer and header from worker sync actions without a refresh", async ({ onTestFinished }) => {
    const boot = makeBootstrap({ actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "running", updatedAt: 1 }] });
    const source = new FakeEventSource("/api/sync/stream");
    const missedId = "del-sim-missed";
    let deltas = 0;
    const engine = new SyncEngine({
      store, live: new LiveLaneStore(), createChannel: () => null, createEventSource: () => source,
      fetchJson: async <T,>(path: string) => {
        if (path === "/api/bootstrap") return boot as T;
        expect(path).toContain(`/api/sync?since=${store.appliedSeq}&`);
        deltas++;
        const seq = store.appliedSeq + 1;
        return { epoch: boot.epoch, seq, hasMore: false, actions: [{
          seq, entityType: "actor", op: "upsert", entityId: missedId,
          payload: { id: missedId, name: missedId, kind: "worker", status: "running", updatedAt: seq },
        }] } as T;
      },
    });
    engine.start();
    onTestFinished(() => engine.stop());
    await engine.resync();
    source.open();
    act(() => {
      root.render(<WorkbenchShell store={store} viewportWidth={1280} standaloneMainChatPanel={ctx => <>{ctx.collaborationTrigger}<textarea /></>} />);
    });
    const trigger = container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!;
    await act(async () => {
      trigger.click();
      await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
    });
    const drawer = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
    expect(drawer.getAttribute("aria-modal")).toBe("false");
    expect(container.querySelector("[data-collaboration-drawer-backdrop]")).toBeNull();
    const composer = container.querySelector("textarea")!;
    composer.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true });
    composer.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    const id = "del-sim-2186456e";
    vi.useFakeTimers();
    for (const [status, label, count, statusLine] of [["idle", null, 1], ["running", "运行中", 2], ["idle", null, 1], ["idle", "失败", 1, "[turn_failed_exhausted x3] timeout"], ["failed", "失败", 1]] as const) {
      const seq = store.appliedSeq + 1;
      act(() => {
        source.emit("sync", JSON.stringify({ seq, entityType: "actor", op: "upsert", entityId: id,
          payload: { id, name: id, kind: "worker", parentId: "agent1", status, statusLine, updatedAt: seq } }));
      });
      if (status === "idle") act(() => vi.advanceTimersByTime(250));
      const row = drawer.querySelector(`[data-collaborator-row="${id}"]`);
      if (label === null) expect(row).toBeNull();
      else expect(row?.textContent).toContain(label);
      expect(trigger.getAttribute("aria-label")).toContain(`${count} 路并行中`);
      expect(drawer.textContent).toContain(`${count} 路并行中`);
      expect(document.activeElement).toBe(composer);
    }
    await act(async () => {
      source.emit("live", JSON.stringify({ actorId: missedId, kind: "status", text: "running", ts: Date.now() }));
    });
    expect(deltas).toBe(1);
    expect(drawer.querySelector(`[data-collaborator-row="${missedId}"]`)?.textContent).toContain("运行中");
    expect(trigger.getAttribute("aria-label")).toContain("2 路并行中");
  });

  it.each([800, 900, 959])("switches to overlay only while the open rail leaves too little space at %ipx", (width) => {
    const render = (w: number) => act(() => root.render(<WorkbenchShell store={store} viewportWidth={w} selectedIssueId="I3502" />));
    render(width);
    const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
    const toggleRail = () => act(() => container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]")!.click());
    expect(shell.dataset.chatOverlay).toBe("false");
    toggleRail();
    expect(shell.dataset.chatOverlay).toBe("true");
    expect(shell.style.gridTemplateColumns).toBe("272px minmax(0px, 1fr)");
    act(() => container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!.click());
    expect(shell.querySelector("[data-chat-overlay-backdrop]")).not.toBeNull();
    toggleRail();
    expect(shell.dataset.chatOverlay).toBe("false");
    expect(shell.querySelector("[data-chat-overlay-backdrop]")).toBeNull();
    toggleRail();
    render(960);
    expect(shell.dataset.chatOverlay).toBe("false");
    expect(shell.style.gridTemplateColumns).toBe("220px minmax(0px, 1fr) 320px");
  });

  it("keeps the issue chat behind a modal drawer even on wide screens", async () => {
    act(() => root.render(<WorkbenchShell store={store} viewportWidth={1440} selectedIssueId="I3502" issueDetailPanel={ctx => ctx.collaborationTrigger} />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click();
      await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
    });
    expect(container.querySelector("[data-collaboration-drawer]")?.getAttribute("aria-modal")).toBe("true");
    expect(container.querySelector('[data-pane="main"]')?.hasAttribute("data-collaboration-open")).toBe(false);
    const backdrop = container.querySelector<HTMLElement>("[data-collaboration-drawer-backdrop]")!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      backdrop.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
      backdrop.click();
    });
    expect(container.querySelector("[data-collaboration-drawer]")).toBeNull();
  });

  it.each([800, 1119, 1120, 1280, 1440])("reserves space for collaborators beside main chat at %ipx and restores the pinned rail", async (width) => {
    localStorage.setItem("artifacts.rail.pinned.narrow", "1");
    act(() => {
      root.render(<WorkbenchShell store={store} viewportWidth={width} standaloneMainChatPanel={ctx => ctx.collaborationTrigger} />);
    });
    const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
    const original = shell.style.gridTemplateColumns;
    const main = shell.querySelector<HTMLElement>('[data-pane="main"]')!;
    expect(main.dataset.collaborationOpen).toBeUndefined();
    expect(shell.dataset.railFolded).toBe("false");
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click();
      await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
    });
    const drawer = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
    expect(drawer.getAttribute("aria-modal")).toBe(String(width < 1120));
    expect(Boolean(container.querySelector("[data-collaboration-drawer-backdrop]"))).toBe(width < 1120);
    expect(drawer.style.width).toBe("372px");
    expect(main.dataset.collaborationOpen).toBe("true");
    expect(shell.style.gridTemplateColumns).toBe(`${width === 800 ? 56 : 272}px minmax(0px, 1fr) ${drawer.style.width}`);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(shell.dataset.railFolded).toBe("false");
    expect(shell.style.gridTemplateColumns).toBe(original);
    expect(main.dataset.collaborationOpen).toBeUndefined();
  });

  it.each([820, 1100])("keeps one reading pane after opening HTML and collapsing chat at %ipx", width => {
    act(() => root.render(<WorkbenchShell store={store} viewportWidth={width} selectedIssueId="I3501"
      issueDetailPanel={ctx => <button data-preview="" onClick={() => ctx.openArtifactTab(ctx.selectedIssue!.artifactTabs![0]!)} />}
      chatPanel={ctx => <button data-collapse="" onClick={ctx.onCollapseDock} />}
    />));
    const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
    act(() => shell.querySelector<HTMLButtonElement>("[data-preview]")!.click());
    expect(shell.dataset.artifactsOpen).toBe("true");
    act(() => shell.querySelector<HTMLButtonElement>("[data-collapse]")!.click());
    expect(shell.dataset.chatMode).toBe("collapsed");
    expect(shell.querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
    expect(shell.style.gridTemplateColumns).toBe("56px minmax(0px, 1fr)");
  });

  it("reserves a drawer column beyond the chat without changing the saved split", async () => {
    localStorage.setItem("leaf.pref.artifactRatio", "0.3");
    act(() => {
      root.render(<WorkbenchShell store={store} viewportWidth={1440} standaloneMainChatPanel={ctx => (
        <>
          <button data-preview="" onClick={() => ctx.openArtifactTab({ id: "doc", kind: "md", label: "doc", path: "doc.md" })} />
          {ctx.collaborationTrigger}
        </>
      )} />);
    });
    const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
    act(() => { container.querySelector<HTMLButtonElement>("[data-preview]")!.click(); });
    const split = shell.style.gridTemplateColumns;
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click();
      await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
    });
    expect(shell.style.gridTemplateColumns).toBe("272px minmax(0px, 300fr) minmax(0px, 700fr) 372px");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(shell.style.gridTemplateColumns).toBe(split);
  });

  it("keeps chat mounted across peer tab changes and unwinds fullscreen before switching back", () => {
    let chatMountCount = 0;

    function StatefulChat() {
      const [counter, setCounter] = useState(0);
      useEffect(() => {
        chatMountCount++;
      }, []);
      return (
        <div>
          <span data-chat-counter="">{counter}</span>
          <button type="button" data-chat-inc="" onClick={() => setCounter((c) => c + 1)}>
            +1
          </button>
        </div>
      );
    }

    let openSelectedArtifacts: (() => void) | null = null;
    act(() => {
      root.render(
        <WorkbenchShell
          store={store}
          viewportWidth={1439}
          issueDetailPanel={(ctx) => {
            openSelectedArtifacts = () => ctx.openArtifacts(ctx.selectedIssue?.artifactTabs ?? []);
            return <div data-detail-id={ctx.selectedIssueId ?? ""} />;
          }}
          artifactsPanel={(ctx) => (
            <div data-active-artifact={ctx.activeArtifactTab?.id ?? ""} />
          )}
          chatPanel={<StatefulChat />}
        />,
      );
    });

    const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]");
    expect(shell()?.getAttribute("data-layout")).toBe("three_pane");
    expect(shell()?.getAttribute("data-rail-folded")).toBe("false");
    expect(chatMountCount).toBe(1);

    // Mutate chat local state to prove zero unmount across pane transitions.
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-chat-inc]")?.click();
    });
    expect(container.querySelector("[data-chat-counter]")?.textContent).toBe("1");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-inbox-item='I3501']")?.click();
    });
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("false");
    act(() => {
      openSelectedArtifacts?.();
    });
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("true");
    expect(shell()?.dataset.railFolded).toBe("false");
    expect(container.querySelector("[data-active-artifact='tab-html']")).not.toBeNull();
    expect(chatMountCount).toBe(1);
    expect(container.querySelector("[data-chat-counter]")?.textContent).toBe("1");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")?.click();
    });
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("true");
    expect(shell()?.dataset.chatMode).toBe("collapsed");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("true");
    expect(shell()?.dataset.chatMode).toBe("dock");
    expect(shell()?.querySelector('[data-pane="chat"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("false");
    expect(shell()?.getAttribute("data-rail-folded")).toBe("false");

    act(() => container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]")!.click());
    act(() => openSelectedArtifacts?.());
    expect(shell()?.getAttribute("data-artifacts-open")).toBe("true");
    expect(shell()?.getAttribute("data-rail-folded")).toBe("true");
    expect(container.querySelectorAll("[data-inbox-strip-item]")).toHaveLength(2);
  });

  it("InboxRail defaults to grouped mode (等你拍板 / 其余), drops body preview snippet, and toggles unified mode", () => {
    const now = Date.UTC(2026, 11, 6, 4, 0, 0);
    const mdStore = new SyncStore();
    mdStore.hydrate(
      makeBootstrap({
        openIssues: [
          {
            id: "I3471",
            title: "含 Markdown 预览的待办工单",
            state: "open",
            priority: 2,
            assigneeId: "user",
            ownerSignal: "needs_decision",
            updatedAt: now - 5_000,
            bodyPreview: "## **核心结论**：请看 [设计稿](https://example.com) 与 [[deliver/report.md]] 的 `API` 与 *斜体* __加粗__ **截断",
            hasArtifacts: true,
            artifactCount: 1,
            latestReceipt: {
              replyId: "msg1",
              deliveredAt: now - 120_000,
              wokenAt: now - 60_000,
              readAt: Date.UTC(2026, 11, 6, 3, 23, 0),
              readerName: "凭据与接入",
            },
            sources: [],
          },
          {
            id: "I3502",
            title: "已交回 agent 处理的历史工单",
            state: "doing",
            priority: 1,
            assigneeId: "agent1",
            ownerSignal: "quiet",
            meta: { decidedBy: "user", approval: "approved" },
            updatedAt: now - 20_000,
            bodyPreview: "已拍板交回执行",
            hasArtifacts: false,
            artifactCount: 0,
            sources: [],
          },
        ],
      }),
    );
    seedOwnerRail(mdStore, {
      pending: [makeOwnerRailItem({ id: "I3471", title: "含 Markdown 预览的待办工单", status: "open", priority: 2, attentionKind: "needs_reply", openRequestCount: 1, lastActivityAt: now - 5_000 })],
      recent: [makeOwnerRailItem({ id: "I3502", title: "已交回 agent 处理的历史工单", status: "doing", priority: 1, section: "recent", attentionKind: null, isUnread: false, lastActivityAt: now - 20_000 })],
    });

    const onSelect = vi.fn();
    act(() => {
      root.render(
        <InboxRail selectedIssueId={null} onSelectIssue={onSelect} store={mdStore} />,
      );
    });

    // Option B InboxRail tabs: 待处理 / 标记 / 已完成, zero body preview snippet, and recent-handled dashed divider.
    expect(container.querySelector("[data-inbox-filter]")).toBeNull();
    const tabButtons = [...container.querySelectorAll<HTMLButtonElement>("[data-inbox-tab]")];
    expect(tabButtons.map((b) => b.getAttribute("data-inbox-tab"))).toEqual(["pending", "flag", "done"]);
    expect(tabButtons[0]?.getAttribute("aria-selected")).toBe("true");
    const ids = [...container.querySelectorAll("[data-inbox-item]")].map((el) => el.getAttribute("data-inbox-item"));
    expect(ids).toEqual(["I3471", "I3502"]);
    expect(container.querySelector("[data-inbox-preview]")).toBeNull();
    expect(container.querySelector("[data-inbox-title='I3471']")?.textContent).toBe("含 Markdown 预览的待办工单");
    const row = container.querySelector<HTMLElement>("[data-inbox-item]")!;
    expect(row.textContent).not.toContain(ids[0]);
    expect(row.title).toContain(ids[0]);
    expect(row.getAttribute("aria-label")).toContain(ids[0]);
    expect(container.textContent).not.toContain("核心结论");
  });

  it("InboxRail uses PanelLeftClose / PanelLeftOpen with crisp collapse controls (Option B)", () => {
    const onToggleCollapse = vi.fn();
    act(() => {
      root.render(
        <InboxRail selectedIssueId="I3501" onSelectIssue={() => {}} onToggleCollapse={onToggleCollapse} store={store} />,
      );
    });
    const collapseBtn = container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]");
    expect(collapseBtn).not.toBeNull();
    expect(collapseBtn?.getAttribute("aria-label")).toBe("收起侧栏");
    expect(collapseBtn?.querySelector("svg.lucide-panel-left-close")).not.toBeNull();
    expect(collapseBtn?.querySelector("svg.lucide-pin-off")).toBeNull();

    act(() => {
      root.render(
        <InboxRail selectedIssueId="I3501" onSelectIssue={() => {}} onToggleCollapse={onToggleCollapse} collapsed store={store} />,
      );
    });
    const expandBtn = container.querySelector<HTMLButtonElement>("[data-inbox-expand]");
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute("aria-label")).toBe("展开侧栏");
    expect(expandBtn?.querySelector("svg.lucide-panel-left-open")).not.toBeNull();
  });

  it("Overview inbox tab selection survives an unmount/remount (e.g. 看板 → 总览) instead of resetting", () => {
    const mount = () =>
      act(() => {
        root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
      });
    mount();
    act(() => container.querySelector<HTMLButtonElement>("[data-inbox-tab='flag']")!.click());
    expect(container.querySelector("[data-inbox-tab='flag']")?.getAttribute("aria-selected")).toBe("true");
    act(() => root.render(<div />));
    mount();
    expect(container.querySelector("[data-inbox-tab='flag']")?.getAttribute("aria-selected")).toBe("true");
  });

  it("virtualizes both rail widths and scrolls past all pending issues into recent ones", () => {
    const now = Date.UTC(2026, 11, 6, 4, 0, 0);
    const largeIssues: WireIssueSummary[] = Array.from({ length: 3500 }, (_, i) => ({
      id: `I${10000 + i}`,
      title: i === 2789 ? "特别目标工单：网关证书续期" : `批量压测工单 #${i}`,
      state: i % 5 === 0 ? "in_progress" : "open",
      priority: i % 3,
      assigneeId: "user",
      updatedAt: now - i * 1000,
      bodyPreview: `第 ${i} 条工单摘要`,
      hasArtifacts: i % 10 === 0,
      artifactCount: i % 10 === 0 ? 1 : 0,
      sources: [],
    }));

    const largeStore = new SyncStore();
    largeStore.hydrate(makeBootstrap({ openIssues: largeIssues }));
    seedOwnerRail(largeStore, {
      pending: largeIssues.map((it) => railItemFromIssue(it, { attentionKind: "needs_reply", openRequestCount: 1 })),
      recent: [makeOwnerRailItem({ id: "I1" }), makeOwnerRailItem({ id: "I2" })],
    });
    const onSelect = vi.fn();

    // 1. Expanded mode: virtualize all 3,500 open owner issues in 待处理 (<< 3,500 mounted)
    act(() => {
      root.render(
        <InboxRail selectedIssueId={null} onSelectIssue={onSelect} store={largeStore} />,
      );
    });
    const expandedMounted = container.querySelectorAll("[data-inbox-item]").length;
    expect(expandedMounted).toBeGreaterThan(0);
    expect(expandedMounted).toBeLessThanOrEqual(60);

    // 2. The folded rail mounts only the viewport and the pinned keyboard target.
    act(() => {
      root.render(
        <InboxRail selectedIssueId="I10000" onSelectIssue={onSelect} collapsed store={largeStore} />,
      );
    });
    const list = container.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(list.parentElement?.classList.contains("rail-strip")).toBe(true);
    expect(list.classList.contains("no-scrollbar")).toBe(true);
    expect(list.querySelector("[data-inbox-strip-item]")?.getAttribute("aria-setsize")).toBe("3502");
    expect(list.querySelector('[data-inbox-strip-item="I2"]')).toBeNull();
    act(() => {
      list.scrollTop = parseFloat((list.firstElementChild as HTMLElement).style.height) - 600;
      list.dispatchEvent(new Event("scroll"));
    });
    const last = list.querySelector<HTMLButtonElement>('[data-inbox-strip-item="I2"]')!;
    expect(last.getAttribute("aria-posinset")).toBe("3502");
    expect(list.querySelector(".rail-strip-divider .sr-only")?.textContent).toBe("近期处理");
    expect(list.querySelector(`[data-inbox-strip-item="${largeIssues.at(-1)!.id}"]`)).not.toBeNull();
    expect(list.querySelectorAll("[data-inbox-strip-item]").length).toBeLessThanOrEqual(60);
    act(() => last.click());
    expect(onSelect).toHaveBeenCalledWith("I2", expect.arrayContaining(["I10000", "I1", "I2"]));
    const offset = list.scrollTop;
    act(() => root.render(<InboxRail selectedIssueId="I10000" onSelectIssue={onSelect} store={largeStore} />));
    expect(list.parentElement?.classList.contains("rail-strip")).toBe(false);
    expect(list.classList.contains("no-scrollbar")).toBe(false);
    expect(list.scrollTop).toBe(offset);
    expect(list.querySelector('[data-inbox-item="I2"]')).not.toBeNull();
  });

  it("keeps rail choices through async detail hydration, fullscreen and tab changes", async () => {
    // Even if rail pin was previously persisted, opening an issue with artifacts auto-folds InboxRail.
    localStorage.setItem("leaf.vnext.artifacts.rail.pinned.wide", "1");
    localStorage.setItem("leaf.vnext.artifacts.rail.pinned.medium", "1");

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/issues/I3502")) {
        return new Response(
          JSON.stringify({
            id: "I3502",
            title: "异步发现交付物",
            body: "包含报告 ![[deliver/report.html]]",
            files: [
              {
                n: 1,
                name: "report.html",
                path: "deliver/report.html",
                format: "html",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    try {
      let openReportTab: (() => void) | null = null;
      act(() => {
        root.render(
          <WorkbenchShell
            store={store}
            viewportWidth={1280}
            issueDetailPanel={(ctx) => {
              openReportTab = () =>
                ctx.openArtifactTab({
                  id: "path:deliver/report.html",
                  kind: "html",
                  label: "report.html",
                  path: "deliver/report.html",
                });
              return <div data-detail-id={ctx.selectedIssueId ?? ""} />;
            }}
            artifactsPanel={(ctx) => (
              <div data-active-artifact={ctx.activeArtifactTab?.id ?? ""} />
            )}
            chatPanel={<div data-chat-pane="" />}
          />,
        );
      });

      const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]");
      expect(shell()?.getAttribute("data-layout")).toBe("three_pane");

      act(() => {
        container.querySelector<HTMLButtonElement>("[data-inbox-item='I3502']")?.click();
      });
      expect(shell()?.getAttribute("data-artifacts-open")).toBe("false");

      act(() => {
        openReportTab?.();
      });

      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(shell()?.dataset.artifactsOpen).toBe("true");
      expect(shell()?.dataset.railFolded).toBe("false");
      expect(shell()?.style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");
      const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
      click("[data-stage-fullscreen-toggle]");
      expect(shell()?.style.gridTemplateColumns).toBe("272px minmax(0px, 1fr)");
      click("[data-inbox-collapse-toggle]");
      expect(shell()?.style.gridTemplateColumns).toBe("56px minmax(0px, 1fr)");
      click("[data-stage-fullscreen-toggle]");
      expect(shell()?.style.gridTemplateColumns).toBe("56px minmax(0px, 1fr) 360px");
      click("[data-inbox-expand]");
      click('[data-tab-id="issue"]');
      expect(shell()?.dataset.artifactsOpen).toBe("false");
      expect(shell()?.dataset.railFolded).toBe("false");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
