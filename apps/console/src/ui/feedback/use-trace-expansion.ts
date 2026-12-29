import { toggleSetItem } from "@/core/state/utils.ts";
import { useCallback, useState } from "react";

/** Shared expansion state for TurnTraceBlock rows, step groups, and step detail cards. */
export function useTraceExpansion() {
	const [openTraces, setOpenTraces] = useState<ReadonlySet<string>>(() => new Set()), [openTraceGroups, setOpenTraceGroups] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map()), [openTraceSteps, setOpenTraceSteps] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map());
	const toggleNested = (p: ReadonlyMap<string, ReadonlySet<string>>, k: string, id: string) => new Map(p).set(k, toggleSetItem(p.get(k) ?? new Set(), id));
	const toggleTrace = useCallback((k: string) => setOpenTraces((p) => toggleSetItem(p, k)), []), toggleTraceGroup = useCallback((k: string, id: string) => setOpenTraceGroups((p) => toggleNested(p, k, id)), []);
	const toggleTraceStep = useCallback((k: string, id: string) => setOpenTraceSteps((p) => toggleNested(p, k, id)), []), resetTraces = useCallback(() => { setOpenTraces(new Set()); setOpenTraceGroups(new Map()); setOpenTraceSteps(new Map()); }, []);
	return { openTraces, openTraceGroups, openTraceSteps, toggleTrace, toggleTraceGroup, toggleTraceStep, resetTraces };
}
