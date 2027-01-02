import { Suspense, type ComponentProps } from "react";
import { preloadable } from "@/ui/lazy-with-reload.ts";

const [preloadWorkspaceStage, Stage] = preloadable(() => import("./WorkspaceStage.tsx"), m => m.WorkspaceStage);

export function WorkspaceStage(props: ComponentProps<typeof Stage>) {
	return <Suspense fallback={<div role="status" aria-busy="true" className="m-auto h-1 w-6 animate-pulse rounded-pill bg-skeleton" />}><Stage {...props} /></Suspense>;
}
export { preloadWorkspaceStage };
