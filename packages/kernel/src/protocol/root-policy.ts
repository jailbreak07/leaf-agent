import crypto from "node:crypto";

export const DEFAULT_ROOT_TOKEN_TTL_MS = 15 * 60 * 1000;

export interface MintRootTokenOptions {
	ttlMs?: number;
	nowMs?: number;
	nonce?: string;
	actorKind?: string;
	version?: "v1" | "v2";
}

export type VerifyRootTokenResult =
	| {
			ok: true;
			version?: "v1" | "v2";
			actorId: string;
			actorKind?: string | null;
			expiresAtMs: number;
			nonce: string;
	  }
	| {
			ok: false;
			reason: string;
	  };

/**
 * Mints an unforgeable turn-scoped HMAC-SHA256 capability token for privileged root policy/background operations:
 * - `v1.<actorId>.<expiresAtMs>.<nonce>.<hmacHex>` (default backward-compatible format)
 * - `v2.<actorId>.<actorKind>.<expiresAtMs>.<nonce>.<hmacHex>` (when `actorKind` or `version: "v2"` is set)
 */
export function mintRootToken(
	actorId: string,
	secret: string,
	options: MintRootTokenOptions = {},
): string {
	const trimmedActor = typeof actorId === "string" ? actorId.trim() : "";
	if (!trimmedActor || trimmedActor.includes(".")) {
		throw new Error(`Invalid actorId for root token: ${JSON.stringify(actorId)}`);
	}
	if (typeof secret !== "string" || secret.trim() === "") {
		throw new Error("LEAF_ROOT_TOKEN_SECRET must be a non-empty string to mint root tokens");
	}
	const nowMs = options.nowMs ?? Date.now();
	const ttlMs = options.ttlMs ?? DEFAULT_ROOT_TOKEN_TTL_MS;
	if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
		throw new Error(`Invalid ttlMs for root token: ${ttlMs}`);
	}
	const expiresAtMs = Math.floor(nowMs + ttlMs);
	const nonce = (options.nonce ?? crypto.randomBytes(12).toString("hex")).trim();
	if (!nonce || nonce.includes(".")) {
		throw new Error("Invalid nonce for root token");
	}
	let payload: string;
	if (options.actorKind !== undefined || options.version === "v2") {
		const normalizedKind = typeof options.actorKind === "string" ? options.actorKind.trim().toLowerCase() : "";
		if (!normalizedKind || normalizedKind.includes(".")) {
			throw new Error(`Invalid actorKind for v2 root token: ${JSON.stringify(options.actorKind)}`);
		}
		payload = `v2.${trimmedActor}.${normalizedKind}.${expiresAtMs}.${nonce}`;
	} else {
		payload = `v1.${trimmedActor}.${expiresAtMs}.${nonce}`;
	}
	const hmacHex = crypto.createHmac("sha256", secret).update(payload).digest("hex");
	return `${payload}.${hmacHex}`;
}

/**
 * Verifies a turn-scoped root capability token (v1 or v2) using `crypto.timingSafeEqual`.
 * Fail-closed when `secret` is unset/empty (never falls back to any other secret).
 */
export function verifyRootToken(
	token: string | undefined | null,
	secret: string | undefined | null,
	nowMs: number = Date.now(),
): VerifyRootTokenResult {
	if (typeof secret !== "string" || secret.trim() === "") {
		return { ok: false, reason: "root_token_secret_unconfigured" };
	}
	if (typeof token !== "string" || token.trim() === "") {
		return { ok: false, reason: "missing_root_token" };
	}
	const parts = token.trim().split(".");
	let version: "v1" | "v2";
	let actorId: string;
	let actorKind: string | null = null;
	let expiresStr: string;
	let nonce: string;
	let hmacHex: string;
	let payload: string;

	if (parts.length === 5 && parts[0] === "v1") {
		version = "v1";
		[, actorId, expiresStr, nonce, hmacHex] = parts;
		if (!actorId || !/^\d+$/.test(expiresStr) || !nonce || !/^[0-9a-f]{64}$/i.test(hmacHex)) {
			return { ok: false, reason: "malformed_root_token" };
		}
		payload = `${version}.${actorId}.${expiresStr}.${nonce}`;
	} else if (parts.length === 6 && parts[0] === "v2") {
		version = "v2";
		let rawKind: string;
		[, actorId, rawKind, expiresStr, nonce, hmacHex] = parts;
		if (!actorId || !rawKind || !/^\d+$/.test(expiresStr) || !nonce || !/^[0-9a-f]{64}$/i.test(hmacHex)) {
			return { ok: false, reason: "malformed_root_token" };
		}
		actorKind = rawKind.toLowerCase();
		payload = `${version}.${actorId}.${rawKind}.${expiresStr}.${nonce}`;
	} else {
		return { ok: false, reason: "malformed_root_token" };
	}

	const expectedHex = crypto.createHmac("sha256", secret).update(payload).digest("hex");
	const providedBuf = Buffer.from(hmacHex.toLowerCase(), "hex");
	const expectedBuf = Buffer.from(expectedHex, "hex");
	if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
		return { ok: false, reason: "invalid_root_token_signature" };
	}
	const expiresAtMs = Number.parseInt(expiresStr, 10);
	if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
		return { ok: false, reason: "expired_root_token" };
	}
	return { ok: true, version, actorId, actorKind, expiresAtMs, nonce };
}
