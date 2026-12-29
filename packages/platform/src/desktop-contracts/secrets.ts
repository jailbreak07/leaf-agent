/** Free-text redaction shared by the sidecar and browser UI. */
export const REDACTION_MARK = "•••";

/** A value that may be double-quoted, single-quoted or bare. Quotes are kept, the content is masked. */
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"']+)`;

function maskValue(value: string): string {
	const q = value[0];
	return (q === '"' || q === "'") && value.length >= 2 && value.endsWith(q) ? `${q}${REDACTION_MARK}${q}` : REDACTION_MARK;
}

/** [pattern, replacer]: group 1 is a prefix kept verbatim, group 2 (if any) the secret value. */
const PREFIXED_PATTERNS: ReadonlyArray<RegExp> = [
	// --token=xxx / --api-key "xxx" / --auth-token='xxx' / --password=xxx style CLI flags
	new RegExp(String.raw`(--?(?:[A-Za-z0-9]+[-_])*(?:api[-_]?key|token|secret|password|passwd|auth|access[-_]?key|credentials?)(?:=|\s+))(${VALUE})`, "gi"),
	// KEY=value assignments whose key looks sensitive (LINEAR_API_KEY="…", export GH_TOKEN='…')
	new RegExp(String.raw`(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PAT|CREDENTIAL)[A-Z0-9_]*=)(${VALUE})`, "g"),
	// Authorization: Basic <anything> (header context, any case)
	new RegExp(String.raw`(\bauthorization\s*[:=]\s*["']?basic\s+)([^\s"']+)`, "gi"),
];

const SECRET_PATTERNS: readonly RegExp[] = [
	// URL userinfo: scheme://user:password@host
	/(?<=[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi,
	// Query-string secrets
	/(?<=[?&](?:key|token|api_key|apikey|access_token|secret)=)[^&\s#]+/gi,
	// Authorization headers (scheme names are case-insensitive per RFC 9110)
	/(?<=\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
	// Bare `Basic <base64>` credentials: must look like base64 (contains a digit, + / or padding)
	/(?<=\bBasic\s+)(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/g,
	// JWTs (header.payload.signature)
	/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
	// Well-known token shapes
	/\bsk-[A-Za-z0-9_-]{16,}\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	// Long opaque blobs (hex/base64url) — 40+ chars mixing digits and letters (paths excluded: no "/")
	/\b(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{40,}={0,2}/g,
];

/** Replace anything that looks like a credential with a neutral mark. Idempotent. */
export function redactSecretLike(text: string): string {
	if (typeof text !== "string") return "";
	let out = text;
	for (const pattern of PREFIXED_PATTERNS) out = out.replace(pattern, (_m, prefix: string, value: string) => `${prefix}${maskValue(value)}`);
	for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTION_MARK);
	return out;
}
