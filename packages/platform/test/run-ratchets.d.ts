declare module '*/scripts/run-ratchets.mjs' {
  export const SOFT_WATERMARK_LOC: number;
  export function countLinesOfCode(content: string): number;
  export function formatArchCohesionHint(path: string, loc: number, watermark: number): string;
  export function isNormalizedRepoRelPath(path: string): boolean;
  export function isRatchetDSourceScopePath(path: string): boolean;
  export function isMainEntry(url: string, entry: string, opts: {
    platform: NodeJS.Platform;
    realpath: (path: string) => string;
  }): boolean;
  export function evaluateLongFileRatchet(
    files: readonly { relPath: string; loc?: number; content?: string }[],
    opts?: { warn?: (message: string) => void; silent?: boolean; verbose?: boolean; softWatermarkLoc?: number },
  ): {
    ok: boolean;
    hints: { relPath: string; loc: number; message: string }[];
    violations: unknown[];
    softWatermarkLoc: number;
  };
}
