import type { SkinId, ThemeMode } from "@/core/protocol/types.ts";
import type { UiPref } from "@leaf/platform/ui-prefs";
import { readUi, subscribeUi, writeUi } from "@/core/state/ui-prefs.ts";
import { useEffect, useSyncExternalStore } from "react";
import { resolveEffectiveTheme } from "@/core/state/platform.ts";

export type FontSizeScale = "sm" | "md" | "lg";

export const FONT_SIZE_OPTIONS: readonly { id: FontSizeScale; label: string }[] = [{ id: "sm", label: "小" }, { id: "md", label: "标准" }, { id: "lg", label: "大" }];
export const SKIN_OPTIONS: readonly { id: SkinId; label: string }[] = [
	{ id: "estuary", label: "河口实墨 Estuary" },
	{ id: "linen", label: "温润暖纸 Linen" },
	{ id: "slate", label: "纯粹中性 Slate" },
	{ id: "iris", label: "靛蓝 Iris" },
];
export const THEME_OPTIONS: readonly { id: ThemeMode; label: string }[] = [{ id: "light", label: "浅色" }, { id: "dark", label: "深色" }, { id: "system", label: "跟随系统" }];

export const applySkin = (skin: SkinId) => { document.documentElement.dataset.skin = skin; writeUi("skin", skin); };
export const useUi = <K extends UiPref>(k: K) => useSyncExternalStore(subscribeUi, () => readUi(k), () => readUi(k));
export function useAppearance() {
	const theme = useUi("theme"), skin = useUi("skin"), fontSize = useUi("fontSize");
	useEffect(() => {
		const data = document.documentElement.dataset, apply = () => { data.theme = resolveEffectiveTheme(theme); };
		data.skin = skin; if (fontSize === "md") delete data.fontSize; else data.fontSize = fontSize;
		apply();
		const mq = theme === "system" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
		mq?.addEventListener?.("change", apply);
		return () => mq?.removeEventListener?.("change", apply);
	}, [theme, skin, fontSize]);
	return { skin, theme, fontSize };
}
