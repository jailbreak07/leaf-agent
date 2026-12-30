// Shared file-tool execution logic (read, write, edit) and path/denyRead guards
// used by both @leaf/execd (ExecdDaemon) and @leaf/runner (builtin-tools).
// Thin public barrel over cohesive domain submodules under `./file-tools/`.

export { isDeliverablesPath } from "../../../platform/src/index.ts";

export {
	expandTilde,
	isSubpath,
	prepareAllowedRwBinds,
	resolveToolPath,
	type SharedInboxPost,
	type SharedToolResult,
	type SharedToolRuntimeContext,
	type SharedWaitRegister,
} from "./file-tools/path-scope.ts";

export { findDenyReadMatch } from "./file-tools/access-policy.ts";

export { runRead } from "./file-tools/read-tool.ts";

export { runEdit, runWrite } from "./file-tools/write-edit-tools.ts";
