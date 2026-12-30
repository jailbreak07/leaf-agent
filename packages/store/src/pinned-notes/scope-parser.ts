// Single source of truth for parsing, validating, and normalizing `systemPin` scopes
// across store (read), kernel (write), and execd/runner (capability proxy).

export interface PinScopeRuleObject {
  roles?: string[];
  include?: string[];
  subtree?: string[];
  exclude?: string[];
}

export type PinScopeRuleItem = string | PinScopeRuleObject;

export interface ParsedPinScope {
  /** Canonical normalized scope string safe to persist in `messages_meta.meta.scope`. */
  normalized: string;
  /** Whether the scope is a simple string token or a JSON rule array. */
  kind: 'string' | 'rules';
  /** Present when `kind === 'string'`. */
  token?: string;
  /** Present when `kind === 'rules'` (always non-empty; single rule objects are auto-wrapped in `[rule]`). */
  rules?: PinScopeRuleItem[];
  /** True when the scope targets any wildcard, global, or role scope (not strictly confined to a single actor/project subtree). */
  hasWildcard: boolean;
}

export class PinScopeValidationError extends Error {
  readonly code = 'INVALID_ARGUMENT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PinScopeValidationError';
  }
}

export const GLOBAL_WILDCARD_PIN_SCOPES = new Set(['*', 'all', 'global', 'owner', 'workspace']);
// Keep legacy `'project'` accepted in persisted `systemPin` scope rules so existing
// workspace notes storing `{"roles":["project","root","worker"]}` continue to parse cleanly.
export const ROLE_PIN_SCOPES = new Set(['root', 'master', 'project', 'worker']);
const ALLOWED_RULE_ROLE_VALUES = new Set(['*', 'all', 'root', 'master', 'project', 'worker']);
const ALLOWED_PIN_RULE_KEYS = new Set(['roles', 'include', 'subtree', 'exclude']);
const RESERVED_GARBAGE_LITERALS = new Set([
  'null',
  'true',
  'false',
  'undefined',
  'nan',
  'infinity',
  'prototype',
  '__proto__',
  'constructor',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
]);
const PIN_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Bare non-keyword actor/project IDs must contain a digit or `-`/`_` separator (e.g. `agent1`, `proj-alpha`). */
const STRUCTURED_BARE_ID_RE = /[0-9_-]/;

function isForbiddenBareIdentifier(token: string): boolean {
  const lower = token.toLowerCase();
  return RESERVED_GARBAGE_LITERALS.has(lower) || token in Object.prototype;
}

function validatePinScopeToken(
  rawToken: string,
  opts: { allowSubtreePrefix: boolean; allowWildcard: boolean; requireStructuredBareId?: boolean },
): { token: string; hasWildcard: boolean } {
  const token = rawToken.trim();
  if (!token) {
    throw new PinScopeValidationError('Pin scope token must be a non-empty string');
  }
  const lower = token.toLowerCase();
  if (GLOBAL_WILDCARD_PIN_SCOPES.has(lower)) {
    if (!opts.allowWildcard) {
      throw new PinScopeValidationError(`Wildcard scope "${token}" is not allowed in this position`);
    }
    return { token: lower, hasWildcard: true };
  }
  if (ROLE_PIN_SCOPES.has(lower)) {
    return { token: lower, hasWildcard: true };
  }
  if (token.includes(':')) {
    const colonIdx = token.indexOf(':');
    const prefix = token.slice(0, colonIdx);
    const rest = token.slice(colonIdx + 1);
    const allowedPrefix =
      prefix === 'actor' ||
      prefix === 'project' ||
      (opts.allowSubtreePrefix && prefix === 'subtree');
    if (!allowedPrefix) {
      const expected = opts.allowSubtreePrefix ? 'actor:, project:, or subtree:' : 'actor: or project:';
      throw new PinScopeValidationError(
        `Invalid pin scope prefix "${prefix}:" in "${token}" (expected ${expected})`,
      );
    }
    if (!rest || !PIN_SCOPE_ID_RE.test(rest) || isForbiddenBareIdentifier(rest)) {
      throw new PinScopeValidationError(`Invalid target identifier "${rest}" in pin scope "${token}"`);
    }
    const targetLower = rest.toLowerCase();
    const hasWildcard =
      GLOBAL_WILDCARD_PIN_SCOPES.has(targetLower) || ROLE_PIN_SCOPES.has(targetLower);
    return { token: `${prefix}:${rest}`, hasWildcard };
  }
  if (!PIN_SCOPE_ID_RE.test(token) || isForbiddenBareIdentifier(token)) {
    throw new PinScopeValidationError(
      `Invalid pin scope "${token}" (expected global/workspace/role, actor:<id>, project:<id>, subtree:<id>, valid actor/project id, or JSON rule array/object)`,
    );
  }
  if (opts.requireStructuredBareId !== false && !STRUCTURED_BARE_ID_RE.test(token)) {
    throw new PinScopeValidationError(
      `Invalid bare pin scope "${token}" (unprefixed non-keyword IDs must contain at least one digit, "-", or "_"; use actor:<id> or project:<id> for plain names)`,
    );
  }
  return { token, hasWildcard: false };
}

function validatePinScopeRuleObject(
  rawObj: Record<string, unknown>,
  stored: boolean,
): { rule: PinScopeRuleObject; hasWildcard: boolean } {
  for (const key of Object.keys(rawObj)) {
    if (!ALLOWED_PIN_RULE_KEYS.has(key)) {
      throw new PinScopeValidationError(
        `Unknown key "${key}" in pin scope rule (allowed keys: roles, include, subtree, exclude)`,
      );
    }
  }

  const rule: PinScopeRuleObject = {};
  let hasWildcard = false;

  if (rawObj.roles !== undefined) {
    if (!Array.isArray(rawObj.roles) || rawObj.roles.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "roles" must be a non-empty string array');
    }
    const roles: string[] = [];
    for (const item of rawObj.roles) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "roles" entries must be strings');
      }
      const norm = item.trim().toLowerCase();
      // A retired role in an old pin must not suppress its other recipients.
      if (stored && norm === 'dream') continue;
      if (!norm || !ALLOWED_RULE_ROLE_VALUES.has(norm)) {
        throw new PinScopeValidationError(
          `Invalid role "${item}" in pin scope rule "roles" (allowed: *, all, root, master, project, worker)`,
        );
      }
      roles.push(norm);
    }
    rule.roles = roles;
    hasWildcard = true;
  }

  if (rawObj.include !== undefined) {
    if (!Array.isArray(rawObj.include) || rawObj.include.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "include" must be a non-empty string array');
    }
    const include: string[] = [];
    for (const item of rawObj.include) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "include" entries must be strings');
      }
      const validated = validatePinScopeToken(item, { allowSubtreePrefix: false, allowWildcard: true });
      if (validated.hasWildcard) hasWildcard = true;
      include.push(validated.token);
    }
    rule.include = include;
  }

  if (rawObj.subtree !== undefined) {
    if (!Array.isArray(rawObj.subtree) || rawObj.subtree.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "subtree" must be a non-empty string array');
    }
    const subtree: string[] = [];
    for (const item of rawObj.subtree) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "subtree" entries must be strings');
      }
      const validated = validatePinScopeToken(item, { allowSubtreePrefix: false, allowWildcard: true });
      if (validated.hasWildcard) hasWildcard = true;
      subtree.push(validated.token);
    }
    rule.subtree = subtree;
  }

  if (rawObj.exclude !== undefined) {
    if (!Array.isArray(rawObj.exclude) || rawObj.exclude.length === 0) {
      throw new PinScopeValidationError('Pin scope rule "exclude" must be a non-empty string array');
    }
    const exclude: string[] = [];
    for (const item of rawObj.exclude) {
      if (typeof item !== 'string') {
        throw new PinScopeValidationError('Pin scope rule "exclude" entries must be strings');
      }
      const validated = validatePinScopeToken(item, {
        allowSubtreePrefix: false,
        allowWildcard: false,
        requireStructuredBareId: false,
      });
      exclude.push(validated.token);
    }
    rule.exclude = exclude;
  }

  if (!rule.roles && !rule.include && !rule.subtree) {
    throw new PinScopeValidationError(
      'Pin scope rule object must specify at least one non-empty matcher (roles, include, or subtree)',
    );
  }

  return { rule, hasWildcard };
}

/**
 * Single source of truth for parsing, validating, and normalizing `systemPin` scopes across
 * store (read), kernel (write), and execd/runner (capability proxy).
 *
 * - Accepts valid legacy/string scopes (`global`, `workspace`, `all`, `owner`, `*`, role names,
 *   `actor:<id>`, `project:<id>`, `subtree:<id>`, or bare actor/project IDs).
 * - Accepts JSON rule arrays (`[{"roles":...}, ...]`, `["project","root"]`).
 * - Auto-normalizes a single valid JSON rule object (`{"roles":["project","root"]}`) into `[rule]`.
 * - Rejects malformed JSON, empty rules, unknown keys, or unmatchable garbage strings with
 *   `PinScopeValidationError` (`code = 'INVALID_ARGUMENT'`).
 */
export function parseAndNormalizePinScope(rawScope: string): ParsedPinScope {
  return parsePinScope(rawScope, false);
}

export function parsePinScope(rawScope: string, stored: boolean): ParsedPinScope {
  if (typeof rawScope !== 'string') {
    throw new PinScopeValidationError('Pin scope must be a non-empty string');
  }
  const trimmed = rawScope.trim();
  if (!trimmed) {
    throw new PinScopeValidationError('Pin scope must be a non-empty string');
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PinScopeValidationError(
        `Malformed JSON pin scope: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        throw new PinScopeValidationError('Pin scope rule array must not be empty');
      }
      const rules: PinScopeRuleItem[] = [];
      let hasWildcard = false;
      for (const item of parsed) {
        if (typeof item === 'string') {
          const validated = validatePinScopeToken(item, { allowSubtreePrefix: true, allowWildcard: true });
          if (validated.hasWildcard) hasWildcard = true;
          rules.push(validated.token);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const validated = validatePinScopeRuleObject(item as Record<string, unknown>, stored);
          if (validated.hasWildcard) hasWildcard = true;
          rules.push(validated.rule);
        } else {
          throw new PinScopeValidationError(
            'Pin scope rule array entries must be valid scope strings or rule objects',
          );
        }
      }
      return {
        normalized: JSON.stringify(rules),
        kind: 'rules',
        rules,
        hasWildcard,
      };
    }

    if (parsed && typeof parsed === 'object') {
      const validated = validatePinScopeRuleObject(parsed as Record<string, unknown>, stored);
      const rules: PinScopeRuleItem[] = [validated.rule];
      return {
        normalized: JSON.stringify(rules),
        kind: 'rules',
        rules,
        hasWildcard: validated.hasWildcard,
      };
    }

    throw new PinScopeValidationError('JSON pin scope must be a rule object or non-empty rule array');
  }

  const validated = validatePinScopeToken(trimmed, { allowSubtreePrefix: true, allowWildcard: true });
  return {
    normalized: validated.token,
    kind: 'string',
    token: validated.token,
    hasWildcard: validated.hasWildcard,
  };
}
