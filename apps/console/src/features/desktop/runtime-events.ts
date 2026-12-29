export const LOCAL_RUNTIME_BOOT_EVENT_CHANNEL = "leaf-desktop://boot-status";
export const LOCAL_RUNTIME_EXITED_EVENT_CHANNEL = "leaf-desktop://runtime-exited";

export function isLocalRuntimeAutoRestarting(status: {
	phase?: string;
	autoRestarting?: boolean | null;
	circuitOpen?: boolean | null;
	restartAttempt?: number | null;
	nextRetryDelayMs?: number | null;
}): boolean {
	if (status.circuitOpen === true) return false;
	if (typeof status.autoRestarting === "boolean") return status.autoRestarting;
	if (status.phase === "crashed" && (status.nextRetryDelayMs ?? 0) > 0) return true;
	return status.phase === "starting" && typeof status.restartAttempt === "number";
}
