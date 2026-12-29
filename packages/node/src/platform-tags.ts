// Only these exact OS/CPU pairs are placement facts. Unknown labels require a grant.
export function platformTag(os: string, arch: string): string | undefined {
  const platform = os.trim().toLowerCase();
  const cpu = arch.trim().toLowerCase();
  const name = platform === 'darwin' ? 'macos' : platform;
  const target = cpu === 'aarch64' ? 'arm64' : cpu === 'x86_64' ? 'x64' : cpu;
  if (!['macos', 'linux', 'win32'].includes(name) || !['arm64', 'x64'].includes(target)) return undefined;
  return `${name}-${target}`;
}

export function parsePlatformTag(cap: string): string | undefined {
  const match = /^(darwin|macos|linux|win32)-(arm64|x64)$/.exec(cap.trim());
  return match ? platformTag(match[1]!, match[2]!) : undefined;
}

const RETIRED_DESKTOP_BUILD_CAPABILITIES: ReadonlySet<string> = new Set([
  'desktop.build',
  'tauri-dmg-build',
]);

/**
 * Strip spoofed/host-mismatched OS/CPU platform tags and retired desktop-build tags
 * on both client advertisement paths and control-plane ingestion paths.
 */
export function sanitizePlatformCapabilities(
  capabilities: readonly string[],
  opts: { platform: string; arch: string },
): string[] {
  const expectedArchTag = platformTag(opts.platform, opts.arch);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of capabilities) {
    const cap = raw.trim();
    if (!cap || seen.has(cap)) continue;
    const lower = cap.toLowerCase();
    if (RETIRED_DESKTOP_BUILD_CAPABILITIES.has(lower)) continue;
    if (parsePlatformTag(lower) && (cap !== lower || parsePlatformTag(cap) !== expectedArchTag)) {
      continue;
    }
    seen.add(cap);
    out.push(cap);
  }
  return out;
}
