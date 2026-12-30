import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BootstrapResponse, LiveEvent, SyncAction, SyncResponse } from "@/core/protocol/types.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";

const CONTRACTS_DIR = path.resolve(import.meta.dirname, "../../contracts");

function readJson<T>(relPath: string): T {
	return JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, relPath), "utf8")) as T;
}

// Console ESLint uses Ajv 6. Resolve the Draft 2020-12 validator from the repository lockfile.
const requireRoot = createRequire(path.resolve(import.meta.dirname, "../../../../package.json"));
const Ajv2020 = requireRoot("ajv/dist/2020.js");
const schema = readJson<{ $id: string }>("console-sync.schema.json");
const ajv = new Ajv2020({ strict: true, allErrors: true }).addSchema(schema);

function assertContract(name: string, value: unknown) {
	const validate = ajv.getSchema(schema.$id + "#/$defs/" + name);
	if (!validate) throw new Error("Missing contract " + name);
	if (!validate(value)) throw new Error(name + " " + JSON.stringify(validate.errors, null, 2));
}

function readGatewayResponses(): { bootstrap: BootstrapResponse; sync: SyncResponse; afterDepRemove: SyncResponse } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-l2-"));
	try {
		const socket = path.join(dir, "kernel.sock");
		const output = execFileSync(process.execPath, ["--conditions=@leaf/source", path.join(import.meta.dirname, "gateway-contract.mjs"), dir], {
			encoding: "utf8",
			timeout: 12_000,
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				TMPDIR: dir,
				LEAF_DATA_DIR: dir,
				LEAF_STATE_DB: path.join(dir, "state.db"),
				LEAF_TRACES_DIR: path.join(dir, "traces"),
				LEAF_KERNEL_SOCK: socket,
				LEAF_KERNEL_SOCKET: socket,
			},
		});
		return JSON.parse(output);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("L2 Gateway wire contract", () => {
	it("rejects undeclared fields on envelopes, snapshot entities and upsert payloads", () => {
		const boot = readJson<BootstrapResponse>("fixtures/bootstrap.sample.json");
		const { syncResponse } = readJson<{ syncResponse: SyncResponse }>("fixtures/sync-actions.sample.json");
		const extra = { unexpectedWireField: true };
		expect(() => assertContract("BootstrapResponse", { ...boot, ...extra })).toThrow(/additionalProperties/);
		for (const key of ["actors", "openIssues", "recentMessages", "issueDeps"] as const) {
			const changed = { ...boot, [key]: [{ ...boot[key][0], ...extra }] };
			expect(() => assertContract("BootstrapResponse", changed)).toThrow(/additionalProperties/);
		}
		expect(() => assertContract("SyncResponse", { ...syncResponse, ...extra })).toThrow(/additionalProperties/);
		const checkAction = (action: unknown) =>
			expect(() => assertContract("SyncResponse", { ...syncResponse, actions: [action] })).toThrow(/additionalProperties/);
		checkAction({ ...syncResponse.actions[0], ...extra });
		for (const action of syncResponse.actions) {
			if (action.op === "upsert") checkAction({ ...action, payload: { ...action.payload, ...extra } });
		}
	});

	it("validates bootstrap and incremental sync from a populated Gateway (including issue.dep.remove live unblocking)", () => {
		const { bootstrap, sync, afterDepRemove } = readGatewayResponses();
		assertContract("BootstrapResponse", bootstrap);
		assertContract("SyncResponse", sync);
		assertContract("SyncResponse", afterDepRemove);

		expect(bootstrap.actors).toContainEqual(expect.objectContaining({ id: "root" }));
		expect(bootstrap.openIssues).toContainEqual(expect.objectContaining({
			id: "I115", createdBy: "user", ownerExposedAt: expect.any(Number), hasArtifacts: true,
		}));
		expect(bootstrap.issueDeps).toContainEqual(expect.objectContaining({ id: "I115->I116" }));
		expect(bootstrap.recentMessages).toContainEqual(expect.objectContaining({
			clientMutationId: "l2-main", text: "L2 message", seenAt: expect.any(Number),
		}));
		for (const key of ["reminders", "pendingApprovals", "overview"]) expect(bootstrap).not.toHaveProperty(key);
		expect(sync.epoch).toBe(bootstrap.epoch);
		expect(sync.dbEpoch).toBe(bootstrap.dbEpoch);
		expect(sync.seq).toBe(bootstrap.seq);
		expect(sync.actions).toEqual(expect.arrayContaining([
			expect.objectContaining({ op: "upsert", entityType: "actor", entityId: "root" }),
			expect.objectContaining({ op: "upsert", entityType: "issue", entityId: "I115" }),
			expect.objectContaining({ op: "upsert", entityType: "issueDep", entityId: "I115->I116" }),
			expect.objectContaining({
				op: "upsert", entityType: "message", clientMutationId: "l2-main",
				payload: expect.objectContaining({ text: "L2 message", seenAt: expect.any(Number) }),
			}),
			expect.objectContaining({ op: "delete", entityType: "message", entityId: expect.stringMatching(/^internal:wait:/), payload: null }),
		]));

		// Applying incremental /api/sync after issue.dep.remove immediately clears stale blockedBy and flips blocked -> todo without re-hydrating
		const readBlockedBy = (issue: unknown) => (issue as { blockedBy?: readonly string[] } | undefined)?.blockedBy;
		const store = new SyncStore();
		store.hydrate(bootstrap);
		expect(readBlockedBy(store.getIssueById("I116"))).toEqual(["I115"]);
		expect(store.getIssueClassifier()(store.getIssueById("I116")!).column).toBe("blocked");
		expect(store.applyBatch(afterDepRemove.actions)).toBeGreaterThan(0);
		expect(store.issueDeps.size).toBe(0);
		expect(readBlockedBy(store.getIssueById("I116"))).toEqual([]);
		expect(store.getIssueClassifier()(store.getIssueById("I116")!).column).toBe("todo");
	});
});

describe("L2 signed contract fixtures ↔ SyncStore & LiveLaneStore parity", () => {
	it("hydrates bootstrap.sample.json and normalizes all active entity types", () => {
		const boot = readJson<BootstrapResponse>("fixtures/bootstrap.sample.json");
		assertContract("BootstrapResponse", boot);
		const store = new SyncStore();
		store.hydrate(boot);

		expect(store.epoch).toBe(`${boot.epoch}:${boot.dbEpoch}`);
		expect(store.appliedSeq).toBe(boot.seq);
		expect(store.getActors().length).toBe(boot.actors.length);
		expect(store.getActors().every((a) => typeof a.status === "string")).toBe(true);

		const reviewIssue = store.getIssueById("I101");
		expect(reviewIssue).toBeDefined();
		expect(reviewIssue?.hasArtifacts).toBe(true);
		expect(reviewIssue?.artifactTabs?.length).toBe(4);
		expect(reviewIssue?.artifactTabs?.find((t) => t.id === "art-baseline-img")?.kind).toBe("image");
		expect(reviewIssue?.artifactTabs?.every((t) => typeof t.label === "string" && t.label.length > 0)).toBe(true);
		expect(reviewIssue).not.toHaveProperty("sources");

		expect(store.getRecentMessages().length).toBe(boot.recentMessages.length);
		expect(store.getRecentMessages().every((m) => m.text.length > 0)).toBe(true);

		for (const key of ["reminders", "approvals", "getReminders", "getPendingApprovals"]) expect(store).not.toHaveProperty(key);
	});

	it("applies sync-actions.sample.json idempotently including out-of-order and delete actions", () => {
		const boot = readJson<BootstrapResponse>("fixtures/bootstrap.sample.json");
		const sample = readJson<{
			syncResponse: SyncResponse;
			outOfOrderAndDuplicateActions: SyncAction[];
		}>("fixtures/sync-actions.sample.json");
		assertContract("SyncSample", sample);

		const store = new SyncStore();
		store.hydrate(boot);

		expect(sample.syncResponse.dbEpoch).toBe(boot.dbEpoch);
		expect(store.applyBatch(sample.syncResponse.actions)).toBe(sample.syncResponse.actions.length);
		expect(store.getIssueById("I102")).toBeUndefined();
		expect([...store.issueDeps.keys()]).toEqual(boot.issueDeps.map((edge) => edge.id));
		expect(store.appliedSeq).toBe(sample.syncResponse.seq);

		// Re-applying same actions is strictly idempotent
		expect(store.applyBatch(sample.syncResponse.actions)).toBe(0);

		// Out-of-order + duplicate seq actions advance monotonically
		const seqs = sample.outOfOrderAndDuplicateActions.map((action) => action.seq);
		expect(store.applyBatch(sample.outOfOrderAndDuplicateActions)).toBe(new Set(seqs).size);
		expect(store.appliedSeq).toBe(Math.max(...seqs));
	});

	it("ingests live-events.sample.json into LiveLaneStore without touching SyncStore seq", () => {
		const events = readJson<LiveEvent[]>("fixtures/live-events.sample.json");
		for (const event of events) assertContract("LiveEvent", event);
		const lane = new LiveLaneStore();
		for (const ev of events.slice(0, -1)) {
			lane.push(ev);
		}
		lane.flushNow();
		expect(lane.getLiveActors().length).toBeGreaterThan(0);
		const firstActor = lane.getLiveActors()[0]!;
		const active = lane.getActorEvents(firstActor);
		expect(active.map(ev => ev.kind)).toEqual(["status", "thinking", "tool_start", "tool_stdout", "tool_end", "token"]);
		expect(active.at(-1)?.text).toBe(events.filter(ev => ev.kind === "token").map(ev => ev.text).join(""));

		// Final status=idle frame settles the actor so getLiveActors() excludes idle actors
		lane.push(events[events.length - 1]!);
		lane.flushNow();
		expect(lane.getLiveActors()).toEqual([]);
		expect(lane.getActorEvents(firstActor)).toEqual([...active, events.at(-1)]);
	});

	it("validates expired-tool-record.json matches HTTP 200 placeholder contract", () => {
		const rec = readJson<{ name: string; kind: string; text: string; expired: boolean }>(
			"fixtures/expired-tool-record.json",
		);
		assertContract("ExpiredToolRecord", rec);
		expect(rec.kind).toBe("tool");
		expect(rec.expired).toBe(true);
		expect(rec.text.length).toBeGreaterThan(0);
	});
});
