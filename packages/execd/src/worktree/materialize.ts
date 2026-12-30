// Worktree dependency & environment materialization.
// Thin public barrel over cohesive domain submodules under `./materialize/`.

export {
	DEFAULT_ENV_ALLOWLIST,
	LOCKFILE_CANDIDATES,
	type CowExecFn,
	type CowKind,
	type CowProbeResult,
	type LockfileMatchResult,
	type MaterializeWorktreeDependenciesOptions,
	type NodeModulesMaterializationStrategy,
	type ProbeCowOptions,
	type WorktreeMaterializationReport,
} from "./materialize/shared.ts";

export {
	isSensitiveWorktreeEntry,
	isSensitiveWorktreeSegment,
} from "./materialize/sensitivity.ts";

export {
	clearCowProbeCache,
	probeCowBetweenDirs,
} from "./materialize/cow-probe.ts";

export {
	areLockfilesMatched,
	detectOfflineInstallHint,
} from "./materialize/lockfiles.ts";

export { copyAllowlistedEnvFiles } from "./materialize/env-files.ts";

export { materializeWorktreeDependencies } from "./materialize/orchestrator.ts";
