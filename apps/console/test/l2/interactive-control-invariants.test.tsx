// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@/data/sync-store.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { usePendingComposerQueue } from "@/features/chat/use-pending-queue.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { ColdCache } from "../../src/data/cold-cache.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const hostPath = ["", "srv", "runtime", "deliverables", "report.md"].join("/");

function visibleStrings(host: HTMLElement): string {
	return [
		host.textContent ?? "",
		...Array.from(host.querySelectorAll<HTMLElement>("[title],[aria-label]"), (el) =>
			`${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`),
	].join(" ");
}

function enabledControls(host: HTMLElement): HTMLElement[] {
	return Array.from(host.querySelectorAll<HTMLElement>(
		'button,[role="button"],[role="menuitem"],[role="menuitemradio"],[role="tab"],[role="option"]',
	)).filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true" &&
		el.getAttribute("aria-hidden") !== "true" && !el.closest("[hidden],[inert]"));
}

function QueueProbe({ fetchImpl }: { fetchImpl: typeof fetch }) {
	const textareaRef = { current: null } as React.RefObject<HTMLTextAreaElement | null>;
	const [store] = useState(() => new SyncStore());
	const queue = usePendingComposerQueue({
		store, threadId: "main", actorId: "root", liveLane: new LiveLaneStore(), fetchImpl, textareaRef,
		hasReplySince: () => false, cancelQueuedSend: vi.fn(), onRollbackOptimistic: vi.fn(),
	});
	useEffect(() => {
		queue.enqueuePending({
			id: "mutation-1", body: "待撤回内容", issueId: null, threadId: "main",
			snapshot: { draftKey: "thread:main", draftText: "待撤回内容", attachments: [], quote: null },
		});
	}, [queue.enqueuePending]);
	return <>
		<button type="button" data-recall="" onClick={() => void queue.recallPending("mutation-1")}>撤回</button>
		<button type="button" data-jump="" onClick={() => void queue.jumpPendingWith("mutation-1", vi.fn())}>插队</button>
		<div data-pending-count="">{queue.pendingQueue.length}</div>
	</>;
}

describe("interactive control and state-cliff invariants", () => {
	let dom: DomHarness | undefined;
	afterEach(() => {
		dom?.unmount();
		dom = undefined;
		vi.restoreAllMocks();
	});

	it("keeps enabled mounted controls named and exposes no raw filesystem path", async () => {
		dom = createDomHarness();
		const onOpenArtifacts = vi.fn();
		const fetchImpl = vi.fn(async () => jsonRes({
			id: "I-control", title: "附件路径边界", status: "doing", state: "doing", body: "正文",
			updatedAt: 1_700_000_000_000, createdAt: 1_700_000_000_000, priority: 2,
			hasArtifacts: false, artifactCount: 0,
			unsyncedReplyArtifacts: [{ id: "artifact-1", label: hostPath, kind: "md", path: hostPath, replyId: "reply-1", replyAt: 1_700_000_000_000 }],
		})) as unknown as typeof fetch;
		act(() => dom!.render(<IssueDetailPane issueId="I-control" showReplies={false} cache={new ColdCache()} fetchImpl={fetchImpl} onOpenArtifacts={onOpenArtifacts} />));
		await act(async () => { await Promise.resolve(); await Promise.resolve(); });

		const strings = visibleStrings(dom.container);
		expect(strings).not.toContain(hostPath);
		const artifactButton = dom.container.querySelector<HTMLButtonElement>("[data-unsynced-artifact]");
		expect(artifactButton?.title).toBe("deliverables/report.md");
		act(() => artifactButton?.click());
		expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
		for (const control of enabledControls(dom.container)) {
			expect(control.textContent?.trim() || control.getAttribute("aria-label") || control.getAttribute("title"),
				`enabled control has no accessible name: ${control.outerHTML}`).toBeTruthy();
		}
	});

	it("keeps an unconfirmed withdrawal visible if the actor has already started", async () => {
		dom = createDomHarness();
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, interrupted: false, data: { reason: "no_active_turn" } }));
		await act(async () => dom!.render(<><QueueProbe fetchImpl={fetchImpl} /><ToastHost /></>));
		await act(async () => dom!.container.querySelector<HTMLButtonElement>("[data-recall]")!.click());
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(dom.container.querySelector("[data-pending-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector("[data-toast-host]")?.textContent).toContain("该消息已开始处理");
	});

	it("surfaces withdraw failure while preserving the pending capsule", async () => {
		dom = createDomHarness();
		const fetchImpl = vi.fn(async () => jsonRes({ ok: false }, 503));
		act(() => dom!.render(<><QueueProbe fetchImpl={fetchImpl} /><ToastHost /></>));
		await act(async () => { await Promise.resolve(); await Promise.resolve(); });
		act(() => dom!.container.querySelector<HTMLButtonElement>("[data-recall]")!.click());
		await act(async () => { await Promise.resolve(); await Promise.resolve(); });
		expect(dom.container.querySelector("[data-pending-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector("[data-toast-host]")?.textContent).toContain("撤回失败，请检查网络后重试");
	});

	it("surfaces interrupt failure while preserving the pending capsule", async () => {
		dom = createDomHarness();
		const fetchImpl = vi.fn(async () => jsonRes({ ok: false }, 503));
		act(() => dom!.render(<><QueueProbe fetchImpl={fetchImpl} /><ToastHost /></>));
		await act(async () => { await Promise.resolve(); await Promise.resolve(); });
		act(() => dom!.container.querySelector<HTMLButtonElement>("[data-jump]")!.click());
		await act(async () => { await Promise.resolve(); await Promise.resolve(); });
		expect(dom.container.querySelector("[data-pending-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector("[data-toast-host]")?.textContent).toContain("中断请求失败，请稍后重试");
	});
});
