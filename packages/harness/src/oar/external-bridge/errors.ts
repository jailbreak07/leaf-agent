import { ModelConfirmationError, UnsupportedOptionError, type RefusableOption } from '../../contracts/driver.ts';
import { isEffortRefusalMessage } from '../../contracts/failure.ts';
import type { SecretScrubber } from '../oar-record-adapter.ts';

export function createAbortError(): Error {
  return Object.assign(new Error('Session open aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

const RESUME_CWD_UNRESUMABLE_REASONS = new Set([
  'not_listed',
  'other_cwd',
  'cwd_unreported',
  'listing_unavailable',
]);

export function mapUpstreamError(driverId: string, err: unknown, scrubber: SecretScrubber): Error {
  if (err instanceof ModelConfirmationError || err instanceof UnsupportedOptionError) return err;
  if (err instanceof Error) {
    const rec = err as Error & {
      code?: unknown;
      option?: unknown;
      requested?: unknown;
      reported?: unknown;
      reason?: unknown;
      sessionId?: unknown;
      failure?: unknown;
      status?: unknown;
      credential?: unknown;
    };
    const msg = scrubber.redactText(err.message);
    if (err.name === 'ModelConfirmationError') {
      return new ModelConfirmationError(driverId, msg, {
        requested: typeof rec.requested === 'string' ? rec.requested : '',
        reported: typeof rec.reported === 'string' ? rec.reported : null,
        cause: err,
      });
    }
    if (err.name === 'UnsupportedOptionError') {
      const rawOpt = typeof rec.option === 'string' ? rec.option : 'mcpServers';
      const resumeReason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
      // Upstream OAR ResumeCwdError extends UnsupportedOptionError on `cwd` when a stored
      // session is omitted from `session/list` (`not_listed`) or cannot confirm its cwd.
      // Surface it as an unresumable session error so Runner/execd invalidate the stale ID
      // and recover cleanly to a fresh session instead of wedging on deterministic config refusal.
      if (rawOpt === 'cwd' && RESUME_CWD_UNRESUMABLE_REASONS.has(resumeReason)) {
        const wrapped = new Error(msg, { cause: err }) as Error & {
          code: string;
          reason: string;
          sessionId?: string;
        };
        wrapped.name = 'SessionUnavailableError';
        wrapped.reason = resumeReason;
        wrapped.code = resumeReason === 'not_listed' ? 'session_not_found' : 'session_resume_unavailable';
        if (typeof rec.sessionId === 'string') {
          wrapped.sessionId = rec.sessionId;
        }
        return wrapped;
      }
      const mappedOpt = (
        rawOpt === 'launchArgs'
          ? 'nativePermissions'
          : rawOpt === 'effort' || rawOpt === 'effortFallback'
            ? 'reasoningEffort'
            : rawOpt
      ) as RefusableOption;
      return new UnsupportedOptionError(driverId, mappedOpt, msg, { cause: err });
    }
    if (err.name === 'RuntimeFailureError') {
      const failure =
        typeof rec.failure === 'string' && rec.failure.trim().length > 0 ? rec.failure.trim() : undefined;
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code?: string;
        failure?: string;
        kind?: string;
        httpStatus?: number;
        credential?: string;
      };
      wrapped.name = 'RuntimeFailureError';
      if (failure) {
        wrapped.failure = failure;
        wrapped.kind = failure;
      }
      const rawCode = typeof rec.code === 'string' && rec.code.trim().length > 0 ? rec.code.trim() : failure;
      if (rawCode) wrapped.code = rawCode;
      if (typeof rec.status === 'number' && Number.isInteger(rec.status)) wrapped.httpStatus = rec.status;
      if (typeof rec.credential === 'string') wrapped.credential = rec.credential;
      return wrapped;
    }
    if (isEffortRefusalMessage(msg)) {
      return new UnsupportedOptionError(driverId, 'reasoningEffort', msg, { cause: err });
    }
    if (err.name === 'SessionUnavailableError') {
      const reason = typeof rec.reason === 'string'
        ? rec.reason
        : 'unavailable';
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code: string;
        reason: string;
        sessionId?: string;
      };
      wrapped.name = 'SessionUnavailableError';
      wrapped.reason = reason;
      wrapped.code = reason === 'in_use' ? 'session_in_use' : 'session_unavailable';
      if (typeof rec.sessionId === 'string') {
        wrapped.sessionId = rec.sessionId;
      }
      return wrapped;
    }
    if (err.name === 'SessionNotFoundError') {
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code: string;
        sessionId?: string;
      };
      wrapped.name = 'SessionNotFoundError';
      wrapped.code = 'session_not_found';
      if (typeof rec.sessionId === 'string') {
        wrapped.sessionId = rec.sessionId;
      }
      return wrapped;
    }
    // Preserve structured domain errors (SandboxUnavailableError, WriteScopeViolationError, AbortError, etc.)
    // with their original prototype and `.code` intact.
    if (
      (typeof rec.code === 'string' && rec.code.length > 0) ||
      err.name === 'SandboxUnavailableError' ||
      err.name === 'WriteScopeViolationError'
    ) {
      if (msg !== err.message) {
        try {
          err.message = msg;
        } catch {
          // Read-only message property — keep original error instance intact
        }
      }
      return err;
    }
    const wrapped = new Error(msg, { cause: err });
    wrapped.name = err.name;
    return wrapped;
  }
  return new Error(scrubber.redactText(String(err)));
}
