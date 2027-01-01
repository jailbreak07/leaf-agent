import { parseMetaStepList, type TurnTrace } from "../core/state/turn-trace.ts";
import { dbEpochQuery } from "./api.ts";
import { coldCache } from "./cold-cache.ts";

/** The same report can appear in two panes. Share requests by delivery and
 * database, and revalidate if a running turn later gains a final tail. */
export function turnStepsLoader(trace: TurnTrace | null | undefined, dbEpoch?: string, actor?: string) {
	const summary = trace?.stepSummary;
	if (!trace || !summary || trace.live) return;
	return async () => {
		const params = new URLSearchParams({ ref: summary.ref });
		if (actor) params.set("actor", actor);
		const path = `/api/turn-steps?${params}${dbEpochQuery(dbEpoch)}`;
		const payload = await coldCache.fetchJson<{ steps: unknown[] }>(path, path, { version: `${summary.count}:${summary.lastTs}` });
		const steps = parseMetaStepList(payload.steps, trace.updatedAt, `${summary.ref}:step`);
		if (!steps.length) throw new Error("步骤详情不可用");
		if (!actor) return steps;
		// Messages can split one round into several non-contiguous tool groups.
		const byId = new Map(steps.map(s => [s.id, s]));
		return trace.steps.map(s => byId.get(s.id) ?? s);
	};
}
