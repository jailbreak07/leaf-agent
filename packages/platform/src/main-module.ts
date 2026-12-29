import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

declare const __LEAF_SIDECAR_BUNDLE__: boolean;

/** Standalone package entry points must stay inert inside the desktop sidecar. */
export function isMainModuleUrl(metaUrl: string, expectedRelFromRoot?: string): boolean {
  if (typeof __LEAF_SIDECAR_BUNDLE__ !== 'undefined' && __LEAF_SIDECAR_BUNDLE__) return false;
  if (!process.argv[1]) return false;
  try {
    const argvPath = realpathSync(process.argv[1]);
    const selfPath = realpathSync(fileURLToPath(metaUrl));
    if (selfPath === argvPath) return true;
    if (expectedRelFromRoot) {
      const marker = `${path.sep}packages${path.sep}`;
      const idx = selfPath.lastIndexOf(marker);
      if (idx !== -1) {
        const expectedPath = realpathSync(path.join(selfPath.slice(0, idx), ...expectedRelFromRoot.split('/')));
        if (expectedPath === argvPath) return true;
      }
    }
    return false;
  } catch {
    return metaUrl === pathToFileURL(process.argv[1]).href;
  }
}
