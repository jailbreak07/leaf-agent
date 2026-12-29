import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const GOLDEN_DIR = path.join(REPO_ROOT, "e2e", "golden");
const MAX_DIFF_RATIO = 0.002; // 0.2% pixel diff threshold
const PIXELMATCH_THRESHOLD = 0.1;

/**
 * Dual-mode L4 visual regression suite:
 *   - updateGolden: true  -> captures and writes 8 golden PNG baselines under e2e/golden/
 *   - updateGolden: false -> captures 8 PNGs and runs real pixel-by-pixel diff via pixelmatch
 *     against e2e/golden/*.png (asserting identical dimensions and diffRatio < 0.002).
 */
export async function runL4GoldenSuite(browser, baseUrl, options = {}) {
	const updateGolden = Boolean(options.updateGolden);
	fs.mkdirSync(GOLDEN_DIR, { recursive: true });
	const results = [];
	const screenshots = [];

	async function captureAndCheck(page, id, filename, label, viewport, setupFn) {
		const t0 = Date.now();
		if (setupFn) await setupFn(page);
		await page.mouse.move(0, 0);
		await page.evaluate(() => document.fonts?.ready);
		await page.waitForTimeout(150);

		const actualBuf = await page.screenshot({ animations: "disabled" });
		assert.ok(actualBuf.length > 1000, `Expected non-empty screenshot for ${filename}, got ${actualBuf.length} bytes`);

		const fullPath = path.join(GOLDEN_DIR, filename);
		const relPath = path.relative(REPO_ROOT, fullPath).split(path.sep).join("/");

		if (updateGolden) {
			fs.writeFileSync(fullPath, actualBuf);
			const parsed = PNG.sync.read(actualBuf);
			const ms = Date.now() - t0;
			screenshots.push({
				id,
				filename,
				relPath,
				label,
				viewport,
				bytes: actualBuf.length,
				width: parsed.width,
				height: parsed.height,
				mode: "update",
			});
			results.push({
				name: `L4-${id}: ${label} (${filename})`,
				ms,
				status: "PASS",
				mode: "update",
				bytes: actualBuf.length,
			});
			console.log(
				`  ✓ L4-${id} [UPDATE]: ${filename} (${parsed.width}x${parsed.height}, ${(actualBuf.length / 1024).toFixed(1)} KB, ${ms}ms)`,
			);
			return;
		}

		assert.ok(
			fs.existsSync(fullPath),
			`Missing golden baseline ${relPath}. Run 'node e2e/run-e2e.mjs --update-golden' first.`,
		);

		const expectedPng = PNG.sync.read(fs.readFileSync(fullPath));
		const actualPng = PNG.sync.read(actualBuf);

		assert.equal(
			actualPng.width,
			expectedPng.width,
			`Dimension width mismatch for ${filename}: expected ${expectedPng.width}, got ${actualPng.width}`,
		);
		assert.equal(
			actualPng.height,
			expectedPng.height,
			`Dimension height mismatch for ${filename}: expected ${expectedPng.height}, got ${actualPng.height}`,
		);

		const totalPixels = expectedPng.width * expectedPng.height;
		const diffPixels = pixelmatch(
			expectedPng.data,
			actualPng.data,
			null,
			expectedPng.width,
			expectedPng.height,
			{ threshold: PIXELMATCH_THRESHOLD },
		);
		const diffRatio = totalPixels > 0 ? diffPixels / totalPixels : 0;
		const ms = Date.now() - t0;

		const passed = diffRatio < MAX_DIFF_RATIO;
		screenshots.push({
			id,
			filename,
			relPath,
			label,
			viewport,
			bytes: actualBuf.length,
			width: actualPng.width,
			height: actualPng.height,
			diffPixels,
			totalPixels,
			diffRatio: Number(diffRatio.toFixed(6)),
			mode: "verify",
		});

		if (!passed) {
			results.push({
				name: `L4-${id}: ${label} (${filename})`,
				ms,
				status: "FAIL",
				mode: "verify",
				diffPixels,
				totalPixels,
				diffRatio: Number(diffRatio.toFixed(6)),
			});
			console.error(
				`  ✗ L4-${id} [PIXELMATCH FAIL]: ${filename} diff=${diffPixels}/${totalPixels} (${(diffRatio * 100).toFixed(4)}% >= ${(MAX_DIFF_RATIO * 100).toFixed(2)}%)`,
			);
			return;
		}

		results.push({
			name: `L4-${id}: ${label} (${filename})`,
			ms,
			status: "PASS",
			mode: "verify",
			bytes: actualBuf.length,
			diffPixels,
			totalPixels,
			diffRatio: Number(diffRatio.toFixed(6)),
		});
		console.log(
			`  ✓ L4-${id} [PIXELMATCH]: ${filename} diff=${diffPixels}/${totalPixels} (${(diffRatio * 100).toFixed(4)}%, ${ms}ms)`,
		);
	}

	const consoleErrors = [];
	const pageErrors = [];

	async function openHome(viewport, mobile = false) {
		const page = await browser.newPage({
			viewport, isMobile: mobile, hasTouch: mobile, locale: "zh-CN", timezoneId: "Asia/Shanghai",
		});
		// Keep timestamps relative to bootstrap.sample.json without freezing layout timers.
		await page.clock.setFixedTime(new Date("2026-12-06T07:20:00+08:00"));
		await page.addInitScript(() => {
			localStorage.setItem("leaf.onboarding.dismissed", "1");
			localStorage.setItem("leaf.hint.disabled.v1", "1");
			localStorage.setItem("leaf.theme", "light");
		});
		page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
		page.on("pageerror", err => pageErrors.push(err.message));
		await page.goto(baseUrl, { waitUntil: "load" });
		await page.locator('[data-inbox-item="I101"]').waitFor();
		return page;
	}

	// v4 renders the receipt on messages, not on the issue summary.
	const issue = await (await fetch(`${baseUrl}/api/issues/I100`)).json();
	const receipt = issue.latestReceipt;
	const reply = issue.replies.find(m => m.id === "inbox:1013");
	assert.ok(reply && receipt?.readAt, "I100 needs a reply and a read receipt");
	for (const payload of [
		{ ...reply, receipt },
		{ id: "l4-reply", threadId: "main", issueId: "I100", role: "user", senderId: "user", senderName: "Owner",
			text: "按推荐办", createdAt: receipt.deliveredAt, receipt },
	]) {
		const res = await fetch(`${baseUrl}/api/__test/push-sync`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ entityType: "message", op: "upsert", entityId: payload.id, payload }),
		});
		assert.equal(res.status, 200);
	}

	const page = await openHome({ width: 1440, height: 900 });
	const mainChat = page.locator('[data-chat-context="main"] [data-message-id="inbox:1018"]');
	await mainChat.waitFor();
	assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
	// The original filename is also used by image handling tests across packages.
	await captureAndCheck(page, "01", "01-overview-3pane.png", "桌面主对话", "1440x900");

	await captureAndCheck(page, "02", "02-artifacts-4pane.png", "交付物预览", "1440x900", async (p) => {
		await p.locator('[data-inbox-item="I101"]').click();
		await p.locator('[data-issue-detail-pane="I101"] [data-ref-action="open-pane"]').click();
		await p.locator('[data-workbench-shell][data-layout="workspace"][data-rail-folded="false"] [data-artifact-markdown]').waitFor();
	});

	await captureAndCheck(page, "03", "03-no-artifacts-3pane.png", "无交付物工单三栏布局", "1440x900", async (p) => {
		await p.locator('[data-inbox-item="I102"], [data-inbox-strip-item="I102"]').first().click();
		await p.locator('[data-layout="workspace"] [data-issue-detail-pane="I102"][data-detail-loaded="true"]').waitFor();
		await p.locator('[data-chat-context="issue:I102"]').waitFor();
	});

	await captureAndCheck(page, "04", "04-receipt-card.png", "回复与已读回执", "1440x900", async (p) => {
		await p.locator('[data-inbox-item="I100"]').click();
		await p.locator('[data-issue-detail-pane="I100"][data-detail-loaded="true"]').waitFor();
		const chat = p.locator('[data-chat-context="issue:I100"]');
		await chat.locator('[data-message-id="inbox:1013"] [data-receipt-pill]').waitFor();
		await chat.locator('[data-message-id="l4-reply"] [data-receipt-stage="read"]').waitFor();
	});

	await captureAndCheck(page, "05", "05-monitor-spend.png", "设置与花费明细", "1440x900", async (p) => {
		await p.locator("[data-rail-settings]").click();
		await p.locator("[data-settings-page] [data-spend-grid] [data-spend-breakdown-row]").first().waitFor();
		await p.locator("[data-spend-grid]").scrollIntoViewIfNeeded();
	});

	await captureAndCheck(page, "06", "06-monitor-kanban.png", "看板视图", "1440x900", async (p) => {
		await p.locator("[data-rail-kanban]").click();
		await p.locator("[data-kanban-board] [data-kanban-card]").first().waitFor();
	});

	await captureAndCheck(page, "08", "08-dark-overview.png", "暗色主对话", "1440x900", async (p) => {
		await p.locator("[data-rail-settings]").click();
		await p.locator('[data-theme-option="dark"]').click();
		await p.locator("[data-inbox-main-chat]").click();
		await mainChat.waitFor();
		assert.equal(await p.locator("html").getAttribute("data-theme"), "dark");
	});
	await page.close();

	const mPage = await openHome({ width: 390, height: 844 }, true);
	await mPage.locator("[data-mobile-nav]").waitFor();
	await captureAndCheck(mPage, "07", "07-mobile-390.png", "手机收件箱", "390x844");
	await mPage.close();

	// Sort screenshots & results by id so 01..08 are in canonical order
	screenshots.sort((a, b) => a.id.localeCompare(b.id));
	results.sort((a, b) => a.name.localeCompare(b.name));

	assert.equal(consoleErrors.length, 0, `L4 console.error: ${consoleErrors.join("; ")}`);
	assert.equal(pageErrors.length, 0, `L4 pageerror: ${pageErrors.join("; ")}`);

	return { results, screenshots, consoleErrors, pageErrors };
}
