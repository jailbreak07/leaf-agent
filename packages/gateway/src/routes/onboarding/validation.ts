import { maskProviderApiKeyFingerprint, redactSecrets } from '../../../../platform/src/index.ts';
import { findPrototypePollutionKey, findSecretViolation, isPrototypePollutionKey } from '../../settings-store.ts';
import { makeHttpError, sendCaughtRouteError, type RouteRequest } from '../context.ts';

export function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

export function sanitizeErrorText(err: unknown, secret?: string | null): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Onboarding request failed');
  if (secret && secret.length >= 4) {
    msg = msg.split(secret).join(maskProviderApiKeyFingerprint(secret));
  }
  return redactSecrets(msg).trim() || 'Onboarding request failed';
}

export function sendOnboardingCaughtError(
  res: RouteRequest['res'],
  err: unknown,
  defaultCode: string,
  submittedKey?: string | null,
): true {
  return sendCaughtRouteError(res, err, defaultCode, {
    formatMessage: (e) => sanitizeErrorText(e, submittedKey),
  });
}

export function validateNonSecretSettingsPatch(patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (isPrototypePollutionKey(k)) {
      throw makeHttpError(400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
    }
    const protoHit = findPrototypePollutionKey(v, k);
    if (protoHit) {
      throw makeHttpError(400, 'BAD_REQUEST', protoHit);
    }
    const violation = findSecretViolation(v, k);
    if (violation) {
      throw makeHttpError(400, 'SECRET_NOT_ALLOWED', violation);
    }
  }
}
