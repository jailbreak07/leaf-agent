import { createListeners } from "./utils.ts";

const changes = createListeners<[string]>();
let scopeKey = "";
export const getHintScopeKey = () => scopeKey;
export const subscribeHintScope = changes.subscribe;
export function setHintScopeKey(epoch?: string): void {
	const next = epoch?.trim() || "";
	if (next === scopeKey) return;
	scopeKey = next;
	changes.emit(next);
}
