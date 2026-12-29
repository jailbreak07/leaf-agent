export {
	createWorkerCapabilityProxy,
	DREAM_PIN_CAPABILITY,
	hasVerifiedDreamCapability,
	PLATFORM_ALLOWED_KERNEL_OPS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	WORKER_ALLOWED_KERNEL_OPS,
	WORKER_PROXY_BG_OPS,
	WorkerCapabilityProxy,
	type SanitizeWorkerRequestResult,
	type WorkerCapabilityProxyOptions,
	type WorkerExecutionLease,
	type WorkerIdentity,
	type WorkerProxyAuditEvent,
	type WorkerProxyBgHandler,
	type WorkerProxyBgNotifyHandler,
	type WorkerProxyBgOp,
} from "./ctx-proxy.ts";

export {
	applyProxySocketPermissions,
	ensurePrivateProxyDir,
	isExistingUnixSocket,
	PROXY_SOCKET_BASENAME_RE,
	resetProxyPermsWarningsForTest,
	resolveGroupGid,
	resolveProxySocketPath,
	resolveTrustedPreconfiguredProxySocket,
	type ProxyPermissionsOptions,
	type TrustedProxySocketOptions,
} from "./proxy-socket-perms.ts";

export {
	deriveKernelAndDbPaths,
	prepareWorkerProxySandboxPolicy,
	resolveAllowedKernelOps,
	type DerivedKernelPaths,
	type PreparedWorkerProxyPolicy,
} from "./worker-proxy-policy.ts";
