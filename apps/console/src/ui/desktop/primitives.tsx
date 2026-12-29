import { Check, ChevronDown, Info, Lock, Monitor, Play, Plug, RefreshCw, Search, Shield, Terminal, TriangleAlert } from "lucide-react";
/** Shared calm-editorial primitives. All colour comes from Console semantic tokens via desktop CSS. */
import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "@/core/desktop-format.ts";

type DotTone = "mono" | "ok" | "amber" | "red" | "muted";

export function StatusDot({ tone, pulse = false, label }: { tone: DotTone; pulse?: boolean; label?: string }) {
	return (
		<span
			className="ldk-dot"
			data-tone={tone}
			data-pulse={pulse ? "true" : undefined}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
		/>
	);
}

type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "info" | "accent";

export function Badge({
	tone = "neutral",
	className,
	children,
	...rest
}: HTMLAttributes<HTMLSpanElement> & {
	tone?: BadgeTone;
	children: ReactNode;
	[key: `data-${string}`]: string | undefined;
}) {
	return (
		<span {...rest} className={cx("ldk-badge", className)} data-tone={tone}>
			{children}
		</span>
	);
}

export function Button({
	children,
	onClick,
	variant = "secondary",
	disabled,
	type = "button",
	ariaLabel,
	className,
	busy,
	...rest
}: {
	children: ReactNode;
	onClick?: () => void;
	variant?: "primary" | "secondary" | "ghost" | "danger" | "quiet-danger";
	disabled?: boolean;
	type?: "button" | "submit";
	ariaLabel?: string;
	className?: string;
	busy?: boolean;
	[key: `data-${string}`]: string | undefined;
}) {
	return (
		<button
			{...rest}
			type={type}
			className={cx("ldk-btn", className)}
			data-variant={variant}
			disabled={disabled || busy}
			aria-busy={busy || undefined}
			aria-label={ariaLabel}
			onClick={onClick}
		>
			{children}
		</button>
	);
}

export function Notice({
	tone = "neutral",
	title,
	children,
	action,
	role,
	...rest
}: {
	tone?: BadgeTone;
	title?: ReactNode;
	children?: ReactNode;
	action?: ReactNode;
	role?: "alert" | "status";
	[key: `data-${string}`]: string | undefined;
}) {
	return (
		<div {...rest} className="ldk-notice" data-tone={tone} role={role}>
			<div className="ldk-notice-body">
				{title ? <p className="ldk-notice-title">{title}</p> : null}
				{children ? <div className="ldk-notice-text">{children}</div> : null}
			</div>
			{action ? <div className="ldk-notice-action">{action}</div> : null}
		</div>
	);
}

const icons = {
	shield: Shield, lock: Lock, check: Check, refresh: RefreshCw, terminal: Terminal, plug: Plug,
	play: Play, alert: TriangleAlert, search: Search, monitor: Monitor, info: Info, chevron: ChevronDown,
};

export function Icon({ name, size = 16, className }: { name: keyof typeof icons; size?: number; className?: string }) {
	const Glyph = icons[name];
	return <Glyph className={cx("ldk-icon", className)} size={size} strokeWidth={1.5} aria-hidden="true" focusable="false" />;
}
