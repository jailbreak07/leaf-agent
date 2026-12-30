import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { readStorage, writeStorage } from "@/core/state/drafts.ts";
import { modKeyLabel } from "@/core/state/platform.ts";
import { useHintVisible } from "@/ui/ContextualHint.tsx";
import "@/styles/components.css";

const storageKey = "leaf.onboarding.tour.v1";
const composer = '[data-unified-composer="main"]';
const targets = [
	[composer],
	['[data-inbox-tab="pending"]', '[data-mobile-nav-tab="overview"]', "[data-inbox-expand]"],
	["[data-rail-search]", "[data-cmd-k]", "[data-inbox-expand]"],
];

function visibleAnchor(step: number) {
	for (const selector of targets[step]!) {
		for (const el of document.querySelectorAll<HTMLElement>(selector)) {
			if (el.closest('[inert],[aria-hidden="true"]')) continue;
			const rect = el.getBoundingClientRect();
			if (rect.width && rect.height && rect.bottom > 0 && rect.right > 0 && rect.left < innerWidth && rect.top < innerHeight) return el;
		}
	}
	return null;
}

function position(panel: HTMLElement, anchor: HTMLElement, step: number) {
	const rect = anchor.getBoundingClientRect();
	const gap = 12, width = panel.offsetWidth;
	const right = anchor.closest("[data-inbox-rail]")?.getBoundingClientRect().right ?? rect.right;
	const beside = step > 0 && innerWidth >= 768 && right + width + 2 * gap <= innerWidth;
	const above = rect.top > innerHeight - rect.bottom;
	const room = beside ? innerHeight : Math.max(rect.top, innerHeight - rect.bottom);
	panel.style.maxHeight = Math.max(0, room - 2 * gap) + "px";
	const height = panel.offsetHeight;
	const clamp = (n: number, max: number) => Math.max(gap, Math.min(n, max - gap));
	const x = beside ? right + gap : (rect.left + rect.right - width) / 2;
	const y = beside ? rect.top - gap : above ? rect.top - height - gap : rect.bottom + gap;
	panel.style.left = clamp(x, innerWidth - width) + "px";
	panel.style.top = clamp(y, innerHeight - height) + "px";
}

export default function LocalOnboardingTour() {
	const [seen, setSeen] = useState(() => readStorage(storageKey) === "1");
	return seen ? null : <FirstVisit onComplete={() => setSeen(true)} />;
}

function FirstVisit({ onComplete }: { onComplete: () => void }) {
	// Reserve the first chat visit for the tour. Skipping must not immediately show another tip.
	const visible = useHintVisible("tour");
	const [step, setStep] = useState(0);
	const recorded = useRef(false);
	const card = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		const panel = card.current;
		if (!panel) return;
		const record = () => {
			if (!recorded.current) recorded.current = writeStorage(storageKey, "1");
		};
		const dismiss = () => { record(); setStep(-1); };
		const onKey = (event: KeyboardEvent) => {
			if (event.key === " " && event.target instanceof Node && panel.contains(event.target)) return;
			if (event.key === "Escape" || event.isComposing || (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)) dismiss();
		};
		const onInput = (event: Event) => {
			if (event.target instanceof Element && event.target.closest(composer)) dismiss();
		};
		let target: HTMLElement | null = null;
		const update = () => {
			const next = visibleAnchor(step);
			if (target !== next) {
				if (target) { resize?.unobserve(target); delete target.dataset.tourTarget; }
				target = next;
				if (target) { resize?.observe(target); target.dataset.tourTarget = ""; }
			}
			panel.hidden = !target;
			if (!target) return;
			// A draft can arrive while the lazy chunk or the composer is mounting.
			if (step === 0 && target.querySelector("textarea")?.value) { dismiss(); return; }
			position(panel, target, step);
			record();
		};
		const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
		resize?.observe(panel);
		const changes = new MutationObserver(() => { if (!target?.isConnected) update(); });
		changes.observe(document.body, { subtree: true, childList: true });
		window.addEventListener("resize", update);
		window.addEventListener("scroll", update, true);
		document.addEventListener("keydown", onKey, true);
		document.addEventListener("input", onInput, true);
		document.addEventListener("compositionstart", onInput, true);
		update();
		return () => {
			if (target) delete target.dataset.tourTarget;
			resize?.disconnect();
			changes.disconnect();
			window.removeEventListener("resize", update);
			window.removeEventListener("scroll", update, true);
			document.removeEventListener("keydown", onKey, true);
			document.removeEventListener("input", onInput, true);
			document.removeEventListener("compositionstart", onInput, true);
		};
	}, [step, visible]);

	if (!visible || step < 0) return null;
	const touchViewport = typeof window !== "undefined" && typeof window.matchMedia === "function" &&
		window.matchMedia("(max-width: 767px), (pointer: coarse)").matches;
	const messages = [
		"直接说你想做的事，复杂任务会自动拆给后台并行推进。",
		"需要你拍板或查阅的交付成果，都会安静收在这里。",
		touchViewport
			? "随时点顶部搜索按钮查找全局工单、交付物与导入的旧会话。"
			: `随时按 ${modKeyLabel()}K 搜全局工单、交付物与导入的旧会话。`,
	];
	const last = step === messages.length - 1;
	return createPortal(
		<aside ref={card} data-local-onboarding-tour="" data-step={step + 1} className="local-tour">
			<div aria-live="polite" aria-atomic="true">
				<span className="text-caption num-tabular text-faint">{step + 1} / {messages.length}</span>
				<p className="mt-1 text-meta leading-relaxed">{messages[step]}</p>
			</div>
			<div className="mt-3 flex items-center justify-end gap-2">
				{!last && <button type="button" className="text-muted hover:text-ink" onClick={() => setStep(-1)}>跳过</button>}
				<button type="button" className="bg-selected text-ink hover:bg-active" onClick={() => last ? onComplete() : setStep(step + 1)}>
					{last ? "知道了" : "下一步"}
				</button>
			</div>
		</aside>, document.body,
	);
}
