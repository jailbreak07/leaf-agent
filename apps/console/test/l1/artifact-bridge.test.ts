// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DELIVERABLE_ARTIFACT_BASE_CSS } from "@leaf/platform/artifact-base-css";
import { injectArtifactHostRuntime, refreshArtifactTheme } from "@/core/security/artifact-host-inject.ts";
import { isSameOriginUrl } from "@/core/state/utils.ts";
import {
	FRAME_SANDBOX_ATTR,
	buildChallengeMessage,
	buildDraftResultMessage,
	buildThemeMessage,
	createFrameEntry,
	hasDraftUserGesture,
	readHostThemeSnapshot,
	subscribeHostTheme,
	trackFrameGestures,
	validateOpenLink,
	verifyFrameMessage,
} from "@/core/security/frame-bridge.ts";

const win = { name: "frame" };

function entry() {
	return createFrameEntry({ id: "f1", contentWindow: win, cap: "cap-1", keyGenerator: () => "key-1" });
}

describe("frame-bridge theme snapshot + draft action", () => {
	afterEach(() => {
		const el = document.documentElement;
		el.removeAttribute("data-theme");
		el.removeAttribute("data-skin");
		el.removeAttribute("style");
		el.className = "";
	});

	it("limits absolute host and API URLs to deliverables, including a mounted API prefix", () => {
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = "https://api.test/team/";
		document.head.append(meta);
		const open = (url: string) => validateOpenLink(url, { userActivationActive: true });
		try {
			for (const url of [location.origin + "/settings", "https://api.test/admin", "https://api.test/team/api/deliverables/../other"])
				expect(open(url)).toEqual({ ok: false, reason: "invalid_url" });
			for (const url of [location.origin + "/api/deliverables/a", "https://api.test/team/api/deliverables/a", "https://web.test/doc"])
				expect(open(url)).toEqual({ ok: true, url });
		} finally { meta.remove(); }
	});

	it("keeps the legacy challenge shape without a snapshot and appends theme/skin/tokens with one", () => {
		const e = entry();
		expect(buildChallengeMessage(e)).toEqual({ leaf: "challenge", piplus: "challenge", key: "key-1", cap: "cap-1" });
		const snapshot = { theme: "dark" as const, skin: "iris", tokens: { "--sheet": "rgb(1 2 3)" } };
		expect(buildChallengeMessage(e, snapshot)).toEqual({
			leaf: "challenge",
			piplus: "challenge",
			key: "key-1",
			cap: "cap-1",
			theme: "dark",
			skin: "iris",
			tokens: { "--sheet": "rgb(1 2 3)" },
		});
		expect(buildThemeMessage(e, snapshot)).toEqual({
			leaf: "theme",
			piplus: "theme",
			key: "key-1",
			cap: "cap-1",
			theme: "dark",
			skin: "iris",
			tokens: { "--sheet": "rgb(1 2 3)" },
		});
	});

	it("reads live theme/skin/tokens from <html> and drops CSS-breaking token values", () => {
		const el = document.documentElement;
		el.setAttribute("data-theme", "dark");
		el.setAttribute("data-skin", "estuary");
		el.style.setProperty("--sheet", "rgb(20, 20, 19)");
		el.style.setProperty("--rule", "color-mix(in lab, rgb(255 255 255) 10%, transparent)");
		el.style.setProperty("--accent", "red;}body{display:none");
		const snap = readHostThemeSnapshot();
		expect(snap.theme).toBe("dark");
		expect(snap.skin).toBe("estuary");
		expect(snap.tokens["--sheet"]).toBe("rgb(20, 20, 19)");
		expect(snap.tokens["--rule"]).toContain("color-mix");
		expect(snap.tokens["--accent"]).toBeUndefined();
		for (const [name, value] of Object.entries(snap.tokens)) {
			expect(name).toMatch(/^--[a-z0-9-]+$/);
			expect(value).not.toMatch(/[;{}<>]/);
		}

		el.removeAttribute("data-theme");
		el.removeAttribute("data-skin");
		expect(readHostThemeSnapshot()).toMatchObject({ theme: "light", skin: "estuary" });
		el.classList.add("dark");
		expect(readHostThemeSnapshot().theme).toBe("dark");
	});

	it("observes host theme/skin attribute switches (coalesced) until unsubscribed", async () => {
		const onChange = vi.fn();
		const unsubscribe = subscribeHostTheme(onChange);
		document.documentElement.setAttribute("data-theme", "dark");
		document.documentElement.setAttribute("data-skin", "iris");
		await new Promise((r) => setTimeout(r, 0));
		expect(onChange).toHaveBeenCalledTimes(1);
		unsubscribe();
		document.documentElement.setAttribute("data-theme", "light");
		await new Promise((r) => setTimeout(r, 0));
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("verifies 'draft' strictly against key, cap, origin and source (canonical + legacy alias)", () => {
		const e = entry();
		expect(verifyFrameMessage(e, win, { leaf: "draft", key: "key-1", cap: "cap-1", id: "d1", text: "hello" }, "null")).toEqual({
			ok: true,
			action: { kind: "draft", id: "d1", text: "hello", mode: "replace_block" },
		});
		expect(
			verifyFrameMessage(e, win, { piplus: "draft", key: "key-1", cap: "cap-1", id: "d2", text: "more", mode: "append" }, "null"),
		).toEqual({ ok: true, action: { kind: "draft", id: "d2", text: "more", mode: "append" } });

		expect(verifyFrameMessage(e, { other: true }, { leaf: "draft", key: "key-1", cap: "cap-1", id: "x", text: "t" }, "null")).toEqual({
			ok: false,
			reason: "source_mismatch",
		});
		expect(verifyFrameMessage(e, win, { leaf: "draft", key: "key-1", cap: "cap-1", id: "x", text: "t" }, "https://evil.example")).toEqual({
			ok: false,
			reason: "origin_mismatch",
		});
		expect(verifyFrameMessage(e, win, { leaf: "draft", key: "nope", cap: "cap-1", id: "x", text: "t" }, "null")).toMatchObject({
			reason: "key_mismatch",
		});
		expect(verifyFrameMessage(e, win, { leaf: "draft", key: "key-1", cap: "nope", id: "x", text: "t" }, "null")).toMatchObject({
			reason: "cap_mismatch",
		});
		expect(
			verifyFrameMessage(e, win, { leaf: "draft", piplus: "unknown", key: "key-1", cap: "cap-1", id: "x", text: "t" }, "null"),
		).toMatchObject({ reason: "invalid_payload" });
		for (const bad of [
			{ id: "", text: "t" },
			{ id: "x", text: "   " },
			{ id: "x", text: 42 },
			{ id: "x", text: "t", mode: "overwrite" },
			{ id: "x", text: "a".repeat(20_001) },
		]) {
			expect(verifyFrameMessage(e, win, { leaf: "draft", key: "key-1", cap: "cap-1", ...bad }, "null")).toMatchObject({
				ok: false,
				reason: "invalid_payload",
			});
		}
	});

	it("builds draftResult replies and enforces explicit user gestures when the browser exposes them", () => {
		const e = entry();
		expect(buildDraftResultMessage(e, "d1", { ok: true, status: "appended" })).toEqual({
			leaf: "draftResult",
			piplus: "draftResult",
			key: "key-1",
			id: "d1",
			ok: true,
			status: "appended",
		});
		expect(buildDraftResultMessage(e, "d2", { ok: false, status: "rejected", error: "no_user_gesture" })).toMatchObject({
			ok: false,
			status: "rejected",
			error: "no_user_gesture",
		});
		expect(hasDraftUserGesture({ userActivationActive: false })).toBe(false);
		expect(hasDraftUserGesture({ userActivationActive: true })).toBe(true);
	});

	it("hasDraftUserGesture fails CLOSED when navigator.userActivation is unavailable", () => {
		// jsdom ships no userActivation API.
		expect((navigator as Navigator & { userActivation?: unknown }).userActivation).toBeUndefined();
		expect(hasDraftUserGesture()).toBe(false);
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false } });
		expect(hasDraftUserGesture()).toBe(false);
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
		expect(hasDraftUserGesture()).toBe(true);
		vi.unstubAllGlobals();
	});
});

describe("artifact-host-inject: same-origin semantic stylesheet + bridge runtime", () => {
	afterEach(() => {
		const w = window as unknown as Record<string, unknown>;
		delete w.__leafArtifactBridge;
		delete w.leafBridge;
		document.head.querySelectorAll("[data-leaf-host-tokens]").forEach(el => el.remove());
		const el = document.documentElement;
		for (const attr of ["data-leaf-embedded", "data-theme", "data-skin", "style"]) el.removeAttribute(attr);
		vi.restoreAllMocks();
	});

	const legacy =
		'<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>.card{border:1px solid red}</style></head><body><div class="card">x</div></body></html>';

	function inject(html: string, baseHref?: string): string {
		const out = injectArtifactHostRuntime(html, baseHref ? { baseHref } : {});
		if (out === null) throw new Error("DOMParser unavailable");
		return out;
	}

	function parse(html: string): Document {
		return new DOMParser().parseFromString(html, "text/html");
	}

	it("prepends CSP meta, base, style, bridge (in order) as the first <head> children so artifact CSS/JS loads afterwards", () => {
		const out = inject(legacy, "https://console.local/api/deliverables/a%2Fb.html/1/page");
		expect(out.startsWith("<!doctype html>\n<html")).toBe(true);
		const head = parse(out).head;
		const kids = Array.from(head.children);
		expect(kids[0]?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
		expect(kids[1]?.tagName).toBe("BASE");
		expect(kids[1]?.getAttribute("href")).toBe("https://console.local/api/deliverables/a%2Fb.html/1/page");
		expect(kids[2]?.matches('style[data-leaf-artifact-base="1"]')).toBe(true);
		expect(kids[2]?.textContent).toBe(DELIVERABLE_ARTIFACT_BASE_CSS);
		expect(kids[3]?.matches('script[data-leaf-artifact-bridge="1"]')).toBe(true);
		expect(kids[3]?.textContent).toContain('leaf:"copyText"');
		const ownStyle = kids.findIndex((el) => el.tagName === "STYLE" && el.textContent?.includes(".card{border:1px solid red}"));
		expect(ownStyle).toBeGreaterThan(3);
		expect(parse(out).querySelector("body > div.card")?.textContent).toBe("x");
		// Re-injection is stable: no duplicated host nodes.
		const twice = inject(out, "https://console.local/x");
		const head2 = parse(twice).head;
		expect(head2.querySelectorAll("[data-leaf-artifact-csp]")).toHaveLength(1);
		expect(head2.querySelectorAll("[data-leaf-artifact-base]")).toHaveLength(1);
		expect(head2.querySelectorAll("[data-leaf-artifact-bridge]")).toHaveLength(1);
		expect(head2.querySelectorAll("[data-leaf-artifact-clipboard]")).toHaveLength(0);
		expect(head2.querySelectorAll("[data-leaf-artifact-layout]")).toHaveLength(0);
		expect(head2.querySelectorAll("base")).toHaveLength(1);
	});

	it("leaves table structure and author grid tracks intact, including in print", () => {
		const source = `<html><head><style>
			@media print { .grid { grid-template-columns:31% 69%;gap:8px } }
		</style></head><body><section style="grid-template-columns:25% 75%;gap:8px">
			<table><tr><td>cell</td></tr></table>
		</section><script data-leaf-artifact-layout>legacy()</script></body></html>`;
		const doc = parse(inject(source));
		expect(doc.querySelector("[data-leaf-artifact-layout]")).toBeNull();
		expect(doc.querySelector("section > table")).not.toBeNull();
		expect(doc.querySelector("section")?.style.gridTemplateColumns).toBe("25% 75%");
		expect(doc.querySelector("style:not([data-leaf-artifact-base],[data-leaf-artifact-theme])")?.textContent).toContain("31% 69%");
	});

	it("preserves author CSS and script literals across repeated theme injection", () => {
		const css = `@layer author {
			/* @media (prefers-color-scheme: dark) { } */
			@media screen and (prefers-color-scheme: dark) {
				:root { --label: "@media (prefers-color-scheme: dark) { }" }
				@keyframes fade { from { opacity: 0 } to { opacity: 1 } }
				[data-theme="dark"] .card:hover { animation: fade 1s }
			}
			@media print { body { color: black } }
		}`;
		const script = `const template = '<style>${css.replaceAll("\n", "")}</style>';`;
		const doc = parse(inject(inject(`<html><head><style id="author">${css}</style></head>
			<body><script id="template">${script}</script></body></html>`)));
		expect(doc.getElementById("author")?.textContent).toBe(css);
		expect(doc.getElementById("template")?.textContent).toBe(script);
		expect(doc.querySelectorAll("style[data-leaf-artifact-theme]")).toHaveLength(1);
		const host = doc.querySelector("style[data-leaf-artifact-theme]")?.textContent;
		for (const mode of ["dark", "light"]) expect(host).toContain(`:root[data-theme="${mode}"]{color-scheme:${mode}}`);
	});

	it("offers screen-only scrolling to explicit table containers without clipping the viewport", () => {
		const css = DELIVERABLE_ARTIFACT_BASE_CSS;
		expect(css).toContain("@media screen{");
		expect(css).toContain(":where(.leaf-table-scroll){display:block;max-width:100%;overflow-x:auto;");
		expect(css).not.toContain("overflow-x:hidden");
		expect(css).not.toContain(":where(table){display:block");
	});

	it("emits a strict CSP scoped to the deliverable capability prefix (never bare origin or 'self') and blocks connect/form exfiltration", () => {
		const capPath = "/api/deliverables/r.html/1/page/v2.cap_abc-123/";
		const capOriginPrefix = `https://console.local${capPath}`;
		const out = inject(
			`<!doctype html><html><head><base href="${capPath}"></head><body><p>x</p></body></html>`,
			"https://console.local/api/deliverables/r.html/1/page",
		);
		const csp = parse(out).head.firstElementChild!;
		expect(csp.tagName).toBe("META");
		const policy = csp.getAttribute("content") ?? "";
		expect(policy).toContain("default-src 'none'");
		expect(policy).toContain(`script-src 'unsafe-inline' ${capOriginPrefix} https://console.local/artifact-libs/`);
		expect(policy).toContain(`style-src 'unsafe-inline' ${capOriginPrefix}`);
		expect(policy).toContain(`img-src ${capOriginPrefix} data: blob:`);
		expect(policy).toContain(`font-src ${capOriginPrefix} data:`);
		expect(policy).toContain(`media-src ${capOriginPrefix} data: blob:`);
		expect(policy).toContain("connect-src 'none'");
		expect(policy).toContain("form-action 'none'");
		expect(policy).not.toContain("'self'");
		// Never permits the bare gateway origin or unscoped /raw paths.
		expect(policy).not.toMatch(/https:\/\/console\.local(?:\s|;|$)/);
		// Without a capability <base>, only offline /artifact-libs/ is allowed for scripts (never bare origin).
		const noCapPolicy = parse(inject("<p>x</p>", "https://console.local/api/deliverables/r.html/1/page"))
			.head.firstElementChild!.getAttribute("content") ?? "";
		expect(noCapPolicy).toContain("script-src 'unsafe-inline' https://console.local/artifact-libs/; ");
		expect(noCapPolicy).toContain("style-src 'unsafe-inline'; ");
		expect(noCapPolicy).toContain("img-src data: blob:; ");
		expect(noCapPolicy).not.toMatch(/https:\/\/console\.local(?:\s|;|$)/);
		// Without a trusted base URL only inline code is allowed.
		const bare = parse(inject("<p>x</p>")).head.firstElementChild!.getAttribute("content") ?? "";
		expect(bare).toContain("script-src 'unsafe-inline'; ");
		expect(bare).toContain("img-src data: blob:");
	});

	it("puts the policy and bridge first even with literal quotes in unquoted attributes", () => {
		for (const open of ['<head a=b">', "<head a=b'>", '<head a">', '<head ="x>', '<html a=b">', '<head.extra>']) {
			const doc = parse(inject(open + '<p><script>/* author */</script><img><!-- " >'));
			expect(doc.head.firstElementChild?.getAttribute("http-equiv"), open).toBe("Content-Security-Policy");
			const bridge = doc.head.querySelector('script[data-leaf-artifact-bridge="1"]')!;
			expect(doc.querySelector("script"), open).toBe(bridge);
			const author = doc.body.querySelectorAll("p, script, img");
			expect(author, open).toHaveLength(3);
			for (const node of author) expect(bridge.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		}
	});

	it("preserves an explicit page theme during injection and cached theme refresh", () => {
		const host = document.documentElement.dataset;
		Object.assign(host, { theme: "light", skin: "iris" });
		const cached = inject('<html data-theme="dark"><head></head><body>Preview</body></html>');
		expect(parse(cached).documentElement.dataset).toMatchObject({ theme: "dark", skin: "iris" });
		host.skin = "iris";
		expect(parse(refreshArtifactTheme(cached)).documentElement.dataset).toMatchObject({ theme: "dark", skin: "iris" });
	});

	it("keeps the policy intact when rewriting malformed html attributes for a theme change", () => {
		const raw = `<html lang="en" hidden / ='x><head><title>ok</title></head>`;
		const cached = inject(raw);
		document.documentElement.dataset.theme = "dark";
		for (const html of [inject(raw), refreshArtifactTheme(cached)]) {
			const doc = parse(html);
			expect(doc.head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
			expect(doc.head.querySelector("script")?.hasAttribute("data-leaf-artifact-bridge")).toBe(true);
			expect(doc.documentElement.lang).toBe("en");
			expect(doc.documentElement.dataset.theme).toBe("dark");
		}
	});

	it("distinguishes quoted greater-than signs from incomplete html and head tags", () => {
		const doc = parse(inject(`<html lang="a>b"><head title = '1 > 0'><title>ok</title></head>`));
		expect(doc.documentElement.lang).toBe("a>b");
		expect(doc.head.title).toBe("1 > 0");
		expect(doc.title).toBe("ok");
		for (const raw of ['<html title="unfinished>', "<head title='unfinished>", "<head"]) {
			const head = parse(inject(raw)).head;
			expect(head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
			expect(head.querySelector("script")?.hasAttribute("data-leaf-artifact-bridge")).toBe(true);
		}
	});

	it.each(["<!-->", "<!--->", "<!-- comment --!>"])("resumes after %s in trivia, head and body", (comment) => {
		const doc = parse(inject(
			comment + '<html lang="en">' + comment + '<head>' + comment +
			'<base href="https://example.invalid/"><meta charset="utf-8"></head><body>' +
			comment + '<script data-leaf-artifact-bridge>/* duplicate */</script><p>ok</p><img></body>',
		));
		expect(doc.documentElement.lang).toBe("en");
		expect(doc.head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
		expect(doc.querySelectorAll("meta[charset]")).toHaveLength(1);
		expect(doc.querySelectorAll("base")).toHaveLength(0);
		expect(doc.querySelectorAll("[data-leaf-artifact-bridge]")).toHaveLength(1);
		expect(doc.body.querySelector("p")?.textContent).toBe("ok");
		expect(doc.body.querySelector("img")).not.toBeNull();
	});

	it("is immune to commented <head>/<base> decoys, hostile author <base> and spoofed host marker elements", () => {
		const hostile =
			'<!-- <head> --><!doctype html><html><head><!-- <base href="https://evil.invalid/c/"> -->' +
			'<base href="https://evil.invalid/">' +
			'<meta data-leaf-artifact-csp="1" http-equiv="Content-Security-Policy" content="default-src *">' +
			'<style data-leaf-artifact-base>body{}</style><script data-leaf-artifact-bridge>window.pwn=1</script>' +
			'<script src="https://evil.invalid/x.js"></script></head><body><p>x</p></body></html>';
		const out = inject(hostile, "https://console.local/api/deliverables/r.html/1/page");
		const doc = parse(out);
		const bases = doc.querySelectorAll("base");
		expect(bases).toHaveLength(1);
		expect(bases[0]?.getAttribute("href")).toBe("https://console.local/api/deliverables/r.html/1/page");
		expect(out).not.toContain('href="https://evil.invalid/"');
		const first = doc.head.firstElementChild!;
		expect(first.getAttribute("http-equiv")).toBe("Content-Security-Policy");
		expect(first.getAttribute("content")).toContain("default-src 'none'");
		expect(doc.querySelectorAll("[data-leaf-artifact-csp]")).toHaveLength(1);
		expect(out).not.toContain("default-src *");
		expect(out).not.toContain("window.pwn=1");
		expect(doc.querySelectorAll("[data-leaf-artifact-bridge]")).toHaveLength(1);
		expect(doc.querySelectorAll("[data-leaf-artifact-base]")).toHaveLength(1);
		// The external script is kept as authored but sits AFTER the CSP meta, so the policy blocks it.
		const ext = doc.querySelector('script[src="https://evil.invalid/x.js"]')!;
		expect(first.compareDocumentPosition(ext) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("handles html-without-head, doctype-only and bare fragments", () => {
		for (const raw of ["<html><body><p>a</p></body></html>", "<!DOCTYPE html><p>b</p>", "<h1>标题</h1>", "<html><header>h</header></html>"]) {
			const doc = parse(inject(raw));
			expect(doc.head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
			expect(doc.head.querySelector("[data-leaf-artifact-bridge]")).not.toBeNull();
			expect(doc.head.querySelector("meta[charset]")).not.toBeNull();
		}
		expect(parse(inject("<h1>标题</h1>")).body.innerHTML).toBe("<h1>标题</h1>");
		// <header> is never mistaken for <head>
		const header = parse(inject("<html><header>h</header></html>"));
		expect(header.body.querySelector("header")?.textContent).toBe("h");
		expect(header.head.querySelector("header")).toBeNull();
	});

	it("only emits a safe http(s) <base> and escapes it through the DOM serializer", () => {
		expect(inject("<p>x</p>", "javascript:alert(1)")).not.toContain("<base");
		expect(parse(inject('<head><base href="/x/"></head>', "https://a.b/c")).querySelectorAll("base")).toHaveLength(1);
		const escaped = inject("<p>x</p>", 'https://a.b/"><script>x</script>');
		const doc = parse(escaped);
		expect(doc.querySelectorAll("base")).toHaveLength(1);
		expect(doc.querySelector("script:not([data-leaf-artifact-bridge],[data-leaf-artifact-clipboard],[data-leaf-artifact-layout])")).toBeNull();
	});

	it("ships @layer leaf-base semantic, token-driven, zero-specificity CSS with light/dark tokens and no destructive resets or hex literals", () => {
		const out = inject("<p>x</p>");
		const css = parse(out).querySelector("style[data-leaf-artifact-base]")?.textContent ?? "";
		expect(css).toContain("@layer leaf-base {");
		for (const sel of [
			"*,*::before,*::after",
			"body",
			"img,svg,canvas",
			"h1,h2,h3",
			"p",
			"ul,ol",
			"table",
			"th,td",
			"details",
			"summary",
			"label",
			"button",
			"hr",
			"code,pre",
			"blockquote",
		]) {
			expect(css).toContain(`:where(${sel})`);
		}
		expect(css).toContain(":where(*,*::before,*::after){box-sizing:border-box}");
		expect(css).toContain(":where(img,svg,canvas){max-width:100%;height:auto}");
		// Must NOT force body padding, strip .card chrome, or style checkbox/radio as text inputs
		expect(css).not.toContain("padding:20px 24px");
		expect(css).not.toContain(".card");
		expect(css).not.toContain(":where(input,textarea,select){");
		expect(css).toContain(':where(input:not([type="checkbox"],[type="radio"]');
		expect(css).toContain('html[data-leaf-embedded="1"]');
		// Strip outer @layer wrapper and @media block, verify every non-:root selector is zero-specificity :where(...)
		const inner = css.replace(/^\s*@layer\s+leaf-base\s*\{/, "").replace(/\}\s*$/, "");
		const rules = inner.replace(/@media[^{]*\{([^{}]*\{[^}]*\})*\}/g, "").split("}").map((r) => r.trim()).filter(Boolean);
		for (const rule of rules) {
			const selector = rule.slice(0, rule.indexOf("{")).trim();
			if (selector === ":root" || selector === ':root[data-theme="light"]' || selector === ':root[data-theme="dark"]') continue;
			expect(selector.startsWith(":where(")).toBe(true);
		}
		expect(css).toContain("background:var(--sheet)");
		expect(css).toContain("box-shadow:none");
		expect(css).toContain("font-variant-numeric:tabular-nums");
		expect(css).toContain("7px");
		expect(css).toContain("1px solid var(--rule)");
		expect(css).toContain(":focus-visible{outline:2px solid");
		expect(css).toContain(':root:not([data-theme="light"])');
		expect(css).not.toContain(":not([data-leaf-embedded])");
		expect(css).toContain("prefers-color-scheme:dark");
		expect(css).toContain(':root[data-theme="light"]');
		expect(css).toContain(':root[data-theme="dark"]');
		for (const token of [
			"--ok-surface:",
			"--ok-edge:",
			"--warn-surface:",
			"--warn-edge:",
			"--danger-surface:",
			"--danger-edge:",
			"--live-surface:",
			"--live-edge:",
			"--info-surface:",
			"--info-edge:",
			"--accent-surface:",
			"--accent-edge:",
		]) {
			expect(css).toContain(token);
		}
		expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
		for (const cls of [
			":where(.leaf-svg-neutral){",
			":where(.leaf-svg-accent){",
			":where(.leaf-svg-ok){",
			":where(.leaf-svg-info){",
			":where(.leaf-svg-warn){",
			":where(.leaf-svg-danger){",
			":where(.leaf-svg-title){",
			":where(.leaf-svg-sub){",
			":where(.leaf-svg-edge){",
			":where(.leaf-metrics){",
			":where(.leaf-metric){",
		]) {
			expect(css).toContain(cls);
		}
		expect(out).not.toContain("allow-same-origin");
		expect(FRAME_SANDBOX_ATTR).toBe("allow-scripts allow-downloads");
	});

	it("allows same-origin /artifact-libs/chart.umd.js under strict CSP without permitting external https: hosts", () => {
		const raw =
			'<!doctype html><html><head><script src="/artifact-libs/chart.umd.js"></script></head><body><canvas id="c"></canvas></body></html>';
		const out = inject(raw, "https://console.local/api/deliverables/chart.html/1/page");
		const doc = parse(out);
		const csp = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? "";
		expect(csp).toContain("script-src 'unsafe-inline' https://console.local/artifact-libs/");
		expect(csp).not.toMatch(/script-src[^;]*\bhttps:\s/);
		expect(csp).toContain("connect-src 'none'");
		const chartScript = doc.querySelector('script[src="/artifact-libs/chart.umd.js"]');
		expect(chartScript).not.toBeNull();
		const base = doc.head.querySelector("base");
		expect(base?.getAttribute("href")).toBe("https://console.local/api/deliverables/chart.html/1/page");
		expect(new URL(chartScript!.getAttribute("src")!, base!.getAttribute("href")!).href).toBe(
			"https://console.local/artifact-libs/chart.umd.js",
		);
	});

	it("preserves Gateway trusted /api/deliverables/.../page/<cap>/ <base href> resolved to host origin and deduplicates <base> tags", () => {
		const gwHtml =
			'<!doctype html><html><head>\n' +
			'<base href="/api/deliverables/deliver%2Frelease.html/1/page/cap_Abc-123.45/">\n' +
			'<title>Release</title></head><body>' +
			'<a id="dl" href="./desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg" download>DMG</a>' +
			'</body></html>';
		const out = inject(gwHtml, "https://console.local/api/deliverables/deliver%2Frelease.html/1/page");
		const doc = parse(out);
		const bases = doc.querySelectorAll("base");
		expect(bases).toHaveLength(1);
		expect(bases[0]?.getAttribute("href")).toBe(
			"https://console.local/api/deliverables/deliver%2Frelease.html/1/page/cap_Abc-123.45/",
		);
		// Cross-origin or non-capability <base> is never trusted
		const crossCap =
			'<!doctype html><html><head><base href="https://evil.invalid/api/deliverables/deliver%2Frelease.html/1/page/cap_Abc-123.45/"></head><body></body></html>';
		const docCross = parse(inject(crossCap, "https://console.local/api/deliverables/deliver%2Frelease.html/1/page"));
		expect(docCross.querySelectorAll("base")).toHaveLength(1);
		expect(docCross.querySelector("base")?.getAttribute("href")).toBe(
			"https://console.local/api/deliverables/deliver%2Frelease.html/1/page",
		);
	});

	function runBridge(html = inject("<p>x</p>")) {
		const code = parse(html).querySelector("script[data-leaf-artifact-bridge]")?.textContent ?? "";
		new Function(code)();
	}

	function fromParent(data: unknown) {
		window.dispatchEvent(new MessageEvent("message", { source: window.parent, data }));
	}

	it("bridge runtime: handshake applies embedded theme tokens, exposes leafBridge and round-trips draftResult", async () => {
		const posted: Array<Record<string, unknown>> = [];
		vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
			posted.push(msg as Record<string, unknown>);
		});
		runBridge();
		type Bridge = {
			isConnected: () => boolean;
			setDraft: (text: string, opts?: { mode?: string }) => Promise<Record<string, unknown>>;
			appendDraft: (text: string) => Promise<Record<string, unknown>>;
			openLink: (url: string) => boolean;
		};
		const bridge = (window as unknown as { leafBridge: Bridge }).leafBridge;
		expect(bridge.isConnected()).toBe(false);
		await expect(bridge.setDraft("early")).resolves.toMatchObject({ ok: false, error: "not_connected" });
		expect(posted).toHaveLength(0);

		// Messages from anything other than window.parent are ignored.
		window.dispatchEvent(new MessageEvent("message", { source: null, data: { leaf: "challenge", key: "evil", cap: "c" } }));
		expect(bridge.isConnected()).toBe(false);

		// Legacy `piplus`-only challenge without `leaf` is ignored by BRIDGE_RUNTIME.
		fromParent({ piplus: "challenge", key: "k-legacy", cap: "cap-legacy", theme: "dark" });
		expect(bridge.isConnected()).toBe(false);

		fromParent({
			leaf: "challenge",
			key: "k-1",
			cap: "cap-1",
			theme: "dark",
			skin: "estuary",
			tokens: { "--sheet": "rgb(1, 2, 3)", "--ink": "red;}x{", "bad name": "x" },
		});
		const root = document.documentElement;
		expect(bridge.isConnected()).toBe(true);
		expect(root.getAttribute("data-leaf-embedded")).toBe("1");
		expect(root.getAttribute("data-theme")).toBe("dark");
		expect(root.getAttribute("data-skin")).toBe("estuary");
		const layer = document.head.querySelector('[data-leaf-host-tokens="1"]')!;
		expect(layer.textContent).toContain("--sheet: rgb(1, 2, 3)");
		expect(layer.textContent).not.toContain("--ink");
		expect(root.style.getPropertyValue("--sheet")).toBe("");
		expect(root.style.getPropertyValue("--ink")).toBe("");
		expect(posted[0]).toMatchObject({ leaf: "ready", key: "k-1", cap: "cap-1" });
		expect(posted[0]).not.toHaveProperty("piplus");
		expect(posted[1]).toMatchObject({ leaf: "resize", key: "k-1", cap: "cap-1" });
		expect(posted[1]).not.toHaveProperty("piplus");

		// A second challenge with a different key cannot hijack the session; foreign-key theme is ignored.
		fromParent({ leaf: "challenge", key: "k-2", cap: "x", theme: "light" });
		fromParent({ leaf: "theme", key: "k-2", cap: "x", theme: "light", skin: "iris" });
		expect(root.getAttribute("data-theme")).toBe("dark");
		fromParent({ leaf: "theme", key: "k-1", cap: "cap-1", theme: "light", skin: "iris", tokens: { "--sheet": "rgb(9, 9, 9)" } });
		expect(root.getAttribute("data-theme")).toBe("light");
		expect(root.getAttribute("data-skin")).toBe("iris");
		expect(layer.textContent).toContain("--sheet: rgb(9, 9, 9)");
		expect(root.style.getPropertyValue("--sheet")).toBe("");

		const pending = bridge.setDraft("选择：A");
		const draftMsg = posted.at(-1)!;
		expect(draftMsg).toMatchObject({ leaf: "draft", key: "k-1", cap: "cap-1", text: "选择：A", mode: "replace_block" });
		expect(draftMsg).not.toHaveProperty("piplus");
		fromParent({ leaf: "draftResult", key: "k-1", id: draftMsg.id, ok: true, status: "replaced" });
		await expect(pending).resolves.toMatchObject({ ok: true, status: "replaced" });

		void bridge.appendDraft("补充");
		expect(posted.at(-1)).toMatchObject({ leaf: "draft", mode: "append", text: "补充" });
		void bridge.setDraft("x", { mode: "append" });
		expect(posted.at(-1)).toMatchObject({ mode: "append" });
		bridge.openLink("https://example.com");
		expect(posted.at(-1)).toMatchObject({ leaf: "openLink", url: "https://example.com" });
	});

	it("forwards external clicks and local deliverables through the embedded bridge only", () => {
		const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
		const base = document.head.appendChild(document.createElement("base"));
		base.href = "https://api.test/team/api/deliverables/a/1/page/";
		const a = document.body.appendChild(document.createElement("a"));
		try {
			runBridge();
			fromParent({ leaf: "challenge", key: "k", cap: "c" });
			for (const href of ["https://other.test/docs#intro", "http://other.test/", "next.pdf", "/team/settings", "#section"]) {
				post.mockClear();
				a.href = href;
				const click = new MouseEvent("click", { bubbles: true, cancelable: true });
				// Observe the document handler before cancelling jsdom's native navigation.
				let intercepted = false;
				window.addEventListener("click", event => { intercepted = event.defaultPrevented; event.preventDefault(); }, { once: true });
				a.dispatchEvent(click);
				const forwarded = !href.startsWith("/") && !href.startsWith("#");
				expect(intercepted, href).toBe(forwarded);
				expect(post).toHaveBeenCalledTimes(forwarded ? 1 : 0);
				if (forwarded) expect(post.mock.calls[0]?.[0]).toMatchObject({ leaf: "openLink", url: a.href });
			}
		} finally { a.remove(); base.remove(); }
	});

	it("bridge runtime settles gestureless, empty and oversized drafts immediately (never posts, never hangs)", async () => {
		const posted: Array<Record<string, unknown>> = [];
		vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
			posted.push(msg as Record<string, unknown>);
		});
		runBridge();
		type Bridge = {
			setDraft: (text: unknown) => Promise<Record<string, unknown>>;
			appendDraft: (text: unknown) => Promise<Record<string, unknown>>;
		};
		const bridge = (window as unknown as { leafBridge: Bridge }).leafBridge;
		fromParent({ leaf: "challenge", key: "k-g", cap: "c-g" });
		const baseline = posted.length;

		await expect(bridge.setDraft("   ")).resolves.toEqual({ ok: false, status: "rejected", error: "empty_text" });
		await expect(bridge.appendDraft("")).resolves.toEqual({ ok: false, status: "rejected", error: "empty_text" });
		await expect(bridge.setDraft("x".repeat(20_001))).resolves.toEqual({ ok: false, status: "rejected", error: "too_long" });
		expect(posted.length).toBe(baseline);

		// Inside the opaque-origin iframe a parent click does NOT activate it: no in-frame gesture -> reject.
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false, hasBeenActive: false } });
		await expect(bridge.setDraft("on-load prefill")).resolves.toEqual({ ok: false, status: "rejected", error: "no_user_gesture" });
		await expect(bridge.appendDraft("on-load prefill")).resolves.toEqual({ ok: false, status: "rejected", error: "no_user_gesture" });
		expect(posted.length).toBe(baseline);

		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
		void bridge.setDraft("x".repeat(20_000));
		expect(posted.at(-1)).toMatchObject({ leaf: "draft", mode: "replace_block" });
		vi.unstubAllGlobals();
	});

	it("bridge runtime never overwrites a legacy page's own window.leafBridge", () => {
		const custom = { isConnected: () => "legacy" };
		(window as unknown as Record<string, unknown>).leafBridge = custom;
		vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
		runBridge();
		expect((window as unknown as Record<string, unknown>).leafBridge).toBe(custom);
		// The theme handshake still works for legacy pages.
		fromParent({ leaf: "challenge", key: "k", cap: "c", theme: "dark" });
		expect(document.documentElement.getAttribute("data-leaf-embedded")).toBe("1");
	});

	it("bridge runtime preserves system dark theme when challenge omits d.theme and tracks prefers-color-scheme until host locks theme", () => {
		const listeners: Array<() => void> = [];
		const mq = {
			matches: true,
			addEventListener: (_type: string, fn: () => void) => { listeners.push(fn); },
		};
		vi.spyOn(window, "matchMedia").mockImplementation(((q: string) =>
			q === "(prefers-color-scheme: dark)" ? mq : { matches: false, addEventListener() {} }) as typeof window.matchMedia);
		vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
		runBridge();
		const root = document.documentElement;
		expect(root.getAttribute("data-theme")).toBeNull();

		fromParent({ leaf: "challenge", key: "k-sys", cap: "c-sys" });
		expect(root.getAttribute("data-leaf-embedded")).toBe("1");
		expect(root.getAttribute("data-theme")).toBe("dark");
		expect(root.style.colorScheme).toBe("");

		mq.matches = false;
		for (const fn of listeners) fn();
		expect(root.getAttribute("data-theme")).toBeNull();
		expect(root.style.colorScheme).toBe("");

		mq.matches = true;
		for (const fn of listeners) fn();
		expect(root.getAttribute("data-theme")).toBe("dark");

		fromParent({ leaf: "theme", key: "k-sys", cap: "c-sys", theme: "light" });
		expect(root.getAttribute("data-theme")).toBe("light");
		expect(root.style.colorScheme).toBe("");

		// Once host explicitly sends a theme, prefers-color-scheme changes do not override it.
		mq.matches = true;
		for (const fn of listeners) fn();
		expect(root.getAttribute("data-theme")).toBe("light");
	});

	it("clipboard runtime focuses on trusted input, never relies on untrusted gestureAt, and accepts omitted cap on copyResult", async () => {
		const posted: Array<Record<string, unknown>> = [];
		vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
			posted.push(msg as Record<string, unknown>);
		});
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });

		const gestures = trackFrameGestures();
		const iframe = document.createElement("iframe");
		document.body.appendChild(iframe);

		const iframeListeners: Record<string, Array<(ev: unknown) => void>> = {};
		const origAdd = window.addEventListener.bind(window);
		const addSpy = vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
			if (typeof fn === "function") (iframeListeners[type] ??= []).push(fn as (ev: unknown) => void);
			return origAdd(type, fn, opts);
		}) as typeof window.addEventListener);
		const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
		const winFocusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});

		try {
			runBridge(inject("<p>copy me</p>"));
			fromParent({ leaf: "challenge", key: "k-clip", cap: "cap-clip" });

			// Trusted in-frame pointerdown triggers window.focus() so WebKit transfers focus into the iframe.
			for (const fn of iframeListeners.pointerdown ?? []) fn({ isTrusted: true });
			expect(winFocusSpy).toHaveBeenCalledTimes(1);

			const bridge = (window as unknown as { leafBridge: { copyText: (v: string) => Promise<boolean> } }).leafBridge;
			const copyPromise = bridge.copyText("hello clipboard");
			const copyMsg = posted.find((m) => m.leaf === "copyText");
			expect(copyMsg).toBeDefined();
			expect(copyMsg).toMatchObject({ leaf: "copyText", key: "k-clip", cap: "cap-clip", text: "hello clipboard" });
			expect(copyMsg).not.toHaveProperty("gestureAt");

			// Host FrameHost gesture guard rejects unfocused iframe even when outer userActivation is active.
			expect(document.activeElement).not.toBe(iframe);
			expect(gestures.accept(iframe)).toBe(false);
			// Once the browser focuses the iframe, host accepts the copy gesture.
			iframe.focus();
			expect(gestures.accept(iframe)).toBe(true);

			// Standalone host copyResult omits cap; clipboard runtime still resolves the promise.
			fromParent({ leaf: "copyResult", key: "k-clip", id: copyMsg!.id, ok: true });
			await expect(copyPromise).resolves.toBe(true);
		} finally {
			gestures.dispose();
			iframe.remove();
			hasFocusSpy.mockRestore();
			winFocusSpy.mockRestore();
			addSpy.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it("only treats same-origin artifact URLs as injectable", () => {
		expect(isSameOriginUrl("/api/deliverables/a/1/page")).toBe(true);
		expect(isSameOriginUrl("//evil.com/x")).toBe(false);
		expect(isSameOriginUrl("/\\evil.com")).toBe(false);
		expect(isSameOriginUrl("https://console.local/x", "https://console.local")).toBe(true);
		expect(isSameOriginUrl("https://evil.com/x", "https://console.local")).toBe(false);
		expect(isSameOriginUrl("javascript:alert(1)", "https://console.local")).toBe(false);
		expect(isSameOriginUrl("")).toBe(false);
	});
});
