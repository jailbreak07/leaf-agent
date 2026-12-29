/**
 * Shared Playwright DOM visual geometry evaluator for Console E2E suites
 * (`apps/console/e2e/visual-geometry-suite.mjs` and `scripts/e2e-console-video-flow.ts`).
 */
export async function evaluateVisualGeometry(page, expectedIssueId) {
	return page.evaluate((issueId) => {
		const docEl = document.documentElement;
		const scrollWidth = docEl.scrollWidth;
		const clientWidth = docEl.clientWidth;
		const overflowX = scrollWidth - clientWidth;

		const isVisible = (el) => {
			if (!el) return false;
			const cs = getComputedStyle(el);
			if (cs.display === "none" || cs.visibility === "hidden" || Number.parseFloat(cs.opacity) === 0) return false;
			const r = el.getBoundingClientRect();
			return r.width > 0.5 && r.height > 0.5;
		};

		const labelOf = (el) => {
			const tag = el.tagName.toLowerCase();
			const attrs = [...el.attributes]
				.filter((a) => a.name.startsWith("data-") || a.name === "aria-label" || a.name === "role")
				.slice(0, 3)
				.map((a) => (a.value ? `[${a.name}="${a.value}"]` : `[${a.name}]`))
				.join("");
			const txt = (el.textContent ?? "").trim().slice(0, 18);
			return `${tag}${attrs}${txt ? `("${txt}")` : ""}`;
		};

		const overlapArea = (a, b) => {
			// Allow 0.5px subpixel rounding tolerance at shared borders
			const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
			const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
			if (dx <= 0.75 || dy <= 0.75) return 0;
			return dx * dy;
		};

		const checkGroup = (containerEl, items, groupName) => {
			const overlaps = [];
			const outOfBounds = [];
			if (!containerEl || !isVisible(containerEl)) {
				return { count: 0, overlaps, outOfBounds };
			}
			const cRect = containerEl.getBoundingClientRect();
			const vis = items.filter((el) => el && isVisible(el));
			for (const el of vis) {
				const r = el.getBoundingClientRect();
				if (r.left < cRect.left - 1 || r.right > cRect.right + 1 || r.top < cRect.top - 1 || r.bottom > cRect.bottom + 1) {
					outOfBounds.push({
						group: groupName,
						item: labelOf(el),
						rect: { left: Number(r.left.toFixed(1)), right: Number(r.right.toFixed(1)), top: Number(r.top.toFixed(1)), bottom: Number(r.bottom.toFixed(1)) },
						paneRect: { left: Number(cRect.left.toFixed(1)), right: Number(cRect.right.toFixed(1)), top: Number(cRect.top.toFixed(1)), bottom: Number(cRect.bottom.toFixed(1)) },
					});
				}
			}
			for (let i = 0; i < vis.length; i += 1) {
				for (let j = i + 1; j < vis.length; j += 1) {
					const a = vis[i];
					const b = vis[j];
					if (a.contains(b) || b.contains(a)) continue;
					const area = overlapArea(a.getBoundingClientRect(), b.getBoundingClientRect());
					if (area > 0) {
						overlaps.push({
							group: groupName,
							a: labelOf(a),
							b: labelOf(b),
							overlapArea: Number(area.toFixed(2)),
						});
					}
				}
			}
			return { count: vis.length, overlaps, outOfBounds };
		};

		// Desktop navigation lives in the rail. Only phones have a top bar.
		const topbar = document.querySelector("[data-topbar], [data-inbox-header]");
		const topbarCheck = checkGroup(topbar, [...(topbar?.querySelectorAll("button") ?? [])], "navigation");

		// 2. IssueHeaderBar controls inside [data-pane="main"]
		const mainPane = document.querySelector('[data-pane="main"]');
		const issueHeader = document.querySelector("[data-workspace-header], [data-issue-sticky-header]");
		// Inactive labels scroll inside their tablist. Test its box and the active label.
		const issueHeaderItems = [...(issueHeader?.querySelectorAll('[role="tablist"], button:not([role="tab"]), [role="tab"][aria-selected="true"], [data-issue-breadcrumb]') ?? [])];
		const issueHeaderInMain = checkGroup(mainPane, issueHeaderItems, "issue-header-in-main");
		const issueHeaderInSelf = checkGroup(issueHeader, issueHeaderItems, "issue-header");

		// Measure the dock tabs and controls in the chat pane.
		const chatPane = document.querySelector('[data-pane="chat"]');
		const chatBar = chatPane?.querySelector("[data-chat-context-bar]");
		const issueTabBtn = chatBar?.querySelector('[data-chat-tab="issue"]');
		const bindingLabel = issueTabBtn?.querySelector("span.truncate");
		const chatCheck = checkGroup(chatPane, [...(chatBar?.querySelectorAll("button") ?? [])], "chat-header");

		const issueTabRect = issueTabBtn?.getBoundingClientRect();
		const chatTabInfo = {
			present: Boolean(issueTabBtn && bindingLabel),
			text: bindingLabel?.textContent?.trim() ?? "",
			expectedTag: "本单对话",
			btnWidth: Number((issueTabRect?.width ?? 0).toFixed(1)),
			btnScrollDelta: issueTabBtn ? issueTabBtn.scrollWidth - issueTabBtn.clientWidth : 999,
			labelScrollDelta: bindingLabel ? bindingLabel.scrollWidth - bindingLabel.clientWidth : 999,
		};

		// 4. Pane viewport bounds check
		const paneBoundsViolations = [];
		for (const pane of document.querySelectorAll("[data-pane]")) {
			if (!isVisible(pane)) continue;
			const r = pane.getBoundingClientRect();
			if (r.left < -1 || r.right > clientWidth + 1) {
				paneBoundsViolations.push({
					pane: pane.getAttribute("data-pane"),
					left: Number(r.left.toFixed(1)),
					right: Number(r.right.toFixed(1)),
					clientWidth,
				});
			}
		}

		// 5. Stale result banner check
		const hasStaleResultBanner = Boolean(document.querySelector("[data-issue-result]"));

		return {
			scrollWidth,
			clientWidth,
			overflowX,
			layout: document.querySelector("[data-workbench-shell]")?.getAttribute("data-layout") ?? null,
			topbarCheck,
			issueHeaderInMain,
			issueHeaderInSelf,
			chatCheck,
			chatTabInfo,
			paneBoundsViolations,
			hasStaleResultBanner,
		};
	}, expectedIssueId);
}
