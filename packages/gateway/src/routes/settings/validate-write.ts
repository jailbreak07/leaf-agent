import { validateProviderBaseUrl } from '../../../../platform/src/index.ts';
import { validAgentSetting } from '../../agent-settings.ts';
import { sendError } from '../../auth.ts';
import { isManagedRuntimeForbiddenSettingKey, isManagedRuntimeMode } from '../../managed-runtime.ts';
import { findPrototypePollutionKey, findSecretViolation, isPrototypePollutionKey } from '../../settings-store.ts';
import { readJsonBody, type RouteRequest } from '../context.ts';
import { decodeScopedSettingKey, encodeScopedSettingKey } from './keys.ts';
import { validateLimit } from './limits.ts';
import { isInvalidRuntimeValue } from './models.ts';
import { EDITOR_WRITABLE_SETTING_KEYS, validatePreference } from './preferences.ts';
import { ensureAndCanonicalizeWorkspaceDir } from './workspace-policy.ts';

export interface SettingsWrite {
  patch: Record<string, unknown>;
  replace: boolean;
  plan: unknown;
}

// Reject invalid and unauthorized writes before touching the filesystem or entering the sync queue.
export async function readSettingsWrite(
  { ctx, req, res, method }: RouteRequest,
  isOwner: boolean,
): Promise<SettingsWrite | null> {
  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  const replace = method === 'PUT' && body.replace === true;
  let patch: Record<string, unknown> = {};
  const singleKey = typeof body.key === 'string' ? body.key : undefined;

  if (singleKey !== undefined) {
    const key = singleKey.trim();
    if (!key) { sendError(res, 400, 'BAD_REQUEST', 'key is required'); return null; }
    let scope: string | undefined;
    if (body.scope !== undefined && body.scope !== null) {
      if (typeof body.scope !== 'string') { sendError(res, 400, 'BAD_REQUEST', 'scope must be a string'); return null; }
      scope = body.scope.trim() || undefined;
    }
    if (isPrototypePollutionKey(key) || (scope && isPrototypePollutionKey(scope))) {
      sendError(res, 400, 'BAD_REQUEST', 'Forbidden setting key');
      return null;
    }
    const protoErr = findPrototypePollutionKey(body.value, key);
    if (protoErr) { sendError(res, 400, 'BAD_REQUEST', protoErr); return null; }
    if (isManagedRuntimeMode(ctx.env ?? process.env) && isManagedRuntimeForbiddenSettingKey(key)) {
      const msg = '托管在线工作台不支持修改工作目录、运行时引擎、CLI 路径或服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return null;
    }
    const secretErr =
      findSecretViolation(body.value, key) ??
      (scope ? findSecretViolation(scope, 'scope') ?? findSecretViolation(null, scope) : null);
    if (secretErr) { sendError(res, 400, 'SECRET_NOT_ALLOWED', secretErr); return null; }
    if (isInvalidRuntimeValue(key, body.value)) {
      sendError(res, 400, 'BAD_REQUEST', `Invalid runtime mode for "${key}": unsupported runtime mode`);
      return null;
    }
    const storageKey = encodeScopedSettingKey(key, scope);
    patch = { [storageKey]: body.value === null ? undefined : body.value };
  } else if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
    patch = body.settings as Record<string, unknown>;
  } else if (method === 'PUT' || method === 'PATCH') {
    const { replace: _r, ...rest } = body;
    if (Object.keys(rest).length > 0 || replace) {
      patch = rest;
    } else {
      sendError(res, 400, 'BAD_REQUEST', 'key or settings object is required');
      return null;
    }
  } else {
    sendError(res, 400, 'BAD_REQUEST', 'key or settings object is required');
    return null;
  }

  if (isManagedRuntimeMode(ctx.env ?? process.env)) {
    if (replace) {
      const msg = '托管在线工作台不支持整体覆盖设置';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return null;
    }
    for (const k of Object.keys(patch)) {
      const decoded = decodeScopedSettingKey(k);
      if (isPrototypePollutionKey(k) || isPrototypePollutionKey(decoded.key) || (decoded.scope && isPrototypePollutionKey(decoded.scope))) {
        sendError(res, 400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
        return null;
      }
      if (isManagedRuntimeForbiddenSettingKey(k)) {
        const msg = '托管在线工作台不支持修改工作目录、运行时引擎、CLI 路径或服务商密钥';
        sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
        return null;
      }
    }
  }

  if (req.headers['x-leaf-root-token'] !== undefined &&
      (replace || Object.entries(patch).some(([k, v]) => !validAgentSetting(k, v)))) {
    sendError(res, 403, 'FORBIDDEN', 'Unsupported assistant setting');
    return null;
  }

  // The subscription is only a hint for this onboarding write, including flat PUT payloads.
  const plan = body.plan ?? patch.plan;
  if (patch.onboardingCompleted === true && Object.hasOwn(patch, 'plan')) {
    patch = { ...patch };
    delete patch.plan;
  }

  for (const [storageKey, value] of Object.entries(patch)) {
    const { key, scope } = decodeScopedSettingKey(storageKey);
    if (key.trim() === 'gatewayPort') {
      if (storageKey !== 'gatewayPort' || !Number.isInteger(value) || Number(value) <= 0 || Number(value) > 65_535) {
        sendError(res, 400, 'BAD_REQUEST', 'gatewayPort must be an integer from 1 to 65535');
        return null;
      }
    }
    const raw = singleKey ? body.value : value;
    const error = validatePreference(patch, storageKey, key.trim(), raw) ??
      validateLimit(patch, storageKey, key, scope, raw);
    if (error) {
      sendError(res, 400, 'BAD_REQUEST', error);
      return null;
    }
    if (key.trim() === 'model.tool') {
      if (storageKey !== 'model.tool' || (raw !== undefined && raw !== null && typeof raw !== 'string')) {
        sendError(res, 400, 'BAD_REQUEST', 'model.tool 需为工作区级字符串或 null');
        return null;
      }
      const trimmedTool = typeof raw === 'string' ? raw.trim() : '';
      patch = {
        ...patch,
        'model.tool':
          !trimmedTool || trimmedTool.toLowerCase() === 'auto' || trimmedTool.toLowerCase() === 'default'
            ? undefined
            : trimmedTool,
      };
    }
  }

  if (!singleKey) {
    for (const [k, v] of Object.entries(patch)) {
      const decoded = decodeScopedSettingKey(k);
      if (isPrototypePollutionKey(k) || isPrototypePollutionKey(decoded.key) || (decoded.scope && isPrototypePollutionKey(decoded.scope))) {
        sendError(res, 400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
        return null;
      }
      const protoErr = findPrototypePollutionKey(v, k);
      if (protoErr) { sendError(res, 400, 'BAD_REQUEST', protoErr); return null; }
      const secretErr =
        findSecretViolation(v, decoded.key) ??
        (decoded.scope ? findSecretViolation(decoded.scope, 'scope') ?? findSecretViolation(null, decoded.scope) : null);
      if (secretErr) { sendError(res, 400, 'SECRET_NOT_ALLOWED', secretErr); return null; }
      if (isInvalidRuntimeValue(decoded.key, v)) {
        sendError(res, 400, 'BAD_REQUEST', `Invalid runtime mode for "${decoded.key}": unsupported runtime mode`);
        return null;
      }
    }
  }

  if (
    patch.onboardingCompleted === true &&
    typeof patch.projectRuntime === 'string' &&
    patch.projectRuntime.trim() &&
    patch.rootRuntime === undefined &&
    patch['runtime.root'] === undefined
  ) {
    patch = { ...patch, rootRuntime: patch.projectRuntime.trim() };
  }

  if (replace && !isOwner) {
    sendError(res, 403, 'FORBIDDEN', '需要管理员（Owner）登录会话才能整体覆盖设置');
    return null;
  }
  if (!isOwner && Object.keys(patch).some((k) => !EDITOR_WRITABLE_SETTING_KEYS.has(k))) {
    sendError(
      res,
      403,
      'FORBIDDEN',
      '需要管理员（Owner）登录会话才能修改非界面偏好设置',
    );
    return null;
  }

  // Unified host-side workspace validation, directory creation & canonicalization
  for (const storageKey of Object.keys(patch)) {
    const decodedKey = decodeScopedSettingKey(storageKey).key.trim();
    const rawVal = patch[storageKey];
    if (
      (decodedKey === 'workspaceDir' || decodedKey === 'defaultWorkspace') &&
      rawVal !== undefined &&
      rawVal !== null &&
      !(typeof rawVal === 'string' && rawVal.trim() === '')
    ) {
      try {
        const canonicalWs = await ensureAndCanonicalizeWorkspaceDir(rawVal, ctx.env, ctx.config);
        patch = { ...patch, [storageKey]: canonicalWs };
      } catch (err: unknown) {
        const e = err as Error & { status?: number; code?: string };
        sendError(res, e.status ?? 400, e.code ?? 'INVALID_WORKSPACE_DIR', e.message);
        return null;
      }
    } else if (
      decodedKey === 'providerBaseUrl' &&
      rawVal !== undefined &&
      rawVal !== null &&
      !(typeof rawVal === 'string' && rawVal.trim() === '')
    ) {
      if (typeof rawVal !== 'string') {
        sendError(res, 400, 'INVALID_PROVIDER_BASE_URL', 'providerBaseUrl must be a non-empty http(s) URL');
        return null;
      }
      const checked = validateProviderBaseUrl(rawVal);
      if (!checked.ok) {
        sendError(res, 400, 'INVALID_PROVIDER_BASE_URL', checked.error);
        return null;
      }
      patch = { ...patch, [storageKey]: checked.normalized };
    }
  }
  return { patch, replace, plan };
}
