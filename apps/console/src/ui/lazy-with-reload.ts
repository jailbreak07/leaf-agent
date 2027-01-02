import { createElement, lazy, useState, type ComponentProps, type ComponentType } from "react";
import { tryReloadForChunkError, type ChunkReloadOptions } from "@/core/state/chunk-reload.ts";

const retries = new Set<() => void>();
export function retryFailedViews() { for (const retry of retries) retry(); retries.clear(); }
export function lazyWithReload<T extends ComponentType<any>>(importer: () => Promise<{ default: T }>, options?: ChunkReloadOptions) {
	const load = () => importer().catch((error: unknown) => {
		if (tryReloadForChunkError(error, options)) return new Promise<{ default: T }>(() => {});
		// Swapping during Suspense replay would loop before the boundary can render.
		const fresh = lazy(load);
		retries.add(() => { View = fresh; });
		throw error;
	});
	let View = lazy(load);
	return (props: ComponentProps<T>) => createElement(View, props);
}

// A completed preload should mount synchronously (especially for scroll measurement).
// Pin the chosen component for this mount so a later render never remounts a cold tree.
export function preloadable<M, T extends ComponentType<any>>(load: () => Promise<M>, pick: (module: M) => T) {
	let pending: Promise<{ default: T }> | undefined;
	let ready: T | undefined;
	const preload = () => pending ??= load().then(module => {
		ready = pick(module);
		return { default: ready };
	}).catch(error => {
		pending = undefined;
		throw error;
	});
	const Lazy = lazyWithReload(preload);
	function View(props: ComponentProps<T>) {
		const [Component] = useState(() => ready ?? Lazy);
		return createElement(Component, props);
	}
	return [preload, View] as const;
}
