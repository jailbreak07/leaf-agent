import { createHash } from 'node:crypto';

// Persist fingerprints only. The rendered world is already escaped and bounded.
export interface WorldFrame {
  age: number;
  sections: Record<string, string>;
  workers: Record<string, string>;
}

const BASELINE_INTERVAL = 12;
const fingerprint = (line: string) => createHash('sha256').update(line).digest('hex').slice(0, 16);

export function parseWorldFrame(value: unknown): WorldFrame | undefined {
  const frame = value as WorldFrame | undefined;
  if (!frame || !Number.isInteger(frame.age) || frame.age < 0 || frame.age >= BASELINE_INTERVAL) return;
  for (const map of [frame.sections, frame.workers]) {
    if (!map || typeof map !== 'object' || Array.isArray(map) ||
        Object.values(map).some(hash => typeof hash !== 'string' || !/^[a-f0-9]{16}$/.test(hash))) return;
  }
  if (Object.keys(frame.sections).some(key => !/^[a-z_]+$/.test(key)) ||
      Object.keys(frame.workers).some(key => /["<>\r\n]/.test(key))) return;
  return frame;
}

export function renderWorldFrame(
  block: string, previous?: WorldFrame, unchanged = false, history: 'cli' | 'persisted' = 'cli',
) {
  // A CLI may have evicted old turns. API requests replay the complete epoch.
  const durable = history === 'persisted';
  const base = previous && (durable || previous.age + 1 < BASELINE_INTERVAL) ? previous : undefined;
  if (base && unchanged) return { text: '', frame: { ...base, age: base.age + 1 } };
  const frame: WorldFrame = { age: 0, sections: Object.create(null), workers: Object.create(null) };
  const changes: string[] = [];
  // Top-level tags have two spaces, children four. All text is whitespace-normalized.
  const sections = block.split('\n').slice(1, -1).join('\n').split(/\n(?=  <[a-z])/);
  for (const section of sections) {
    const name = /^  <([a-z_]+)/.exec(section)?.[1];
    if (!name || name in frame.sections) return { text: block, frame: undefined };
    frame.sections[name] = fingerprint(section);
    const changed = base?.sections[name] !== frame.sections[name];
    if (name !== 'workers' || !section.endsWith('</workers>')) {
      if (changed) changes.push(section);
      continue;
    }
    const lines = section.split('\n');
    const edits = [lines[0]!];
    for (const line of lines.slice(1, -1)) {
      const id = /<worker id="([^"]+)"/.exec(line)?.[1];
      if (!id || id in frame.workers) return { text: block, frame: undefined };
      frame.workers[id] = fingerprint(line);
      if (base?.workers[id] !== frame.workers[id]) edits.push(line);
    }
    for (const id of Object.keys(base?.workers ?? {})) {
      if (!(id in frame.workers)) edits.push(`    <remove id="${id}" />`);
    }
    if (changed) changes.push([...edits, '  </workers>'].join('\n'));
  }
  for (const name of Object.keys(base?.sections ?? {})) {
    if (!(name in frame.sections)) changes.push(`  <remove section="${name}" />`);
  }
  const delta = ['<world-delta workers="upsert by id, remove from view; self-closing clears" other="replace listed sections">',
    ...changes, '</world-delta>'].join('\n');
  if (!base || (!durable && (!changes.length || delta.length >= block.length))) return { text: block, frame };
  if (!changes.length) return { text: '', frame };
  if (!durable) frame.age = base.age + 1;
  return { text: delta, frame };
}
