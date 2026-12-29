#!/usr/bin/env node
/**
 * Real Headless Chromium Visual Layout, Sibling Non-Overlap & Artifact Error Recovery E2E Gate.
 *
 * Verifies across 1200x800, 1280x800, 1440x900, 1920x1080 (plus workspace fullscreen, CSS zoom, and 280px column):
 *   1. document.documentElement.scrollWidth <= document.documentElement.clientWidth (0 horizontal overflow);
 *   2. Every visible TopBar, IssueHeaderBar, and ChatHeaderBar button/badge has ZERO bounding-box
 *      intersection (overlapArea === 0) with siblings and fits inside its pane bounds (right <= paneRect.right + 1);
 *   3. #Ixxxx chat tab text is fully visible and unclipped (never collapsed to "# 3");
 *   4. 0 uncaught pageerror / unexpected console.error events (and 0 RUM window.error events);
 *   5. Simulated network error on HTML artifact fetch renders Chinese error + working「重试」button instead of infinite spinner;
 *   6. Reopened non-terminal (status="doing") issue with meta.result does NOT render stale「结果说明」banner.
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
import { createFixtureServer } from "./fixture-server.mjs";
import { evaluateVisualGeometry } from "./visual-geometry.mjs";

const DESKTOP_VIEWPORTS = [
	{ label: "1200x800", width: 1200, height: 800 },
	{ label: "1280x800", width: 1280, height: 800 },
	{ label: "1440x900", width: 1440, height: 900 },
	{ label: "1920x1080", width: 1920, height: 1080 },
];

async function seedNarrowPaneFixtureIssue(baseUrl) {
	const res = await fetch(`${baseUrl}/api/__test/push-sync`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			op: "upsert",
			entityType: "issue",
			entityId: "I101",
			payload: {
				id: "I101",
				title: "控制台四栏窄分栏布局重叠、右侧标签截断与交付物断网加载回归验收（超长次级标题截断验证）",
				status: "doing",
				state: "open",
				column: "you",
				priority: 0,
				projectId: "proj-console",
				assigneeId: "user",
				parentId: null,
				updatedAt: Date.now(),
				bodyPreview: "验证四栏模式下窄分栏头部不重叠、右侧 #I101 标签不截断、非终态不显示过期结果说明。",
				hasArtifacts: true,
				artifactCount: 3,
				artifactTabs: [
					{
						id: "art-geom-html",
						kind: "html",
						label: "workbench-preview.html",
						url: "/api/frame/I101/workbench-preview.html",
					},
					{
						id: "art-geom-release",
						kind: "html",
						label: "release.html",
						path: "deliver/release.html",
					},
					{
						id: "art-geom-md",
						kind: "md",
						label: "inbox-layout.md",
						path: "inbox-layout.md",
					},
				],
				meta: {
					result: "历史旧结单结果说明：重开进入待验收状态后绝不应展示此绿色横幅",
				},
				latestReceipt: null,
				sources: [],
			},
		}),
	});
	assert.equal(res.status, 200, `Failed to seed narrow-pane fixture issue (HTTP ${res.status})`);
}

export async function runVisualGeometrySuite(browser, baseUrl) {
	const results = [];
	const geometry = {};

	async function step(name, fn) {
		const t0 = Date.now();
		await fn();
		const ms = Date.now() - t0;
		results.push({ name, ms, status: "PASS" });
		console.log(`  ✓ ${name} (${ms}ms)`);
	}

	await seedNarrowPaneFixtureIssue(baseUrl);

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	await context.addInitScript(() => {
		try {
			localStorage.setItem("leaf.onboarding.dismissed", "1");
		} catch {
			/* ignore */
		}
	});
	const page = await context.newPage();
	const consoleErrors = [];
	const pageErrors = [];
	const rumErrorBatches = [];
	let allowIntentionalNetworkAbort = false;

	page.on("console", (msg) => {
		if (msg.type() !== "error") return;
		const text = msg.text();
		if (allowIntentionalNetworkAbort && /ERR_FAILED|Failed to load resource/i.test(text)) {
			return;
		}
		consoleErrors.push(text);
	});
	page.on("pageerror", (err) => pageErrors.push(err.stack || err.message || String(err)));
	page.on("request", (req) => {
		if (req.url().includes("/api/telemetry/client") && req.method() === "POST") {
			try {
				const parsed = JSON.parse(req.postData() ?? "{}");
				if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
					rumErrorBatches.push(...parsed.errors);
				}
			} catch {
				/* ignore */
			}
		}
	});

	try {
		await step("Library preview keeps actions reachable as the catalog grows", async () => {
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.goto(`${baseUrl}/artifacts`);
			const preview = page.locator("[data-artifacts-library-preview]");
			const more = preview.locator("[data-artifact-more]");
			await more.waitFor();
			await page.locator('[data-artifact-library-item][aria-selected="true"]').focus();
			await page.keyboard.press("Tab");
			assert.ok(await more.evaluate(el => el === document.activeElement));
			await page.keyboard.press("Enter");
			assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["刷新预览", "复制内容", "下载文件"]);
			await page.keyboard.press("Escape");
			for (const name of ["ux.html", "inbox-layout.md"]) {
				const title = page.locator(`[data-artifact-library-item$="/${name}"] [data-artifact-card-title]`);
				const layout = await title.evaluate(el => {
					const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
					const range = document.createRange();
					let end = el.getBoundingClientRect().left, gap = 0;
					while (nodes.nextNode()) {
						range.selectNodeContents(nodes.currentNode);
						const rect = range.getBoundingClientRect();
						gap = Math.max(gap, rect.left - end);
						end = rect.right;
					}
					const clipped = [...el.querySelectorAll("span")].some(span => span.scrollWidth > span.clientWidth + 1);
					return { clipped, gap };
				});
				assert.ok(!layout.clipped && layout.gap < 1, `${name}: ${JSON.stringify(layout)}`);
			}
			let previous = 0;
			for (const width of [1280, 1336, 1337, 1360, 1361, 1440]) {
				await page.setViewportSize({ width, height: 800 });
				const box = await preview.boundingBox();
				assert.ok(box.width >= previous, `Preview shrank at ${width}px`);
				previous = box.width;
				assert.equal(await more.isVisible(), box.width <= 480);
				for (const action of ["refresh", "copy", "download"]) {
					assert.equal(await preview.locator(`[data-artifact-${action}]`).isVisible(), box.width > 480);
				}
			}
		});

		for (const vp of DESKTOP_VIEWPORTS) {
			await step(
				`VISUAL-GEOM (${vp.label}): workspace + HTML artifact -> 0 overflow, 0 sibling overlap, unclipped #I101 tab, 0 stale result`,
				async () => {
					await page.setViewportSize({ width: vp.width, height: vp.height });
					await page.goto(`${baseUrl}/issue/I101`, { waitUntil: "load" });
					const issuePane = page.locator('[data-issue-detail-pane="I101"]');
					await page.locator('[data-tab-id="issue"]').click();
					await issuePane.waitFor({ state: "visible" });
					assert.ok(await page.locator("[data-workspace-header] [data-issue-header-id]").isVisible());
					await page.locator("[data-workspace-header] [data-issue-more-trigger]").waitFor();
					await page.locator('[data-tab-id="art-geom-html"]').click();
					await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });
					await page.locator("[data-artifact-html]:visible iframe").waitFor({ state: "visible" });
					const issueChatTab = page.locator('[data-pane="chat"] [data-chat-tab="issue"]');
					await issueChatTab.waitFor({ state: "visible" });
					assert.equal(await issueChatTab.getAttribute("aria-selected"), "true");
					await page.waitForTimeout(80);

					const check = await evaluateVisualGeometry(page, "I101");
					geometry[vp.label] = check;

					assert.equal(check.layout, "workspace", `${vp.label}: expected workspace layout, got ${check.layout}`);
					assert.ok(
						check.scrollWidth <= check.clientWidth,
						`${vp.label}: horizontal overflow ${check.scrollWidth} > ${check.clientWidth}`,
					);
					assert.equal(
						check.paneBoundsViolations.length,
						0,
						`${vp.label}: pane exceeded viewport bounds: ${JSON.stringify(check.paneBoundsViolations)}`,
					);
					assert.equal(
						check.topbarCheck.overlaps.length,
						0,
						`${vp.label}: TopBar control overlap: ${JSON.stringify(check.topbarCheck.overlaps)}`,
					);
					assert.equal(
						check.topbarCheck.outOfBounds.length,
						0,
						`${vp.label}: TopBar control out of bounds: ${JSON.stringify(check.topbarCheck.outOfBounds)}`,
					);
					assert.ok(check.topbarCheck.count > 0, `${vp.label}: missing rail navigation`);
					assert.ok(check.chatCheck.count >= 2, `${vp.label}: missing dock tabs`);
					assert.ok(await page.locator("[data-workspace-header] [data-artifact-more]").isVisible());
					assert.equal(await issuePane.isVisible(), false);
					assert.equal(await page.locator("[data-artifacts-pane] > header").count(), 0);
					assert.equal(
						check.issueHeaderInMain.overlaps.length,
						0,
						`${vp.label}: IssueHeaderBar sibling overlap: ${JSON.stringify(check.issueHeaderInMain.overlaps)}`,
					);
					assert.equal(
						check.issueHeaderInMain.outOfBounds.length,
						0,
						`${vp.label}: IssueHeaderBar clipped outside main pane: ${JSON.stringify(check.issueHeaderInMain.outOfBounds)}`,
					);
					assert.equal(
						check.issueHeaderInSelf.outOfBounds.length,
						0,
						`${vp.label}: IssueHeaderBar clipped outside header box: ${JSON.stringify(check.issueHeaderInSelf.outOfBounds)}`,
					);
					assert.equal(
						check.chatCheck.overlaps.length,
						0,
						`${vp.label}: ChatHeaderBar sibling overlap: ${JSON.stringify(check.chatCheck.overlaps)}`,
					);
					assert.equal(
						check.chatCheck.outOfBounds.length,
						0,
						`${vp.label}: ChatHeaderBar clipped outside chat pane: ${JSON.stringify(check.chatCheck.outOfBounds)}`,
					);
					const currentChatTabInfo = check.chatTabInfo;
					assert.equal(currentChatTabInfo.present, true, `${vp.label}: missing issue chat tab`);
					assert.equal(currentChatTabInfo.text, currentChatTabInfo.expectedTag, `${vp.label}: unexpected chat tab text "${currentChatTabInfo.text}"`);
					assert.ok(
						currentChatTabInfo.btnScrollDelta <= 1 && currentChatTabInfo.labelScrollDelta <= 1,
						`${vp.label}: issue chat tab text clipped (${JSON.stringify(currentChatTabInfo)})`,
					);
					assert.ok(currentChatTabInfo.btnWidth > 0, `${vp.label}: issue chat tab is not visible`);
					assert.equal(check.hasStaleResultBanner, false, `${vp.label}: reopened review issue must not render stale 结果说明 banner`);
				},
			);
		}

		await step(
			"VISUAL-FULLSCREEN-ZOOM-280PX: workspace fullscreen, CSS zoom 1.2x, and narrow 280px issue column keep 0 overflow & 0 overlap",
			async () => {
				await page.setViewportSize({ width: 1280, height: 800 });
				await page.goto(`${baseUrl}/issue/I101`, { waitUntil: "load" });

				await page.locator('[data-tab-id="art-geom-html"]').click();
				await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });

				// Toggle workspace fullscreen at 1280x800
				await page.locator("[data-stage-fullscreen-toggle]").first().click();
				await page.waitForTimeout(80);
				const domCheck = await evaluateVisualGeometry(page, "I101");
				assert.equal(domCheck.layout, "workspace");
				assert.ok(domCheck.scrollWidth <= domCheck.clientWidth, `Fullscreen overflow: ${domCheck.scrollWidth} > ${domCheck.clientWidth}`);
				assert.equal(domCheck.paneBoundsViolations.length, 0);
				assert.equal(domCheck.chatCheck.overlaps.length, 0);
				assert.equal(await page.locator('[data-pane="chat"]').count(), 0);
				assert.equal(await page.locator("[data-stage-controls] [data-chat-reopen]").count(), 1);

				await page.keyboard.press("Escape");
				await page.waitForTimeout(80);

				// Verify CSS zoom (1.2x on 1440x900) produces 0 horizontal overflow and 0 sibling overlap
				await page.setViewportSize({ width: 1440, height: 900 });
				await page.evaluate(() => {
					document.documentElement.style.zoom = "1.2";
					window.dispatchEvent(new Event("resize"));
				});
				await page.waitForTimeout(100);
				const zoomCheck = await evaluateVisualGeometry(page, "I101");
				assert.ok(
					zoomCheck.scrollWidth <= zoomCheck.clientWidth,
					`Zoomed 1.2x overflow: ${zoomCheck.scrollWidth} > ${zoomCheck.clientWidth}`,
				);
				assert.equal(zoomCheck.issueHeaderInMain.overlaps.length, 0, `Zoomed overlap: ${JSON.stringify(zoomCheck.issueHeaderInMain.overlaps)}`);
				assert.equal(zoomCheck.issueHeaderInMain.outOfBounds.length, 0);
				await page.evaluate(() => {
					document.documentElement.style.zoom = "";
					window.dispatchEvent(new Event("resize"));
				});
				await page.waitForTimeout(80);

				// Verify 280px narrow split-pane column directly (Bug 1 floor: down to 280px)
				await page.evaluate(() => {
					const stage = document.querySelector("[data-workspace-stage]");
					stage.style.width = "280px";
				});
				await page.waitForTimeout(80);
				const narrow280 = await evaluateVisualGeometry(page, "I101");
				geometry.narrow280 = narrow280;
				assert.equal(
					narrow280.issueHeaderInMain.overlaps.length,
					0,
					`280px column overlap: ${JSON.stringify(narrow280.issueHeaderInMain.overlaps)}`,
				);
				assert.equal(
					narrow280.issueHeaderInMain.outOfBounds.length,
					0,
					`280px column clip: ${JSON.stringify(narrow280.issueHeaderInMain.outOfBounds)}`,
				);
			},
		);

		await step(
			"VISUAL-NET-ERROR: simulated network failure on HTML artifact fetch shows Chinese error + working「重试」button",
			async () => {
				const errCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
				await errCtx.addInitScript(() => {
					try {
						localStorage.setItem("leaf.onboarding.dismissed", "1");
					} catch {
						/* ignore */
					}
				});
				const errPage = await errCtx.newPage();
				errPage.on("pageerror", (err) => pageErrors.push(`[net-test] ${err.message}`));
				errPage.on("console", (msg) => {
					if (msg.type() !== "error") return;
					const text = msg.text();
					if (allowIntentionalNetworkAbort && /ERR_FAILED|Failed to load resource/i.test(text)) return;
					consoleErrors.push(`[net-test] ${text}`);
				});

				try {
					allowIntentionalNetworkAbort = true;
					await errPage.route("**/api/frame/I101/workbench-preview.html*", (route) => route.abort("failed"));
					await errPage.route("**/api/deliverables/deliver%2Frelease.html/1/page*", (route) => route.abort("failed"));
					await errPage.goto(`${baseUrl}/issue/I101`, { waitUntil: "domcontentloaded" });
					const issuePane = errPage.locator('[data-issue-detail-pane="I101"]');
					await issuePane.waitFor({ state: "visible", timeout: 6_000 });

					await errPage.locator('[data-tab-id="art-geom-html"]').click();
					const errAlert = errPage.locator("[data-artifact-error]:visible");
					await errAlert.waitFor({ state: "visible", timeout: 6_000 });

					assert.equal(await errPage.locator("[data-artifact-loading]:visible").count(), 0, "Spinner must not hang infinitely on network error");
					assert.equal(await errPage.locator("[data-artifact-html]:visible iframe").count(), 0, "Must not fall through to broken raw iframe on network error");

					const alertText = await errAlert.innerText();
					assert.match(alertText, /网络|加载交付物失败/, `Expected Chinese error copy, got "${alertText}"`);
					const retryBtn = errAlert.locator("button", { hasText: "重试" });
					assert.equal(await retryBtn.isVisible(), true, "Expected visible 重试 button");

					await errPage.unroute("**/api/frame/I101/workbench-preview.html*");
					await errPage.unroute("**/api/deliverables/deliver%2Frelease.html/1/page*");
					allowIntentionalNetworkAbort = false;
					await retryBtn.click();

					const iframe = errPage.locator("[data-artifact-html]:visible iframe");
					await iframe.waitFor({ state: "visible", timeout: 6_000 });
					await errPage.frameLocator("[data-artifact-html]:visible iframe").locator("#artifact-heading").waitFor({
						state: "visible",
						timeout: 6_000,
					});
					assert.equal(await errAlert.count(), 0, "Error banner must clear after successful retry");
				} finally {
					allowIntentionalNetworkAbort = false;
					await errCtx.close();
				}
			},
		);

		await step(
			"VISUAL-DELIVERABLE-DOWNLOAD: relative <a download> in embedded deliverable preserves /page/<cap>/ base & carries SameSite=Lax cookie",
			async () => {
				await page.setViewportSize({ width: 1440, height: 900 });
				await page.goto(`${baseUrl}/issue/I101`, { waitUntil: "load" });
				await page.evaluate(async () => {
					await fetch("/api/__test/set-lax-cookie", { method: "POST", credentials: "same-origin" });
				});

				await page.locator('[data-tab-id="art-geom-release"]').click();
				const iframeLoc = page.locator("[data-artifact-html]:visible iframe");
				await iframeLoc.waitFor({ state: "visible", timeout: 6_000 });

				const sandboxAndBase = await page.evaluate(() => {
					const iframe = Array.from(document.querySelectorAll("[data-artifact-html] iframe")).find(el => el.getClientRects().length);
					const srcdoc = iframe?.getAttribute("srcdoc") ?? "";
					const doc = new DOMParser().parseFromString(srcdoc, "text/html");
					const bases = [...doc.querySelectorAll("base")].map((b) => b.getAttribute("href"));
					return {
						sandbox: iframe?.getAttribute("sandbox") ?? "",
						bases,
					};
				});
				assert.equal(sandboxAndBase.sandbox, "allow-scripts allow-downloads");
				assert.equal(sandboxAndBase.bases.length, 1, `Expected single deduplicated <base>, got ${JSON.stringify(sandboxAndBase.bases)}`);
				assert.match(
					sandboxAndBase.bases[0] ?? "",
					/\/api\/deliverables\/deliver%2Frelease\.html\/1\/page\/cap_release_e2e\/$/,
					`Expected preserved capability <base href>, got "${sandboxAndBase.bases[0]}"`,
				);

				const frame = page.frameLocator("[data-artifact-html]:visible iframe");
				await frame.locator("#dl-dmg").waitFor({ state: "visible", timeout: 6_000 });
				await frame.locator("#dl-dmg").click();

				const deadline = Date.now() + 6_000;
				let downloads = [];
				while (Date.now() < deadline) {
					const res = await fetch(`${baseUrl}/api/__test/deliverable-downloads`);
					const data = await res.json();
					downloads = data.downloads ?? [];
					if (downloads.length > 0) break;
					await page.waitForTimeout(80);
				}

				assert.equal(downloads.length, 1, `Expected 1 parent-initiated deliverable download request, got ${JSON.stringify(downloads)}`);
				assert.equal(
					downloads[0].pathname,
					"/api/deliverables/deliver%2Frelease.html/1/page/cap_release_e2e/desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg",
				);
				assert.equal(downloads[0].hasLaxCookie, true, `Expected SameSite=Lax cookie attached, got ${JSON.stringify(downloads[0])}`);
			},
		);

		await step("VISUAL-RUM-ZERO-ERRORS: 0 pageerror, 0 console.error, and 0 RUM window.error events", async () => {
			await page.evaluate(async () => {
				await window.__LEAF_RUM__?.flush?.();
			});
			await page.waitForTimeout(60);
			assert.equal(rumErrorBatches.length, 0, `Unexpected RUM error events: ${JSON.stringify(rumErrorBatches)}`);
			assert.equal(consoleErrors.length, 0, `Unexpected console.error: ${consoleErrors.join("; ")}`);
			assert.equal(pageErrors.length, 0, `Unexpected pageerror: ${pageErrors.join("; ")}`);
		});
	} finally {
		await context.close();
		await fetch(`${baseUrl}/api/__test/reset-state`, { method: "POST" }).catch(() => {});
	}

	return { results, geometry, consoleErrors, pageErrors };
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	const CONSOLE_ROOT = path.resolve(import.meta.dirname, "..");
	const WORKSPACE_ROOT = path.resolve(CONSOLE_ROOT, "..", "..");
	const distDir = resolveConsoleDistDir(WORKSPACE_ROOT) ?? path.join(CONSOLE_ROOT, "dist");
	if (!fs.existsSync(path.join(distDir, "index.html"))) {
		throw new Error(`Missing built Console dist at ${distDir}; run 'npm --prefix apps/console run build' first.`);
	}
	const fixture = createFixtureServer({ distDir });
	const baseUrl = await fixture.start();
	let browser = null;
	try {
		const launched = await launchLocalChromium({ headless: true, repoRoot: WORKSPACE_ROOT });
		browser = launched.browser;
		console.log(`[visual-geometry-e2e] Chromium ${browser.version()} against ${baseUrl}`);
		const out = await runVisualGeometrySuite(browser, baseUrl);
		console.log(`\n[visual-geometry-e2e] PASS — ${out.results.length}/${out.results.length} checks passed (0 console/page errors)`);
	} finally {
		if (browser) await closeBrowserWithTimeout(browser, 4_000);
		await fixture.stop();
	}
}
