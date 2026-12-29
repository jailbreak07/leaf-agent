import { act } from "react";

export async function flushMicrotasks(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

export async function flush(rounds = 8): Promise<void> {
	await act(async () => {
		for (let i = 0; i < rounds; i += 1) await Promise.resolve();
	});
}


const ADAPTIVE_FLUSH_DELAYS_MS = [1, 2, 5, 15] as const;

function adaptiveFlushDelay(round: number, maxDelayMs?: number): number {
	const delay = ADAPTIVE_FLUSH_DELAYS_MS[Math.min(round, ADAPTIVE_FLUSH_DELAYS_MS.length - 1)]!;
	if (maxDelayMs === undefined) return delay;
	// Callers that pass an explicit interval retain that steady-state cadence
	// after the quick 1/2/5ms probes.
	return round < ADAPTIVE_FLUSH_DELAYS_MS.length - 1 ? Math.min(delay, Math.max(1, maxDelayMs)) : Math.max(1, maxDelayMs);
}

export async function flushUntil(predicate: () => boolean, maxRounds = 35, intervalMs?: number): Promise<void> {
	for (let i = 0; i < maxRounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, adaptiveFlushDelay(i, intervalMs)));
		});
		if (predicate()) return;
	}
}

export async function flushLazy(predicate?: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (let i = 0; i < 6 || (predicate && !predicate() && Date.now() < deadline); i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, adaptiveFlushDelay(i)));
		});
		if (predicate?.()) return;
	}
}

export function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function setInputValue(input: HTMLInputElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

export function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}
