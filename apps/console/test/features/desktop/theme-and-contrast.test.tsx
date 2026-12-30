// @vitest-environment jsdom
import "./setup.ts";
import { describe, expect, it, vi } from "vitest";
import { findStyleRule, loadConsoleCss, loadDesktopBootHtml, mountStylesheet, topLevelStyleRules } from "../../helpers/cssom.ts";

const componentsCss = loadConsoleCss("components.css");
const html = loadDesktopBootHtml();

describe("Onboarding model picker narrow-viewport CSSOM layout constraints", () => {
	it("constrains .ldk-model-picker, .ldk-model-picker-row, and .ldk-engine-card to prevent narrow-viewport overflow", () => {
		const style = mountStylesheet(componentsCss);
		try {
			const rules = topLevelStyleRules(style);
			const pickerRule = findStyleRule(rules, ".ldk-model-picker");
			expect(pickerRule?.style.getPropertyValue("grid-template-columns")).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);
			expect(pickerRule?.style.getPropertyValue("min-width")).toMatch(/^0(?:px)?$/);

			const pickerRowRule = findStyleRule(rules, ".ldk-model-picker-row");
			expect(pickerRowRule?.style.getPropertyValue("min-width")).toMatch(/^0(?:px)?$/);
			expect(pickerRowRule?.style.getPropertyValue("width")).toBe("100%");

			const engineCardRule = findStyleRule(rules, ".ldk-engine-card");
			expect(engineCardRule?.style.getPropertyValue("grid-template-columns")).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);

			const primaryBtnRule = findStyleRule(rules, '.ldk-btn[data-variant="primary"]');
			expect(primaryBtnRule?.style.getPropertyValue("background")).toBe("var(--sig)");
			expect(primaryBtnRule?.style.getPropertyValue("color")).toBe("var(--sig-ink)");
		} finally {
			style.remove();
		}
	});
});

// Exercise the shipped scripts with the same event envelopes as Tauri.
function mountBoot() {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const listeners = new Map<string, (event: { payload: unknown }) => void>();
	const invoke = vi.fn(async (_command: string) => undefined);
	const win = Object.assign(new EventTarget(), {
		__LEAF_BOOT_APPEARANCE__: { theme: "dark", skin: "iris" },
		__TAURI__: {
			core: { invoke },
			event: { listen(name: string, handle: (event: { payload: unknown }) => void) { listeners.set(name, handle); } },
		},
	});
	const execute = new Function("document", "window", [
		...Array.from(doc.scripts, script => script.textContent),
		"return { render, extractRunningLoopbackGatewayUrl, unwrapCliJsonErrorDetail };",
	].join("\n"));
	return {
		...execute(doc, win) as {
			render: (status: Record<string, unknown>) => void;
			extractRunningLoopbackGatewayUrl: (detail: string) => string | null;
			unwrapCliJsonErrorDetail: (detail: string) => string;
		},
		doc, invoke, win,
		emit(name: string, payload: unknown) { listeners.get("leaf-desktop://" + name)!({ payload }); },
	};
}

describe("Tauri boot page", () => {
	it("refreshes runtime status only on a pageshow restored from the back-forward cache", async () => {
		const { win, invoke } = mountBoot();
		await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("leaf_desktop_get_local_runtime_status"));
		invoke.mockClear();
		win.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
		expect(invoke).not.toHaveBeenCalled();
		win.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_get_local_runtime_status");
	});

	it("paints host preferences, ignores stale status and handles crash backoff and retry", async () => {
		const { doc, invoke, emit } = mountBoot();
		expect(doc.documentElement.dataset).toMatchObject({ theme: "dark", skin: "iris" });
		await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("leaf_desktop_get_local_runtime_status"));
		emit("boot-status", { phase: "ready", generation: 2, theme: "light", skin: "estuary", gatewayUrl: "http://localhost:3140" });
		expect(doc.documentElement.dataset).toMatchObject({ theme: "light", skin: "estuary" });
		emit("runtime-exited", { launchGeneration: 1 });
		expect(doc.querySelector("h1")?.textContent).toContain("已就绪");
		emit("runtime-exited", { launchGeneration: 2, nextRetryDelayMs: 500 });
		const retry = doc.querySelector<HTMLButtonElement>("#retry")!;
		expect(retry.disabled).toBe(true);
		emit("boot-status", { phase: "error", errorCode: "node_missing", platform: "linux", generation: 3 });
		expect(doc.querySelector("pre")?.textContent).toContain("fnm install 24");
		retry.click();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_retry_local_runtime");
		emit("boot-status", { phase: "error", errorCode: "node_too_old", platform: "windows" });
		expect(doc.querySelector("pre")?.textContent).toContain("winget");
		expect(doc.querySelector("pre")?.textContent).toContain("%LOCALAPPDATA%");
	});

	it("requires a separate quit confirmation and supports cancellation", async () => {
		const { doc, invoke, emit } = mountBoot();
		const dialog = doc.querySelector("dialog")!;
		dialog.showModal = () => { dialog.open = true; };
		dialog.close = () => { dialog.open = false; };
		emit("quit-confirmation-needed", { activeTaskCount: 0 });
		expect(dialog.open).toBe(false);
		emit("quit-confirmation-needed", { unknown: true });
		expect(dialog.open).toBe(true);
		doc.getElementById("cancel")!.click();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
		emit("quit-confirmation-needed", { activeTaskCount: 2 });
		expect(dialog.textContent).toContain("2 个任务");
		doc.getElementById("quit")!.click();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_confirm_quit");
	});
	it.each([
		["port_in_use", "端口不可用"],
		["boot_failed", JSON.stringify({ event: "cli.fatal", ts: 123, error: "listen EACCES: permission denied 127.0.0.1:17820" })],
		["boot_failed", "Error: listen EACCES: permission denied 127.0.0.1:17820\n    at Server.listen"],
		["boot_failed", "listen EACCES: permission denied ::1:1024"],
	])("explains reserved Windows ports for %s (%s)", (errorCode, detail) => {
		const { doc, render } = mountBoot();
		render({ platform: "windows", phase: "error", errorCode, detail, });
		expect(doc.querySelector("main")?.textContent).toMatch("本地服务端口被占用或被系统保留");
		expect(doc.querySelector("main")?.textContent).toMatch(/Hyper-V.*改用空闲端口/);
	});

	it.each([
		"listen EACCES: permission denied 127.0.0.1:1023",
		"listen EACCES: permission denied 127.0.0.1:65536",
		"connect EACCES: permission denied 127.0.0.1:17820",
		"listen EACCES: permission denied \\\\.\\pipe\\leaf-kernel-17820\n    at node:net:17820",
		"EACCES: permission denied, open 'desktop-port'",
	])("keeps unrelated permission failures out of port guidance (%s)", (detail) => {
		const { doc, render } = mountBoot();
		render({ platform: "windows", phase: "error", errorCode: "boot_failed", detail, });
		expect(doc.querySelector("main")?.textContent).toMatch("本地 Leaf Agent 服务启动失败");
	});

	it("validates extracted loopback URLs strictly fail-closed", () => {
		const { extractRunningLoopbackGatewayUrl, unwrapCliJsonErrorDetail } = mountBoot();
		expect(
			extractRunningLoopbackGatewayUrl(
				'{"event":"cli.fatal","ts":1,"error":"Leaf is already running in /tmp/leaf (PID 9, http://127.0.0.1:3140, state DB /tmp/leaf/state.db)."}',
			),
		).toBe("http://127.0.0.1:3140");
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, http://[::1]:17820, state DB /tmp/leaf/state.db).",
			),
		).toBe("http://[::1]:17820");
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, http://0.0.0.0:3140, state DB /tmp/leaf/state.db).",
			),
		).toBe("http://127.0.0.1:3140");
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, http://192.168.1.50:3140, state DB /tmp/leaf/state.db).",
			),
		).toBeNull();
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, https://evil.example.com:3140, state DB /tmp/leaf/state.db).",
			),
		).toBeNull();
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, http://user:pass@127.0.0.1:3140, state DB /tmp/leaf/state.db).",
			),
		).toBeNull();
		expect(
			extractRunningLoopbackGatewayUrl(
				"Leaf is already running in /tmp/leaf (PID 9, http://127.0.0.1:3140/evil?x=1, state DB /tmp/leaf/state.db).",
			),
		).toBeNull();
		expect(unwrapCliJsonErrorDetail('{"event":"cli.error","ts":1,"error":"Invalid flag"}')).toBe("Invalid flag");
	});

	it("uses VI v2 calibrated optical skin tokens without bare Canvas colors and embeds canonical LeafMark", () => {
		const { doc } = mountBoot();
		expect(html).not.toMatch(/\bCanvas(?:Text)?\b/);
		expect(html).toContain("#F2F5F3");
		expect(html).toContain("#141717");
		expect(html).toContain("#1D1F1F");
		expect(html).toContain("#F2EFE9");
		expect(html).toContain("#151413");
		expect(html).toContain("#F3F4F6");
		expect(html).toContain("#131416");
		expect(html).toContain("#056957");
		expect(html).toContain("#80C6AF");
		expect(html).toContain("#171A21");
		expect(html).toContain("#202530");
		expect(doc.querySelector('svg[data-leaf-mark="true"]')).not.toBeNull();
	});

});
