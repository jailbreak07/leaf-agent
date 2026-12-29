import assert from "node:assert/strict";
import type { DelegateRunResult } from "../../src/delegate/provider-registry.ts";
import type { DelegateAdapter } from "../../src/delegate/rpc-runner.ts";

// Model the runner's post-commit confirmation before a test requests warm reuse.
export function commitForReuse(adapter: DelegateAdapter, actorId: string, previous: DelegateRunResult): string {
	const watermark = `committed-${previous.runId}`;
	assert.equal(adapter.commitSessionWatermark({
		actorId, retentionKey: previous.retainedSessionKey, runId: previous.runId, watermark,
	}), true);
	return watermark;
}
