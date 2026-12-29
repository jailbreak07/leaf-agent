import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mintRootToken, verifyRootToken } from "../../kernel/src/index.ts";
import { filterRuntimeEnv } from "../src/daemon.ts";

describe("capability/root-policy", () => {
	it("mints and verifies HMAC-SHA256 turn-scoped root tokens (fail-closed, timing-safe, expiry, runtimeEnv)", () => {
		const secret = "test-root-token-secret-32-bytes!!";
		const now = 1_700_000_000_000;
		const token = mintRootToken("agent206", secret, { ttlMs: 60_000, nowMs: now, nonce: "abc123" });
		assert.match(token, /^v1\.agent206\.1700000060000\.abc123\.[0-9a-f]{64}$/);

		const ok = verifyRootToken(token, secret, now + 10_000);
		assert.equal(ok.ok, true);
		if (ok.ok) {
			assert.equal(ok.actorId, "agent206");
			assert.equal(ok.expiresAtMs, now + 60_000);
			assert.equal(ok.nonce, "abc123");
		}

		assert.deepEqual(verifyRootToken(token, undefined, now + 10_000), {
			ok: false,
			reason: "root_token_secret_unconfigured",
		});
		assert.deepEqual(verifyRootToken(undefined, secret, now + 10_000), {
			ok: false,
			reason: "missing_root_token",
		});
		assert.deepEqual(verifyRootToken(token, "wrong-secret", now + 10_000), {
			ok: false,
			reason: "invalid_root_token_signature",
		});
		const tampered = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
		assert.deepEqual(verifyRootToken(tampered, secret, now + 10_000), {
			ok: false,
			reason: "invalid_root_token_signature",
		});
		assert.deepEqual(verifyRootToken(token, secret, now + 60_000), {
			ok: false,
			reason: "expired_root_token",
		});

		const filtered = filterRuntimeEnv({
			LEAF_ROOT_TOKEN: token,
			LEAF_ROOT_TOKEN_SECRET: secret,
			LEAF_ACTOR_ID: "agent206",
		});
		assert.equal(filtered.LEAF_ROOT_TOKEN, token);
		assert.equal(filtered.LEAF_ROOT_TOKEN_SECRET, undefined);
		assert.equal(filtered.LEAF_ACTOR_ID, "agent206");
	});
});
