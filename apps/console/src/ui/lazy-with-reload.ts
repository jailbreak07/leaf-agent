import { createElement, lazy, type ComponentProps, type ComponentType } from "react";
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
