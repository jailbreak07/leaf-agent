import { asRecord, pickNumber } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";

export function isOnboardingReady(raw: unknown): boolean {
	const rec = asRecord(raw);
	return Boolean(rec && (rec.configured === true || rec.onboardingCompleted === true || (pickNumber(rec.configuredRuntimeCount) ?? 0) > 0));
}

// Keep the wizard off the configured startup path, including when native IPC fails.
export async function probeOnboardingStatusRaw(): Promise<unknown> {
	const bridge = (globalThis as { __LEAF_DESKTOP_BRIDGE__?: { getOnboardingStatus?: () => Promise<unknown> } }).__LEAF_DESKTOP_BRIDGE__;
	try { const raw = await bridge?.getOnboardingStatus?.(); if (asRecord(raw)) return raw; } catch { /* fall back to HTTP */ }
	return apiFetch("/api/onboarding/status").catch(() => null);
}
