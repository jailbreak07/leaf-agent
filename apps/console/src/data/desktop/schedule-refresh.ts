/** Stop polling when the owning screen unmounts or its pending operation ends. */
export function scheduleRefresh(callback: () => void, delayMs: number) {
	const timer = setInterval(callback, delayMs);
	return () => clearInterval(timer);
}
