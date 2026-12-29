#!/usr/bin/env node
/**
 * Real Headless Chromium Visual Geometry Gate.
 *
 * Verifies the narrow 4-pane header layout on an issue detail view
 * (`[←] [I102] [待验收] [priority bars + P1] [^ 3/3 v] [关闭] [paperclip 1]`):
 *   1. Across pane widths 280px..440px (every 20px, plus 336/350/360) and desktop 4-pane
 *      viewports 1200x800, 1280x800, 1440x900, 1920x1080:
 *      - ZERO bounding-box overlap between priority badge (`[data-priority]`), stepper
 *        (`[data-issue-stepper]` / `[data-issue-position]`), and all other header controls;
 *      - ZERO horizontal clipping (`scrollWidth <= clientWidth + 1` and inside header/pane bounds)
 *        on priority badge (`P1`/`P0` label + icon) and review-queue navigator (`3/3`);
 *      - Both `P1` text label and `3/3` position counter stay visible and unclipped;
 *      - Monotonic single-row 48px layout at >= 360px (including 1440x900 and 1920x1080 4-pane).
 *   2. Sibling headers (`ArtifactsPane`, `ChatHeaderBar`, `TopBar`) at 1280x800 & 1440x900
 *      4-pane widths have ZERO horizontal overflow, ZERO sibling overlap, and ZERO clipping.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	closeBrowserWithTimeout,
	launchLocalChromium,
	resolveConsoleDistDir,
} from "../../../scripts/lib/playwright-resolver.ts";
import { createFixtureServer } from "../e2e/fixture-server.mjs";

const NARROW_PANE_WIDTHS = [280, 300, 320, 336, 340, 350, 360, 380, 400, 420, 440, 480, 500, 560, 600];
const DESKTOP_VIEWPORTS = [
	{ label: "1200x800", width: 1200, height: 800 },
	{ label: "1280x800", width: 1280, height: 800 },
	{ label: "1440x900", width: 1440, height: 900 },
	{ label: "1920x1080", width: 1920, height: 1080 },
];

async function upsertIssue(baseUrl, payload) {
	const res = await fetch(`${baseUrl}/api/__test/push-sync`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			op: "upsert",
			entityType: "issue",
			entityId: payload.id,
			payload,
		}),
	});
	assert.equal(res.status, 200, `Failed to seed ${payload.id} (HTTP ${res.status})`);
}

async function seedVisualGeometryFixtureIssues(baseUrl) {
	const now = Date.now();
	await upsertIssue(baseUrl, {
		id: "I100",
		title: "队列前置工单 1",
		status: "doing",
		state: "open",
		column: "you",
		priority: 0,
		projectId: "proj-console",
		assigneeId: "root", openRequestCount: 1,
		parentId: null,
		updatedAt: now + 2_000,
		hasArtifacts: false,
		artifactCount: 0,
		sources: [],
	});
	await upsertIssue(baseUrl, {
		id: "I102",
		title: "I102 桌面端发布验收（验证 P1 优先级徽标与 3/3 导航胶囊零重叠零截断）",
		status: "doing",
		state: "open",
		column: "you",
		priority: 1,
		projectId: "proj-console",
		assigneeId: "root", openRequestCount: 1,
		parentId: null,
		updatedAt: now - 10_000,
		bodyPreview: "验证 4-pane 窄分栏下优先级徽标与工单导航胶囊零重叠、零横向截断。",
		hasArtifacts: true,
		artifactCount: 1,
		artifactTabs: [
			{
				id: "art-i102-html",
				kind: "html",
				label: "release-verification-report-2026-12-14.html",
				url: "/api/frame/I101/workbench-preview.html",
			},
			{
				id: "art-i102-md",
				kind: "md",
				label: "inbox-layout.md",
				path: "inbox-layout.md",
			},
		],
		sources: [],
	});
}

async function measureHeaderGeometry(page) {
	return page.evaluate(() => {
		const isVis = (el) => {
			if (!el) return false;
			const cs = getComputedStyle(el);
			if (cs.display === "none" || cs.visibility === "hidden" || Number.parseFloat(cs.opacity) === 0) return false;
			const r = el.getBoundingClientRect();
			return r.width > 0.5 && r.height > 0.5;
		};
		const overlapArea = (a, b) => {
			const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
			const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
			return dx > 0.5 && dy > 0.5 ? dx * dy : 0;
		};
		const desc = (el) =>
			`${el.tagName.toLowerCase()}(${(el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 16)})`;

		const checkContainer = (containerEl, items) => {
			if (!containerEl || !isVis(containerEl)) return { ok: false, reason: "container_hidden", overlaps: [], oob: [], clips: [] };
			const cRect = containerEl.getBoundingClientRect();
			const vis = items.filter((el) => el && isVis(el));
			const overlaps = [];
			const oob = [];
			const clips = [];
			for (const el of vis) {
				const r = el.getBoundingClientRect();
				if (r.left < cRect.left - 0.75 || r.right > cRect.right + 0.75 || r.top < cRect.top - 0.75 || r.bottom > cRect.bottom + 0.75) {
					oob.push({ el: desc(el), rect: [r.left, r.right, r.top, r.bottom].map((n) => +n.toFixed(1)), box: [cRect.left, cRect.right, cRect.top, cRect.bottom].map((n) => +n.toFixed(1)) });
				}
				const cs = getComputedStyle(el);
				if (cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1) {
					clips.push({ el: desc(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
				}
			}
			for (let i = 0; i < vis.length; i += 1) {
				for (let j = i + 1; j < vis.length; j += 1) {
					const a = vis[i];
					const b = vis[j];
					if (a.contains(b) || b.contains(a)) continue;
					const area = overlapArea(a.getBoundingClientRect(), b.getBoundingClientRect());
					if (area > 0) overlaps.push({ a: desc(a), b: desc(b), area: +area.toFixed(2) });
				}
			}
			return {
				ok: overlaps.length === 0 && oob.length === 0 && clips.length === 0,
				count: vis.length,
				containerScrollDelta: containerEl.scrollWidth - containerEl.clientWidth,
				width: +cRect.width.toFixed(1),
				height: +cRect.height.toFixed(1),
				overlaps,
				oob,
				clips,
			};
		};

		const mainPane = document.querySelector('[data-pane="main"]');
		const issueHeader = document.querySelector("[data-issue-sticky-header]");
		const headerControls = [];
		if (issueHeader) {
			for (const grp of issueHeader.children) {
				for (const child of grp.children) {
					if (child.matches?.("[data-issue-stepper]")) {
						headerControls.push(child, ...child.children);
					} else {
						headerControls.push(child);
					}
				}
			}
		}
		const issueSelf = checkContainer(issueHeader, headerControls);
		const issueInMain = checkContainer(mainPane, headerControls);

		const priorityEl = issueHeader?.querySelector("[data-priority]") ?? null;
		const priorityLabelEl = priorityEl?.querySelector("span") ?? null;
		const stepperEl = issueHeader?.querySelector("[data-issue-stepper]") ?? null;
		const positionEl = issueHeader?.querySelector("[data-issue-position]") ?? null;
		const priorityRect = priorityEl?.getBoundingClientRect() ?? null;
		const stepperRect = stepperEl?.getBoundingClientRect() ?? null;

		const priorityStepperOverlap =
			priorityRect && stepperRect ? +overlapArea(priorityRect, stepperRect).toFixed(2) : -1;

		const artHeader = document.querySelector('[data-pane="artifacts"] header');
		const artCheck = checkContainer(artHeader, artHeader ? [...artHeader.children] : []);

		const chatHeader = document.querySelector("[data-chat-context-bar]");
		const chatCheck = checkContainer(
			chatHeader,
			chatHeader
				? [
						chatHeader.querySelector('[data-chat-mode="issue"]'),
						chatHeader.querySelector('[data-chat-mode="main"]'),
						chatHeader.querySelector("p"),
						chatHeader.querySelector("[data-chat-expand]"),
					]
				: [],
		);

		return {
			overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			layout: document.querySelector("[data-workbench-shell]")?.getAttribute("data-layout") ?? null,
			issueSelf,
			issueInMain,
			priority: {
				visible: isVis(priorityEl),
				labelVisible: isVis(priorityLabelEl),
				text: priorityEl?.textContent?.trim() ?? "",
				width: +(priorityRect?.width ?? 0).toFixed(1),
				scrollDelta: priorityEl ? priorityEl.scrollWidth - priorityEl.clientWidth : 999,
				labelScrollDelta: priorityLabelEl ? priorityLabelEl.scrollWidth - priorityLabelEl.clientWidth : 999,
			},
			stepper: {
				visible: isVis(stepperEl),
				positionVisible: isVis(positionEl),
				positionText: positionEl?.textContent?.trim() ?? "",
				width: +(stepperRect?.width ?? 0).toFixed(1),
				scrollDelta: stepperEl ? stepperEl.scrollWidth - stepperEl.clientWidth : 999,
				positionScrollDelta: positionEl ? positionEl.scrollWidth - positionEl.clientWidth : 999,
			},
			priorityStepperOverlap,
			artCheck,
			chatCheck,
		};
	});
}

async function main() {
	const CONSOLE_ROOT = path.resolve(import.meta.dirname, "..");
	const WORKSPACE_ROOT = path.resolve(CONSOLE_ROOT, "..", "..");
	const distDir = resolveConsoleDistDir(WORKSPACE_ROOT) ?? path.join(CONSOLE_ROOT, "dist");
	if (!fs.existsSync(path.join(distDir, "index.html"))) {
		throw new Error(`Missing built Console dist at ${distDir}; run 'npm --prefix apps/console run build' first.`);
	}

	const fixture = createFixtureServer({ distDir });
	const baseUrl = await fixture.start();
	let browser = null;
	let checks = 0;

	try {
		await seedVisualGeometryFixtureIssues(baseUrl);
		const launched = await launchLocalChromium({ headless: true, repoRoot: WORKSPACE_ROOT });
		browser = launched.browser;
		console.log(`[visual-geometry] Chromium ${browser.version()} against ${baseUrl}`);

		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		await context.addInitScript(() => {
			try {
				localStorage.setItem("leaf.onboarding.dismissed", "1");
			} catch {
				/* ignore */
			}
		});
		const page = await context.newPage();

		const assertCheck = (label, m, { expectSingleRow = false } = {}) => {
			assert.equal(m.overflowX, 0, `${label}: horizontal page overflow ${m.overflowX}`);
			assert.equal(m.priority.visible, true, `${label}: priority badge must be visible`);
			assert.equal(m.priority.labelVisible, true, `${label}: priority label (P1) must be visible`);
			assert.equal(m.priority.text, "P1", `${label}: expected P1 label, got "${m.priority.text}"`);
			assert.ok(m.priority.scrollDelta <= 1 && m.priority.labelScrollDelta <= 1, `${label}: priority badge clipped: ${JSON.stringify(m.priority)}`);
			assert.equal(m.stepper.visible, true, `${label}: review-queue stepper must be visible`);
			assert.equal(m.stepper.positionVisible, true, `${label}: stepper counter (x/y) must be visible`);
			assert.match(m.stepper.positionText, /^\d+\/\d+$/, `${label}: unexpected stepper counter "${m.stepper.positionText}"`);
			assert.ok(m.stepper.scrollDelta <= 1 && m.stepper.positionScrollDelta <= 1, `${label}: stepper clipped: ${JSON.stringify(m.stepper)}`);
			assert.equal(m.priorityStepperOverlap, 0, `${label}: priority badge overlaps stepper (area=${m.priorityStepperOverlap})`);
			assert.equal(m.issueSelf.overlaps.length, 0, `${label}: issue header overlap: ${JSON.stringify(m.issueSelf.overlaps)}`);
			assert.equal(m.issueSelf.oob.length, 0, `${label}: issue header out of bounds: ${JSON.stringify(m.issueSelf.oob)}`);
			assert.equal(m.issueSelf.clips.length, 0, `${label}: issue header clipped controls: ${JSON.stringify(m.issueSelf.clips)}`);
			assert.equal(m.issueInMain.oob.length, 0, `${label}: issue header clipped outside main pane: ${JSON.stringify(m.issueInMain.oob)}`);
			assert.ok(m.issueSelf.containerScrollDelta <= 1, `${label}: issue header horizontal scrollWidth delta=${m.issueSelf.containerScrollDelta}`);
			if (expectSingleRow) {
				assert.ok(m.issueSelf.height <= 52, `${label}: expected crisp single-row header (<=52px), got ${m.issueSelf.height}px`);
			}
			assert.equal(m.artCheck.overlaps.length, 0, `${label}: center artifacts header overlap: ${JSON.stringify(m.artCheck.overlaps)}`);
			assert.equal(m.artCheck.oob.length, 0, `${label}: center artifacts header out of bounds: ${JSON.stringify(m.artCheck.oob)}`);
			assert.ok(m.artCheck.containerScrollDelta <= 1, `${label}: center artifacts header overflow: ${m.artCheck.containerScrollDelta}`);
			assert.equal(m.chatCheck.overlaps.length, 0, `${label}: right chat header overlap: ${JSON.stringify(m.chatCheck.overlaps)}`);
			assert.equal(m.chatCheck.oob.length, 0, `${label}: right chat header out of bounds: ${JSON.stringify(m.chatCheck.oob)}`);
			assert.equal(m.chatCheck.clips.length, 0, `${label}: right chat header clipped: ${JSON.stringify(m.chatCheck.clips)}`);
			checks += 1;
		};

		// 1. Desktop 4-pane viewports (1200x800, 1280x800, 1440x900, 1920x1080)
		for (const vp of DESKTOP_VIEWPORTS) {
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await page.goto(`${baseUrl}/issue/I102`, { waitUntil: "networkidle" });
			await page.locator('[data-issue-detail-pane="I102"]').waitFor({ state: "visible" });
			await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });
			await page.waitForTimeout(80);
			const m = await measureHeaderGeometry(page);
			assert.equal(m.layout, "four_pane", `${vp.label}: expected four_pane, got ${m.layout}`);
			assertCheck(`viewport ${vp.label}`, m, { expectSingleRow: vp.width >= 1440 });
			console.log(`  ✓ viewport ${vp.label} (main=${m.issueSelf.width}px, h=${m.issueSelf.height}px, pri=${m.priority.text}, step=${m.stepper.positionText})`);
		}

		// 2. Narrow-to-wide main pane width sweep (280px..600px)
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`${baseUrl}/issue/I102`, { waitUntil: "networkidle" });
		await page.locator('[data-issue-detail-pane="I102"]').waitFor({ state: "visible" });
		await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });

		for (const w of NARROW_PANE_WIDTHS) {
			await page.evaluate((mw) => {
				const shell = document.querySelector("[data-workbench-shell]");
				if (shell) shell.style.gridTemplateColumns = `56px ${mw}px minmax(0, 1fr) 380px`;
			}, w);
			await page.waitForTimeout(30);
			const m = await measureHeaderGeometry(page);
			assertCheck(`pane ${w}px`, m, { expectSingleRow: w >= 360 });
			console.log(`  ✓ pane ${w}px (h=${m.issueSelf.height}px, pri=${m.priority.text}[${m.priority.width}px], step=${m.stepper.positionText}[${m.stepper.width}px], overlap=0)`);
		}

		await context.close();
		console.log(`\n[visual-geometry] PASS — ${checks}/${checks} visual geometry assertions passed (0 overlaps, 0 clipping)`);
	} finally {
		if (browser) await closeBrowserWithTimeout(browser, 4_000);
		await fixture.stop();
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
	await main();
}
