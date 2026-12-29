import { describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, SyncAction } from "../../src/core/protocol/types.ts";
import { SyncStore } from "../../src/data/sync-store.ts";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeBootstrap(): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-noop-delete",
		serverTime: 1_700_000_000_000,
		build: "vnext-test",
		actors: [
			{ id: "root", name: "Leaf Root", kind: "root", status: "idle", updatedAt: 1_700_000_000_000 },
		],
		openIssues: [
			{
				id: "I1",
				title: "Existing issue",
				state: "open",
				priority: 1,
				projectId: "proj-1",
				assigneeId: "root",
				updatedAt: 1_700_000_000_000,
				bodyPreview: "preview",
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			},
		],
		recentMessages: [
			{
				id: "msg-1",
				threadId: "main",
				role: "assistant",
				text: "hello",
				createdAt: 1_700_000_000_000,
			},
		],
	});
}

describe("SyncStore skips re-sort and notifyAll on no-op deletes", () => {
	it("invalidates only the rail once for a batch of out-of-window message deletes and ignores replay", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const railListener = vi.fn();
		const listener = vi.fn();
		store.subscribeOwnerRailDirty(railListener);
		store.subscribe(listener);
		const deletes: SyncAction[] = [
			{ seq: 11, entityType: "message", entityId: "inbox:42", op: "delete" },
			{ seq: 12, entityType: "message", entityId: "inbox:43", op: "delete" },
		];
		expect(store.applyBatch(deletes)).toBe(2);
		expect(store.applyBatch(deletes)).toBe(0);
		expect(railListener).toHaveBeenCalledTimes(1);
		expect(listener).not.toHaveBeenCalled();
	});

	it("triggers 0 subscribe notifications and preserves snapshot array referential stability on non-existent / internal:* deletes", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const issuesBefore = store.getOpenIssues();
		const actorsBefore = store.getActors();
		const messagesBefore = store.getRecentMessages();

		const railListener = vi.fn();
		store.subscribeOwnerRailDirty(railListener);
		const listener = vi.fn();
		const entityListener = vi.fn();
		store.subscribe(listener);
		store.subscribeEntity("message", "internal:123", entityListener);

		const noopDeletes: SyncAction[] = [
			{ seq: 11, ts: 1_700_000_001_000, entityType: "message", entityId: "internal:123", op: "delete" },
			{ seq: 12, ts: 1_700_000_002_000, entityType: "issue", entityId: "internal:999", op: "delete" },
			{ seq: 13, ts: 1_700_000_003_000, entityType: "actor", entityId: "ghost-worker", op: "delete" },
			{ seq: 14, ts: 1_700_000_004_000, entityType: "message", entityId: "internal:command:cmd-1", op: "delete" },
			{ seq: 15, ts: 1_700_000_005_000, entityType: "message", entityId: "internal:wait:wait-1", op: "delete" },
		];

		expect(store.applyBatch(noopDeletes)).toBe(5);
		expect(store.appliedSeq).toBe(15);
		expect(railListener).not.toHaveBeenCalled();
		expect(listener).toHaveBeenCalledTimes(0);
		expect(entityListener).toHaveBeenCalledTimes(0);

		// Snapshot arrays MUST preserve exact referential identity (zero O(M log M) re-sort!)
		expect(store.getOpenIssues()).toBe(issuesBefore);
		expect(store.getActors()).toBe(actorsBefore);
		expect(store.getRecentMessages()).toBe(messagesBefore);

		// Real delete of an existing entity MUST still remove it, re-sort, and notify
		expect(
			store.applyAction({
				seq: 16,
				ts: 1_700_000_006_000,
				entityType: "message",
				entityId: "msg-1",
				op: "delete",
			}),
		).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(store.getRecentMessages()).not.toBe(messagesBefore);
		expect(store.getRecentMessages()).toHaveLength(0);
		// Unrelated tables still preserve referential identity
		expect(store.getOpenIssues()).toBe(issuesBefore);
		expect(store.getActors()).toBe(actorsBefore);
	});

	it("suppresses ownerRailDirty for unexposed internal issues, non-issue inbox messages, and quiet AI issue updates", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const railListener = vi.fn();
		store.subscribeOwnerRailDirty(railListener);

		// 1) Unexposed internal issue upsert + main-chat inbox message + quiet AI issue message -> 0 rail invalidations
		store.applyBatch([
			{
				seq: 21,
				entityType: "issue",
				entityId: "I999",
				op: "upsert",
				payload: {
					id: "I999",
					title: "Internal Worker Task",
					state: "open",
					priority: 2,
					projectId: "proj-1",
					assigneeId: "worker-1",
					ownerExposedAt: null,
					updatedAt: 1_700_000_010_000,
					bodyPreview: "",
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
			},
			{
				seq: 22,
				entityType: "message",
				entityId: "inbox:501",
				op: "upsert",
				payload: {
					id: "inbox:501",
					threadId: "main",
					issueId: null,
					role: "assistant",
					text: "Main chat reply without issue",
					createdAt: 1_700_000_011_000,
				},
			},
			{
				seq: 23,
				entityType: "message",
				entityId: "inbox:502",
				op: "upsert",
				payload: {
					id: "inbox:502",
					threadId: "I1",
					issueId: "I1",
					role: "agent",
					signal: "quiet",
					text: "Quiet internal progress note",
					createdAt: 1_700_000_012_000,
				},
			},
		]);
		expect(railListener).toHaveBeenCalledTimes(0);

		// 2) Exposed issue upsert -> invalidates rail
		store.applyAction({
			seq: 24,
			entityType: "issue",
			entityId: "I1",
			op: "upsert",
			payload: {
				id: "I1",
				title: "Existing issue updated",
				state: "open",
				priority: 1,
				projectId: "proj-1",
				assigneeId: "root",
				ownerExposedAt: 1_700_000_000_000,
				updatedAt: 1_700_000_013_000,
				bodyPreview: "preview",
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			},
		});
		expect(railListener).toHaveBeenCalledTimes(1);

		// 3) Visible issue reply -> invalidates rail
		store.applyAction({
			seq: 25,
			entityType: "message",
			entityId: "inbox:503",
			op: "upsert",
			payload: {
				id: "inbox:503",
				threadId: "I1",
				issueId: "I1",
				role: "assistant",
				text: "Ready for your review",
				createdAt: 1_700_000_014_000,
			},
		});
		expect(railListener).toHaveBeenCalledTimes(2);
	});
});
