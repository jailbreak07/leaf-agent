import { confirmRouteLeave, formatAppLocation, HOME_LOCATION, parseAppLocation, readNavOrigin, type AppLocation, type NavOrigin } from "@/core/state/app-route.ts";
import { useCallback, useEffect, useRef, useState } from "react";

interface RouterSnapshot { location: AppLocation; origin: NavOrigin; index: number; }
interface NavigateOptions { replace?: boolean; origin?: NavOrigin; hash?: string; }

const nativeIndex = () => (window as Window & { navigation?: { currentEntry?: NavigationHistoryEntry } }).navigation?.currentEntry?.index;

function readSnapshot(): RouterSnapshot {
	const { location, canonical } = parseAppLocation(window.location.pathname, window.location.search, window.location.hash);
	if (canonical) window.history.replaceState(window.history.state, "", canonical);
	const index = nativeIndex() ?? window.history.state?.leafIndex ?? 0;
	return { location, origin: readNavOrigin(window.history.state), index };
}

export function useAppRouter() {
	const [snap, setSnap] = useState<RouterSnapshot>(readSnapshot);
	const committedRef = useRef(snap);
	const publish = useCallback((next: RouterSnapshot) => { committedRef.current = next; setSnap(next); }, []);
	const bypassPopGuardRef = useRef(false);
	useEffect(() => {
		let restoring: { resume?: () => void } | undefined;
		const onPop = (event: PopStateEvent) => {
			if (restoring) {
				const { resume } = restoring;
				restoring = undefined;
				resume?.();
				return;
			}
			const current = committedRef.current;
			// Desktop deep links push a null state and dispatch popstate themselves.
			if (!event.isTrusted && window.history.state == null && nativeIndex() == null) window.history.replaceState({ leafIndex: current.index + 1 }, "");
			const next = readSnapshot(), delta = next.index - current.index || -1; // Back for unindexed history
			const replay = () => { bypassPopGuardRef.current = true; window.history.go(delta); };
			const proceed = () => { if (restoring) restoring.resume = replay; else replay(); };
			if (bypassPopGuardRef.current || confirmRouteLeave(next.location, current.location, proceed)) {
				bypassPopGuardRef.current = false;
				publish(next);
				return;
			}
			// popstate already moved the cursor. Undo that traversal before replaying on discard.
			restoring = {};
			window.history.go(-delta);
		};
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, [publish]);
	const navigate = useCallback((next: AppLocation, opts: NavigateOptions = {}) => {
		const path = formatAppLocation(next), here = currentPath(), hash = opts.hash ? (opts.hash[0] === "#" ? opts.hash : "#" + opts.hash) : "";
		const commit = () => {
			const replace = opts.replace || path === here, origin = opts.origin ?? (replace ? readNavOrigin(window.history.state) : {});
			const state = nativeIndex() == null ? { ...origin, leafIndex: committedRef.current.index + (replace ? 0 : 1) } : origin;
			if (replace) window.history.replaceState(state, "", path + hash); else window.history.pushState(state, "", path + hash);
			publish(readSnapshot());
			if (hash) window.dispatchEvent(new Event("hashchange"));
		};
		if ((path !== here || hash) && !confirmRouteLeave(hash ? ({ ...next, hash } as AppLocation) : next, committedRef.current.location, commit)) return;
		commit();
	}, [publish]);
	const back = useCallback((fallback: AppLocation) => {
		const cur = committedRef.current.location, here = currentPath();
		const origin = readNavOrigin(window.history.state).origin;
		const originLoc = origin ? parseAppLocation(origin).location : null;
		const sameSecondary = (loc: AppLocation) => cur.tab === loc.tab && (cur.tab === "settings" || cur.tab === "resources");
		const distinctOrigin = Boolean(originLoc && formatAppLocation(originLoc) !== here && !sameSecondary(originLoc));
		const idx = nativeIndex() ?? (typeof window.history.state?.leafIndex === "number" ? window.history.state.leafIndex : null);
		if (distinctOrigin && window.history.length > 1 && (idx === null || idx > 0)) {
			const commit = () => { bypassPopGuardRef.current = true; window.history.back(); };
			if (confirmRouteLeave(originLoc!, cur, commit)) commit();
			return;
		}
		const target = formatAppLocation(fallback) === here || sameSecondary(fallback) ? HOME_LOCATION : fallback;
		navigate(target);
	}, [navigate]);
	return { location: snap.location, origin: snap.origin, navigate, back };
}

export const currentPath = (): string => `${window.location.pathname}${window.location.search}`;
