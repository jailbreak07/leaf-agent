import type { SVGProps } from "react";
import source from "../../assets/leaf/symbol-small.svg?raw";

const VIEW_BOX = /viewBox="([^"]+)"/.exec(source)?.[1] ?? "-360 18 850 982";
const LEAF_PATHS: readonly string[] = [...source.matchAll(/ d="([^"]+)"/g)].map((m) => m[1] ?? "");
interface LeafMarkProps extends SVGProps<SVGSVGElement> { className?: string; }

export function LeafMark({ className = "h-6", "aria-hidden": ariaHidden, "aria-label": ariaLabel, ...rest }: LeafMarkProps) {
  const isDecorative = ariaHidden === true || ariaHidden === "true";
  return <svg viewBox={VIEW_BOX} fill="currentColor" role="img" aria-hidden={ariaHidden}
    aria-label={isDecorative ? ariaLabel : (ariaLabel ?? "Leaf Agent")}
    data-leaf-mark="true" className={`w-auto shrink-0 ${className}`.trim()} {...rest}>
    <title>Leaf Agent</title>
    {LEAF_PATHS.map((d) => <path key={d.slice(0, 24)} d={d} />)}
  </svg>;
}
