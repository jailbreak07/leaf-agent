import { afterEach, describe, expect, it, vi } from "vitest";
import {
	FRAME_REFERRER_POLICY,
	FRAME_SANDBOX_ATTR,
	buildChallengeMessage,
	createFrameEntry,
	isSafeHttpUrl,
	validateOpenLink,
	verifyFrameMessage,
} from "../../src/core/security/frame-bridge.ts";
import { signInWithPassphrase } from "../../src/data/api.ts";
import { submitIssueAction } from "../../src/data/issue-approval.ts";

describe("frame-bridge security L1 tests (RT-G14..G17)", () => {
	it("enforces strict sandbox and referrer policy constants", () => {
		expect(FRAME_SANDBOX_ATTR).toBe("allow-scripts allow-downloads");
		expect(FRAME_SANDBOX_ATTR).not.toContain("allow-same-origin");
		expect(FRAME_SANDBOX_ATTR).not.toContain("allow-top-navigation");
		expect(FRAME_SANDBOX_ATTR).not.toContain("allow-popups");
		expect(FRAME_SANDBOX_ATTR).not.toContain("allow-forms");
		expect(FRAME_REFERRER_POLICY).toBe("no-referrer");
	});

	it("unilaterally generates expectedKey and rejects forged self-reported d.key handshakes", () => {
		const win = { id: "iframe-win-1" };
		const otherWin = { id: "iframe-win-evil" };
		const entry = createFrameEntry({
			id: "frame-1",
			contentWindow: win,
			cap: "cap-secret-1",
			issueId: "I100",
			keyGenerator: () => "parent-issued-uuid-1",
		});

		const challenge = buildChallengeMessage(entry);
		expect(challenge).toEqual({
			leaf: "challenge",
			piplus: "challenge",
			key: "parent-issued-uuid-1",
			cap: "cap-secret-1",
		});

		// Forged `document` handshake with iframe's own `d.key` must be rejected (both leaf & legacy piplus)
		const forged = verifyFrameMessage(entry, win, {
			leaf: "document",
			key: "forged-key-from-iframe",
			cap: "cap-secret-1",
		}, "null");
		expect(forged).toEqual({ ok: false, reason: "key_mismatch" });
		expect(entry.ready).toBe(false);

		// Wrong source window rejected
		expect(
			verifyFrameMessage(entry, otherWin, {
				leaf: "ready",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
			}, "null"),
		).toEqual({ ok: false, reason: "source_mismatch" });

		// Non-opaque origin rejected fail-closed (sandbox without allow-same-origin always emits origin === "null")
		for (const badOrigin of [undefined, null, "", "https://evil.example", "http://127.0.0.1:4173"]) {
			expect(
				verifyFrameMessage(entry, win, {
					leaf: "ready",
					key: "parent-issued-uuid-1",
					cap: "cap-secret-1",
				}, badOrigin),
			).toEqual({ ok: false, reason: "origin_mismatch" });
		}

		// Wrong capability token rejected
		expect(
			verifyFrameMessage(entry, win, {
				leaf: "ready",
				key: "parent-issued-uuid-1",
				cap: "wrong-cap",
			}, "null"),
		).toEqual({ ok: false, reason: "cap_mismatch" });

		// Valid canonical `leaf` challenge echo succeeds
		expect(
			verifyFrameMessage(entry, win, {
				leaf: "ready",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
			}, "null"),
		).toEqual({ ok: true, action: { kind: "ready" } });
		expect(entry.ready).toBe(true);

		// Legacy `piplus` envelope remains backward-compatible for saved artifacts
		expect(
			verifyFrameMessage(entry, win, {
				piplus: "resize",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
				height: 420,
			}, "null"),
		).toEqual({ ok: true, action: { kind: "resize", height: 420 } });

		// Matching dual fields (`leaf` === `piplus`) succeed
		expect(
			verifyFrameMessage(entry, win, {
				leaf: "ready",
				piplus: "ready",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
			}, "null"),
		).toEqual({ ok: true, action: { kind: "ready" } });

		// Conflicting dual fields or non-string action fields fail closed
		expect(
			verifyFrameMessage(entry, win, {
				leaf: "ready",
				piplus: "unknown",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
				id: "r1",
				text: "smuggled",
			}, "null"),
		).toEqual({ ok: false, reason: "invalid_payload" });

		expect(
			verifyFrameMessage(entry, win, {
				leaf: 123,
				piplus: "unknown",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
				id: "r1",
				text: "smuggled",
			}, "null"),
		).toEqual({ ok: false, reason: "invalid_payload" });

		expect(
			verifyFrameMessage(entry, win, {
				leaf: "ready",
				piplus: {},
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
			}, "null"),
		).toEqual({ ok: false, reason: "invalid_payload" });

		// Tampered frame rejects all subsequent messages
		entry.tampered = true;
		expect(
			verifyFrameMessage(entry, win, {
				leaf: "unknown",
				key: "parent-issued-uuid-1",
				cap: "cap-secret-1",
				id: "r1",
				text: "hello",
			}, "null"),
		).toEqual({ ok: false, reason: "tampered" });
	});

	it("validateOpenLink requires real user gesture and http/https protocol only", () => {
		expect(validateOpenLink("https://example.com", { userActivationActive: false })).toEqual({
			ok: false,
			reason: "no_user_gesture",
		});
		expect(validateOpenLink("javascript:alert(1)", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "unsafe_protocol",
		});
		expect(validateOpenLink("data:text/html,<script>", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "unsafe_protocol",
		});
		expect(validateOpenLink("file:///etc/passwd", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "unsafe_protocol",
		});
		expect(validateOpenLink("not a url", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});
		expect(validateOpenLink("https://example.com/docs", { userActivationActive: true })).toEqual({
			ok: true,
			url: "https://example.com/docs",
		});
		expect(
			validateOpenLink("/api/deliverables/deliver%2Frelease.html/1/page/cap_123/pkg.dmg", {
				userActivationActive: true,
				baseOrigin: "http://127.0.0.1:3140",
			}),
		).toEqual({
			ok: true,
			url: "http://127.0.0.1:3140/api/deliverables/deliver%2Frelease.html/1/page/cap_123/pkg.dmg",
		});
		expect(validateOpenLink("/api/deliverables/../../api/secrets", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});
		expect(validateOpenLink("/settings", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});
		expect(validateOpenLink("//evil.com/api/deliverables/x", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});

		expect(isSafeHttpUrl("http://localhost:3000")).toBe(true);
		expect(isSafeHttpUrl("https://leaf.local")).toBe(true);
		expect(isSafeHttpUrl("javascript:void(0)")).toBe(false);
	});
});

describe("Gateway S5 auth & issue action alignment L1 tests", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("signInWithPassphrase posts { passphrase } to /api/session", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ ok: true, token: "tok-1" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		const res = await signInWithPassphrase("secret-pass");
		expect(res.ok).toBe(true);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0]!;
		expect(String(url)).toBe("/api/session");
		expect(init?.method).toBe("POST");
		expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({ passphrase: "secret-pass" });
	});

	it("submitIssueAction aligns reply/close/return with Gateway /api/issues routes without hitting /api/approvals/", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		await submitIssueAction({ kind: "reply", issueId: "I100", body: "回复内容" });
		await submitIssueAction({ kind: "close", issueId: "I100", body: "已完成" });
		await submitIssueAction({ kind: "return", issueId: "I100", body: "请补充日志" });

		const calls = fetchSpy.mock.calls.map(([u, init]) => ({
			url: String(u),
			method: init?.method,
			body: JSON.parse(String(init?.body ?? "{}")),
		}));

		expect(calls).toEqual([
			{ url: "/api/issues/I100/say", method: "POST", body: { text: "回复内容", seenRequestSeqs: [] } },
			{ url: "/api/issues/I100/close", method: "POST", body: { reason: "已完成" } },
			{ url: "/api/issues/I100/reopen", method: "POST", body: {} },
			{ url: "/api/issues/I100/say", method: "POST", body: { text: "请补充日志", seenRequestSeqs: [] } },
		]);
		expect(calls.some((c) => c.url.includes("/api/approvals/"))).toBe(false);
	});
});
