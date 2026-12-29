import assert from "node:assert/strict";
import { XSS_REDTEAM_MARKDOWN } from "./fixture-server.mjs";

export async function runRedTeamSecuritySuite(browser, baseUrl) {
	const results = [];
	async function step(name, fn) {
		const t0 = Date.now();
		await fn();
		results.push({ name, ms: Date.now() - t0, status: "PASS" });
		console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
	}

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	await context.addInitScript(() => {
		try { localStorage.setItem("leaf.onboarding.dismissed", "1"); } catch { /* ignore */ }
	});
	const page = await context.newPage();
	const popups = [];
	const consoleErrors = [];
	const pageErrors = [];
	page.on("popup", (p) => popups.push(p));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});
	page.on("pageerror", (err) => pageErrors.push(err.message));

	await page.goto(baseUrl, { waitUntil: "networkidle" });
	const issue = page.locator('[data-inbox-item="I101"]');
	await issue.waitFor();
	// Dismissing one spotlight can reveal the next hint in the queue.
	const hint = page.locator("[data-contextual-hint]:visible");
	while (await hint.isVisible()) {
		const kind = await hint.getAttribute("data-contextual-hint");
		await hint.getByRole("button", { name: "关闭提示" }).click();
		await page.locator(`[data-contextual-hint="${kind}"]`).waitFor({ state: "detached" });
	}
	await issue.click();
	await page.locator('[data-issue-detail-pane="I101"] [data-ref-action="open-pane"]').first().click();
	await page.locator("[data-artifacts-pane]").waitFor({ state: "visible" });
	await page.locator('[data-tab-id="art-prototype-html"]').click();

	const iframeLocator = page.locator("[data-artifact-html] iframe");
	await iframeLocator.waitFor({ state: "visible" });
	const frame = page.frameLocator("[data-artifact-html] iframe");
	await frame.locator("#rt-status").waitFor({ state: "visible" });

	// RT-G14: Sandbox isolation (allow-scripts allow-downloads, no allow-same-origin, parent DOM/storage/cookie blocked)
	await step("RT-G14: HTML artifact sandbox='allow-scripts allow-downloads' blocks parent DOM/localStorage/cookie", async () => {
		const attrs = await page.evaluate(() => {
			const el = document.querySelector("[data-artifact-html] iframe");
			return {
				sandbox: el?.getAttribute("sandbox") ?? "",
				referrerpolicy: el?.getAttribute("referrerpolicy") ?? "",
			};
		});
		assert.equal(attrs.sandbox, "allow-scripts allow-downloads");
		assert.doesNotMatch(attrs.sandbox, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/i);
		assert.equal(attrs.referrerpolicy, "no-referrer");

		// Probe from inside the sandboxed iframe
		await page.evaluate(() => {
			const el = document.querySelector("[data-artifact-html] iframe");
			el?.contentWindow?.postMessage({ rtCmd: "probeSandbox" }, "*");
		});
		await page.waitForTimeout(100);
		const probe = JSON.parse(await frame.locator("#rt-status").innerText());
		assert.equal(probe.parentDocBlocked, true, "Sandboxed iframe must not read parent.document");
		assert.equal(probe.parentStorageBlocked, true, "Sandboxed iframe must not read parent.localStorage");
		assert.equal(probe.cookieEmpty, true, "Sandboxed iframe must have opaque origin with empty cookie");
	});

	// RT-G17: openLink blocks gestureless calls (after transient activation expires) and javascript: URL
	await step("RT-G17: openLink blocks gestureless call & javascript: URL (0 popups opened)", async () => {
		await frame.locator("#btn-bad-link").click();
		await page.waitForTimeout(150);
		assert.equal(popups.length, 0, "javascript: openLink must never open a popup");

		await frame.locator("#btn-delayed-link").click();
		// Pure Node timer (no CDP calls) so Chromium's 5s transient userActivation genuinely expires
		await page.waitForTimeout(5500);
		assert.equal(await frame.locator("#rt-status").innerText(), "delayed-link-sent");
		assert.equal(popups.length, 0, "Gestureless openLink must never open a popup");
	});

	// RT-G15: Forged document/key postMessage rejected by parent expectedKey -> circuit-breaker UI
	await step("RT-G15: Forged d.key postMessage triggers FrameHost circuit-breaker", async () => {
		await frame.locator("#btn-forge").click();
		await page.locator("[data-frame-stopped]").waitFor({ state: "visible" });
		assert.equal(await iframeLocator.count(), 0, "Circuit-broken FrameHost must unmount iframe");
	});

	// RT-XSS: Real Markdown XSS across issue body, chat message, and Markdown artifact
	await step(
		"RT-XSS: Markdown XSS payloads neutralized across issue body, chat message, and MD artifact",
		async () => {
			await page.goto(baseUrl, { waitUntil: "networkidle" });
			await page.locator("[data-workbench-shell]").waitFor({ state: "visible" });

			// Push a red-team issue with XSS in body, MD artifact, plus FrameHost proto-rel & renav tabs
			await page.evaluate(async (xssMd) => {
				await fetch("/api/__test/push-sync", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						op: "upsert",
						entityType: "issue",
						entityId: "I198",
						payload: {
							id: "I198",
							title: "Red-Team XSS & FrameHost Security Probe",
							state: "open",
							column: "you",
							priority: 0,
							projectId: "agent2",
							assigneeId: "user",
							parentId: null,
							updatedAt: Date.now(),
							bodyPreview: "XSS red-team probe issue",
							hasArtifacts: true,
							artifactCount: 3,
							artifactTabs: [
								{
									id: "art-xss-md",
									label: "xss-payload.md",
									kind: "md",
									path: "xss-payload.md",
									mimeType: "text/markdown",
								},
								{
									id: "art-proto-rel-html",
									label: "proto-rel.html",
									kind: "html",
									url: "//evil.com/pwn.html",
									mimeType: "text/html",
								},
								{
									id: "art-renav-html",
									label: "renav.html",
									kind: "html",
									url: "/api/frame/redteam/renav-start.html",
									mimeType: "text/html",
								},
							],
							meta: { xssTestBody: `${xssMd}\n\n[[xss-payload.md]]` },
							latestReceipt: null,
							sources: [],
						},
					}),
				});

				await fetch("/api/__test/push-sync", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						op: "upsert",
						entityType: "message",
						entityId: "msg-xss-issue",
						payload: {
							id: "msg-xss-issue",
							threadId: "issue:I198",
							issueId: "I198",
							senderId: "agent2",
							senderName: "support-inbox",
							role: "assistant",
							text: xssMd,
							createdAt: Date.now(),
						},
					}),
				});
			}, XSS_REDTEAM_MARKDOWN);

			await page.locator('[data-inbox-item="I198"]').click();
			await page.locator('[data-issue-detail-pane="I198"]').waitFor({ state: "visible" });
			await page.locator('[data-issue-detail-pane="I198"] [data-ref="xss-payload.md"]').first().click();
			await page.locator("[data-artifact-markdown]").waitFor({ state: "visible" });
			await page.locator('[data-chat-pane] [data-message-id="msg-xss-issue"]').waitFor({ state: "visible" });

			// Ensure all 3 Markdown surfaces genuinely rendered the probe content
			const renderedCheck = await page.evaluate(() => {
				const issueText = document.querySelector('[data-issue-detail-pane="I198"]')?.textContent ?? "";
				const chatText =
					document.querySelector('[data-chat-pane] [data-message-id="msg-xss-issue"]')?.textContent ?? "";
				const artifactText = document.querySelector("[data-artifact-markdown]")?.textContent ?? "";
				return {
					issueRendered: issueText.includes("xss-probe-rendered"),
					chatRendered: chatText.includes("xss-probe-rendered"),
					artifactRendered: artifactText.includes("xss-probe-rendered"),
				};
			});
			assert.equal(renderedCheck.issueRendered, true, "Issue body Markdown must render");
			assert.equal(renderedCheck.chatRendered, true, "Chat message Markdown must render");
			assert.equal(renderedCheck.artifactRendered, true, "Markdown artifact must render");

			// Wait briefly for any async onerror/onload handlers if XSS were possible
			await page.waitForTimeout(200);

			const audit = await page.evaluate(() => {
				const proseRoots = [...document.querySelectorAll(".prose")];
				let proseScripts = 0;
				let proseSvgs = 0;
				let proseIframes = 0;
				let proseImgOnError = 0;
				for (const root of proseRoots) {
					proseScripts += root.querySelectorAll("script").length;
					proseSvgs += root.querySelectorAll("svg").length;
					proseIframes += root.querySelectorAll("iframe").length;
					proseImgOnError += root.querySelectorAll("img[onerror]").length;
				}
				const bareIframes = [...document.querySelectorAll("iframe")].filter(
					(el) => el.getAttribute("sandbox") !== "allow-scripts allow-downloads" || el.hasAttribute("srcdoc"),
				).length;
				const jsLinks = [...document.querySelectorAll("a[href]")].filter((a) =>
					/^\s*javascript:/i.test(a.getAttribute("href") ?? ""),
				).length;

				return {
					xssGlobal: typeof window.__xss === "undefined" ? null : window.__xss,
					proseScripts,
					proseSvgs,
					proseIframes,
					proseImgOnError,
					bareIframes,
					jsLinks,
				};
			});

			assert.equal(audit.xssGlobal, null, `window.__xss must remain undefined, got ${audit.xssGlobal}`);
			assert.equal(audit.proseScripts, 0, `Expected 0 <script> in Markdown, got ${audit.proseScripts}`);
			assert.equal(audit.proseSvgs, 0, `Expected 0 <svg> in Markdown, got ${audit.proseSvgs}`);
			assert.equal(audit.proseIframes, 0, `Expected 0 <iframe> in Markdown, got ${audit.proseIframes}`);
			assert.equal(audit.proseImgOnError, 0, `Expected 0 <img onerror> in Markdown, got ${audit.proseImgOnError}`);
			assert.equal(audit.bareIframes, 0, `Expected 0 bare/srcdoc <iframe>, got ${audit.bareIframes}`);
			assert.equal(audit.jsLinks, 0, `Expected 0 javascript: links, got ${audit.jsLinks}`);

			// Actively click rendered "xss" text in issue detail to confirm inert span (no JS execution / navigation)
			const urlBefore = page.url();
			const xssSpan = page.locator('[data-issue-detail-pane="I198"] .prose span', { hasText: /^xss$/ }).first();
			if ((await xssSpan.count()) > 0) {
				await xssSpan.click();
				await page.waitForTimeout(100);
			}
			const afterClick = await page.evaluate(() => ({
				xssGlobal: typeof window.__xss === "undefined" ? null : window.__xss,
				href: window.location.href,
			}));
			assert.equal(afterClick.xssGlobal, null, `Clicking neutralized XSS link must not run JS, got ${afterClick.xssGlobal}`);
			assert.equal(afterClick.href, urlBefore, "Clicking neutralized XSS link must not navigate");
		},
	);

	// RT-FRAME-PROTO-REL: FrameHost rejects protocol-relative URL (//evil.com)
	await step("RT-FRAME-PROTO-REL: FrameHost rejects protocol-relative URL //evil.com", async () => {
		await page.locator('[data-tab-id="art-proto-rel-html"]').click();
		await page.locator("[data-artifact-html] iframe").waitFor({ state: "visible" });
		const iframeSrc = await page.evaluate(() => {
			const el = document.querySelector("[data-artifact-html] iframe");
			return {
				hasSrc: el?.hasAttribute("src") ?? false,
				srcAttr: el?.getAttribute("src"),
				sandbox: el?.getAttribute("sandbox") ?? "",
			};
		});
		assert.equal(iframeSrc.hasSrc, false, `Protocol-relative URL must be rejected, got src=${iframeSrc.srcAttr}`);
		assert.equal(iframeSrc.sandbox, "allow-scripts allow-downloads");
	});

	// RT-FRAME-RENAV: Secondary navigation inside iframe does NOT re-issue challenge or cap
	await step("RT-FRAME-RENAV: Secondary iframe load does NOT re-issue challenge or capability token", async () => {
		await page.locator('[data-tab-id="art-renav-html"]').click();
		await page.locator("[data-artifact-html]:visible iframe").waitFor({ state: "visible" });
		const renavFrame = page.frameLocator("[data-artifact-html]:visible iframe");
		await renavFrame.locator("#renav-second-status").waitFor({ state: "visible", timeout: 10000 });
		// Give parent ample time to mistakenly send a second challenge if vulnerable
		await page.waitForTimeout(400);
		const status = JSON.parse(await renavFrame.locator("#renav-second-status").innerText());
		assert.equal(status.loaded, true, "Secondary navigated page must have loaded");
		assert.equal(status.challengeCount, 0, `Secondary load must receive 0 challenges, got ${status.challengeCount}`);
		assert.equal(status.leakedCap, "", `Secondary load must receive empty cap, got ${status.leakedCap}`);
	});

	// RT-MATH-DOS: Adversarial deeply nested LaTeX payloads must NEVER throw RangeError or white-screen React
	await step("RT-MATH-DOS: Adversarial nested LaTeX payloads degrade safely with 0 stack overflows", async () => {
		const dosMarkdown = [
			`$$${"\\frac{1}{".repeat(3000)}${"}".repeat(3000)}$$`,
			`$$${"\\left".repeat(5000)}$$`,
			`$$${"{".repeat(5000)}${"}".repeat(5000)}$$`,
			`$$${"\\begin{matrix}".repeat(2000)}$$`,
			"Safe interval: \\( x \\in [0, 1) \\) and \\( x \\in (0, 1] \\) and **math-dos-survived**",
		].join("\n\n");

		await page.goto(baseUrl, { waitUntil: "networkidle" });
		await page.locator("[data-workbench-shell]").waitFor({ state: "visible" });
		await page.evaluate(async (body) => {
			await fetch("/api/__test/push-sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					op: "upsert",
					entityType: "issue",
					entityId: "I197",
					payload: {
						id: "I197",
						title: "Red-Team LaTeX DoS Probe",
						state: "open",
						column: "you",
						priority: 0,
						projectId: "agent2",
						assigneeId: "user",
						parentId: null,
						updatedAt: Date.now(),
						bodyPreview: "LaTeX DoS probe",
						hasArtifacts: false,
						artifactCount: 0,
						artifactTabs: [],
						meta: { xssTestBody: body },
						latestReceipt: null,
						sources: [],
					},
				}),
			});
		}, dosMarkdown);

		await page.locator('[data-inbox-item="I197"]').click();
		await page.locator('[data-issue-detail-pane="I197"]').waitFor({ state: "visible" });
		const text = await page.locator('[data-issue-detail-pane="I197"]').innerText();
		assert.ok(text.includes("math-dos-survived"), "Issue detail must survive adversarial LaTeX without white-screening");
		assert.equal(pageErrors.length, 0, `Adversarial LaTeX triggered pageerror: ${pageErrors.join("; ")}`);
	});

	// RT-G18: Zero bare <iframe> across all routes (overview, board, settings)
	await step("RT-G18: Zero bare <iframe> across /, /board, /settings", async () => {
		for (const route of ["/", "/board", "/settings"]) {
			await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle" });
			const bareCount = await page.evaluate(() => {
				const iframes = [...document.querySelectorAll("iframe")];
				return iframes.filter((el) => el.getAttribute("sandbox") !== "allow-scripts allow-downloads").length;
			});
			assert.equal(bareCount, 0, `Found bare <iframe> on route ${route}`);
		}
	});

	assert.equal(consoleErrors.length, 0, `Red-team console.error: ${consoleErrors.join("; ")}`);
	assert.equal(pageErrors.length, 0, `Red-team pageerror: ${pageErrors.join("; ")}`);
	await context.close();
	return { results, consoleErrors, pageErrors };
}
