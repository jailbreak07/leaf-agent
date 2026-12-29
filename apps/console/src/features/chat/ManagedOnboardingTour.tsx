import { ArrowLeft, Play } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { getHintScopeKey, subscribeHintScope } from "@/core/state/hint-scope.ts";
import { readLocal, saveLocal } from "@/core/state/ui-prefs.ts";
import { trapTabFocus } from "@/core/state/utils.ts";
import { MANAGED_TOUR_STYLES } from "./managed-tour-styles.ts";
import "@/styles/components.css";

export function ManagedOnboardingTour() {
	useEffect(() => {
		const style = document.createElement("style"); style.dataset.managedTourStyles = ""; style.textContent = MANAGED_TOUR_STYLES; document.head.append(style);
		return () => style.remove();
	}, []);
	const epoch = useSyncExternalStore(subscribeHintScope, getHintScopeKey, getHintScopeKey);
	return epoch ? <AccountTour key={epoch} storageKey={`leaf.managed_tour.${epoch}.v1`} /> : null;
}

const steps = [
	{
		targets: ['[data-unified-composer="main"]'],
		title: "多件事直接连着交代",
		body: "不用等上一句回完，随时继续发新任务、传文件或贴截图。后台会自动拆给擅长不同领域的模型并行处理，关掉网页也不会停。",
	},
	{
		targets: ['[data-inbox-tab="pending"]', '[data-mobile-nav-tab="overview"]', "[data-inbox-expand]"],
		title: "出结果或要拍板，都会收进「待处理」",
		body: "耗时任务跑出报告、或者遇到需要你做决定的选择题时，会自动汇总到这里，点开就能看成品、直接回复意见。",
	},
	{
		targets: ["[data-autopilot-trigger]"],
		title: "积攒了多条待办，点「主动推进」自动清完",
		body: "手头事多时开启主动推进，助手会按优先级在后台连续把待办逐个做完，全部收口后再叫你验收。",
	},
];

const margin = 12, gap = 16, pad = 7;
const clamp = (value: number, end: number) => Math.max(margin, Math.min(value, end - margin));

function position(step: number, card: HTMLElement, ring: HTMLElement) {
	const w = window.innerWidth, h = window.innerHeight;
	const width = card.offsetWidth;
	for (const selector of steps[step]!.targets) {
		for (const target of document.querySelectorAll<HTMLElement>(selector)) {
			if (target.closest('[inert],[aria-hidden="true"]')) continue;
			const rect = target.getBoundingClientRect();
			if (!rect.width || !rect.height || rect.right <= 0 || rect.left >= w || rect.bottom <= 0 || rect.top >= h) continue;
			const left = Math.max(0, rect.left - pad), right = Math.min(w, rect.right + pad);
			const top = Math.max(0, rect.top - pad), bottom = Math.min(h, rect.bottom + pad);
			Object.assign(ring.style, { left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px" });

			// Let short landscape windows scroll the card within the available side.
			const beside = step === 1 && w >= 768 && right + gap + width + margin <= w;
			const above = top > h - bottom;
			const room = beside ? h - 2 * margin : Math.max(top, h - bottom) - gap - margin;
			card.style.maxHeight = Math.max(0, room) + "px";
			const x = beside ? right + gap : step === 2 ? right - width : (left + right - width) / 2;
			const y = beside ? top : above ? top - gap - card.offsetHeight : bottom + gap;
			card.style.left = clamp(x, w - width) + "px";
			card.style.top = clamp(y, h - card.offsetHeight) + "px";
			return target;
		}
	}
	// A temporarily unavailable control must never leave the user stuck behind the mask.
	card.style.maxHeight = h - 2 * margin + "px";
	card.style.left = (w - width) / 2 + "px";
	card.style.top = (h - card.offsetHeight) / 2 + "px";
	return null;
}

function Spotlight({ onClose }: { onClose: () => void }) {
	const [step, setStep] = useState(0);
	const dialog = useRef<HTMLDialogElement>(null), ring = useRef<HTMLDivElement>(null), card = useRef<HTMLDivElement>(null);
	const next = useRef<HTMLButtonElement>(null);
	const titleId = useId(), bodyId = useId();
	useLayoutEffect(() => {
		const el = dialog.current!;
		if (el.showModal) el.showModal(); else el.setAttribute("open", "");
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.isComposing) {
				event.preventDefault();
				event.stopPropagation();
				onClose();
			} else trapTabFocus(el, event);
		};
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("keydown", onKey, true);
			el.close?.();
		};
	}, [onClose]);

	useLayoutEffect(() => {
		const panel = card.current!, hole = ring.current!;
		let target: HTMLElement | null = null;
		const update = () => {
			const anchor = position(step, panel, hole);
			hole.hidden = !anchor;
			if (anchor === target) return;
			if (target) observer?.unobserve(target);
			if (anchor) observer?.observe(anchor);
			target = anchor;
		};
		const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
		observer?.observe(panel);
		update();
		panel.scrollTop = 0;
		next.current?.focus({ preventScroll: true });
		// The shell can replace the desktop rail with mobile navigation mid-tour.
		const changes = new MutationObserver(() => {
			if (!target?.isConnected) update();
		});
		changes.observe(document.body, { childList: true, subtree: true });
		window.addEventListener("resize", update);
		window.addEventListener("scroll", update, true);
		return () => {
			observer?.disconnect();
			changes.disconnect();
			window.removeEventListener("resize", update);
			window.removeEventListener("scroll", update, true);
		};
	}, [step]);

	const { title, body } = steps[step]!, last = step === steps.length - 1;
	return createPortal(
		<dialog ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId}
			data-managed-onboarding-tour="" data-step={step + 1} className="fixed inset-0 z-50 overflow-hidden bg-transparent text-left text-ink"
			onCancel={event => { event.preventDefault(); onClose(); }}>
			<div ref={ring} data-managed-tour-cutout="" aria-hidden="true" />
			<div ref={card} data-managed-tour-card="" className="absolute overflow-y-auto overscroll-contain">
				<div aria-live="polite" aria-atomic="true">
					<div className="tour-progress">
						<span>{step + 1} / {steps.length}</span>
						{steps.map((item, index) => <i key={item.title} aria-hidden="true" data-current={index === step} />)}
					</div>
					<h3 id={titleId}>{title}</h3>
					<p id={bodyId}>{body}</p>
				</div>
				<div className="tour-actions">
					<button type="button" onClick={onClose}>跳过引导</button>
					{step > 0 && <button type="button" onClick={() => setStep(step - 1)}>上一步</button>}
					<button ref={next} type="button" onClick={last ? onClose : () => setStep(step + 1)}>
						{last ? "开始使用" : "下一步"}<ArrowLeft aria-hidden="true" size={14} />
					</button>
				</div>
			</div>
		</dialog>, document.body,
	);
}

function AccountTour({ storageKey }: { storageKey: string }) {
	const [open, setOpen] = useState(() => readLocal(storageKey) !== "1");
	const close = useCallback(() => {
		saveLocal(storageKey, "1");
		setOpen(false);
	}, [storageKey]);
	return <>
		<button type="button" data-managed-tour-replay="" onClick={() => setOpen(true)}>
			<Play size={11} fill="currentColor" aria-hidden="true" />查看功能引导
		</button>
		{open && <Spotlight onClose={close} />}
	</>;
}
