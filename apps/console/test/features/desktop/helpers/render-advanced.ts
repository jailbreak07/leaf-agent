import { fireEvent, render, within } from "@testing-library/react";
import type { ReactElement } from "react";

export function renderAdvanced(wizard: ReactElement) {
	const view = render(wizard);
	const toggle = within(view.container).getByRole("button", { name: "高级运行环境与目录设置" });
	if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
	return view;
}
