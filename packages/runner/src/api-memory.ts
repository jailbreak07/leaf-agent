// Compare exactly what reached the model, after actor scope, profile selection,
// citation cleanup and prompt budgets. Never copy excluded or raw note bodies.
import { isUserProfileTopic, type TraceMemories } from '@leaf/store';
import { escapeXmlAttr } from './pi-core/embed.ts';
import { isPinBaseline, sha256Hex, type PersistedFrozenHead, type PinFingerprint } from './pi-core/freeze.ts';
import type { ModelMessage } from './pi-core/provider.ts';

export interface ApiMemoryState {
  boundary: string;
  sessionId: string;
  pins: PinFingerprint[];
}

type MemoryUpdate = ModelMessage & { role: 'user'; apiMemory: ApiMemoryState };

function renderPin(note: TraceMemories['included'][number]): string {
  if (isUserProfileTopic(note.topic)) return `<user-profile>\n${note.content}\n</user-profile>`;
  const line = `- [${note.id}] [${note.scope}] ${note.topic}: ${note.content}`;
  // The prompt formatter always keeps at least one note, even if oversized.
  return line.length <= 16_000 ? line : line.slice(0, 15_999).toWellFormed() + '…';
}

export function pinBaseline(memories: TraceMemories): PinFingerprint[] {
  return memories.included.map(note => ({
    id: note.id, hash: sha256Hex(renderPin(note)),
    ...(isUserProfileTopic(note.topic) ? { profile: true } : {}),
  }));
}

// Heads written before per-note fingerprints still have the rendered snapshot.
// Recover its anchors without looking up (possibly no longer visible) notes.
function legacyPins(system: string, pins: PinFingerprint[]): PinFingerprint[] {
  const old: PinFingerprint[] = [];
  const profile = system.match(/\n\n(<user-profile>\n[\s\S]*?\n<\/user-profile>)/)?.[1];
  if (profile) old.push({ id: pins.find(pin => pin.profile)?.id ?? 'user-profile', hash: sha256Hex(profile), profile: true });
  const memory = system.match(/\n\n<memory>\n([\s\S]*?)\n<\/memory>/)?.[1];
  for (const line of memory?.split(/\n(?=- (?:\[|\.\.\. \())/) ?? []) {
    const id = /^- \[([^\]\n]+)\] \[/.exec(line)?.[1];
    if (id) old.push({ id, hash: sha256Hex(line) });
  }
  return old;
}

export function nextApiMemory(
  history: readonly ModelMessage[], head: PersistedFrozenHead, boundary: string, memories: TraceMemories,
): MemoryUpdate | undefined {
  const sessionId = head.spec.sessionId;
  const pins = pinBaseline(memories);
  const previous = history.findLast(m => m.apiMemory?.boundary === boundary &&
    m.apiMemory.sessionId === sessionId)?.apiMemory?.pins ?? head.pinnedNotes ?? legacyPins(head.system, pins);
  const old = new Map(previous.map(pin => [pin.id, pin]));
  const changes: string[] = [];
  for (const pin of previous) {
    if (pins.some(p => p.id === pin.id)) continue;
    // The baseline contains only notes visible in the capped prompt snapshot.
    // Any note that leaves that snapshot is therefore an unpinned visible rule.
    // Keep the delta vocabulary limited to added, updated and unpinned entries.
    changes.push(`<unpinned id="${escapeXmlAttr(pin.id)}"${pin.profile ? ' topic="user-profile"' : ''} />`);
  }
  for (const [index, pin] of pins.entries()) {
    const prior = old.get(pin.id);
    if (prior?.hash === pin.hash) continue;
    const op = prior ? 'updated' : 'added';
    changes.push(`<${op} id="${escapeXmlAttr(pin.id)}">\n${renderPin(memories.included[index]!)}\n</${op}>`);
  }
  if (!changes.length) return;
  const content = ['<memory-delta>', ...changes, '</memory-delta>'].join('\n');
  return { role: 'user', content, apiMemory: { boundary, sessionId, pins } };
}

export function readApiMemory(value: unknown, boundary: string): MemoryUpdate | undefined {
  const update = value as MemoryUpdate | undefined;
  if (update?.role !== 'user' || typeof update.content !== 'string' ||
      !update.content.startsWith('<memory-delta>\n') || !update.content.endsWith('\n</memory-delta>') ||
      update.apiMemory?.boundary !== boundary || typeof update.apiMemory.sessionId !== 'string' ||
      !isPinBaseline(update.apiMemory.pins)) return;
  return { role: 'user', content: update.content, apiMemory: update.apiMemory };
}
