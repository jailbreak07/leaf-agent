import { act } from "@testing-library/react";

export interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (err: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

export async function flush(rounds = 4): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}
