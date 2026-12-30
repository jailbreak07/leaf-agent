// Fd-anchored, symlink-TOCTOU-resistant directory traversal, directory creation, and regular-file opening
// for @leaf/execd file tools (`runRead`, `runWrite`, `runEdit`).
// Thin public barrel over cohesive domain submodules under `./safe-file-open/`.

export { IS_CASE_INSENSITIVE_FS, type SafeFileDenial } from "./safe-file-open/primitives.ts";
export { openContainedRegularFile } from "./safe-file-open/open-file.ts";
