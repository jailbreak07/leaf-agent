import fs from "node:fs";
import path from "node:path";
import { parseForegroundGroupMarkerName, registerForegroundGroup } from "../../../platform/src/index.ts";
import { terminateBackgroundGroup, type BackgroundProcessOps } from "./background-persistence.ts";

export { registerForegroundGroup };

// Called under the inline startup lock, before Kernel can retry interrupted turns.
export async function reapForegroundGroups(dir: string, opts: {
	log?: (entry: Record<string, unknown>) => void;
	processOps?: BackgroundProcessOps;
} = {}): Promise<void> {
	for (const name of fs.readdirSync(dir)) {
		const marker = parseForegroundGroupMarkerName(name);
		if (!marker) continue;
		const { pid, startTime, bootId, platform } = marker;
		let phase = "terminate";
		try {
			await terminateBackgroundGroup({ pid, startTime, bootId, platform }, opts.processOps);
			phase = "unlink";
			fs.unlinkSync(path.join(dir, name));
		} catch (err) {
			if (phase === "unlink" && (err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			// Preserve the marker for retry without blocking other groups or inline startup.
			opts.log?.({ event: "execd.foreground_groups.reap_failed", pid, phase, error: String(err) });
		}
	}
}
