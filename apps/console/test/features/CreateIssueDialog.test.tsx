// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { CreateIssueDialog } from "@/features/monitor/CreateIssueDialog.tsx";
import { setInputValue, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";

it("lays out the four priority options in two columns below the small breakpoint", () => {
	const view = render(<CreateIssueDialog open setOpen={vi.fn()} store={makeStore({ onboardingDone: true })} />);
	try {
		const group = view.getByRole("radiogroup", { name: "工单优先级" });
		expect(group.querySelectorAll('[role="radio"]')).toHaveLength(4);
		expect([...group.classList]).toEqual(expect.arrayContaining(["grid", "grid-cols-2", "sm:grid-cols-4"]));
	} finally { view.unmount(); }
});

it("allows a new draft once created, before dispatch of the previous issue settles", async () => {
	const store = makeStore({ onboardingDone: true });
	const issue = makeIssue({ id: "first", title: "First" });
	const onCreated = vi.fn();
	let finish!: (res: Response) => void;
	const dispatch = new Promise<Response>(resolve => { finish = resolve; });
	const fetchImpl = vi.fn<typeof fetch>(async input => String(input).endsWith("/say") ? dispatch : jsonRes({ issue, seq: 11 }, 201));
	function Harness() {
		const [open, setOpen] = useState(true);
		return <>
			<button data-open="" onClick={() => setOpen(true)}>New</button>
			<CreateIssueDialog open={open} setOpen={setOpen} onCreated={onCreated} store={store} fetchImpl={fetchImpl} />
		</>;
	}
	const view = render(<Harness />);
	try {
		const title = () => view.container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		act(() => setInputValue(title(), issue.title));
		await act(async () => view.container.querySelector<HTMLButtonElement>("[data-create-issue-submit]")!.click());
		expect(onCreated).toHaveBeenCalledWith(issue.id);
		expect(store.getIssueById(issue.id)?.title).toBe(issue.title);
		expect(view.container.querySelector("dialog[open]")).toBeNull();
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["/api/issues", "/api/issues/first/say"]);
		act(() => view.container.querySelector<HTMLButtonElement>("[data-open]")!.click());
		expect(title().matches(":disabled")).toBe(false);
		expect(document.activeElement).toBe(title());
		act(() => setInputValue(title(), "Second"));
		await act(async () => finish(jsonRes({ error: "offline" }, 503)));
		expect(title().value).toBe("Second");
		expect(view.container.querySelector("dialog[open]")).toBeTruthy();
	} finally { view.unmount(); localStorage.clear(); }
});

it("reuses the key on an ambiguous retry and respects a different tab clearing the draft", async () => {
	const store = makeStore({ onboardingDone: true });
	const key = "leaf:draft:kanban-create-title", bodyKey = "leaf:draft:kanban-create-body";
	const fileKey = "leaf:draft-att:kanban-create", metaKey = "leaf:draft-retry:kanban-create";
	localStorage.setItem(fileKey, JSON.stringify([{ id: "att", name: "file.txt", kind: "file", url: "/api/files/file" }]));
	localStorage.setItem(metaKey, JSON.stringify({ priority: 1 }));
	const keys: string[] = [];
	const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
		const body = JSON.parse(String(init?.body));
		keys.push(body.clientMutationId);
		return jsonRes({ error: "offline" }, 503);
	});
	const view = render(<CreateIssueDialog open setOpen={vi.fn()} store={store} fetchImpl={fetchImpl} />);
	try {
		const title = view.container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const body = view.container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		const submit = view.container.querySelector<HTMLButtonElement>("[data-create-issue-submit]")!;
		expect(view.container.querySelector("[data-create-issue-attachment]")).toBeTruthy();
		act(() => setInputValue(title, "First"));
		act(() => setTextareaValue(body, "Details"));
		await act(async () => submit.click());
		await act(async () => submit.click());
		expect(keys[0]).toBeTruthy();
		expect(keys[1]).toBe(keys[0]);
		for (const k of [key, bodyKey, fileKey, metaKey]) localStorage.removeItem(k);
		act(() => {
			for (const k of [key, bodyKey, fileKey, metaKey]) window.dispatchEvent(new StorageEvent("storage", { key: k, newValue: null }));
		});
		expect(title.value).toBe("");
		expect(body.value).toBe("");
		expect(view.container.querySelector("[data-create-issue-attachment]")).toBeNull();
		act(() => setTextareaValue(body, "Next"));
		expect(localStorage.getItem(key)).toBeNull();
		expect(localStorage.getItem(fileKey)).toBeNull();
		expect(localStorage.getItem(metaKey)).toBeNull();
		act(() => setInputValue(title, "Second"));
		await act(async () => submit.click());
		expect(keys[2]).toBeTruthy();
		expect(keys[2]).not.toBe(keys[0]);
	} finally { view.unmount(); localStorage.clear(); }
});

it("aligns dialog description with the setup button when no model is configured", () => {
	const store = makeStore({ onboardingDone: false });
	const view = render(<CreateIssueDialog open setOpen={vi.fn()} store={store} />);
	try {
		const dialog = view.container.querySelector("dialog[data-dialog-kind='kanban-create-issue']")!;
		const desc = dialog.querySelector("header p")?.textContent ?? "";
		expect(desc).toContain("去配置模型");
		expect(desc).not.toContain("交给 Leaf 做");
		expect(dialog.querySelector("[data-create-issue-submit]")).toBeNull();
		expect(dialog.textContent).toContain("去配置模型");
	} finally { view.unmount(); localStorage.clear(); }
});
