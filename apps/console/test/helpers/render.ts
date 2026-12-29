import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

export interface DomHarness {
	container: HTMLDivElement;
	root: Root;
	render: (node: ReactNode) => void;
	unmount: () => void;
}

export function createDomHarness(): DomHarness {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	return {
		container,
		root,
		render(node: ReactNode) {
			act(() => {
				root.render(node);
			});
		},
		unmount() {
			act(() => {
				root.unmount();
			});
			container.remove();
		},
	};
}
