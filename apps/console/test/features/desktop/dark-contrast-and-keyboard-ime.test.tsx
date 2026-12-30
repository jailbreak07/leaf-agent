// @vitest-environment jsdom
import "./setup.ts";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import type { CliOnboardingActionJob, LeafDesktopHostBridge } from "@/data/desktop/contracts.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import {
	collectMatchedCustomProperties,
	findStyleRule,
	loadConsoleCss,
	mountStylesheet,
	topLevelStyleRules,
} from "../../helpers/cssom.ts";

const componentsCss = loadConsoleCss("components.css");
const consoleSkinCss = loadConsoleCss("skin-theme.css");

type RGB = [number, number, number];

function hexToRgb(hex: string): RGB {
	const raw = hex.trim().replace(/^#/, "");
	const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
	return [Number.parseInt(full.slice(0, 2), 16), Number.parseInt(full.slice(2, 4), 16), Number.parseInt(full.slice(4, 6), 16)];
}

function srgbToLin(c: number): number {
	const s = c / 255;
	return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function linToSrgb(c: number): number {
	const cl = Math.max(0, Math.min(1, c));
	return Math.round((cl <= 0.0031308 ? 12.92 * cl : 1.055 * cl ** (1 / 2.4) - 0.055) * 255);
}

function oklabToRgb([L, a, b]: [number, number, number]): RGB {
	const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
	const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
	const s_ = L - 0.0894841775 * a - 1.291485548 * b;
	const l = l_ ** 3;
	const m = m_ ** 3;
	const s = s_ ** 3;
	return [
		linToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		linToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		linToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
	];
}

function parseColor(raw: string): RGB {
	const s = raw.trim();
	if (s.startsWith("#")) return hexToRgb(s);
	const m = s.match(/^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/i);
	if (m) {
		const L = m[1]!.endsWith("%") ? Number.parseFloat(m[1]!) / 100 : Number.parseFloat(m[1]!);
		const C = Number.parseFloat(m[2]!);
		const H = (Number.parseFloat(m[3]!) * Math.PI) / 180;
		return oklabToRgb([L, C * Math.cos(H), C * Math.sin(H)]);
	}
	throw new Error(`Unsupported CSS color: ${raw}`);
}

function relativeLuminance([r, g, b]: RGB): number {
	return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);
}

function contrastRatio(fg: RGB, bg: RGB): number {
	const l1 = relativeLuminance(fg);
	const l2 = relativeLuminance(bg);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function resolveVar(vars: Record<string, string>, name: string, depth = 0): string {
	if (depth > 10) throw new Error(`Cyclic CSS var: ${name}`);
	const raw = vars[name];
	if (!raw) throw new Error(`Missing CSS var: ${name}`);
	const varRef = raw.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/);
	if (varRef) {
		if (vars[varRef[1]!]) return resolveVar(vars, varRef[1]!, depth + 1);
		if (varRef[2]) return varRef[2].trim();
	}
	return raw;
}

function resolveColorVar(vars: Record<string, string>, name: string): RGB {
	return parseColor(resolveVar(vars, name));
}

describe("Desktop accent and secondary text contrast", () => {
	it("meets 4.5:1 on both surfaces in light and dark modes across supported skins", () => {
		const compStyle = mountStylesheet(componentsCss);
		try {
			const compRules = topLevelStyleRules(compStyle);
			const linkBtnRule = findStyleRule(compRules, ".ldk-link-btn");
			expect(linkBtnRule?.style.getPropertyValue("color")).toContain("--ldk-accent-text");
		} finally {
			compStyle.remove();
		}

		const skins = ["estuary", "linen", "slate", "iris"] as const;
		const skinStyle = mountStylesheet(consoleSkinCss);
		const prevSkin = document.documentElement.dataset.skin;
		const prevTheme = document.documentElement.dataset.theme;
		try {
			const skinRules = topLevelStyleRules(skinStyle);
			for (const skin of skins) {
				for (const mode of ["light", "dark"] as const) {
					const label = `console ${skin} ${mode}`;
					document.documentElement.dataset.skin = skin;
					document.documentElement.dataset.theme = mode;
					const tokens = collectMatchedCustomProperties(skinRules, document.documentElement);

					const sheet = resolveColorVar(tokens, "--sheet");
					const well = resolveColorVar(tokens, "--well");
					const accentText = resolveColorVar(tokens, "--ldk-accent-text");
					const faint = resolveColorVar(tokens, "--faint");
					if (skin === "linen" && mode === "dark") {
						expect(contrastRatio(faint, resolveColorVar(tokens, "--selected"))).toBeGreaterThanOrEqual(4.6);
					}

					expect(contrastRatio(accentText, sheet), `${label} .ldk-link-btn accent text vs --sheet`).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(accentText, well), `${label} .ldk-link-btn accent text vs --well`).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(faint, well), `${label} --faint vs --well`).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(faint, sheet), `${label} --faint vs --sheet`).toBeGreaterThanOrEqual(4.5);
				}
			}
		} finally {
			skinStyle.remove();
			if (prevSkin === undefined) delete document.documentElement.dataset.skin;
			else document.documentElement.dataset.skin = prevSkin;
			if (prevTheme === undefined) delete document.documentElement.dataset.theme;
			else document.documentElement.dataset.theme = prevTheme;
		}
	});
});

describe("ColdStartOnboardingWizard CLI auth input IME Enter guard", () => {
	it("ignores Enter during IME composition (isComposing=true, keyCode=229, or Process) and submits only on real Enter", async () => {
		const submitSpy = vi.fn(async (jobId: string, input: string): Promise<CliOnboardingActionJob> => ({
			jobId,
			cliId: "cli-antigravity",
			action: "login",
			status: "running",
			startedAt: "2026-12-22T00:00:00Z",
			updatedAt: "2026-12-22T00:00:02Z",
			finishedAt: null,
			exitCode: null,
			message: `已提交 ${input}`,
			outputTail: [],
			fallbackCommand: "agy acp --login",
			authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test",
			deviceCode: null,
			awaitingInput: true,
		}));

		const mock = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...mock,
			kind: "gateway",
			scanLocalTools: vi.fn(async () => ({
				...(await mock.scanLocalTools()),
				codingClis: [
					{
						id: "cli-antigravity",
						name: "Antigravity CLI",
						binaryPath: "/usr/local/bin/agy",
						version: "1.0.0",
						readiness: "needs_sign_in" as const,
						credential: { kind: "oauth_session" as const, locator: "未登录", uploaded: false as const },
						alreadyImported: false,
						selectedByDefault: false,
						suggestedModels: [],
					},
				],
				modelRuntimes: [],
			})),
			fetchCliModels: vi.fn(async (req: { cliId: string }) => ({
				ok: true,
				cliId: req.cliId,
				source: "curated" as const,
				authState: "unauthenticated" as const,
				installationState: "available" as const,
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 5,
			})),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-ime-1",
				cliId: "cli-antigravity",
				action: "login",
				status: "running",
				startedAt: "2026-12-22T00:00:00Z",
				updatedAt: "2026-12-22T00:00:01Z",
				finishedAt: null,
				exitCode: null,
				message: "等待授权码",
				outputTail: [],
				fallbackCommand: "agy acp --login",
				authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test",
				deviceCode: null,
				awaitingInput: true,
			})),
			getCliActionStatus: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-ime-1",
				cliId: "cli-antigravity",
				action: "login",
				status: "running",
				startedAt: "2026-12-22T00:00:00Z",
				updatedAt: "2026-12-22T00:00:01Z",
				finishedAt: null,
				exitCode: null,
				message: "等待授权码",
				outputTail: [],
				fallbackCommand: "agy acp --login",
				authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test",
				deviceCode: null,
				awaitingInput: true,
			})),
			submitCliActionInput: submitSpy,
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/tmp/ws" />,
		);

		const agyRow = await waitFor(() => {
			const el = container.querySelector('[data-cli-row="cli-antigravity"] button[role="radio"]');
			expect(el).not.toBeNull();
			return el as HTMLButtonElement;
		});
		fireEvent.click(agyRow);

		const loginBtn = await waitFor(() => {
			const el = container.querySelector('[data-cli-row="cli-antigravity"] [data-cli-login-btn]');
			expect(el).not.toBeNull();
			return el as HTMLButtonElement;
		});
		fireEvent.click(loginBtn);

		const inputEl = await waitFor(() => {
			const el = container.querySelector('[data-cli-action-input="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el as HTMLInputElement;
		});

		fireEvent.change(inputEl, { target: { value: "auth-code-ime-123" } });

		// 1. Standard IME composing Enter (isComposing = true)
		const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		Object.defineProperty(composingEnter, "isComposing", { value: true });
		act(() => {
			inputEl.dispatchEvent(composingEnter);
		});
		expect(submitSpy).not.toHaveBeenCalled();

		// 2. WebKit/Safari IME confirm Enter (isComposing = false, keyCode = 229)
		const webkitImeEnter = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
		Object.defineProperty(webkitImeEnter, "isComposing", { value: false });
		act(() => {
			inputEl.dispatchEvent(webkitImeEnter);
		});
		expect(submitSpy).not.toHaveBeenCalled();

		// 3. Process key during IME composition
		fireEvent.keyDown(inputEl, { key: "Process" });
		expect(submitSpy).not.toHaveBeenCalled();

		// 4. Plain Enter submits the auth code
		fireEvent.keyDown(inputEl, { key: "Enter" });
		await waitFor(() => {
			expect(submitSpy).toHaveBeenCalledTimes(1);
			expect(submitSpy).toHaveBeenCalledWith("job-ime-1", "auth-code-ime-123");
		});
	});
});
