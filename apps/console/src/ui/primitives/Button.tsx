import { cx } from "@/core/state/utils.ts";
import type { ButtonHTMLAttributes, Ref } from "react";

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md" | "lg" | "icon";
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> { variant?: ButtonVariant; size?: ButtonSize; loading?: boolean; ref?: Ref<HTMLButtonElement>; }

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-sig text-sig-ink border border-sig shadow-xs hover:bg-sig-hover active:bg-sig-active",
  secondary: "bg-sheet text-ink border border-input-edge shadow-xs hover:bg-well hover:border-edge active:bg-active",
  ghost: "bg-transparent text-ink-2 border border-transparent hover:bg-hover hover:text-ink active:bg-active",
  danger: "bg-danger text-sheet border border-danger shadow-xs hover:opacity-90 active:opacity-80",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-caption gap-1.5 rounded-sm",
  md: "h-8 min-h-8 px-3 text-meta gap-1.5 rounded-sm",
  lg: "h-9 min-h-9 px-4 text-meta gap-2 rounded-sm",
  icon: "h-7 w-7 p-0 justify-center rounded-sm",
};

export function Button({ variant = "secondary", size = "md", loading = false, disabled, type = "button", className, children, ref, ...rest }: ButtonProps) {
  return <button ref={ref} type={type} disabled={disabled || loading} aria-busy={loading || undefined}
    className={cx(
      "inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-colors select-none",
      "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
      "disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none",
      VARIANT_CLASSES[variant], SIZE_CLASSES[size], className,
    )} {...rest}>
    {loading && <span aria-hidden="true" className="inline-block h-3.5 w-3.5 rounded-pill border-2 border-current border-t-transparent animate-spin" />}
    {children}
  </button>;
}
