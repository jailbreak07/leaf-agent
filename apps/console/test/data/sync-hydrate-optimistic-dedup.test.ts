// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireMessage } from "../../src/core/protocol/types.ts";
import { SyncStore } from "../../src/data/sync-store.ts";
import { ChatPane } from "../../src/features/chat/ChatPane.tsx";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3681",
		serverTime: 1_700_000_000_000,
		build: "vnext-test",
		actors: [{ id: "root", name: "Leaf Root", kind: "root", status: "idle", updatedAt: 1_700_000_000_000 }],
		...overrides,
	});
}

describe("B1: SyncStore.hydrate eliminates duplicate Owner messages across resync", () => {
	it("drops confirmed optimistic placeholder when bootstrap.recentMessages carries clientMutationId", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		store.addOptimisticMessage("msg-1", {
			id: "opt:msg-1",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "Hello Leaf",
			createdAt: 1_700_000_001_000,
		});
		store.confirmOptimistic("msg-1", 11);
		expect(store.messages.get("opt:msg-1")?.pending).toBe(false);

		// Resync arrives before SSE echo; bootstrap carries clientMutationId
		store.hydrate(
			makeBootstrap({
				seq: 11,
				recentMessages: [
					{
						id: "inbox:42",
						seq: 1_000_000_042,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "Hello Leaf",
						createdAt: 1_700_000_001_200,
						clientMutationId: "msg-1",
					},
				],
			}),
		);

		expect(store.messages.has("opt:msg-1")).toBe(false);
		expect(store.messages.has("inbox:42")).toBe(true);
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getPendingMutationCount()).toBe(0);
	});

	it(
		"drops confirmed optimistic placeholder when confirmedSeq <= bootstrap.seq even without " +
			"clientMutationId or matching recentMessages",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		store.addOptimisticMessage("msg-confirmed-no-cmid", {
			id: "opt:msg-confirmed-no-cmid",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "Sent before resync",
			createdAt: 1_700_000_001_000,
		});
		store.confirmOptimistic("msg-confirmed-no-cmid", 42);

		// Case A: bootstrap has the message WITHOUT clientMutationId at seq=42
		store.hydrate(
			makeBootstrap({
				seq: 42,
				recentMessages: [
					{
						id: "inbox:42",
						seq: 1_000_000_042,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "Sent before resync",
						createdAt: 1_700_000_001_500,
					},
				],
			}),
		);
		expect(store.messages.has("opt:msg-confirmed-no-cmid")).toBe(false);
		expect(store.messages.has("inbox:42")).toBe(true);
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getPendingMutationCount()).toBe(0);

		// Case B: confirmedSeq <= bootstrap.seq where message rolled off recentMessages window
		store.addOptimisticMessage("msg-rolled-off", {
			id: "opt:msg-rolled-off",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "Rolled off recent window",
			createdAt: 1_700_000_002_000,
		});
		store.confirmOptimistic("msg-rolled-off", 43);
		store.hydrate(makeBootstrap({ seq: 100, recentMessages: [] }));

		expect(store.messages.has("opt:msg-rolled-off")).toBe(false);
		expect(store.getPendingMutationCount()).toBe(0);
	});

	it("preserves confirmed optimistic placeholder when confirmedSeq > bootstrap.seq so later SSE echo reconciles cleanly",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		store.addOptimisticMessage("msg-ahead", {
			id: "opt:msg-ahead",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "Newer than stale bootstrap",
			createdAt: 1_700_000_005_000,
		});
		store.confirmOptimistic("msg-ahead", 25);

		// Stale bootstrap snapshot at seq 20 (before seq 25)
		store.hydrate(makeBootstrap({ seq: 20, recentMessages: [] }));
		expect(store.messages.has("opt:msg-ahead")).toBe(true);
		expect(store.messages.get("opt:msg-ahead")?.pending).toBe(false);
		expect(store.getPendingMutationCount()).toBe(1);

		// SSE starting at since=20 delivers seq=25 -> deduplicates cleanly
		store.applyAction({
			seq: 25,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:99",
			clientMutationId: "msg-ahead",
			payload: {
				id: "inbox:99",
				seq: 1_000_000_099,
				threadId: "main",
				issueId: null,
				role: "user",
				senderId: "user",
				senderName: "Owner",
				text: "Newer than stale bootstrap",
				createdAt: 1_700_000_005_100,
				clientMutationId: "msg-ahead",
			},
		});

		expect(store.messages.has("opt:msg-ahead")).toBe(false);
		expect(store.messages.has("inbox:99")).toBe(true);
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getPendingMutationCount()).toBe(0);
	});

	it(
		"drops confirmed placeholder without confirmedSeq on matching message (including issue " +
			"threadId normalization) or when bootstrap.seq advances past creation",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		// Issue message: ChatPane sets threadId="issue:I55", gateway emits threadId="I55"
		store.addOptimisticMessage("msg-issue-no-seq", {
			id: "opt:msg-issue-no-seq",
			threadId: "issue:I55",
			issueId: "I55",
			role: "user",
			senderName: "你",
			text: "Ship I55",
			createdAt: 1_700_000_010_000,
		});
		store.confirmOptimistic("msg-issue-no-seq"); // no confirmedSeq

		// Bootstrap at same seq=10 with matching issue message (no clientMutationId)
		store.hydrate(
			makeBootstrap({
				seq: 10,
				recentMessages: [
					{
						id: "inbox:55",
						seq: 1_000_000_055,
						threadId: "I55",
						issueId: "I55",
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "Ship I55",
						createdAt: 1_700_000_010_500,
					},
				],
			}),
		);
		expect(store.messages.has("opt:msg-issue-no-seq")).toBe(false);
		expect(store.messages.has("inbox:55")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(0);

		// Pure-button confirm without seq when bootstrap.seq advances past creation (10 -> 15)
		store.addOptimisticMessage("msg-pure-approve", {
			id: "opt:msg-pure-approve",
			threadId: "issue:I56",
			issueId: "I56",
			role: "user",
			senderName: "你",
			text: "已批准",
			createdAt: 1_700_000_020_000,
		});
		store.confirmOptimistic("msg-pure-approve");
		store.hydrate(makeBootstrap({ seq: 15, recentMessages: [] }));
		expect(store.messages.has("opt:msg-pure-approve")).toBe(false);
		expect(store.getPendingMutationCount()).toBe(0);
	});

	it(
		"applies (threadId, issueId, role=user, text, createdAt window) fallback 1-to-1 for " +
			"still-pending optimistic messages when clientMutationId is absent",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		const baseTs = 1_700_000_050_000;
		const makePending = (cmid: string, overrides: Partial<WireMessage>): WireMessage => ({
			id: `opt:${cmid}`,
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "ping",
			createdAt: baseTs,
			...overrides,
		});

		// Two identical pending messages sent back-to-back, plus one on another issue and one outside window
		store.addOptimisticMessage("p1", makePending("p1", { createdAt: baseTs }));
		store.addOptimisticMessage("p2", makePending("p2", { createdAt: baseTs + 500 }));
		store.addOptimisticMessage("p-issue", makePending("p-issue", { threadId: "issue:I9", issueId: "I9",
			createdAt: baseTs }));
		store.addOptimisticMessage("p-old", makePending("p-old", { text: "different-window", createdAt: baseTs - 300_000 }));
		expect(store.getPendingMutationCount()).toBe(4);

		// Bootstrap contains ONLY ONE "ping" on main (without clientMutationId) and one "different-window" way later
		store.hydrate(
			makeBootstrap({
				seq: 15,
				recentMessages: [
					{
						id: "inbox:201",
						seq: 1_000_000_201,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "ping",
						createdAt: baseTs + 100,
					},
					{
						id: "inbox:202",
						seq: 1_000_000_202,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "different-window",
						createdAt: baseTs,
					},
				],
			}),
		);

		// Exactly one of p1/p2 is matched & dropped; the other remains pending alongside p-issue and p-old
		expect(store.messages.has("opt:p1")).toBe(false);
		expect(store.messages.has("opt:p2")).toBe(true);
		expect(store.messages.has("opt:p-issue")).toBe(true);
		expect(store.messages.has("opt:p-old")).toBe(true);
		expect(store.messages.has("inbox:201")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(3);
	});
});

describe("B1: ChatPane passes server seq from POST /api/say into confirmOptimistic", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("passes POST /api/say seq into confirmOptimistic so resync bootstrap before SSE echo leaves zero duplicate",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 40 }));
		const confirmSpy = vi.spyOn(store, "confirmOptimistic");

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ ok: true, seq: 42, input: "inbox:42" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		act(() => {
			root.render(React.createElement(ChatPane, { store, issueId: null }));
		});

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "不重复的发送");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
		});
		for (let i = 0; i < 6; i++) {
			await act(async () => {
				await Promise.resolve();
			});
		}

		expect(confirmSpy).toHaveBeenCalledTimes(1);
		expect(confirmSpy.mock.calls[0]?.[1]).toBe(42);

		// Simulate SyncEngine.resync() bootstrap at seq=42 BEFORE SSE echo arrives (even without clientMutationId)
		act(() => {
			store.hydrate(
				makeBootstrap({
					seq: 42,
					recentMessages: [
						{
							id: "inbox:42",
							seq: 1_000_000_042,
							threadId: "main",
							issueId: null,
							role: "user",
							senderId: "user",
							senderName: "Owner",
							text: "不重复的发送",
							createdAt: Date.now(),
						},
					],
				}),
			);
		});

		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getRecentMessages()[0]?.id).toBe("inbox:42");
		expect(store.getPendingMutationCount()).toBe(0);
	});
});
