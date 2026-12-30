// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireMessage } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { RecordArtifactView } from "@/features/artifacts/ArtifactRenderers.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import {
  WorkbenchShell,
  inferFileArtifactKind,
  openRefTarget,
  resolveRefAction,
} from "@/features/workbench/index.ts";
import { flushMicrotasks } from "../../helpers/dom.ts";

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  const now = Date.UTC(2026, 11, 9, 7, 0, 0);
  return {
    epoch: "e1",
    minSeq: 1,
    seq: 10,
    serverTime: now,
    build: "test",
    actors: [
      { id: "agent1", name: "调度线", kind: "project", status: "running", updatedAt: now },
    ],
    openIssues: [
      {
        id: "I3501",
        title: "目标工单 I3501",
        state: "in_progress",
        priority: 1,
        assigneeId: "agent1",
        updatedAt: now - 10_000,
        hasArtifacts: true,
        artifactCount: 1,
        artifactTabs: [
          { id: "tab-md", kind: "md", label: "report.md", path: "deliver/report.md" },
        ],
        sources: [],
      },
      {
        id: "I3502",
        title: "普通工单 I3502",
        state: "open",
        priority: 2,
        assigneeId: "agent1",
        updatedAt: now - 20_000,
        hasArtifacts: false,
        artifactCount: 0,
        sources: [],
      },
    ],
    issueDeps: [],
    recentMessages: [],
    unreadRepliesCount: 0,
    ...overrides,
  };
}

describe("open-ref helper", () => {
  it("infers file artifact kinds consistently across extensions", () => {
    expect(inferFileArtifactKind("deliver/report.html")).toBe("html");
    expect(inferFileArtifactKind("deliver/index.HTM")).toBe("html");
    expect(inferFileArtifactKind("docs/guide.md")).toBe("md");
    expect(inferFileArtifactKind("docs/guide.markdown#L10-L20")).toBe("md");
    expect(inferFileArtifactKind("docs/guide.MDX")).toBe("md");
    expect(inferFileArtifactKind("data/metrics.csv")).toBe("csv");
    expect(inferFileArtifactKind("changes/fix.diff")).toBe("diff");
    expect(inferFileArtifactKind("images/shot.png")).toBe("image");
    expect(inferFileArtifactKind("logs/run.log")).toBe("txt");
    expect(inferFileArtifactKind("src/app.ts")).toBe("code");
  });

  it("resolves issue, file, record, and input refs and ignores unknown refs", () => {
    expect(resolveRefAction("I3501")).toEqual({ kind: "issue", issueId: "I3501" });

    expect(resolveRefAction("deliver/report.html")).toEqual({
      kind: "artifact",
      tab: {
        id: "path:deliver/report.html",
        kind: "html",
        label: "report.html",
        path: "deliver/report.html",
      },
    });

    expect(resolveRefAction("note42")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:note42",
        kind: "record",
        label: "笔记 #42",
        recordId: "note42",
      },
    });

    expect(resolveRefAction("message108")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:message108",
        kind: "record",
        label: "消息 #108",
        recordId: "message108",
      },
    });

    expect(resolveRefAction("tool99#L2-L9")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:tool99#L2-L9",
        kind: "record",
        label: "工具记录 #99 L2-L9",
        recordId: "tool99#L2-L9",
      },
    });

    expect(resolveRefAction("input15#L1-L4")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:input15#L1-L4",
        kind: "record",
        label: "输入 #15 L1-4",
        recordId: "input15#L1-L4",
      },
    });

    expect(resolveRefAction("inbox:agent1:88")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:inbox:agent1:88",
        kind: "record",
        label: "你的原话 #88",
        recordId: "inbox:agent1:88",
      },
    });

    expect(resolveRefAction("cli-history-abcdef012345")).toEqual({
      kind: "artifact",
      tab: {
        id: "record:cli-history-abcdef012345",
        kind: "record",
        label: "本地历史会话",
        recordId: "cli-history-abcdef012345",
      },
    });

    expect(resolveRefAction("plain-unknown-token")).toBeNull();
  });

  it("dispatches to selectIssue or openArtifacts without silently dropping valid refs", () => {
    const selectIssue = vi.fn();
    const openArtifacts = vi.fn();

    expect(openRefTarget("I3501", { selectIssue, openArtifacts })).toBe(true);
    expect(selectIssue).toHaveBeenCalledWith("I3501");

    expect(openRefTarget("note7", { selectIssue, openArtifacts })).toBe(true);
    expect(openArtifacts).toHaveBeenLastCalledWith([
      { id: "record:note7", kind: "record", label: "笔记 #7", recordId: "note7" },
    ]);

    expect(openRefTarget("cli-history-99aabbcc", { selectIssue, openArtifacts })).toBe(true);
    expect(openArtifacts).toHaveBeenLastCalledWith([
      { id: "record:cli-history-99aabbcc", kind: "record", label: "本地历史会话", recordId: "cli-history-99aabbcc" },
    ]);

    expect(openRefTarget("deliver/summary.md", { selectIssue, openArtifacts })).toBe(true);
    expect(openArtifacts).toHaveBeenLastCalledWith([
      {
        id: "path:deliver/summary.md",
        kind: "md",
        label: "summary.md",
        path: "deliver/summary.md",
      },
    ]);

    expect(openRefTarget("not-a-ref", { selectIssue, openArtifacts })).toBe(false);
    expect(selectIssue).toHaveBeenCalledTimes(1);
    expect(openArtifacts).toHaveBeenCalledTimes(3);
  });

  it("renders human-friendly labels for cli_history and inbox in RecordArtifactView", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const viewRoot = createRoot(host);
    try {
      act(() => {
        viewRoot.render(
          <RecordArtifactView
            data={{
              name: "cli-history-demo",
              kind: "cli_history",
              text: "Refactor cache\n\n助手结论：Done",
              author: "claude",
              refs: { source: "claude", projectPath: "/work/demo" },
            }}
          />,
        );
      });
      expect(host.textContent).toContain("Claude Code 历史");
      expect(host.textContent).toContain("/work/demo");

      act(() => {
        viewRoot.render(
          <RecordArtifactView
            data={{
              name: "inbox:agent1:12",
              kind: "inbox",
              text: "记住这条偏好",
            }}
          />,
        );
      });
      expect(host.textContent).toContain("你的原话");
      expect(host.textContent).not.toContain("收件记录");
    } finally {
      act(() => viewRoot.unmount());
      host.remove();
    }
  });
});

describe("Unified ref-link and embed-card clicks across OverviewPane, ChatPane, and ArtifactsPane", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: SyncStore;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = new SyncStore();
    store.hydrate(makeBootstrap());
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("OverviewPane selects owner issues and WorkbenchShell.openRef opens record, file, and issue targets", () => {
    let latestOpenRef: ((ref: string) => void) | null = null;
    act(() => {
      root.render(
        <WorkbenchShell
          store={store}
          viewportWidth={1440}
          overviewPanel={(ctx) => {
            latestOpenRef = ctx.openRef;
            return (
              <div data-overview-pane="">
                <button type="button" data-overview-issue="I3501" onClick={() => ctx.selectIssue("I3501")}>
                  I3501
                </button>
              </div>
            );
          }}
          issueDetailPanel={(ctx) => <div data-detail-id={ctx.selectedIssueId ?? ""} />}
          artifactsPanel={(ctx) => (
            <div
              data-active-artifact={ctx.activeArtifactTab?.id ?? ""}
              data-active-kind={ctx.activeArtifactTab?.kind ?? ""}
              data-active-record={ctx.activeArtifactTab?.recordId ?? ""}
              data-active-path={ctx.activeArtifactTab?.path ?? ""}
            />
          )}
          chatPanel={<div data-chat-placeholder="" />}
        />,
      );
    });

    const shell = () => container.querySelector("[data-workbench-shell]");
    const activeArtifact = () => container.querySelector("[data-active-artifact]");

    expect(shell()?.getAttribute("data-layout")).toBe("three_pane");
    expect(latestOpenRef).not.toBeNull();

    // 1. Note ref -> opens record artifact tab
    act(() => {
      latestOpenRef?.("note12");
    });
    expect(shell()?.getAttribute("data-layout")).toBe("four_pane");
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("record:note12");
    expect(activeArtifact()?.getAttribute("data-active-kind")).toBe("record");
    expect(activeArtifact()?.getAttribute("data-active-record")).toBe("note12");

    // 2. Message / Tool / Input refs -> open record artifact tabs
    act(() => {
      latestOpenRef?.("message34");
    });
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("record:message34");

    act(() => {
      latestOpenRef?.("tool56#L2-L8");
    });
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("record:tool56#L2-L8");

    act(() => {
      latestOpenRef?.("input78");
    });
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("record:input78");

    // 3. File ref -> opens html artifact tab
    act(() => {
      latestOpenRef?.("deliver/overview-card.html");
    });
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("path:deliver/overview-card.html");
    expect(activeArtifact()?.getAttribute("data-active-kind")).toBe("html");
    expect(activeArtifact()?.getAttribute("data-active-path")).toBe("deliver/overview-card.html");

    // 4. Issue ref -> selects target issue
    act(() => {
      latestOpenRef?.("I3502");
    });
    expect(container.querySelector("[data-detail-id]")?.getAttribute("data-detail-id")).toBe("I3502");
  });

  it("ChatPane ref-links and embed-cards open issues, records/inputs, and files via ctx.openRef", () => {
    const now = Date.UTC(2026, 11, 9, 7, 5, 0);
    const chatMessages: WireMessage[] = [
      {
        id: "m-chat-1",
        threadId: "main",
        role: "agent",
        senderId: "agent1",
        senderName: "调度线",
        text: [
          "请看工单 [[I3502]]，笔记 [[note21]]，消息 [[message22]]，工具 [[tool23]]，输入 [[input24]]。",
          "",
          "![[deliver/chat-report.md]]",
        ].join("\n"),
        createdAt: now,
      },
    ];

    act(() => {
      root.render(
        <WorkbenchShell
          store={store}
          viewportWidth={1440}
          issueDetailPanel={(ctx) => <div data-detail-id={ctx.selectedIssueId ?? ""} />}
          artifactsPanel={(ctx) => (
            <div
              data-active-artifact={ctx.activeArtifactTab?.id ?? ""}
              data-active-kind={ctx.activeArtifactTab?.kind ?? ""}
              data-active-path={ctx.activeArtifactTab?.path ?? ""}
            />
          )}
          chatPanel={(ctx) => (
            <ChatPane
              store={store}
              messages={chatMessages}
              selectedIssue={ctx.selectedIssue ?? null}
              issueId={ctx.selectedIssueId}
              onRefClick={ctx.openRef}
            />
          )}
        />,
      );
    });

    const activeArtifact = () => container.querySelector("[data-active-artifact]");

    // Note / message / tool / input refs from ChatPane
    for (const ref of ["note21", "message22", "tool23", "input24"]) {
      const link = container.querySelector<HTMLElement>(`[data-pane="chat"] [data-ref="${ref}"]`);
      expect(link).not.toBeNull();
      act(() => {
        link?.click();
      });
      expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe(`record:${ref}`);
      expect(activeArtifact()?.getAttribute("data-active-kind")).toBe("record");
    }

    // File embed-card from ChatPane
    const fileCard = container.querySelector<HTMLButtonElement>(
      '[data-pane="chat"] [data-ref="deliver/chat-report.md"][data-ref-embed="card"]',
    );
    expect(fileCard).not.toBeNull();
    act(() => {
      fileCard?.click();
    });
    expect(activeArtifact()?.getAttribute("data-active-artifact")).toBe("path:deliver/chat-report.md");
    expect(activeArtifact()?.getAttribute("data-active-kind")).toBe("md");
    expect(activeArtifact()?.getAttribute("data-active-path")).toBe("deliver/chat-report.md");

    // Issue ref from ChatPane
    const issueLink = container.querySelector<HTMLElement>('[data-pane="chat"] [data-ref="I3502"]');
    expect(issueLink).not.toBeNull();
    act(() => {
      issueLink?.click();
    });
    expect(container.querySelector("[data-detail-id]")?.getAttribute("data-detail-id")).toBe("I3502");
  });

  it("ArtifactsPane ref-links and embed-cards inside markdown artifacts open records, files, and issues via ctx.openRef", async () => {
    const cache = new ColdCache();
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("deliver%2Freport.md") || url.includes("deliver/report.md")) {
        return new Response(
          [
            "# 交付物报告",
            "",
            "参考笔记 [[note88]]、输入 [[input99]] 与工单 [[I3502]]。",
            "",
            "![[deliver/nested-preview.html]]",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } },
        );
      }
      if (url.includes("/api/record/")) {
        return new Response(
          JSON.stringify({ id: "record", kind: "note", title: "记录详情", body: "记录内容" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    let openTabFn: (() => void) | null = null;
    act(() => {
      root.render(
        <WorkbenchShell
          store={store}
          defaultSelectedIssueId="I3501"
          viewportWidth={1440}
          artifactsHasChrome
          issueDetailPanel={(ctx) => {
            openTabFn = () => ctx.openArtifacts(ctx.selectedIssue?.artifactTabs ?? []);
            return <div data-detail-id={ctx.selectedIssueId ?? ""} />;
          }}
          artifactsPanel={(ctx) => (
            <ArtifactsPane
              issue={ctx.selectedIssue}
              issueId={ctx.selectedIssueId ?? undefined}
              tabs={ctx.artifactTabs}
              activeTabId={ctx.activeArtifactTab?.id ?? null}
              isDominant={ctx.paneState.mode === "dominant"}
              cache={cache}
              fetchImpl={mockFetch}
              onSelectTab={ctx.activateArtifactTab}
              onCloseTab={ctx.closeArtifactTab}
              onToggleDominant={ctx.toggleDominantMode}
              onClose={ctx.closeAllArtifacts}
              onRefClick={ctx.openRef}
            />
          )}
          chatPanel={<div data-chat-placeholder="" />}
        />,
      );
    });
    act(() => {
      openTabFn?.();
    });

    await flushMicrotasks();

    // Verify markdown artifact loaded and rendered ref links + embed card
    const noteRef = container.querySelector<HTMLElement>('[data-pane="artifacts"] [data-ref="note88"]');
    const inputRef = container.querySelector<HTMLElement>('[data-pane="artifacts"] [data-ref="input99"]');
    const fileCard = container.querySelector<HTMLButtonElement>(
      '[data-pane="artifacts"] [data-ref="deliver/nested-preview.html"][data-ref-embed="card"]',
    );
    const issueRef = container.querySelector<HTMLElement>('[data-pane="artifacts"] [data-ref="I3502"]');

    expect(noteRef).not.toBeNull();
    expect(inputRef).not.toBeNull();
    expect(fileCard).not.toBeNull();
    expect(issueRef).not.toBeNull();

    // Click note88 inside ArtifactsPane -> opens and activates record:note88 tab
    act(() => {
      noteRef?.click();
    });
    expect(container.querySelector('[data-tab-id="record:note88"]')?.getAttribute("aria-selected")).toBe("true");

    // Switch back to report.md tab to click input99
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tab-id="tab-md"]')?.click();
    });
    await flushMicrotasks();
    act(() => {
      container.querySelector<HTMLElement>('[data-pane="artifacts"] [data-ref="input99"]')?.click();
    });
    expect(container.querySelector('[data-tab-id="record:input99"]')?.getAttribute("aria-selected")).toBe("true");

    // Switch back to report.md tab to click file embed-card
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tab-id="tab-md"]')?.click();
    });
    await flushMicrotasks();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-pane="artifacts"] [data-ref="deliver/nested-preview.html"][data-ref-embed="card"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-tab-id="path:deliver/nested-preview.html"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // Switch back to report.md tab to click issue ref I3502 -> selects I3502
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tab-id="tab-md"]')?.click();
    });
    await flushMicrotasks();
    act(() => {
      container.querySelector<HTMLElement>('[data-pane="artifacts"] [data-ref="I3502"]')?.click();
    });
    expect(container.querySelector("[data-detail-id]")?.getAttribute("data-detail-id")).toBe("I3502");
  });
});
