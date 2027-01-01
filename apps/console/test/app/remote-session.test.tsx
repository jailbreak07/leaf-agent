// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://console.example/"}
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { isLocalHostAccess } from "@/core/state/platform.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncStore } from "@/data/sync-store.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";

const issueId = "I" + 87;
let root: Root, container: HTMLDivElement;
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void };
const deferred = <T,>(): Deferred<T> => {
	let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
};
let session: Deferred<Response>, bootstrap: Deferred<Response>, issue: Deferred<Response>;
let requests: string[];

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	expect(isLocalHostAccess()).toBe(false);
	history.replaceState(null, "", `/issues/${issueId}`);
	syncStore.setAuthState({ authenticated: false, checked: false });
	session = deferred(); bootstrap = deferred(); issue = deferred();
	requests = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const path = new URL(String(input), location.href).pathname;
		requests.push(path);
		if (path === "/api/session") return session.promise;
		if (path === "/api/bootstrap") return bootstrap.promise;
		if (path === `/api/issues/${issueId}`) return issue.promise;
		return jsonRes({});
	});
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
	act(() => root.render(<App />));
	expect(container.querySelector("[data-auth-checking]")).toBeTruthy();
	expect(requests.indexOf("/api/session")).toBeLessThan(requests.indexOf("/api/bootstrap"));
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	coldCache.clear(); syncStore.reset(); localStorage.clear(); vi.restoreAllMocks();
});

it("opens a remote issue while bootstrap is stalled and honors a later 401", async () => {
	await act(async () => session.resolve(jsonRes({ signedIn: true, mode: "owner" })));
	expect(container.querySelector("[data-auth-checking]")).toBeNull();
	expect(container.querySelector("[data-workbench-shell]")).toBeTruthy();
	expect(requests.filter(p => p === `/api/issues/${issueId}`)).toHaveLength(1);
	await act(async () => bootstrap.resolve(jsonRes({ error: "Sign in required" }, 401)));
	expect(container.textContent).toContain("登录 Leaf Agent");
});

it.each([200, 401])("opens login immediately on a negative session (%i) and ignores stale bootstrap", async status => {
	await act(async () => session.resolve(jsonRes({ signedIn: false, needSignIn: true }, status)));
	expect(container.textContent).toContain("登录 Leaf Agent");
	await act(async () => bootstrap.resolve(jsonRes(makeBootstrap())));
	expect(container.textContent).toContain("登录 Leaf Agent");
});

it("does not let a late session response override revocation", async () => {
	await act(async () => bootstrap.resolve(jsonRes({}, 401)));
	await act(async () => session.resolve(jsonRes({ signedIn: true, mode: "owner" })));
	expect(container.textContent).toContain("登录 Leaf Agent");
});
