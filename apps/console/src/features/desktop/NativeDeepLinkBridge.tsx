import { useEffect, useRef } from "react";
import { applyConsoleDeepLinkNavigation, subscribeDesktopDeepLinks, type ResolvedDesktopDeepLink } from "@/data/desktop/deep-link.ts";

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (channel: string, handler: (payload: unknown) => void) => Promise<() => void>;

interface NativeDeepLinkBridgeProps {
	invoke?: TauriInvoke | null;
	listen?: TauriListen | null;
	/** Optional custom handler; defaults to safe SPA Console navigation (`applyConsoleDeepLinkNavigation`). */
	onDeepLink?: (resolved: ResolvedDesktopDeepLink) => void;
}

/**
 * Headless native deep-link consumer mounted inside desktop Console overlays.
 * Listens for `leaf-desktop://deep-link` and drains queued cold-start / early `single_instance`
 * links via `leaf_desktop_take_pending_deep_links`, routing them safely into the running UI.
 */
export function NativeDeepLinkBridge({ invoke, listen, onDeepLink }: NativeDeepLinkBridgeProps = {}) {
	const onDeepLinkRef = useRef(onDeepLink);
	onDeepLinkRef.current = onDeepLink;

	useEffect(() => {
		return subscribeDesktopDeepLinks({
			invoke,
			listen,
			onDeepLink: (resolved) => {
				if (onDeepLinkRef.current) {
					onDeepLinkRef.current(resolved);
					return;
				}
				applyConsoleDeepLinkNavigation(resolved);
			},
		});
	}, [invoke, listen]);

	return null;
}
