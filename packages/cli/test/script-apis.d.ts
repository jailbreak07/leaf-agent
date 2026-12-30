// Public portions of the JavaScript entry points exercised by CLI integration tests.
declare module '*/bin/cli-runtime.mjs' {
  export function hashCtxInputs(root: string, inputs: string[], options?: { statsOnly?: boolean }): string;
  export function isBundleFresh(root: string, bundleDir: string): boolean;
  export function isDistTreeFresh(root: string): boolean;
}

declare module '*/scripts/build-dist.mjs' {
  export function computeCtxBundleSourceFingerprint(root: string): {
    fileCount: number;
    maxMtimeMs: number;
    maxDirMtimeMs: number;
    sumMtimeFloor: string;
    sourceSha256: string;
    sumSize: number;
  };
  export function unwrapBarrelImportsInSource(source: string, filePath: string): string;
  export function ensureGroupWritableSubdirs(outdir: string, parentDistDir: string): void;
  export function buildCtxBundle(options: { outdir: string; parentDistDir: string }): Promise<unknown>;
}
