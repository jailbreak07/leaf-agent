// A stateless API needs the baseline in every request. Commit each new frame
// with the response it informed, then replay it *before* that response.
import { parseWorldFrame, renderWorldFrame, type WorldFrame } from './world-delta.ts';
import type { WorldSnapshotResult } from './world-snapshot.ts';
import type { ModelMessage } from './pi-core/provider.ts';

export interface ApiWorldState {
  boundary: string;
  digest: string | null;
  frame?: WorldFrame;
  baseDigest?: string;
}

export type ApiWorldMessage = ModelMessage & { role: 'user'; apiWorld: ApiWorldState };

export function nextApiWorld(
  history: readonly ModelMessage[], snapshot: WorldSnapshotResult | null, boundary: string,
): ApiWorldMessage | undefined {
  if (!snapshot) return;
  const previous = history.findLast(m => m.apiWorld?.boundary === boundary)?.apiWorld;
  const { block, digest } = snapshot;
  if (digest === (previous?.digest ?? null)) return;
  const { text, frame } = block ? renderWorldFrame(block, previous?.frame, false, 'persisted', snapshot.hiddenWorkerIds) : { text: '<world />', frame: undefined };
  if (!text) return;
  const apiWorld: ApiWorldState = { boundary, digest, ...(frame ? { frame } : {}),
    ...(text !== block && previous?.digest && block ? { baseDigest: previous.digest } : {}) };
  return { role: 'user', content: text, apiWorld };
}

export function restoreApiWorld(
  history: ModelMessage[], value: unknown, boundary: string,
): void {
  const update = value as ApiWorldMessage | undefined;
  if (update?.role !== 'user' || typeof update.content !== 'string' || update.apiWorld?.boundary !== boundary) return;
  const { content, apiWorld: { digest, baseDigest } } = update;
  if (digest === null ? content !== '<world />' : typeof digest !== 'string' || !/^[a-f0-9]{16}$/.test(digest)) return;
  if (baseDigest !== undefined) {
    if (!content.startsWith('<world-delta ') || typeof baseDigest !== 'string' ||
        history.findLast(m => m.apiWorld)?.apiWorld?.digest !== baseDigest) return;
  } else if (digest && !content.startsWith('<world>\n')) return;
  const frame = parseWorldFrame(update.apiWorld.frame);
  history.push({ role: 'user', content, apiWorld: { boundary, digest,
    ...(frame ? { frame } : {}), ...(baseDigest ? { baseDigest } : {}) } });
}
