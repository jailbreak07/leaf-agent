/** Shared error formatting for kept desktop components.
 *
 * Host errors may include credentials, DSNs, or headers. Keep the redaction boundary
 * close to UI call sites while retired preview-only state hooks stay out of the package.
 */
import { redactSecretLike } from "./secrets.ts";

const FALLBACK_ERROR = "出了点问题，请稍后再试";

/** Owner-facing error text. Always redacted before it reaches rendered UI. */
export function errorMessage(err: unknown): string {
	const raw = err instanceof Error && err.message ? err.message : typeof err === "string" && err ? err : FALLBACK_ERROR;
	return redactSecretLike(raw);
}
