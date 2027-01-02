// @vitest-environment jsdom
import type { WireActor, WireArtifactTab } from "@/core/protocol/types.ts";
import { maxArtifactSplitRatio } from "@/core/state/multipane-state.ts";
import { isMacOsTauriDesktop } from "@/core/state/platform.ts";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatHeaderBar } from "@/features/chat/ChatHeaderBar.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ConversationsPage, type ConversationContext } from "@/features/conversations/ConversationsPage.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { TopBar } from "@/features/workbench/TopBar.tsx";
import { OfflineBanner } from "@/features/workbench/WorkbenchChrome.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

interface Box {
	left: number;
	top: number;
	width: number;
	height: number;
}

const INTERACTIVE_SELECTOR =
	'button,a,input,select,textarea,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="radio"],[role="switch"],[role="combobox"],[role="separator"]';

function toDomRect(box: Box): DOMRect {
	const left = Math.round(box.left * 100) / 100;
	const top = Math.round(box.top * 100) / 100;
	const width = Math.max(0, Math.round(box.width * 100) / 100);
	const height = Math.max(0, Math.round(box.height * 100) / 100);
	return {
		x: left,
		y: top,
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		toJSON: () => ({ x: left, y: top, width, height }),
	} as DOMRect;
}

function tokenList(el: Element): string[] {
	const raw = typeof el.className === "string" ? el.className : el.getAttribute("class") ?? "";
	return raw.trim() ? raw.trim().split(/\s+/) : [];
}

function isHiddenForViewport(el: Element, viewportWidth: number, containerWidth: number): boolean {
	if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
	if (el instanceof HTMLElement && el.style.display === "none") return true;
	const cls = tokenList(el);
	if (cls.includes("hidden") && !(viewportWidth >= 1024 && cls.includes("lg:flex"))) return true;
	if (cls.includes("invisible")) return true;
	if (viewportWidth >= 768 && cls.includes("md:hidden")) return true;
	if (viewportWidth < 768 && cls.includes("max-md:hidden")) return true;
	if (viewportWidth >= 1024 && cls.includes("lg:hidden")) return true;
	if (viewportWidth < 640 && cls.includes("max-sm:hidden")) return true;
	if (containerWidth < 604 && cls.includes("@max-[604px]:hidden")) return true;
	if (
		containerWidth <= 320 &&
		el.hasAttribute("data-issue-breadcrumb") &&
		!el.closest("dialog") &&
		Boolean(el.closest("[data-workbench-shell]"))
	) {
		return true;
	}
	if (el.hasAttribute("data-branch-summary-pane")) {
		const needs1100 = cls.includes("@[1100px]:flex");
		const needs816 = cls.includes("@[816px]:flex");
		if ((needs1100 && containerWidth < 1100) || (needs816 && containerWidth < 816)) return true;
	}
	if (cls.includes("@[400px]:inline") && containerWidth < 400) return true;
	if (cls.includes("@[520px]:inline") && containerWidth < 520) return true;
	return false;
}

function parseGridColumns(spec: string, totalWidth: number): number[] {
	const tokens: string[] = [];
	let cur = "";
	let depth = 0;
	for (const ch of spec.trim()) {
		if (ch === "(") depth += 1;
		else if (ch === ")") depth = Math.max(0, depth - 1);
		if (ch === " " && depth === 0) {
			if (cur) tokens.push(cur);
			cur = "";
		} else {
			cur += ch;
		}
	}
	if (cur) tokens.push(cur);
	if (tokens.length === 0) return [totalWidth];

	const parsed = tokens.map((tok) => {
		const px = /^(\d+(?:\.\d+)?)px$/.exec(tok);
		if (px) return { fixed: Number(px[1]), min: Number(px[1]), fr: 0 };
		const minmax = /^minmax\(\s*(\d+(?:\.\d+)?)px\s*,\s*(\d+(?:\.\d+)?)fr\s*\)$/.exec(tok);
		if (minmax) return { fixed: null, min: Number(minmax[1]), fr: Number(minmax[2]) };
		const fr = /^(\d+(?:\.\d+)?)fr$/.exec(tok);
		if (fr) return { fixed: null, min: 0, fr: Number(fr[1]) };
		return { fixed: null, min: 0, fr: 1 };
	});

	const fixedSum = parsed.reduce((sum, col) => sum + (col.fixed ?? 0), 0);
	const remaining = Math.max(0, totalWidth - fixedSum);
	const frSum = parsed.reduce((sum, col) => sum + col.fr, 0) || 1;
	return parsed.map((col) => (col.fixed !== null ? col.fixed : Math.max(col.min, (remaining * col.fr) / frSum)));
}

function readHorizontalPadding(el: HTMLElement, viewportWidth: number, containerWidth: number): { pl: number; pr: number } {
	const cls = tokenList(el);
	let pl = 0;
	let pr = 0;
	for (const t of cls) {
		if (t === "px-2") { pl = 8; pr = 8; }
		else if (t === "px-2.5") { pl = 10; pr = 10; }
		else if (t === "px-3") { pl = 12; pr = 12; }
		else if (t === "px-3.5") { pl = 14; pr = 14; }
		else if (t === "px-4" || (viewportWidth >= 768 && t === "md:px-4")) { pl = 16; pr = 16; }
		else if (t === "p-2") { pl = 8; pr = 8; }
		else if (t === "p-3") { pl = 12; pr = 12; }
		else if (viewportWidth >= 640 && t === "sm:px-5") { pl = 20; pr = 20; }
		else if (viewportWidth >= 640 && t === "sm:px-8") { pl = 32; pr = 32; }
		else if (t === "pl-[80px]") pl = 80;
		else if (t === "pl-[92px]") pl = 92;
		else if (t === "pr-4") pr = 16;
		else if (t === "pr-2") pr = 8;
	}
	const shell = el.closest<HTMLElement>("[data-workbench-shell]");
	if (
		containerWidth <= 320 &&
		cls.includes("issue-header") &&
		!cls.includes("mobile-header") &&
		!el.closest("dialog") &&
		Boolean(shell)
	) {
		pr = 8;
	}
	if (
		shell &&
		viewportWidth >= 768 &&
		isMacOsTauriDesktop() &&
		shell.getAttribute("data-rail-folded") === "true" &&
		!document.querySelector(".window-banner")
	) {
		const headerInset = 92 - 56;
		const isMainChatHdr = el.hasAttribute("data-chat-context-bar") && el.closest('[data-pane="main"]');
		const isWorkspace = el.matches("[data-workspace-header][data-top-left]");
		const isIssueHdr = cls.includes("issue-header") && !el.closest("dialog");
		const isDominantArtHdr =
			el.tagName === "HEADER" &&
			el.parentElement?.hasAttribute("data-artifacts-pane") &&
			(shell.getAttribute("data-layout") === "dominant" ||
				(el.parentElement.getAttribute("data-dominant") === "true" && Boolean(el.closest("[data-chat-artifacts-pane]"))));
		if (isMainChatHdr || isWorkspace || isIssueHdr || isDominantArtHdr) {
			pl = headerInset;
		} else if (
			el.parentElement?.hasAttribute("data-touch-compact") &&
			el.parentElement.firstElementChild === el &&
			(el.parentElement.parentElement?.hasAttribute("data-artifacts-library-list") ||
				el.parentElement.parentElement?.hasAttribute("data-branch-tree"))
		) {
			pl = headerInset - 12;
		} else if (
			el.tagName === "HEADER" &&
			el.parentElement?.hasAttribute("data-branch-conversation") &&
			el.closest('[data-chat-tree-open="false"]')
		) {
			pl = headerInset - 8;
		} else if (
			el.hasAttribute("data-kanban-toolbar") ||
			(el.tagName === "HEADER" &&
				(el.parentElement?.parentElement?.hasAttribute("data-resources-pane") ||
					el.parentElement?.parentElement?.hasAttribute("data-settings-page")))
		) {
			pl = headerInset - 20;
		}
	}
	return { pl, pr };
}

function readVerticalPadding(el: HTMLElement, viewportWidth: number): { pt: number; pb: number } {
	const cls = tokenList(el);
	let pt = 0;
	let pb = 0;
	for (const t of cls) {
		if (t === "py-1") { pt = 4; pb = 4; }
		else if (t === "py-1.5") { pt = 6; pb = 6; }
		else if (t === "py-2") { pt = 8; pb = 8; }
		else if (t === "py-3") { pt = 12; pb = 12; }
		else if (t === "p-2") { pt = 8; pb = 8; }
		else if (t === "p-3") { pt = 12; pb = 12; }
		else if (viewportWidth >= 640 && t === "sm:py-4") { pt = 16; pb = 16; }
		else if (t === "pt-1") pt = 4;
		else if (t === "pt-6") pt = 24;
		else if (viewportWidth >= 640 && t === "sm:pt-8") pt = 32;
		else if (t === "pt-[38px]") pt = 38;
		else if (t === "pb-2") pb = 8;
	}
	const inDesktopShell = viewportWidth >= 768 && Boolean(el.closest("[data-workbench-shell]"));
	if (inDesktopShell) {
		if (el.hasAttribute("data-board-page") || el.hasAttribute("data-resources-pane")) pt = 0;
		if (el.parentElement?.hasAttribute("data-settings-page")) pt = 0;
		if (el.hasAttribute("data-kanban-toolbar")) pt = viewportWidth >= 640 ? 16 : 12;
		if (el.tagName === "HEADER" && el.parentElement?.parentElement?.hasAttribute("data-settings-page")) {
			pt = viewportWidth >= 640 ? 32 : 24;
		}
		if (el.tagName === "HEADER" && el.parentElement?.parentElement?.hasAttribute("data-resources-pane")) pt = 16;
	}
	if (el.style.paddingTop) pt = parseFloat(el.style.paddingTop) || 0;
	if (el.style.paddingBottom) pb = parseFloat(el.style.paddingBottom) || 0;
	return { pt, pb };
}

function readGap(el: HTMLElement, containerWidth: number): number {
	const cls = tokenList(el);
	if (
		containerWidth <= 320 &&
		!el.closest("dialog") &&
		Boolean(el.closest("[data-workbench-shell]")) &&
		((cls.includes("issue-header") && !cls.includes("mobile-header")) || el.hasAttribute("data-issue-header-meta"))
	) {
		return 4;
	}
	for (const t of cls) {
		if (t === "gap-0.5") return 2;
		if (t === "gap-1" || t === "gap-x-1") return 4;
		if (t === "gap-1.5") return 6;
		if (t === "gap-2" || t === "gap-x-2") return 8;
		if (t === "gap-2.5") return 10;
		if (t === "gap-3") return 12;
	}
	return 0;
}

function estimateIntrinsicSize(el: Element, viewportWidth: number, containerWidth: number): { w: number; h: number } {
	if (!(el instanceof HTMLElement)) return { w: 14, h: 14 };
	const cls = tokenList(el);
	let h = 24;
	if (el.style.height) h = parseFloat(el.style.height) || h;
	else if (cls.includes("h-14") || cls.includes("min-h-14")) h = 56;
	else if (cls.includes("h-12") || cls.includes("min-h-12")) h = 48;
	else if (cls.includes("h-11") || cls.includes("size-11")) h = 44;
	else if (cls.includes("h-9") || cls.includes("size-9")) h = 36;
	else if (cls.includes("h-8") || cls.includes("size-8")) h = 32;
	else if (cls.includes("h-7") || cls.includes("size-7")) h = 28;
	else if (cls.includes("h-6") || cls.includes("size-6")) h = 24;
	else if (cls.includes("size-5")) h = 20;
	else if (cls.includes("size-4") || cls.includes("h-4")) h = 16;
	else if (cls.includes("size-3.5") || cls.includes("h-3.5")) h = 14;
	else if (cls.includes("size-3") || cls.includes("h-3")) h = 12;

	if (cls.includes("size-11")) return { w: 44, h: 44 };
	if (cls.includes("size-9")) return { w: 36, h: 36 };
	if (cls.includes("size-8") || (cls.includes("h-8") && cls.includes("w-8"))) return { w: 32, h: 32 };
	if (cls.includes("size-7") || (cls.includes("h-7") && cls.includes("w-7"))) return { w: 28, h: 28 };
	if (cls.includes("size-6")) return { w: 24, h: 24 };
	if (cls.includes("w-64") || cls.includes("sm:w-72")) return { w: viewportWidth >= 640 && cls.includes("sm:w-72") ? 288 : 256, h };
	if (el.hasAttribute("data-active-runtime-badge")) return { w: 148, h: 28 };
	if (el.hasAttribute("data-issue-blocker-pill")) return { w: 88, h: 24 };
	if (el.hasAttribute("data-issue-header-id")) return { w: 52, h: 24 };
	if (el.hasAttribute("data-collaboration-trigger")) return { w: 36, h: 28 };
	if (el.hasAttribute("data-chat-reopen") || el.hasAttribute("data-chat-overlay-toggle")) return { w: 112, h: 32 };
	if (cls.includes("chat-tabs")) return { w: 136, h: 32 };
	if (el.getAttribute("data-chat-tab")) return { w: 66, h: 28 };
	if (el.tagName === "INPUT") return { w: 140, h: Math.max(24, h) };

	const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, containerWidth));
	if (kids.length === 0) {
		const textLen = (el.textContent ?? "").trim().length;
		const { pl, pr } = readHorizontalPadding(el, viewportWidth, containerWidth);
		return { w: Math.min(220, Math.max(16, textLen * 11 + pl + pr + 8)), h };
	}
	const gap = readGap(el, containerWidth);
	const { pl, pr } = readHorizontalPadding(el, viewportWidth, containerWidth);
	const { pt, pb } = readVerticalPadding(el, viewportWidth);
	const childSizes = kids.map((c) => estimateIntrinsicSize(c, viewportWidth, containerWidth));
	const totalW = pl + pr + childSizes.reduce((s, c) => s + c.w, 0) + Math.max(0, kids.length - 1) * gap;
	const maxH = Math.max(h, pt + pb + childSizes.reduce((m, c) => Math.max(m, c.h), 0));
	return { w: totalW, h: maxH };
}

function installGeometricLayoutEngine(rootEl: HTMLElement, viewportWidth: number, viewportHeight = 800) {
	Object.defineProperty(window, "innerWidth", { configurable: true, value: viewportWidth });
	Object.defineProperty(window, "innerHeight", { configurable: true, value: viewportHeight });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: viewportWidth });
	Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: viewportHeight });

	const boxes = new Map<Element, Box>();
	const paintOrder: Element[] = [];

	function record(el: Element, box: Box) {
		boxes.set(el, box);
		paintOrder.push(el);
	}

	function layoutHorizontalFlex(el: HTMLElement, box: Box, containerWidth: number) {
		const cls = tokenList(el);
		const { pl, pr } = readHorizontalPadding(el, viewportWidth, containerWidth);
		const { pt, pb } = readVerticalPadding(el, viewportWidth);
		const gap = readGap(el, containerWidth);
		const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, containerWidth));
		const innerW = Math.max(0, box.width - pl - pr);
		const canWrap = el.style.flexWrap === "nowrap" ? false : cls.includes("flex-wrap") && !cls.includes("max-md:flex-nowrap");

		const items = kids.map((child) => {
			const cCls = tokenList(child);
			const cStyle = child instanceof HTMLElement ? child.style : undefined;
			const intrinsic = estimateIntrinsicSize(child, viewportWidth, containerWidth);
			const grow =
				cCls.includes("flex-1") || cCls.some((t) => t.startsWith("flex-[1_1_"))
					? 1
					: cStyle?.flex?.startsWith("1")
						? 1
						: 0;
			const shrink =
				cStyle?.flexShrink !== undefined && cStyle.flexShrink !== ""
					? Number(cStyle.flexShrink)
					: cStyle?.flex === "0 1 auto"
						? 1
						: cCls.includes("shrink-0")
							? 0
							: 1;
			const minW =
				cStyle?.minWidth === "0px" || cCls.includes("min-w-0") || cCls.includes("truncate")
					? 0
					: shrink === 0
						? intrinsic.w
						: Math.min(intrinsic.w, 32);
			return { child, cCls, intrinsic, grow, shrink, minW, w: intrinsic.w, h: intrinsic.h };
		});

		const totalGap = Math.max(0, items.length - 1) * gap;
		const naturalSum = items.reduce((s, it) => s + it.w, 0) + totalGap;

		if (canWrap && naturalSum > innerW && items.length > 1) {
			const rows: Array<typeof items> = [[]];
			let rowW = 0;
			for (const it of items) {
				const needed = rows[rows.length - 1]!.length === 0 ? it.w : rowW + gap + it.w;
				if (rows[rows.length - 1]!.length > 0 && needed > innerW) {
					rows.push([it]);
					rowW = it.w;
				} else {
					rows[rows.length - 1]!.push(it);
					rowW = needed;
				}
			}
			let curY = box.top + pt;
			const rowGap = 4;
			for (const row of rows) {
				const rowH = Math.max(28, ...row.map((it) => it.h));
				let curX = box.left + pl;
				for (const it of row) {
					const w = Math.min(innerW, it.w);
					const childTop = curY + Math.max(0, (rowH - it.h) / 2);
					layoutNode(it.child, { left: curX, top: childTop, width: w, height: it.h }, containerWidth);
					curX += w + gap;
				}
				curY += rowH + rowGap;
			}
			const computedH = Math.max(box.height, curY - rowGap + pb - box.top);
			boxes.set(el, { ...box, height: computedH });
			return computedH;
		}

		if (naturalSum > innerW) {
			let deficit = naturalSum - innerW;
			for (let pass = 0; pass < 3 && deficit > 0.01; pass += 1) {
				const shrinkables = items.filter((it) => it.shrink > 0 && it.w > it.minW);
				const weightSum = shrinkables.reduce((s, it) => s + it.shrink * (it.w - it.minW), 0);
				if (weightSum <= 0) break;
				for (const it of shrinkables) {
					const share = (deficit * (it.shrink * (it.w - it.minW))) / weightSum;
					const delta = Math.min(it.w - it.minW, share);
					it.w -= delta;
					deficit -= delta;
				}
			}
		} else if (naturalSum < innerW) {
			const growSum = items.reduce((s, it) => s + it.grow, 0);
			if (growSum > 0) {
				const extra = innerW - naturalSum;
				for (const it of items) {
					if (it.grow > 0) it.w += (extra * it.grow) / growSum;
				}
			}
		}

		const fixedH = el.style.height ? parseFloat(el.style.height) : 0;
		const contentH = Math.max(...items.map((it) => it.h), 24);
		const finalH = fixedH > 0 ? fixedH : Math.max(box.height, pt + pb + contentH);
		boxes.set(el, { ...box, height: finalH });

		const usedW = items.reduce((s, it) => s + it.w, 0) + totalGap;
		const leftover = Math.max(0, innerW - usedW);
		const justifyBetween = cls.includes("justify-between") && items.length > 1;
		const justifyCenter = cls.includes("justify-center");
		const justifyEnd = cls.includes("justify-end");
		const autoMarginIdx = items.findIndex((it) => it.cCls.includes("ml-auto"));

		let curX = box.left + pl + (justifyCenter ? leftover / 2 : justifyEnd ? leftover : 0);
		items.forEach((it, idx) => {
			if (idx === autoMarginIdx && leftover > 0) curX += leftover;
			const innerBandH = Math.max(0, finalH - pt - pb);
			const childH = it.cCls.includes("h-full") ? innerBandH : Math.min(it.h, Math.max(it.h, innerBandH));
			const childTop = box.top + pt + Math.max(0, (innerBandH - childH) / 2);
			layoutNode(it.child, { left: curX, top: childTop, width: it.w, height: childH }, containerWidth);
			curX += it.w + gap + (justifyBetween && autoMarginIdx < 0 && idx < items.length - 1 ? leftover / (items.length - 1) : 0);
		});
		return finalH;
	}

	function layoutNode(el: Element, box: Box, containerWidth: number): number {
		if (isHiddenForViewport(el, viewportWidth, containerWidth)) return 0;
		record(el, box);
		if (!(el instanceof HTMLElement)) return box.height;

		const cls = tokenList(el);
		const nextContainerW = cls.includes("[container-type:inline-size]") ? box.width : containerWidth;

		if (el.hasAttribute("data-workbench-shell") && el.style.gridTemplateColumns) {
			const cols = parseGridColumns(el.style.gridTemplateColumns, box.width);
			const panes = Array.from(el.children).filter(
				(c) =>
					!isHiddenForViewport(c, viewportWidth, nextContainerW) &&
					(c.hasAttribute("data-pane") || c.hasAttribute("data-collaboration-drawer")),
			);
			let x = box.left;
			panes.forEach((pane, idx) => {
				const colW = cols[idx] ?? 0;
				if (colW > 0) layoutNode(pane, { left: x, top: box.top, width: colW, height: box.height }, colW);
				x += colW;
			});
			return box.height;
		}

		if (el.hasAttribute("data-pane")) {
			const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, box.width));
			let curY = box.top;
			for (const child of kids) {
				if (child.getAttribute("role") === "separator") {
					record(child, { left: box.left, top: box.top, width: 4, height: box.height });
					continue;
				}
				const cCls = tokenList(child);
				if (cCls.includes("self-end")) {
					const sz = estimateIntrinsicSize(child, viewportWidth, box.width);
					const h = layoutHorizontalFlex(child as HTMLElement, { left: box.left + box.width - sz.w, top: curY, width: sz.w, height: sz.h }, box.width);
					curY += h;
				} else {
					const h = layoutNode(child, { left: box.left, top: curY, width: box.width, height: Math.max(0, box.height - (curY - box.top)) }, box.width);
					curY += h;
				}
			}
			return box.height;
		}

		if (el.hasAttribute("data-artifacts-library-page") && viewportWidth >= 768) {
			const list = el.querySelector<HTMLElement>(":scope > [data-artifacts-library-list]");
			const preview = el.querySelector<HTMLElement>(":scope > [data-artifacts-library-preview]");
			const listW = Math.min(356, Math.max(224, nextContainerW * 0.4 - 64));
			if (list) layoutNode(list, { left: box.left, top: box.top, width: listW, height: box.height }, listW);
			if (preview) layoutNode(preview, { left: box.left + listW, top: box.top, width: Math.max(0, box.width - listW), height: box.height }, Math.max(0, box.width - listW));
			return box.height;
		}

		if (el.hasAttribute("data-conversations-page")) {
			const pad = viewportWidth >= 768 ? 8 : 0;
			const gap = 8;
			const innerW = Math.max(0, box.width - pad * 2);
			const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, innerW));
			const tree = kids.find((c) => c.hasAttribute("data-branch-tree"));
			const summary = kids.find((c) => c.hasAttribute("data-branch-summary-pane"));
			const col = kids.find((c) => c.hasAttribute("data-conversation-column"));
			const treeW = tree ? (viewportWidth >= 768 && innerW >= 604 ? 276 : innerW) : 0;
			const summaryW = summary ? 304 : 0;
			let curX = box.left + pad;
			if (tree) {
				layoutNode(tree, { left: curX, top: box.top, width: treeW, height: box.height - pad }, innerW);
				curX += treeW + gap;
			}
			if (col) {
				const colW = Math.max(0, box.left + box.width - pad - curX - (summary ? summaryW + gap : 0));
				if (colW > 0) layoutNode(col, { left: curX, top: box.top, width: colW, height: box.height - pad }, innerW);
				curX += colW + gap;
			}
			if (summary) {
				layoutNode(summary, { left: curX, top: box.top, width: summaryW, height: box.height - pad }, innerW);
			}
			return box.height;
		}

		if (el.hasAttribute("data-chat-page-shell")) {
			const vertical = viewportWidth < 1024 && Boolean(el.querySelector(":scope > [data-branch-view]"));
			const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, box.width));
			if (vertical) {
				const nav = kids.find((c) => c.hasAttribute("data-branch-view"));
				let curY = box.top;
				if (nav) {
					const h = layoutHorizontalFlex(nav as HTMLElement, { left: box.left, top: curY, width: box.width, height: 36 }, box.width);
					curY += h;
				}
				for (const k of kids) {
					if (k === nav) continue;
					layoutNode(k, { left: box.left, top: curY, width: box.width, height: Math.max(0, box.height - (curY - box.top)) }, box.width);
				}
				return box.height;
			}
			const hasSplit = kids.length === 2;
			if (hasSplit) {
				const leftW = Math.max(380, Math.round(box.width * 0.46));
				layoutNode(kids[0]!, { left: box.left, top: box.top, width: leftW, height: box.height }, leftW);
				layoutNode(kids[1]!, { left: box.left + leftW, top: box.top, width: Math.max(0, box.width - leftW), height: box.height }, Math.max(0, box.width - leftW));
				return box.height;
			}
			if (kids.length === 1) {
				layoutNode(kids[0]!, box, box.width);
				return box.height;
			}
		}

		const isHorizontalBar =
			el.hasAttribute("data-topbar") ||
			el.hasAttribute("data-offline-banner") ||
			el.hasAttribute("data-inbox-header") ||
			el.hasAttribute("data-chat-context-bar") ||
			el.hasAttribute("data-issue-sticky-header") ||
			el.hasAttribute("data-kanban-toolbar") ||
			el.hasAttribute("data-settings-toc") ||
			el.hasAttribute("data-branch-view") ||
			((cls.includes("flex") || cls.includes("inline-flex")) && !cls.includes("flex-col"));

		if (isHorizontalBar) {
			const minH = el.style.height
				? parseFloat(el.style.height)
				: cls.includes("h-14") || cls.includes("min-h-14")
					? 56
					: cls.includes("h-12") || cls.includes("min-h-12")
						? 48
						: cls.includes("h-11")
							? 44
							: box.height;
			return layoutHorizontalFlex(el, { ...box, height: minH }, nextContainerW);
		}

		const { pl, pr } = readHorizontalPadding(el, viewportWidth, nextContainerW);
		const { pt, pb } = readVerticalPadding(el, viewportWidth);
		const gap = cls.includes("space-y-6") ? 24 : cls.includes("space-y-2") ? 8 : readGap(el, nextContainerW);
		let innerLeft = box.left + pl;
		let innerW = Math.max(0, box.width - pl - pr);
		if (cls.includes("max-w-5xl") && innerW > 1024) {
			innerLeft += (innerW - 1024) / 2;
			innerW = 1024;
		}
		const kids = Array.from(el.children).filter((c) => !isHiddenForViewport(c, viewportWidth, innerW));
		if (kids.length === 0) return box.height;

		if (el.hasAttribute("data-conversation-column") && !el.querySelector("[data-branch-conversation]")) {
			const card = kids[0]!;
			const cardH = 72;
			const cardW = Math.min(360, innerW);
			layoutNode(card, { left: innerLeft + (innerW - cardW) / 2, top: box.top + Math.max(80, (box.height - cardH) / 2), width: cardW, height: cardH }, innerW);
			return box.height;
		}

		let curY = box.top + pt;
		kids.forEach((child, idx) => {
			const cCls = tokenList(child);
			const remainingH = Math.max(40, box.top + box.height - pb - curY);
			const est = estimateIntrinsicSize(child, viewportWidth, innerW);
			const childInitialH = cCls.includes("flex-1") || cCls.includes("h-full") ? remainingH : est.h;
			const usedH = layoutNode(child, { left: innerLeft, top: curY, width: innerW, height: childInitialH }, innerW);
			curY += usedH + (idx < kids.length - 1 ? gap : 0);
		});
		const totalH = cls.includes("flex-1") || cls.includes("h-full") ? box.height : Math.max(box.height, curY + pb - box.top);
		boxes.set(el, { ...box, height: totalH });
		return totalH;
	}

	layoutNode(rootEl, { left: 0, top: 0, width: viewportWidth, height: viewportHeight }, viewportWidth);

	const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return toDomRect(boxes.get(this) ?? { left: 0, top: 0, width: 0, height: 0 });
	});

	const hitAt = (x: number, y: number): Element | null => {
		for (let i = paintOrder.length - 1; i >= 0; i -= 1) {
			const el = paintOrder[i]!;
			if (!el.isConnected) continue;
			const cls = tokenList(el);
			if (cls.includes("pointer-events-none")) continue;
			const b = boxes.get(el);
			if (!b || b.width <= 0 || b.height <= 0) continue;
			if (x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height) return el;
		}
		return null;
	};

	Object.defineProperty(document, "elementFromPoint", {
		configurable: true,
		value: hitAt,
	});

	return {
		hitAt,
		rectOf: (el: Element) => toDomRect(boxes.get(el) ?? { left: 0, top: 0, width: 0, height: 0 }),
		restore: () => rectSpy.mockRestore(),
	};
}

function sampleTopDragBand(width: number, y = 18) {
	const points: Array<{ x: number; hit: Element | null; draggable: boolean; interactive: boolean }> = [];
	for (let x = 96; x <= width - 16; x += 24) {
		const hit = document.elementFromPoint(x, y);
		const interactive = Boolean(hit?.closest(INTERACTIVE_SELECTOR));
		const draggable = Boolean(hit?.hasAttribute("data-tauri-drag-region"));
		points.push({ x, hit, draggable, interactive });
	}
	return points;
}

function assertTrafficLightSafeZone(root: ParentNode, y = 18) {
	for (let x = 12; x < 92; x += 16) {
		const hit = document.elementFromPoint(x, y);
		const interactive = hit?.closest(INTERACTIVE_SELECTOR) ?? null;
		expect(interactive, `unexpected interactive control at traffic-light zone (${x}, ${y})`).toBeNull();
	}
	for (const ctrl of Array.from(root.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR))) {
		expect(ctrl.hasAttribute("data-tauri-drag-region")).toBe(false);
	}
}

describe("macOS Overlay top-band drag regions and narrow four-pane single-line issue header", () => {
	let container: HTMLDivElement;
	let root: Root;
	let restoreFetch: (() => void) | null = null;
	const origPlatformDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
	const origUserAgentDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent");

	function mockRuntimeEnv(opts: { tauri: boolean; platform: string; userAgent: string }) {
		const w = window as unknown as Record<string, unknown>;
		if (opts.tauri) {
			w.__TAURI_INTERNALS__ = { invoke: vi.fn() };
		} else {
			delete w.__TAURI_INTERNALS__;
			delete w.__TAURI__;
		}
		delete document.documentElement.dataset.leafPlatform;
		Object.defineProperty(navigator, "platform", { configurable: true, value: opts.platform });
		Object.defineProperty(navigator, "userAgent", { configurable: true, value: opts.userAgent });
	}

	function createFixtureFetch() {
		return vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/")) {
				return jsonRes({
					id: "I101",
					title: "桌面顶栏拖拽与窄栏对齐验证",
					state: "open",
					status: "doing",
					priority: 1,
					updatedAt: 1_700_000_000_000,
					body: "验证四栏预览下的报告加载与顶栏单行对齐。",
					artifactTabs: [
						{
							id: "art-report-md",
							kind: "md",
							label: "验证报告.md",
							path: "deliverables/I101/report.md",
							updatedAt: 1_700_000_000_000,
						},
					],
					replies: [],
					history: [],
				});
			}
			if (url.includes("/api/artifacts")) {
				return jsonRes({
					items: [
						{
							id: "art-report-md",
							kind: "md",
							name: "report.md",
							label: "顶栏几何验证报告",
							path: "deliverables/I101/report.md",
							rawPath: "deliverables/I101/report.md",
							issueId: "I101",
							issueTitle: "桌面顶栏拖拽与窄栏对齐验证",
							updatedAt: 1_700_000_000_000,
						},
					],
					hasMore: false,
				});
			}
			if (url.includes("/api/settings")) {
				return jsonRes({
					ok: true,
					models: ["claude-sonnet-4-5"],
					settings: {
						rootRuntime: "claude-cli",
						projectRuntime: "claude-cli",
						"model.root": "claude/claude-sonnet-4-5",
						workspaceDir: "/workspace/demo-app",
					},
				});
			}
			if (url.includes("/api/resources")) {
				return jsonRes({
					ok: true,
					sampledAt: 1_700_000_000_000,
					verdict: { level: "healthy", label: "运行平稳", culprit: null },
					brief: {
						host: {
							hostname: "workstation-local",
							cpuCores: 8,
							cpuPct: { value: 18, limit: 100 },
							ramPct: { value: 42, limit: 100 },
							ramUsedGb: { value: 13.4, limit: 32 },
							diskPct: { value: 35, limit: 100 },
							diskUsedGb: { value: 175, limit: 500 },
							diskEstDaysRemaining: { value: 120, limit: null },
						},
						workers: [],
					},
				});
			}
			if (url.includes("/api/agents/worker-alpha/rounds")) {
				return jsonRes({
					rounds: [],
					workerMessages: [{ ref: "brief", from: "root", inboxKind: "delegate", text: "执行顶栏热区采样" }],
				});
			}
			if (url.includes("/api/agents")) {
				return jsonRes({ actors: [] });
			}
			return jsonRes({ ok: true, items: [], issues: [] });
		}) as unknown as typeof fetch;
	}

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		resetReadingMemory(true);
		writeUi("railCollapsed", false);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(createFixtureFetch());
		restoreFetch = () => fetchSpy.mockRestore();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		restoreFetch?.();
		restoreFetch = null;
		localStorage.clear();
		coldCache.clear();
		resetReadingMemory(true);
		const w = window as unknown as Record<string, unknown>;
		delete w.__TAURI_INTERNALS__;
		delete w.__TAURI__;
		delete document.documentElement.dataset.leafPlatform;
		if (origPlatformDesc) Object.defineProperty(navigator, "platform", origPlatformDesc);
		if (origUserAgentDesc) Object.defineProperty(navigator, "userAgent", origUserAgentDesc);
	});

	it("marks deepest blank flex containers draggable across all desktop ChatHeaderBar, TopBar, and OfflineBanner variants without blocking buttons", () => {
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});

		const onTheme = vi.fn();
		const onCmdK = vi.fn();
		const onDockTab = vi.fn();
		const onExpand = vi.fn();
		const onCollapse = vi.fn();
		const onOpenSettings = vi.fn();
		const store = new SyncStore();
		store.setConnectionStatus("offline");

		const runtime = {
			configured: true,
			runtimeMode: "claude-cli" as const,
			runtimeLabel: "Claude Code",
			modelLabel: "claude-sonnet-4-5",
			displayLabel: "Claude Code · claude-sonnet-4-5",
			isLocalCli: true,
		};

		act(() => {
			root.render(
				<div className="flex flex-col">
					<TopBar theme="light" store={store} onThemeChange={onTheme} onOpenCommandPalette={onCmdK} />
					<OfflineBanner store={store} />
					<ChatHeaderBar
						minimalHeader={false}
						issueTag={null}
						issueTitle=""
						title="主对话"
						activeRuntime={runtime}
						onOpenSettings={onOpenSettings}
						headerTrailing={<button type="button" data-trailing-action="">协作</button>}
					/>
					<ChatHeaderBar
						minimalHeader
						hasContextIssue
						activeDockTab="issue"
						onDockTabChange={onDockTab}
						issueTag="#I101"
						issueTitle="工单标题"
						title="主对话"
						activeRuntime={runtime}
						onOpenSettings={onOpenSettings}
						onExpand={onExpand}
						onCollapseDock={onCollapse}
					/>
					<ChatHeaderBar
						minimalHeader
						hasContextIssue
						activeDockTab="issue"
						onDockTabChange={onDockTab}
						issueTag="#I101"
						issueTitle="全屏展开对话标题"
						title="主对话"
						activeRuntime={runtime}
						onOpenSettings={onOpenSettings}
						onExpand={onExpand}
						expanded
						onCollapseDock={onCollapse}
					/>
					<ChatHeaderBar
						minimalHeader
						mobileMode
						hasContextIssue
						onMobileSegmentChange={() => {}}
						issueTag="#I101"
						issueTitle="移动端工单"
						title="主对话"
					/>
				</div>,
			);
		});

		const engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			// TopBar: traffic-light inset preserved (x < 80 has zero buttons), middle & trailing wrapper hit drag region
			const topbar = container.querySelector<HTMLElement>("[data-topbar]")!;
			const topRect = engine.rectOf(topbar);
			expect(topbar.className).toContain("pl-[80px]");
			expect(engine.hitAt(480, topRect.top + 20)?.hasAttribute("data-tauri-drag-region")).toBe(true);
			const trailingGroup = topbar.querySelector<HTMLElement>(":scope > div")!;
			expect(trailingGroup.hasAttribute("data-tauri-drag-region")).toBe(true);
			assertTrafficLightSafeZone(topbar, topRect.top + 20);

			act(() => {
				topbar.querySelector<HTMLButtonElement>("[data-theme-toggle]")!.click();
				topbar.querySelector<HTMLButtonElement>("[data-cmd-k]")!.click();
			});
			expect(onTheme).toHaveBeenCalledWith("dark");
			expect(onCmdK).toHaveBeenCalledTimes(1);

			// OfflineBanner: top padding (100, bannerTop + 4) hits outer banner directly; inner flex-1 text span also carries drag region
			const banner = container.querySelector<HTMLElement>("[data-offline-banner]")!;
			const bannerRect = engine.rectOf(banner);
			expect(engine.hitAt(100, bannerRect.top + 4)).toBe(banner);
			expect(banner.hasAttribute("data-tauri-drag-region")).toBe(true);
			const bannerBlankHit = engine.hitAt(520, bannerRect.top + bannerRect.height / 2);
			expect(bannerBlankHit?.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(banner.querySelector("svg")?.getAttribute("class")).toContain("pointer-events-none");
			expect(banner.querySelector("button")?.hasAttribute("data-tauri-drag-region")).toBe(false);

			// All 3 desktop ChatHeaderBar variants expose data-tauri-drag-region on deepest blank inner flex wrappers
			const headers = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-context-bar]"));
			expect(headers).toHaveLength(4);
			for (const hdr of headers.slice(0, 3)) {
				const r = engine.rectOf(hdr);
				const midHit = engine.hitAt(560, r.top + r.height / 2);
				expect(midHit).not.toBeNull();
				expect(midHit?.closest(INTERACTIVE_SELECTOR)).toBeNull();
				expect(midHit?.hasAttribute("data-tauri-drag-region")).toBe(true);
			}

			// Interactive tabs and controls inside docked & expanded ChatHeaderBar remain drag-free and clickable
			act(() => {
				headers[1]!.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click();
				headers[1]!.querySelector<HTMLButtonElement>("[data-chat-expand]")!.click();
				headers[1]!.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click();
				headers[2]!.querySelector<HTMLButtonElement>("[data-chat-expand]")!.click();
			});
			expect(onDockTab).toHaveBeenCalledWith("main");
			expect(headers[1]!.querySelector("[data-chat-expand]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(headers[2]!.hasAttribute("data-chat-expanded-header")).toBe(true);
			expect(onExpand).toHaveBeenCalledTimes(2);
			expect(onCollapse).toHaveBeenCalledTimes(1);

			// Mobile ChatHeaderBar must never emit data-tauri-drag-region
			const mobileHdr = headers[3]!;
			expect(mobileHdr.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(mobileHdr.querySelectorAll("[data-tauri-drag-region]")).toHaveLength(0);
		} finally {
			engine.restore();
		}
	});

	it("restores y=18 top-band drag coverage across primary /chat and /issue tabbed and fullscreen layouts at 960px and 1440px", async () => {
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});

		const fetchImpl = createFixtureFetch();
		const issue = makeIssue({
			id: "I101",
			title: "四栏工作台顶栏拖拽热区验证",
			status: "doing",
			state: "open",
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [
				{
					id: "art-report-md",
					kind: "md",
					label: "验证报告.md",
					path: "deliverables/I101/report.md",
					updatedAt: 1_700_000_000_000,
				},
			],
		});
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				openIssues: [issue, makeIssue({ id: "I100", title: "前置任务", status: "doing", state: "open" })],
				issueDeps: [{ id: "dep-1", blockerId: "I100", blockedId: "I101", kind: "blocks" }],
			}),
		);
		const cache = new ColdCache();

		// 1. 960px standalone /chat (folded rail -> InboxRail drops below y=38, main ChatHeaderBar owns top band)
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="chat"
					selectedIssueId={null}
					viewportWidth={960}
					standaloneMainChatPanel={(ctx) => (
						<ChatPane
							store={store}
							messages={[]}
							title="主对话"
							centered
							fetchImpl={fetchImpl}
							onOpenSettings={() => {}}
							headerTrailing={ctx.collaborationTrigger}
						/>
					)}
				/>,
			);
		});
		await flushMicrotasks();

		let engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-rail-folded")).toBe("true");
			assertTrafficLightSafeZone(container);
			const samples = sampleTopDragBand(960);
			const dragPoints = samples.filter((p) => p.draggable);
			expect(dragPoints.length).toBeGreaterThanOrEqual(10);
			for (const pt of samples) {
				if (!pt.interactive && pt.hit?.closest("[data-chat-context-bar]") && !pt.hit.hasAttribute("data-chat-binding-label")) {
					expect(pt.draggable).toBe(true);
				}
			}
		} finally {
			engine.restore();
		}

		const renderIssueWorkbench = (viewportWidth: number) => (
			<WorkbenchShell
				store={store}
				activeNav="overview"
				selectedIssueId="I101"
				viewportWidth={viewportWidth}
				artifactsHasChrome
				issueDetailPanel={(ctx) => (
					<IssueDetailPane
						issueId="I101"
						backLabel="主对话"
						onClose={() => {}}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onOpenArtifacts={ctx.openArtifacts}
						collaborationSlot={ctx.collaborationTrigger}
						headerTrailing={!ctx.artifactsOpen ? ctx.chatReopenTrigger : undefined}
					/>
				)}
				artifactsPanel={(ctx) => (
					<ArtifactsPane
						issue={ctx.selectedIssue}
						issueId="I101"
						tabs={ctx.artifactTabs}
						activeTabId={ctx.activeArtifactTab?.id ?? null}
						isDominant={ctx.paneState.mode === "dominant" || !ctx.canToggleDominant}
						visible={ctx.artifactsOpen}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onSelectTab={ctx.activateArtifactTab}
						onCloseTab={ctx.closeArtifactTab}
						onToggleDominant={ctx.canToggleDominant ? ctx.toggleDominantMode : undefined}
						onReturnToIssue={ctx.returnToIssue}
						onClose={ctx.closeAllArtifacts}
						headerTrailing={ctx.chatReopenTrigger}
					/>
				)}
				chatPanel={(ctx) => (
					<ChatPane
						store={store}
						messages={[]}
						selectedIssue={ctx.selectedIssue ?? null}
						issueId="I101"
						title="主对话"
						minimalHeader
						dockedTabs
						fetchImpl={fetchImpl}
						onCollapseDock={ctx.onCollapseDock}
					/>
				)}
			/>
		);

		act(() => {
			root.render(renderIssueWorkbench(1440));
		});
		await flushUntil(() => !!container.querySelector("[data-workspace-header][data-tauri-drag-region]"));

		// 3-pane check at 1440px
		engine = installGeometricLayoutEngine(container, 1440, 900);
		try {
			assertTrafficLightSafeZone(container);
			const issueHdr = container.querySelector<HTMLElement>("[data-workspace-header]")!;
			expect(issueHdr.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(container.querySelector("[data-workspace-header] [role=tablist]")?.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(container.querySelector("[data-workspace-actions]")?.hasAttribute("data-tauri-drag-region")).toBe(true);
			const samples3Pane = sampleTopDragBand(1440);
			expect(samples3Pane.filter((p) => p.draggable).length).toBeGreaterThanOrEqual(20);
		} finally {
			engine.restore();
		}

		const artifactTab: WireArtifactTab = {
			id: "art-report-md",
			kind: "md",
			label: "验证报告.md",
			path: "deliverables/I101/report.md",
		};
		let capturedOpenArtifacts: ((tabs: readonly WireArtifactTab[]) => void) | undefined;
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="overview"
					selectedIssueId="I101"
					viewportWidth={1440}
					artifactsHasChrome
					issueDetailPanel={(ctx) => {
						capturedOpenArtifacts = ctx.openArtifacts;
						return (
							<IssueDetailPane
								issueId="I101"
								backLabel="主对话"
								onClose={() => {}}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
								onOpenArtifacts={ctx.openArtifacts}
								collaborationSlot={ctx.collaborationTrigger}
								headerTrailing={!ctx.artifactsOpen ? ctx.chatReopenTrigger : undefined}
							/>
						);
					}}
					artifactsPanel={(ctx) => (
						<ArtifactsPane
							issue={ctx.selectedIssue}
							issueId="I101"
							tabs={ctx.artifactTabs}
							activeTabId={ctx.activeArtifactTab?.id ?? null}
							isDominant={ctx.paneState.mode === "dominant" || !ctx.canToggleDominant}
							visible={ctx.artifactsOpen}
							store={store}
							cache={cache}
							fetchImpl={fetchImpl}
							onSelectTab={ctx.activateArtifactTab}
							onCloseTab={ctx.closeArtifactTab}
							onToggleDominant={ctx.canToggleDominant ? ctx.toggleDominantMode : undefined}
							onReturnToIssue={ctx.returnToIssue}
							onClose={ctx.closeAllArtifacts}
							headerTrailing={ctx.chatReopenTrigger}
						/>
					)}
					chatPanel={(ctx) => (
						<ChatPane
							store={store}
							messages={[]}
							selectedIssue={ctx.selectedIssue ?? null}
							issueId="I101"
							title="主对话"
							minimalHeader
							dockedTabs
							fetchImpl={fetchImpl}
							onCollapseDock={ctx.onCollapseDock}
						/>
					)}
				/>,
			);
		});
		await flushMicrotasks();
		act(() => {
			capturedOpenArtifacts?.([artifactTab]);
		});
		await flushUntil(() => !!container.querySelector('[data-workspace-header] > [role="tablist"][data-tauri-drag-region]'));

		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-rail-folded")).toBe("false");

		engine = installGeometricLayoutEngine(container, 1440, 900);
		try {
			assertTrafficLightSafeZone(container);
			const artHeader = container.querySelector<HTMLElement>("[data-workspace-header]")!;
			const artTablist = container.querySelector<HTMLElement>('[data-workspace-header] > [role="tablist"]')!;
			expect(artHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(artTablist.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(artTablist.querySelector('[role="tab"]')?.hasAttribute("data-tauri-drag-region")).toBe(false);

			const samples4Pane = sampleTopDragBand(1440);
			expect(samples4Pane.filter((p) => p.draggable).length).toBeGreaterThanOrEqual(10);
		} finally {
			engine.restore();
		}

		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click();
		});
		await flushUntil(() => !!container.querySelector("[data-stage-controls][data-tauri-drag-region]"));

		engine = installGeometricLayoutEngine(container, 1440, 900);
		try {
			expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("collapsed");
			const reopenBtn = container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!;
			expect(reopenBtn.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(container.querySelector("[data-stage-controls]")?.hasAttribute("data-tauri-drag-region")).toBe(true);
			const samplesCollapsed = sampleTopDragBand(1440);
			expect(samplesCollapsed.filter((p) => p.draggable).length).toBeGreaterThanOrEqual(12);
		} finally {
			engine.restore();
		}

		act(() => container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click());
		await flushMicrotasks();
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("dock");
		expect(container.querySelector("[data-tab-id=issue]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
	});

	it("exposes top-band drag regions across secondary views (/board, /artifacts, /settings, /resources, /conversations, /chat/:actorId) and excludes modals & non-macOS hosts", async () => {
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});

		const fetchImpl = createFixtureFetch();
		const issue = makeIssue({
			id: "I101",
			title: "二级页顶栏拖拽热区校验",
			status: "doing",
			state: "open",
			hasArtifacts: true,
			artifactCount: 1,
		});
		const issueTwo = makeIssue({
			id: "I102",
			title: "关联协作工单",
			status: "todo",
			state: "open",
			assigneeId: "worker-alpha",
		});
		const workerActor: WireActor = {
			id: "worker-alpha",
			name: "顶栏几何巡检项目",
			kind: "project",
			status: "running",
			issueId: "I101",
			model: "claude-sonnet-4-5",
			updatedAt: 1_700_000_000_000,
		};
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: 1_700_000_000_000 },
					workerActor,
				],
				openIssues: [issue, issueTwo],
			}),
		);
		const cache = new ColdCache();

		// 1. /board at 960px + modal exclusion check (dialog IssueHeaderBar must NOT become a drag region)
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="board"
					viewportWidth={960}
					stageContent={
						<section data-board-page="" className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-bg p-3 text-ink sm:px-5 sm:py-4">
							<KanbanBoard store={store} fetchImpl={fetchImpl} onSelectIssue={() => {}} />
							<dialog open>
								<IssueHeaderBar
									issueId="I101"
									isModal
									backLabel="看板"
									onClose={() => {}}
									stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: ["I102"] }}
									effectiveIssue={issue}
									store={store}
								/>
							</dialog>
						</section>
					}
				/>,
			);
		});
		await flushMicrotasks();

		let engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			const toolbar = container.querySelector<HTMLElement>("[data-kanban-toolbar]")!;
			expect(toolbar.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(engine.rectOf(toolbar).top).toBe(0);
			const blankBoardHit = engine.hitAt(740, 18);
			expect(blankBoardHit).toBe(toolbar);
			expect(blankBoardHit?.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(container.querySelector("[data-kanban-search]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(container.querySelector("[data-kanban-new-issue]")?.hasAttribute("data-tauri-drag-region")).toBe(false);

			// Modal IssueHeaderBar inside dialog must never get window drag attributes or forced 56px style
			const modalHdr = container.querySelector<HTMLElement>("dialog [data-issue-sticky-header]")!;
			expect(modalHdr.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(modalHdr.style.height).toBe("");
		} finally {
			engine.restore();
		}

		// 2. /artifacts library page at 960px (with preview header + flex-1 h2, and empty preview state)
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="artifacts"
					viewportWidth={960}
					stageContent={<ArtifactsLibraryPage store={store} cache={cache} fetchImpl={fetchImpl} onOpenIssue={() => {}} />}
				/>,
			);
		});
		await flushUntil(() => !!container.querySelector("[data-artifacts-library-preview] > header[data-tauri-drag-region]"));

		engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			const previewHeader = container.querySelector<HTMLElement>("[data-artifacts-library-preview] > header")!;
			const previewTitle = container.querySelector<HTMLElement>("[data-artifacts-library-preview] > header h2")!;
			expect(previewHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(previewTitle.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(sampleTopDragBand(960).filter((p) => p.draggable).length).toBeGreaterThanOrEqual(12);
			assertTrafficLightSafeZone(container);
		} finally {
			engine.restore();
		}

		// Empty /artifacts state -> [data-artifacts-preview-empty] carries drag region
		const emptyCache = new ColdCache();
		const emptyArtifactsFetch = vi.fn(async () => jsonRes({ items: [], hasMore: false })) as unknown as typeof fetch;
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="artifacts"
					viewportWidth={960}
					stageContent={<ArtifactsLibraryPage store={store} cache={emptyCache} fetchImpl={emptyArtifactsFetch} />}
				/>,
			);
		});
		await flushUntil(() => !!container.querySelector("[data-artifacts-preview-empty][data-tauri-drag-region]"));
		expect(container.querySelector("[data-artifacts-preview-empty]")?.hasAttribute("data-tauri-drag-region")).toBe(true);

		// 3. /settings at 1440px -> top header & sticky TOC carry drag region, outer scroll container stays drag-free
		const onBack = vi.fn();
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="settings"
					viewportWidth={1440}
					stageContent={<SettingsPage onBack={onBack} onOpenResources={() => {}} fetchImpl={fetchImpl} />}
				/>,
			);
		});
		await flushUntil(
			() =>
				!!container.querySelector("[data-settings-page] > div > header[data-tauri-drag-region]") &&
				!!container.querySelector("[data-settings-toc][data-tauri-drag-region]"),
		);

		engine = installGeometricLayoutEngine(container, 1440, 900);
		try {
			const settingsPage = container.querySelector<HTMLElement>("[data-settings-page]")!;
			const settingsHdr = container.querySelector<HTMLElement>("[data-settings-page] > div > header")!;
			const settingsToc = container.querySelector<HTMLElement>("[data-settings-toc]")!;
			expect(settingsPage.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(settingsHdr.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(settingsToc.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(engine.rectOf(settingsHdr).top).toBe(0);
			expect(sampleTopDragBand(1440).filter((p) => p.draggable).length).toBeGreaterThanOrEqual(30);
			expect(container.querySelector("[data-settings-toc-item]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-back]")!.click();
			});
			expect(onBack).toHaveBeenCalledTimes(1);
		} finally {
			engine.restore();
		}

		// 4. /resources at 960px -> top header carries drag region across y=18
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="resources"
					viewportWidth={960}
					stageContent={<ResourcesPane store={store} fetchImpl={fetchImpl} onBack={onBack} />}
				/>,
			);
		});
		await flushUntil(() => !!container.querySelector("[data-resources-pane] > div > header[data-tauri-drag-region]"));

		engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			const resHdr = container.querySelector<HTMLElement>("[data-resources-pane] > div > header")!;
			expect(resHdr.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(engine.rectOf(resHdr).top).toBe(0);
			expect(sampleTopDragBand(960).filter((p) => p.draggable).length).toBeGreaterThanOrEqual(20);
			expect(container.querySelector("[data-resources-back]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
		} finally {
			engine.restore();
		}

		// 5. /conversations empty column at 960px -> [data-conversation-column] carries drag region, then cleans up when actor mounts
		localStorage.setItem("leaf.chat.treeOpen", "true");
		localStorage.setItem("leaf.chat.issuesOpen", "true");
		const renderBranch = (ctx: ConversationContext) => (
			<BranchConversation
				key={ctx.actor.id}
				actor={ctx.actor}
				issues={ctx.issues}
				store={store}
				centered
				headerLeading={ctx.headerLeading}
				headerTrailing={ctx.headerTrailing}
				headerExtra={ctx.issueStrip}
				onOpenIssue={ctx.onOpenIssue}
			/>
		);

		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav={null}
					viewportWidth={960}
					stageContent={
						<div data-chat-page-shell="" className="flex h-full min-h-0 flex-1 overflow-hidden">
							<ConversationsPage
								actorId={null}
								store={store}
								onSelectActor={() => {}}
								onOpenIssue={() => {}}
								renderConversation={renderBranch}
							/>
						</div>
					}
				/>,
			);
		});
		await flushUntil(() => !!container.querySelector("[data-conversation-column][data-tauri-drag-region]"));

		engine = installGeometricLayoutEngine(container, 960, 800);
		try {
			const convCol = container.querySelector<HTMLElement>("[data-conversation-column]")!;
			expect(convCol.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(sampleTopDragBand(960).filter((p) => p.draggable).length).toBeGreaterThanOrEqual(24);
		} finally {
			engine.restore();
		}

		// Switch to active /chat/worker-alpha at 1440px (with multi-issue summary pane open) -> [data-conversation-column] drops drag attr, headers gain it
		act(() => {
			store.hydrate(
				makeBootstrap({
					actors: [
						{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: 1_700_000_000_000 },
						workerActor,
						{ ...workerActor, id: "worker-beta", kind: "worker", parentId: "worker-alpha", projectId: "worker-alpha", issueId: "I102" },
					],
					openIssues: [issue, issueTwo],
				}),
			);
			root.render(
				<WorkbenchShell
					store={store}
					activeNav={null}
					viewportWidth={1440}
					stageContent={
						<div data-chat-page-shell="" className="flex h-full min-h-0 flex-1 overflow-hidden">
							<ConversationsPage
								actorId="worker-alpha"
								store={store}
								onSelectActor={() => {}}
								onOpenIssue={() => {}}
								renderConversation={renderBranch}
							/>
						</div>
					}
				/>,
			);
		});
		await flushUntil(() => {
			const conv = container.querySelector<HTMLElement>("[data-conversation-column]");
			return conv?.hasAttribute("data-tauri-drag-region") === false && Boolean(container.querySelector("[data-branch-conversation] > header[data-tauri-drag-region]"));
		});

		engine = installGeometricLayoutEngine(container, 1440, 900);
		try {
			const convCol = container.querySelector<HTMLElement>("[data-conversation-column]")!;
			expect(convCol.hasAttribute("data-tauri-drag-region")).toBe(false);
			expect(container.querySelector("[data-branch-conversation] > header")?.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(container.querySelector("[data-branch-summary] > header")?.hasAttribute("data-tauri-drag-region")).toBe(true);
			expect(sampleTopDragBand(1440).filter((p) => p.draggable).length).toBeGreaterThanOrEqual(24);
			assertTrafficLightSafeZone(container);
		} finally {
			engine.restore();
		}

		// 6. Switching to Windows/Linux/web or mobile (<768px) removes every shell-managed drag attribute cleanly
		for (const env of [
			{ tauri: true, platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", width: 1440 },
			{ tauri: true, platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)", width: 1440 },
			{ tauri: false, platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", width: 1440 },
			{ tauri: true, platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", width: 390 },
		]) {
			mockRuntimeEnv(env);
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						activeNav="resources"
						viewportWidth={env.width}
						stageContent={<ResourcesPane store={store} fetchImpl={fetchImpl} />}
					/>,
				);
			});
			await flushMicrotasks();
			expect(container.querySelectorAll("[data-tauri-drag-region]")).toHaveLength(0);
		}
	});

	it("keeps the issue actions and preview toolbar in one 56px row beside docked chat", async () => {
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});

		const stageW = 1176 - 56 - 360;
		localStorage.setItem("leaf.pref.artifactRatio", String(maxArtifactSplitRatio(stageW)));

		const fetchImpl = createFixtureFetch();
		const blockedIssue = makeIssue({
			id: "I101",
			title: "窄四栏带前置阻塞胶囊顶栏不折行验证",
			status: "doing",
			state: "open",
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [
				{
					id: "art-report-md",
					kind: "md",
					label: "验证报告.md",
					path: "deliverables/I101/report.md",
					updatedAt: 1_700_000_000_000,
				},
			],
		});
		const blockerTarget = makeIssue({
			id: "I100",
			title: "前置依赖工单",
			status: "doing",
			state: "open",
		});
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				openIssues: [blockedIssue, blockerTarget],
				issueDeps: [{ id: "dep-1", blockerId: "I100", blockedId: "I101", kind: "blocks" }],
			}),
		);
		const cache = new ColdCache();
		const onSelectIssue = vi.fn();
		let openArtifactsFn: ((tabs: readonly WireArtifactTab[]) => void) | undefined;

		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					activeNav="overview"
					selectedIssueId="I101"
					viewportWidth={1176}
					artifactsHasChrome
					onSelectIssue={onSelectIssue}
					issueDetailPanel={(ctx) => {
						openArtifactsFn = ctx.openArtifacts;
						return (
							<IssueDetailPane
								issueId="I101"
								backLabel="主对话"
								onClose={() => {}}
								onSelectIssue={onSelectIssue}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
								onOpenArtifacts={ctx.openArtifacts}
								collaborationSlot={ctx.collaborationTrigger}
							/>
						);
					}}
					artifactsPanel={(ctx) => (
						<ArtifactsPane
							issue={ctx.selectedIssue}
							issueId="I101"
							tabs={ctx.artifactTabs}
							activeTabId={ctx.activeArtifactTab?.id ?? null}
							isDominant={false}
							visible={ctx.artifactsOpen}
							store={store}
							cache={cache}
							fetchImpl={fetchImpl}
							onClose={ctx.closeAllArtifacts}
							onToggleDominant={ctx.toggleDominantMode}
						/>
					)}
					chatPanel={(ctx) => (
						<ChatPane
							store={store}
							messages={[]}
							selectedIssue={ctx.selectedIssue ?? null}
							issueId="I101"
							title="主对话"
							minimalHeader
							dockedTabs
							fetchImpl={fetchImpl}
							onCollapseDock={ctx.onCollapseDock}
						/>
					)}
				/>,
			);
		});
		await flushMicrotasks();

		act(() => {
			openArtifactsFn?.([
				{
					id: "art-report-md",
					kind: "md",
					label: "验证报告.md",
					path: "deliverables/I101/report.md",
				},
			]);
		});
		await flushMicrotasks();

		const header = container.querySelector<HTMLElement>("[data-workspace-header]")!;
		expect(container.querySelector("[data-artifacts-pane] > header")).toBeNull();
		expect(header.querySelector("[data-artifact-more]")).not.toBeNull();
		act(() => header.querySelector<HTMLButtonElement>('[data-tab-id="issue"]')!.click());
		const engine = installGeometricLayoutEngine(container, 1176, 800);
		try {
			const issueHdr = container.querySelector<HTMLElement>("[data-workspace-header]")!;
			expect(issueHdr).toBe(header);
			expect(container.querySelector(".issue-header")).toBeNull();
			expect(issueHdr.querySelector('[data-issue-header-id]')).not.toBeNull();
			const actions = issueHdr.querySelector<HTMLElement>("[data-workspace-actions]")!;
			const blockerPill = actions.querySelector<HTMLButtonElement>("[data-issue-blocker-pill]")!;
			const moreBtn = actions.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!;
			expect(actions.querySelector('button[aria-label^="返回"]')).not.toBeNull();
			expect(blockerPill.style.flexShrink).toBe("1");
			const chatHdr = container.querySelector<HTMLElement>("[data-chat-context-bar]")!;
			expect(engine.rectOf(issueHdr).height).toBe(56);
			expect(engine.rectOf(chatHdr).height).toBe(56);

			// Blocker pill and "..." menu button remain interactive
			act(() => {
				blockerPill.click();
				moreBtn.click();
			});
			expect(onSelectIssue).toHaveBeenCalledWith("I100");
			expect(issueHdr.querySelector("[data-issue-more-menu]")).not.toBeNull();
		} finally {
			engine.restore();
		}
	});

	it("keeps standard ChatHeaderBar single-row 56px with unclipped controls at 360px narrow dock width", () => {
		const onCollapse = vi.fn();
		const onOpenSettings = vi.fn();
		const onTrailing = vi.fn();
		act(() => {
			root.render(
				<ChatHeaderBar
					minimalHeader
					issueTag={null}
					issueTitle=""
					title="主对话"
					onCollapseDock={onCollapse}
					onOpenSettings={onOpenSettings}
					headerTrailing={<button type="button" data-narrow-trailing="" onClick={onTrailing} className="inline-flex h-8 shrink-0 items-center px-2">主动推进</button>}
					activeRuntime={{
						configured: true,
						runtimeMode: "claude-cli",
						runtimeLabel: "Claude Code",
						modelLabel: "claude-sonnet-4-5",
						displayLabel: "Claude Code · claude-sonnet-4-5",
						isLocalCli: true,
					}}
				/>,
			);
		});

		const engine = installGeometricLayoutEngine(container, 360, 800);
		try {
			const header = container.querySelector<HTMLElement>("[data-chat-context-bar]")!;
			const badge = header.querySelector<HTMLButtonElement>("[data-active-runtime-badge]")!;
			const trailing = header.querySelector<HTMLButtonElement>("[data-narrow-trailing]")!;
			const collapseBtn = header.querySelector<HTMLButtonElement>("[data-chat-collapse]")!;

			const hdrRect = engine.rectOf(header);
			expect(hdrRect.height).toBe(56);
			for (const btn of [badge, trailing, collapseBtn]) {
				const r = engine.rectOf(btn);
				expect(r.width).toBeGreaterThan(0);
				expect(r.left).toBeGreaterThanOrEqual(hdrRect.left);
				expect(r.right).toBeLessThanOrEqual(hdrRect.right + 0.5);
				expect(r.bottom).toBeLessThanOrEqual(hdrRect.bottom + 0.5);
			}
			expect(engine.rectOf(badge).right).toBeLessThanOrEqual(engine.rectOf(trailing).left + 0.5);
			expect(engine.rectOf(trailing).right).toBeLessThanOrEqual(engine.rectOf(collapseBtn).left + 0.5);
		} finally {
			engine.restore();
		}
	});
});
