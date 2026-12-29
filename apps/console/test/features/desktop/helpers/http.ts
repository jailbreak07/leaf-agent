export function jsonRes(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

export interface MockEventSourceInstance {
	url: string;
	init?: EventSourceInit;
	closed: boolean;
	listeners: Map<string, Array<(ev?: { data?: string }) => void>>;
	onerror: ((ev: Event) => void) | null;
	emit(type: string, data?: string): void;
	close(): void;
}

export function createMockEventSourceHarness(options: { throwOnCreateCount?: number } = {}): {
	instances: MockEventSourceInstance[];
	EventSourceImpl: typeof EventSource;
} {
	const instances: MockEventSourceInstance[] = [];
	let remainingThrows = options.throwOnCreateCount ?? 0;
	class MockEventSource implements MockEventSourceInstance {
		url: string;
		init?: EventSourceInit;
		closed = false;
		listeners = new Map<string, Array<(ev?: { data?: string }) => void>>();
		onerror: ((ev: Event) => void) | null = null;
		constructor(url: string, init?: EventSourceInit) {
			if (remainingThrows > 0) {
				remainingThrows -= 1;
				throw new Error("simulated EventSource ctor failure");
			}
			this.url = url;
			this.init = init;
			instances.push(this);
		}
		addEventListener(type: string, cb: (ev?: { data?: string }) => void) {
			const list = this.listeners.get(type) ?? [];
			list.push(cb);
			this.listeners.set(type, list);
		}
		emit(type: string, data?: string) {
			const ev = data !== undefined ? { data } : undefined;
			for (const cb of this.listeners.get(type) ?? []) cb(ev);
		}
		close() {
			this.closed = true;
		}
	}
	return {
		instances,
		EventSourceImpl: MockEventSource as unknown as typeof EventSource,
	};
}
