import { Suspense, useState, type ComponentProps } from "react";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import type { WorkspaceStage as StageComponent } from "./WorkspaceStage.tsx";

type Stage = typeof StageComponent;
let ready: Stage | undefined;

export async function preloadWorkspaceStage() {
	const { WorkspaceStage } = await import("./WorkspaceStage.tsx");
	ready = WorkspaceStage;
	return { default: WorkspaceStage };
}

const LazyStage = lazyWithReload(preloadWorkspaceStage);

export function WorkspaceStage(props: ComponentProps<Stage>) {
	// Keep a cold mount's component identity once the import resolves.
	// Switching the wrapper on a later render would reload live preview frames.
	const [StageView] = useState(() => ready ?? LazyStage);
	return <Suspense fallback={null}><StageView {...props} /></Suspense>;
}
