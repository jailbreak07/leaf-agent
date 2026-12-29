/**
 * Curated OKLCH hue stops for project tags. Evenly spread but skipping the muddy yellow-green band,
 * so every project gets a distinct yet harmonious low-saturation tint (no letter-circle avatars).
 */
const PROJECT_HUES = [250, 160, 25, 300, 200, 75, 340, 130, 280, 50, 220, 0] as const;
const NEUTRAL_NAMES: ReadonlySet<string> = new Set(["你", "未指派", "Owner"]);

/** Deterministic hue for a project name; null renders in the neutral well tone. */
function projectHue(name: string): number | null {
  const trimmed = name.trim();
  if (!trimmed || NEUTRAL_NAMES.has(trimmed)) return null;
  let hash = 0;
  for (let i = 0; i < trimmed.length; i++) hash = (hash * 31 + trimmed.charCodeAt(i)) >>> 0;
  return PROJECT_HUES[hash % PROJECT_HUES.length]!;
}

export function ProjectTag({ name }: { name: string }) {
  const hue = projectHue(name);
  return <span data-project-tag={name} data-project-hue={hue ?? undefined} title={name}
    className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-caption text-muted">
    {hue !== null && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full"
      style={{ background: `color-mix(in oklch, oklch(0.65 0.13 ${hue}) var(--project-tint, 72%), var(--ink))` }} />}
    <span className="truncate">{name}</span>
  </span>;
}
