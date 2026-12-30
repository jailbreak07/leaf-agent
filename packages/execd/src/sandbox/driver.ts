// OS-enforced strict (`bwrap` on Linux, `seatbelt` on macOS) and lightweight process/policy
// SandboxDriver implementations for @leaf/execd.
// Security invariant: `mode === "strict"` is STRICTLY FAIL-CLOSED — if the native OS sandbox is
// unavailable or fails setup, `SandboxUnavailableError` is thrown (ZERO silent downgrade).
// Thin public barrel over cohesive domain submodules under `./driver/`.

export {
	resolveShellCommand,
	type ResolvedShellCommand,
	type ResolveShellCommandOptions,
} from "../../../platform/src/index.ts";

export {
	buildBwrapArgs,
	probeBwrapAvailable,
	resetBwrapProbeCacheForTest,
	resolveBwrapBin,
	SandboxUnavailableError,
	type BuildBwrapArgsInput,
	type BwrapExecSpec,
} from "./bwrap.ts";

export {
	buildProxyEnv,
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	DELEGATE_AUTH_KEYS,
	ensureAccessibleChildTmpEnv,
	globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxAllowNetworkEnv,
	parseSandboxDenyReadEnv,
	parseSandboxModeEnv,
	removeExecdWorkerTmpDir,
	resetStrictSandboxModeWarningForTest,
	resolveExecdWorkerTmpDir,
	resolveStrictAllowNetwork,
	sanitizeSandboxChildEnv,
	warnStrictSandboxModeDeprecatedOnce,
	type SandboxMode,
	type SanitizeSandboxEnvOptions,
} from "./env-sanitize.ts";

export {
	BoundedOutputBuffer,
	DEFAULT_BG_MAX_STREAM_BYTES,
	trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail,
	type SandboxBackgroundWaitOutcome,
	type SandboxLiveOutputSnapshot,
	type SandboxLiveProcessHandle,
} from "./background-process.ts";

export {
	type CreateSandboxDriverOptions,
	type PreparedStrictLaunch,
	type SandboxBackend,
	type SandboxDriver,
	type SandboxExecRequest,
	type SandboxExecResult,
	type SandboxPolicy,
} from "./driver/types.ts";

export { prepareStrictSandboxLaunch } from "./driver/strict-launch.ts";

export {
	createSandboxDriver,
	LightweightSandboxDriver,
	StrictSandboxDriver,
} from "./driver/drivers.ts";
