import assert from "node:assert/strict";
import { runVisualGeometrySuite } from "./visual-geometry-suite.mjs";

export async function runL3UxGeometrySuite(browser, baseUrl) {
	const results = [];
	const geometry = {};
	async function step(name, fn) {
		const t0 = Date.now();
		await fn();
		results.push({ name, ms: Date.now() - t0, status: "PASS" });
		console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
	}

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	await context.addInitScript(() => {
		try { localStorage.setItem("leaf.onboarding.dismissed", "1"); localStorage.setItem("leaf.hint.disabled.v1", "1"); } catch { /* ignore */ }
	});
	const page = await context.newPage();
	page.setDefaultTimeout(6_000);
	const consoleErrors = [];
	const pageErrors = [];
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(`${msg.location().url} ${msg.text()}`);
	});
	page.on("pageerror", (err) => pageErrors.push(err.message));

	await page.goto(baseUrl, { waitUntil: "load" });
	const bootstrap = await page.evaluate(async () => (await fetch("/api/bootstrap")).json());
	const seedIssueId = bootstrap.openIssues?.find((issue) => issue.artifactTabs?.some((tab) => tab.id === "art-prototype-html"))?.id;
	assert.ok(seedIssueId, "Expected a seeded HTML issue in the owner rail");

	await step("UX-01: Desktop rail navigation and standalone main chat", async () => {
		await page.locator('[data-chat-context="main"] [data-message-id]').first().waitFor();
		for (const selector of ["[data-inbox-main-chat]", "[data-rail-search]", "[data-rail-kanban]", "[data-rail-settings]", "[data-rail-artifacts]"]) {
			assert.ok(await page.locator(selector).isVisible(), selector);
		}
		assert.equal(await page.locator("[data-topbar]").count(), 0);
		assert.doesNotMatch(await page.locator("body").innerText(), /\bMaster\b/);
		assert.doesNotMatch(await page.locator("[data-chat-pane] textarea").getAttribute("placeholder") ?? "", /\bMaster\b/);
	});

	await step("UX-02: Selecting an issue shows rail, detail and docked chat without overflow", async () => {
		await page.locator(`[data-inbox-item="${seedIssueId}"]`).click();
		await page.locator(`[data-issue-detail-pane="${seedIssueId}"]`).waitFor({ state: "visible" });
		await page.locator('[data-pane="chat"] textarea').waitFor();
		assert.equal(await page.locator('[data-issue-detail-pane] textarea').count(), 0);
		const shell = page.locator("[data-workbench-shell]");
		assert.equal(await shell.getAttribute("data-layout"), "workspace");
		assert.equal(await shell.getAttribute("data-rail-folded"), "false");

		const geom = await page.evaluate(() => {
			const inbox = document.querySelector('[data-pane="inbox"]')?.getBoundingClientRect();
			const main = document.querySelector('[data-pane="main"]')?.getBoundingClientRect();
			const chat = document.querySelector('[data-pane="chat"]')?.getBoundingClientRect();
			return {
				inboxW: inbox?.width ?? 0,
				mainW: main?.width ?? 0,
				chatW: chat?.width ?? 0,
				overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			};
		});
		assert.ok(geom.inboxW >= 260 && geom.inboxW <= 315, `Expected inbox ~272px, got ${geom.inboxW}`);
		assert.ok(geom.mainW >= 480, `Expected main >= 480px, got ${geom.mainW}`);
		assert.ok(geom.chatW === 360, `Expected chat 360px, got ${geom.chatW}`);
		assert.equal(geom.overflowX, 0, `Expected 0 horizontal overflow, got ${geom.overflowX}`);
		geometry.desktop1440_3pane = geom;
		assert.equal(await page.locator("[data-artifacts-pane]").count(), 0);
	});

	await step("Docked chat keeps long attachment names, actions, quotes and code within the bubble", async () => {
		const names = ["research_notes (1).md", "a_b".repeat(50) + " [v2].md", "_".repeat(150) + ".md", "a.md", "b.md"];
		await page.route("**/api/files", route => {
			const name = decodeURIComponent(route.request().headers()["x-file-name"]);
			return route.fulfill({ json: { id: "file-" + names.indexOf(name), name, mime: "text/markdown" } });
		}, { times: names.length });
		const line = "long".repeat(50);
		await page.locator("[data-chat-pane] textarea").fill([
			`> [${line}](#message-inbox:13)\n> ${line}`, `https://example.org/${line}`, "```" + line + "\n" + line + "\n```",
		].join("\n\n"));
		await page.locator("[data-chat-file-input]").setInputFiles(names.map(name => ({ name, mimeType: "text/markdown", buffer: Buffer.from("# File") })));
		await page.waitForFunction(n => document.querySelectorAll("[data-composer-attachment]").length === n && !document.querySelector("[data-composer-attachment] .animate-spin"), names.length);
		await page.locator("[data-chat-send]").click();
		const row = page.locator('[data-user-bubble][data-message-id^="msg-"]').filter({ has: page.locator('[data-upload-href="/api/files/file-0"]') });
		await row.waitFor();
		const { downloads, overflow, scrollable } = await row.evaluate(article => {
			const bubble = article.firstElementChild, pre = bubble.querySelector("pre");
			const pills = [...bubble.querySelectorAll("[data-upload-attachment]")];
			const overflow = [article, bubble, article.querySelector("footer"), ...pills].flatMap(parent => {
				const { left, right } = parent.getBoundingClientRect();
				return [...parent.querySelectorAll("*")].flatMap(child => {
					const r = child.getBoundingClientRect();
					return r.width && (r.left < left || r.right > right) ? [child.outerHTML.slice(0, 120)] : [];
				});
			});
			return { downloads: pills.map(p => p.querySelector("[data-upload-download]")?.download), overflow, scrollable: pre.scrollWidth > pre.clientWidth };
		});
		assert.deepEqual(downloads, names);
		assert.deepEqual(overflow, []);
		assert.ok(scrollable, "Wide code must still scroll inside its own block");
	});

	await step("UX-03: Open preview, toggle workspace fullscreen, then return to a plain issue", async () => {
		await page.locator('[data-issue-detail-pane] [data-ref-action="open-pane"]').first().click();
		await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });

		const previewGeom = await page.evaluate(() => {
			const shell = document.querySelector("[data-workbench-shell]");
			const inbox = document.querySelector('[data-pane="inbox"]')?.getBoundingClientRect();
			const main = document.querySelector('[data-pane="main"]')?.getBoundingClientRect();
			const artifacts = document.querySelector('[data-pane="artifacts"]')?.getBoundingClientRect();
			const chat = document.querySelector('[data-pane="chat"]')?.getBoundingClientRect();
			return {
				layout: shell?.getAttribute("data-layout"),
				railFolded: shell?.getAttribute("data-rail-folded"),
				inboxW: inbox?.width ?? 0,
				mainW: main?.width ?? 0,
				artifactsW: artifacts?.width ?? 0,
				chatW: chat?.width ?? 0,
				overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				headers: ["[data-inbox-header]", "[data-workspace-header]", "[data-chat-context-bar]"].map(selector => {
					const rect = document.querySelector(selector).getBoundingClientRect();
					return [rect.height, rect.bottom];
				}),
				artifactHeaderCount: document.querySelectorAll('[data-workspace-header] [role="tablist"]').length,
			};
		});
		for (const [height, bottom] of previewGeom.headers) {
			assert.equal(height, 56);
			assert.equal(bottom, previewGeom.headers[0][1]);
		}
		assert.equal(previewGeom.railFolded, "false");
		assert.ok(previewGeom.inboxW >= 270 && previewGeom.inboxW <= 305, `Expected stable ~272px rail at >=1440px, got ${previewGeom.inboxW}`);
		assert.ok(previewGeom.artifactsW >= 240, `Expected artifacts pane visible, got ${previewGeom.artifactsW}`);
		assert.equal(previewGeom.overflowX, 0, `Expected 0 workspace overflow, got ${previewGeom.overflowX}`);
		assert.equal(previewGeom.artifactHeaderCount, 1, `Expected single artifact tablist header, got ${previewGeom.artifactHeaderCount}`);
		geometry.desktop1440_workspace = {
			inboxW: previewGeom.inboxW,
			mainW: previewGeom.mainW,
			artifactsW: previewGeom.artifactsW,
			chatW: previewGeom.chatW,
			overflowX: previewGeom.overflowX,
		};

		assert.equal(previewGeom.mainW, previewGeom.artifactsW);
		const fullscreen = page.locator("[data-stage-fullscreen-toggle]");
		await fullscreen.click();
		assert.equal(await fullscreen.getAttribute("aria-label"), "退出全屏");
		assert.equal(await page.locator('[data-pane="chat"]').count(), 0);
		assert.equal((await page.locator('[data-pane="inbox"]').boundingBox()).width, previewGeom.inboxW);
		await page.keyboard.press("Escape");
		await page.locator('[data-pane="chat"]').waitFor();
		assert.equal(await fullscreen.getAttribute("aria-label"), "全屏");
		await page.locator('[data-tab-id="issue"]').click();

		await page.locator("[data-inbox-collapse-toggle]").click();
		assert.equal(await page.locator("[data-workbench-shell]").getAttribute("data-rail-folded"), "true");
		await page.locator("[data-inbox-expand]").click();
		await page.locator('[data-inbox-item]').last().click();
		await page.locator('[data-issue-detail-pane="I102"]').waitFor({ state: "visible" });
		const restoredW = await page.evaluate(
			() => document.querySelector('[data-pane="inbox"]')?.getBoundingClientRect().width ?? 0,
		);
		assert.ok(restoredW >= 270 && restoredW <= 305, `Expected restored ~272px rail, got ${restoredW}`);
		geometry.restoredInboxW = restoredW;
	});

	// UX-04: Persistent right chat pane + issue context binding + draft survives pane switch & hard reload
	await step("UX-04: ChatPane context binding & localStorage draft survives tab switches and reload", async () => {
		await page.locator(`[data-inbox-item="${seedIssueId}"]`).click();
		await page.locator(`[data-issue-detail-pane="${seedIssueId}"]`).waitFor({ state: "visible" });
		assert.equal(await page.locator('[data-chat-tab="issue"]').getAttribute("aria-selected"), "true");

		const chatTextarea = page.locator("[data-chat-pane] textarea");
		const draftText = "Draft persistence check — 0 loss";
		await chatTextarea.fill(draftText);

		await page.locator('[data-chat-tab="main"]').click();
		await page.locator('[data-chat-context="main"]').waitFor();
		assert.equal(await chatTextarea.inputValue(), "");
		await page.locator('[data-chat-tab="issue"]').click();
		assert.equal(await chatTextarea.inputValue(), draftText);

		// Hard reload on the selected issue restores its route and draft.
		await page.reload({ waitUntil: "load" });
		await page.locator(`[data-issue-detail-pane="${seedIssueId}"]`).waitFor({ state: "visible" });
		assert.equal(await page.locator("[data-chat-pane] textarea").inputValue(), draftText);
	});

	// UX-06: Artifacts multi-tab (MD, HTML FrameHost, IMG raw URL, CSV)
	await step("UX-06: ArtifactsPane renders MD, sandboxed HTML FrameHost, raw IMG (not /page), and CSV", async () => {
		await page.locator('[data-issue-detail-pane] [data-ref-action="open-pane"]').first().click();
		await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });
		assert.equal(await page.locator("[data-artifacts-pane] textarea").count(), 0);
		await page.locator("[data-artifact-markdown]").waitFor({ state: "visible" });

		// HTML tab -> FrameHost sandbox="allow-scripts"
		await page.locator('[data-tab-id="art-prototype-html"]').click();
		await page.locator("[data-artifact-html] iframe").waitFor({ state: "visible" });

		// Exercise both OS/Console mismatches on the same retained srcdoc.
		const frame = await (await page.locator("[data-artifact-html] iframe").elementHandle()).contentFrame();
		await frame.locator("#artifact-heading").waitFor();
		assert.equal(frame.url(), "about:srcdoc");
		const savedTheme = await page.evaluate(() => localStorage.getItem("leaf.theme"));
		const selectTheme = theme => page.evaluate(mode => {
			if (mode) localStorage.setItem("leaf.theme", mode);
			else localStorage.removeItem("leaf.theme");
			window.dispatchEvent(new StorageEvent("storage", { key: "leaf.theme", newValue: mode }));
		}, theme);
		for (const [system, theme, background] of [
			["light", "dark", "rgb(23, 23, 23)"],
			["dark", "light", "rgb(252, 252, 252)"],
		]) {
			await page.emulateMedia({ colorScheme: system });
			await selectTheme(theme);
			await page.waitForFunction(mode => document.documentElement.dataset.theme === mode &&
				document.querySelector("[data-artifact-html] iframe")?.style.colorScheme === mode, theme);
			await frame.waitForFunction(([mode, bg]) => document.documentElement.dataset.theme === mode &&
				getComputedStyle(document.documentElement).colorScheme === mode &&
				getComputedStyle(document.body).backgroundColor === bg, [theme, background]);
			if (theme === "light") assert.equal(await frame.evaluate(() => getComputedStyle(document.body).color), "rgb(17, 17, 17)");
		}
		await page.emulateMedia({ colorScheme: null });
		await selectTheme(savedTheme);

		// IMG tab -> raw <img> with naturalWidth > 0 and src not ending with /page
		await page.locator('[data-tab-id="art-baseline-img"]').click();
		const imgInfo = await page.evaluate(async () => {
			const img = document.querySelector("[data-artifact-image] img");
			if (!img) return null;
			if (!img.complete) {
				await new Promise((r) => {
					img.addEventListener("load", r, { once: true });
					img.addEventListener("error", r, { once: true });
				});
			}
			return { src: img.getAttribute("src") ?? "", naturalWidth: img.naturalWidth };
		});
		assert.ok(imgInfo, "Expected <img> element in artifact image renderer");
		assert.doesNotMatch(imgInfo.src, /\/page(\?|$)/);
		assert.ok(imgInfo.naturalWidth > 0, `Expected naturalWidth > 0, got ${imgInfo.naturalWidth}`);

		// CSV tab
		await page.locator('[data-tab-id="art-bench-csv"]').click();
		await page.locator("[data-artifact-csv] table").waitFor({ state: "visible" });
		assert.match(await page.locator("[data-artifact-csv]").innerText(), /bootstrap_gz_kb/);
	});

	await step("UX-07: Collapsing and reopening chat preserves an unsent draft", async () => {
		const compose = page.locator('[data-pane="chat"] textarea');
		const draft = await compose.inputValue();
		assert.ok(draft);
		await page.locator("[data-chat-collapse]").click();
		const reopen = page.locator("[data-chat-reopen]");
		await reopen.waitFor();
		assert.doesNotMatch(await reopen.innerText(), /I\d+/);
		assert.equal(await compose.count(), 0);
		await reopen.click();
		assert.equal(await compose.inputValue(), draft);
	});

	await step("Drag across a live HTML preview, tile four documents, resize and reunite tabs", async () => {
		const tab = id => page.locator('[data-tab-id="' + id + '"]');
		const body = id => page.locator('[data-workspace-body="' + id + '"]');
		const panes = page.locator("[data-workspace-pane]");
		const html = "art-prototype-html";
		await tab(html).click();
		const frame = body(html).locator("iframe");
		await frame.waitFor();
		const handle = await frame.elementHandle();
		const doc = await handle.contentFrame();
		await doc.locator("#artifact-heading").waitFor();
		const heading = await doc.locator("#artifact-heading").elementHandle();

		const drag = async (id, target, x, y, edge, count) => {
			await tab(id).scrollIntoViewIfNeeded();
			const from = await tab(id).boundingBox(), to = await body(target).boundingBox();
			await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
			await page.mouse.down();
			await page.mouse.move(from.x + from.width / 2, from.y + from.height + 12, { steps: 5 });
			await page.mouse.move(to.x + x * to.width, to.y + y * to.height, { steps: 10 });
			await page.locator('[data-drop-zone="' + edge + '"]').waitFor();
			await page.mouse.up();
			assert.equal(await panes.count(), count);
		};
		await drag("issue", html, 0.05, 0.5, "left", 2);
		await drag("art-blueprint-md", html, 0.5, 0.9, "bottom", 3);
		await drag("art-bench-csv", "issue", 0.5, 0.9, "bottom", 4);
		const sash = page.locator('[data-split-resizer][aria-orientation="vertical"]');
		const grip = await sash.boundingBox();
		await page.mouse.move(grip.x + 4, grip.y + 120);
		await page.mouse.down();
		await page.mouse.move(grip.x + 72, grip.y + 120, { steps: 8 });
		await page.mouse.up();
		assert.ok(Number(await sash.getAttribute("aria-valuenow")) > 50);
		await page.locator("[data-stage-fullscreen-toggle]").click();
		await page.keyboard.press("Escape");
		assert.equal(await panes.count(), 4);
		assert.ok(await heading.evaluate(el => el.isConnected), "Splitting and fullscreen must preserve the frame document");
		await page.reload({ waitUntil: "load" });
		await page.locator("[data-split-pane-close]").first().waitFor();
		assert.equal(await panes.count(), 4);
		assert.ok(Number(await sash.getAttribute("aria-valuenow")) > 50);
		await drag("art-baseline-img", "issue", 0.95, 0.5, "center", 4);
		for (let i = 0; i < 3; i++) await page.locator("[data-split-pane-close]").first().click();
		assert.equal(await panes.count(), 1);
		assert.equal(await page.locator("[data-workspace-tab]").count(), 5);
		await tab("issue").click();
	});

	await step("Returning to the board preserves column scroll and reveals latest chat without losing main history", async () => {
		// Use a short viewport so the seeded doing column and conversation both scroll.
		await page.setViewportSize({ width: 1440, height: 360 });
		await page.goto(`${baseUrl}/board`);
		const doing = page.locator("[data-kanban-column=doing] .scroll-stable");
		await doing.locator("[data-kanban-card]").first().waitFor();
		await doing.evaluate(async (el) => {
			await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
			const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
			el.scrollTop = Math.min(60, maxTop);
			el.dispatchEvent(new Event("scroll"));
		});
		const savedTop = await doing.evaluate(el => el.scrollTop);
		assert.ok(savedTop > 0);
		await page.locator("[data-inbox-main-chat]").click();
		const messages = page.locator("[data-message-list] .scroll-stable");
		await messages.locator("[data-message-id]").first().waitFor();
		await messages.hover();
		await page.mouse.wheel(0, -220);
		await page.locator("[data-jump-latest]").waitFor();
		await page.locator("[data-rail-kanban]").click();
		await doing.locator("[data-kanban-card]").first().waitFor();
		assert.equal(await doing.evaluate(el => el.scrollTop), savedTop);
		await messages.locator("[data-message-id]").first().waitFor();
		await page.waitForFunction(() => {
			const el = document.querySelector("[data-message-list] .scroll-stable");
			return el && el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
		});
		await page.locator("[data-inbox-main-chat]").click();
		await page.locator("[data-jump-latest]").waitFor();
		await page.setViewportSize({ width: 1440, height: 900 });
	});

	await step("Board and library dock controls stay in their own toolbar and preserve the active draft", async () => {
		const autopilot = page.locator("[data-autopilot-trigger]");
		for (const route of ["board", "artifacts"]) {
			await page.goto(`${baseUrl}/${route}`);
			const board = route === "board";
			const toolbar = page.locator(board ? "[data-kanban-toolbar]" : "[data-artifacts-library-preview] header");
			if (!board) {
				// The library auto-selects the first report and binds the issue tab.
				await page.locator('[data-chat-tab="issue"][aria-selected="true"]').waitFor();
				assert.equal(await autopilot.count(), 0);
				await page.locator('[data-chat-tab="main"]').click();
			}
			await page.locator('[data-chat-context="main"] [data-autopilot-trigger]').waitFor();
			assert.equal(await autopilot.count(), 1);
			const composer = page.locator('[data-pane="chat"] textarea');
			await composer.fill(route);
			await page.locator("[data-chat-collapse]").click();
			await toolbar.locator("[data-chat-reopen] [data-chat-draft-dot]").waitFor();
			assert.equal(await autopilot.count(), 0);
			assert.equal(await page.locator("[data-collaboration-trigger]").count(), 1);
			const boxes = await toolbar.evaluate((el, board) => {
				const controls = [board ? "[data-kanban-new-issue]" : "[data-artifact-open-issue]", "[data-collaboration-trigger]", "[data-chat-reopen]"];
				return controls.map(selector => el.querySelector(selector).getBoundingClientRect().toJSON());
			}, board);
			for (const [i, a] of boxes.entries()) {
				assert.ok(a.width && a.height && a.left >= 0 && a.right <= 1440, JSON.stringify(a));
				for (const b of boxes.slice(i + 1)) {
					const overlap = (start, end) => Math.max(0, Math.min(a[end], b[end]) - Math.max(a[start], b[start]));
					assert.equal(overlap("left", "right") * overlap("top", "bottom"), 0, JSON.stringify({ route, a, b }));
				}
			}
			await toolbar.locator("[data-chat-reopen]").click();
			await page.locator('[data-chat-context="main"] [data-autopilot-trigger]').waitFor();
			assert.equal(await composer.inputValue(), route);
			await composer.fill("");
		}
	});

	await step("UX-05 & UX-08: Board, command palette and persistent settings", async () => {
		await page.locator("[data-rail-kanban]").click();
		await page.locator("[data-kanban-board] [data-kanban-card]").first().waitFor();

		// Open Cmd+K CommandPalette (native <dialog>)
		await page.keyboard.press("Control+k");
		await page.locator("[data-command-palette]").waitFor({ state: "visible" });
		await page.keyboard.press("Escape");

		await page.locator("[data-rail-settings]").click();
		await page.locator("[data-settings-page] [data-spend-grid]").waitFor();
		assert.doesNotMatch(await page.locator("body").innerText(), /\bMaster\b/, "Settings UI must not contain 'Master'");

		await page.locator("[data-spend-grid] [data-spend-breakdown-row]").first().waitFor();

		// Verify all supported skins (estuary, linen, slate, iris) and light/dark themes switch cleanly and persist across reload
		for (const skinId of ["estuary", "linen", "slate", "iris"]) {
			await page.locator(`[data-settings-page] [data-skin-option="${skinId}"]`).click();
			assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), skinId);
		}
		await page.evaluate(() => localStorage.setItem("leaf.traces.theme", "light"));
		await page.locator('[data-settings-page] [data-theme-option="dark"]').click();
		assert.equal(await page.evaluate(() => localStorage.getItem("leaf.traces.theme")), null);
		assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");

		await page.reload({ waitUntil: "load" });
		assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "iris");
		assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");

		await page.locator('[data-settings-page] [data-skin-option="linen"]').click();
		const contrast = await page.evaluate(() => {
			const colors = getComputedStyle(document.documentElement);
			const pixel = document.createElement("canvas").getContext("2d");
			const luminance = token => {
				pixel.fillStyle = colors.getPropertyValue(token);
				pixel.fillRect(0, 0, 1, 1);
				const [r, g, b] = Array.from(pixel.getImageData(0, 0, 1, 1).data, byte => {
					const c = byte / 255;
					return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			};
			return (luminance("--faint") + 0.05) / (luminance("--warn-surface") + 0.05);
		});
		assert.ok(contrast >= 4.6, `Dark linen rail contrast was ${contrast}`);
		await page.locator('[data-settings-page] [data-skin-option="estuary"]').click();
		await page.locator('[data-settings-page] [data-theme-option="light"]').click();
		assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "estuary");
		assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");

		await page.reload({ waitUntil: "load" });
		assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "estuary");
		assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
	});

	await step("Managed settings keep quota and preferences without local setup or missing-key warnings", async () => {
		await page.route("**/api/bootstrap*", async route => {
			const data = await (await route.fetch()).json();
			await route.fulfill({ json: { ...data, managedRuntime: true,
				managedQuota: { dailyUsedTokens: 420, dailyLimitTokens: 900, hourlyUsedTokens: 42, hourlyLimitTokens: 90 } } });
		});
		try {
			await page.goto(`${baseUrl}/settings`);
			await page.locator("[data-settings-managed-runtime]").waitFor();
			await page.locator("[data-settings-page] [data-spend-grid]").waitFor();
			const settings = page.locator("[data-settings-page]");
			assert.match(await settings.innerText(), /420 \/ 900/);
			assert.doesNotMatch(await settings.innerText(), /未配置密钥|API 未配置可用凭证|去添加 API Key|本机编码 CLI/);
			assert.equal(await settings.locator("[data-runtime-option], [data-settings-save], [data-settings-model-section], [data-settings-desktop-capabilities], [data-open-onboarding]").count(), 0);
			for (const selector of ["[data-theme-option]", "[data-font-size-option]", "[data-send-shortcut-option]"]) {
				assert.ok(await settings.locator(selector).first().isVisible(), selector);
			}
		} finally { await page.unroute("**/api/bootstrap*"); }
	});

	// Write schema enforcement + Main chat RYOW optimistic send -> SSE SyncAction reconciliation (0 duplicate bubbles)
	await step(
		"Main chat rejects malformed /say requests and reconciles a valid send via SSE without duplicates",
		async () => {
			await page.goto(baseUrl, { waitUntil: "load" });
			await page.locator("[data-chat-pane] textarea").waitFor({ state: "visible" });
			await page.evaluate(async () => {
				await fetch("/api/__test/reset-writes", { method: "POST" });
			});

			// Keep the expected 400 responses out of the browser console.
			for (const body of [{ note: "missing text" }, { text: "   " }, { text: "hello", clientMutationId: 1 }]) {
				const invalid = await fetch(`${baseUrl}/api/say`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				assert.equal(invalid.status, 400, JSON.stringify(body));
			}

			// 2. Main chat RYOW send -> immediate POST /api/say -> SSE SyncAction with clientMutationId replaces opt: with msg-
			const uniqueText = `RYOW end-to-end check ${Date.now()}`;
			const chatTextarea = page.locator("[data-chat-pane] textarea");
			await chatTextarea.fill(uniqueText);
			await page.locator("[data-chat-send]").click();

			// Wait for POST /api/say -> SSE SyncAction with clientMutationId replaces opt: with msg-
			await page.waitForFunction(
				(needle) => {
					const nodes = [...document.querySelectorAll("[data-chat-pane] [data-message-id]")];
					const matched = nodes.filter((el) => (el.textContent ?? "").includes(needle));
					return matched.length === 1 && (matched[0].getAttribute("data-message-id") ?? "").startsWith("msg-");
				},
				uniqueText,
				{ timeout: 8000 },
			);

			const ryowCheck = await page.evaluate(async (needle) => {
				const nodes = [...document.querySelectorAll("[data-chat-pane] [data-message-id]")];
				const matched = nodes.filter((el) => (el.textContent ?? "").includes(needle));
				const writesRes = await (await fetch("/api/__test/writes")).json();
				const msgWrite = writesRes.writes.find(
					(w) =>
						(w.pathname === "/api/say" && w.body?.text === needle) ||
						(w.pathname === "/api/messages" && w.body?.body === needle),
				);
				return {
					bubbleCount: matched.length,
					messageId: matched[0]?.getAttribute("data-message-id") ?? "",
					hasWrite: Boolean(msgWrite),
					hasClientMutationId: typeof msgWrite?.body?.clientMutationId === "string",
				};
			}, uniqueText);

			assert.equal(ryowCheck.bubbleCount, 1, `Expected exactly 1 reconciled bubble, got ${ryowCheck.bubbleCount}`);
			assert.match(ryowCheck.messageId, /^msg-/, `Expected server message id, got ${ryowCheck.messageId}`);
			assert.equal(ryowCheck.hasWrite, true, "Expected POST /api/messages write recorded on server");
			assert.equal(ryowCheck.hasClientMutationId, true, "Expected clientMutationId sent for RYOW reconciliation");
		},
	);

	// SSE live push updates UI in real time
	await step("SSE live SyncAction push updates UI without polling", async () => {
		const stream = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sync/stream");
		await page.goto(baseUrl, { waitUntil: "load" });
		await stream;
		await page.locator("[data-inbox-item]").first().waitFor();
		await page.evaluate(async () => {
			await fetch("/api/__test/push-sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					op: "upsert",
					entityType: "issue",
					entityId: "I199",
					payload: {
						id: "I199",
						title: "SSE Real-Time Push Issue",
						state: "open",
						priority: 1,
						assigneeId: "user",
						parentId: null,
						updatedAt: Date.now(),
						bodyPreview: "Pushed via SSE",
						hasArtifacts: false,
						artifactCount: 0,
						artifactTabs: [],
						meta: {},
						latestReceipt: null,
						sources: [],
					},
				}),
			});
		});
		await page.locator('[data-inbox-item="I199"]').waitFor({ state: "visible" });
	});

	// Scale virtualization: 3,500+ issues in real Chromium keeps rendered DOM nodes bounded and search responsive
	await step("Scale 3,500+ issues: VirtualList keeps rendered DOM bounded (< 50 items) & search finds tail item", async () => {
		const seedRes = await fetch(`${baseUrl}/api/__test/seed-issues`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ count: 3500 }),
		});
		assert.equal(seedRes.status, 200);
		const seeded = await seedRes.json();
		assert.ok(seeded.totalOpenIssues >= 3505, `Expected >= 3505 open issues, got ${seeded.totalOpenIssues}`);

		await page.goto(baseUrl, { waitUntil: "load" });
		await page.locator("[data-inbox-rail]").waitFor({ state: "visible" });
		await page.locator("[data-inbox-item]").first().waitFor({ state: "visible" });

		const virtualCheck = await page.evaluate(() => {
			const renderedItems = document.querySelectorAll("[data-inbox-item]").length;
			const countText = document.querySelector("[data-inbox-count]")?.textContent?.trim() ?? "";
			return { renderedItems, inboxCount: Number.parseInt(countText, 10) || 0 };
		});
		assert.ok(
			virtualCheck.renderedItems > 0 && virtualCheck.renderedItems < 50,
			`Expected virtualized DOM item count in (0, 50) for 3,500+ issues, got ${virtualCheck.renderedItems}`,
		);
		assert.ok(
			virtualCheck.inboxCount >= 1000,
			`Inbox count badge must reflect >=1,000 owner-actionable seeded issues, got ${virtualCheck.inboxCount}`,
		);

		// Jump to the virtualized tail through the global search.
		const tail = (await (await fetch(`${baseUrl}/api/issues/owner-rail`)).json()).pending.at(-1);
		assert.ok(tail && !(await page.locator(`[data-inbox-item="${tail.id}"]`).count()));
		await page.locator("[data-rail-search]").click();
		await page.locator('[data-command-palette] input[role="combobox"]').fill(tail.id);
		await page.locator(`[data-command-item="issue:${tail.id}"]`).click();
		await page.locator(`[data-issue-detail-pane="${tail.id}"][data-detail-loaded="true"]`).waitFor();

		// Finish outstanding detail requests before removing the scale dataset.
		await context.close();
		await fetch(`${baseUrl}/api/__test/reset-state`, { method: "POST" });
	});

	await step("Onboarding keeps long workspace presets and validation inside the scroll area", async () => {
		const setup = await browser.newPage({ reducedMotion: "reduce", deviceScaleFactor: 2 });
		try {
			const suggestedWorkspaceDir = "/dev/" + "example-project/".repeat(6) + "LeafAgent";
			await setup.route("**/api/bootstrap*", route => route.fulfill({ json: { ...bootstrap, onboardingDone: false } }));
			await setup.route("**/api/onboarding/status", route => route.fulfill({ json: { configured: false, suggestedWorkspaceDir } }));
			await setup.route("**/api/onboarding/local-tools*", route => route.fulfill({ json: { ok: true, codingClis: [], localModels: [] } }));
			await setup.route("**/api/onboarding/cli-history*", route => route.fulfill({ json: { projects: [] } }));
			await setup.goto(baseUrl);
			await setup.locator("[data-workspace-error]").waitFor();
			for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
				await setup.setViewportSize(viewport);
				const layout = await setup.locator(".ldk-onboard-scroll").evaluate(scroll => {
					scroll.scrollTop = scroll.scrollHeight;
					const rect = selector => scroll.querySelector(selector).getBoundingClientRect();
					const field = rect("[data-workspace-input]");
					const error = rect("[data-workspace-error]");
					const presets = rect("[data-workspace-presets]");
					return {
						overflow: scroll.scrollWidth - scroll.clientWidth,
						fullWidth: Math.abs(field.width - presets.width) < 1,
						errorBelow: error.top >= field.bottom && error.bottom <= presets.top,
						footerGap: scroll.nextElementSibling.getBoundingClientRect().top - presets.bottom,
					};
				});
				assert.equal(layout.overflow, 0);
				assert.ok(layout.fullWidth && layout.errorBelow);
				assert.ok(layout.footerGap >= 16);
			}
		} finally { await setup.close(); }
	});

	// Mobile 390x844 zero horizontal overflow
	await step("Mobile 390x844: 0 horizontal overflow", async () => {
		const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
		await mobileCtx.addInitScript(() => {
			try { localStorage.setItem("leaf.onboarding.dismissed", "1"); localStorage.setItem("leaf.hint.disabled.v1", "1"); } catch { /* ignore */ }
		});
		const mPage = await mobileCtx.newPage();
		mPage.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`[mobile] ${msg.text()}`);
		});
		mPage.on("pageerror", (err) => pageErrors.push(`[mobile] ${err.message}`));
		await mPage.goto(baseUrl, { waitUntil: "load" });
		await mPage.locator("[data-topbar]").waitFor({ state: "visible" });
		const overflowX = await mPage.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		);
		assert.equal(overflowX, 0, `Expected 0 mobile overflow, got ${overflowX}`);
		geometry.mobile390OverflowX = overflowX;
		await mobileCtx.close();
	});

	assert.equal(consoleErrors.length, 0, `Unexpected console.error: ${consoleErrors.join("; ")}`);
	assert.equal(pageErrors.length, 0, `Unexpected pageerror: ${pageErrors.join("; ")}`);

	const visualOut = await runVisualGeometrySuite(browser, baseUrl);
	results.push(...visualOut.results);
	geometry.visualGeometry = visualOut.geometry;
	consoleErrors.push(...visualOut.consoleErrors);
	pageErrors.push(...visualOut.pageErrors);

	return { results, geometry, consoleErrors, pageErrors };
}
