import { isNonChatUtilityModel } from '../../../../node/src/index.ts';
import {
  createPinnedFetch,
  redactSecrets,
  validateProviderBaseUrl,
  type DnsLookupAllFn,
} from '../../../../platform/src/index.ts';
import { matchOfficialProviderHost, type ProviderStorageKind } from '@leaf/platform/provider-descriptors';
import type { GatewayConfig } from '../../config.ts';
import {
  buildGatewayProviderProbeHeaders,
  buildGatewayProviderProbeTargets,
  normalizeGatewayVerifyProviderKind,
  type GatewayVerifyProviderKind,
} from '../onboarding-provider-verify.ts';
import {
  MAX_PREVIEW_CATALOG_MODELS,
  evaluateProviderModelsCatalog,
  isProbeRedirectResponse,
  parseJsonResponseBody,
  runOneTokenInferenceProbe,
  runProbeSsrfPreflight,
  type InferenceProbeUrl,
} from './probe-protocol.ts';
import { nonEmpty, sanitizeErrorText } from './validation.ts';
import { evaluateOnboardingWorkspaceStatus } from './workspace.ts';

type ProviderApiMode = 'chat' | 'responses' | 'anthropic';

export interface VerifyProviderConnectivityResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly gatewayOk: boolean;
  readonly providerOk: boolean;
  readonly reachable?: boolean;
  readonly endpointChecked: string;
  readonly verifiedBaseUrl?: string;
  readonly statusCode?: number;
  readonly models?: string[];
  readonly workspaceExists?: boolean;
  readonly workspaceValid?: boolean;
  readonly workspaceError?: string | null;
  readonly code?: string;
  readonly error?: string;
  readonly detail: string;
}

export interface ProviderEndpointProbeResult {
  readonly blockedBy?: 'host_blocked' | 'dns_blocked';
  readonly ok: boolean;
  readonly status?: number;
  readonly latencyMs: number;
  readonly endpointChecked: string;
  readonly verifiedBaseUrl?: string;
  readonly detail: string;
}

const PROBE_TIMEOUT_MS = 2_000;
const VERIFY_PROVIDER_DEFAULT_TIMEOUT_MS = 4_000;
const VERIFY_PROVIDER_MAX_TIMEOUT_MS = 5_000;

function onboardingNetworkErrorDetail(
  err: unknown,
  endpoint: string,
  signal: AbortSignal,
): string {
  const error = err as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } } | null;
  const cause = error?.cause;
  const code = String(cause?.code ?? error?.code ?? '').toUpperCase();
  if (signal.aborted || error?.name === 'AbortError' || cause?.name === 'AbortError' ||
      code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return `连接模型端点 ${endpoint} 超时，请确认服务响应正常后重试`;
  }
  if (code.startsWith('CERT_') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
      code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return `无法建立安全连接 ${endpoint}（证书校验失败），请检查 HTTPS 证书配置`;
  }
  if (code === 'ECONNREFUSED') {
    return `无法连接模型端点 ${endpoint}（目标端口拒绝连接），请确认本地或远程服务已启动`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `无法连接模型端点 ${endpoint}（域名无法解析），请检查地址拼写或网络连接`;
  }
  return `无法连接模型端点 ${endpoint}，请确认本地或远程服务正在运行且地址可达`;
}

// The wizard reports connectivity and workspace status, while saving a key
// needs a separate result that distinguishes blocked probes from retryable failures.
export function createProviderProbes(inferenceUrl: InferenceProbeUrl) {
  async function verifyProviderConnectivity(opts: {
    providerKind?: string;
    baseUrl: string;
    apiKey?: string;
    model?: string;
    verifyInference?: boolean;
    workspaceDir?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    lookupImpl?: DnsLookupAllFn;
    env?: NodeJS.ProcessEnv;
    config?: Pick<
      GatewayConfig,
      'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
    >;
  }): Promise<{ httpStatus: number; payload: VerifyProviderConnectivityResult }> {
    const started = Date.now();
    const workspaceStatus =
      typeof opts.workspaceDir === 'string' && opts.workspaceDir.trim()
        ? await evaluateOnboardingWorkspaceStatus(opts.workspaceDir, {
            env: opts.env,
            config: opts.config,
            probeExists: true,
          })
        : undefined;
    const workspaceExists = workspaceStatus?.workspaceExists;
    const workspaceValid = workspaceStatus?.workspaceValid;
    const workspaceError = workspaceStatus?.workspaceError;

    function probeResult(
      httpStatus: number,
      endpointChecked: string,
      detail: string,
      { latencyMs = Math.max(1, Date.now() - started), statusCode, models, verifiedBaseUrl, ok = false }:
        Partial<Pick<VerifyProviderConnectivityResult, 'latencyMs' | 'statusCode' | 'models' | 'verifiedBaseUrl' | 'ok'>> = {},
    ): { httpStatus: number; payload: VerifyProviderConnectivityResult } {
      return {
        httpStatus,
        payload: {
          ok,
          latencyMs,
          gatewayOk: true,
          providerOk: ok,
          ...(models ? { reachable: true } : {}),
          endpointChecked,
          ...(verifiedBaseUrl ? { verifiedBaseUrl } : {}),
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(models ? { models } : {}),
          ...(workspaceExists !== undefined ? { workspaceExists } : {}),
          ...(workspaceValid !== undefined ? { workspaceValid } : {}),
          ...(workspaceStatus !== undefined ? { workspaceError } : {}),
          ...(httpStatus >= 400 ? { code: 'INVALID_PROVIDER_CONFIG', error: detail } : {}),
          detail,
        },
      };
    }

    const urlCheck = validateProviderBaseUrl(opts.baseUrl);
    if (!urlCheck.ok) {
      return probeResult(
        400, redactSecrets(opts.baseUrl.trim()),
        `Base URL 无效（${urlCheck.error}），请填写合法的 http:// 或 https:// 地址`,
      );
    }

    const parsedUrl = new URL(urlCheck.normalized);
    const kind = normalizeGatewayVerifyProviderKind(opts.providerKind, parsedUrl);
    const trimmed = urlCheck.normalized;

    const rawTimeout =
      typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
        ? Math.floor(opts.timeoutMs)
        : VERIFY_PROVIDER_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(300, Math.min(VERIFY_PROVIDER_MAX_TIMEOUT_MS, rawTimeout));
    const deadline = started + timeoutMs;

    const preflight = await runProbeSsrfPreflight(parsedUrl, deadline, opts);
    if (!preflight.ok) {
      const safeUrl = redactSecrets(trimmed);
      if (preflight.kind === 'host_blocked') {
        return probeResult(400, safeUrl, `已拦截不安全的探测地址（SSRF 防护：${preflight.reason}）`);
      }
      if (preflight.kind === 'dns_blocked') {
        return probeResult(400, safeUrl, `已拦截解析到受限地址的探测请求（SSRF 防护：${preflight.reason}）`);
      }
      if (preflight.kind === 'dns_timeout') {
        return probeResult(200, safeUrl, `连接模型端点超时（DNS 解析超过 ${timeoutMs} ms），请检查网络或域名配置`);
      }
      return probeResult(
        200, safeUrl,
        `无法解析模型端点域名（DNS 查询失败：${redactSecrets(preflight.reason)}），已中止探测请求`,
      );
    }

    const { candidateTargets, isGeminiOpenAiCompat } = buildGatewayProviderProbeTargets(kind, trimmed, parsedUrl);
    const trimmedKey = nonEmpty(opts.apiKey);
    const headers = buildGatewayProviderProbeHeaders(kind, isGeminiOpenAiCompat, trimmedKey);
    const requestedModel = nonEmpty(opts.model);
    const canTryOneTokenFallback = Boolean(
      requestedModel && !isNonChatUtilityModel(requestedModel) && (kind !== 'gemini' || isGeminiOpenAiCompat),
    );

    const remainingFetchMs = Math.max(1, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingFetchMs);
    timer.unref?.();

    const labelMap: Record<GatewayVerifyProviderKind, string> = {
      openai: 'OpenAI 兼容',
      anthropic: 'Anthropic',
      gemini: 'Google Gemini',
      ollama: 'Ollama',
      lmstudio: 'LM Studio',
      custom: '自定义 OpenAI 兼容',
    };
    const label = labelMap[kind];
    let lastEndpointChecked = redactSecrets(candidateTargets[0]!.url);

    const tryOneTokenFallback = async (
      fetchFn: typeof fetch,
      preferredBaseUrl?: string,
      existingModels?: readonly string[],
    ): Promise<{ httpStatus: number; payload: VerifyProviderConnectivityResult } | null> => {
      if (!canTryOneTokenFallback || !requestedModel) return null;
      const postProbe = await runOneTokenInferenceProbe(inferenceUrl, {
        kind,
        isGeminiOpenAiCompat,
        candidateTargets,
        ...(preferredBaseUrl ? { preferredBaseUrl } : {}),
        model: requestedModel,
        headers,
        fetchFn,
        signal: controller.signal,
        started,
      });
      lastEndpointChecked = postProbe.endpointChecked;
      if (postProbe.outcome === 'ok') {
        const mergedModels = existingModels && existingModels.length > 0
          ? [requestedModel, ...existingModels.filter((m) => m !== requestedModel)].slice(0, MAX_PREVIEW_CATALOG_MODELS)
          : [requestedModel];
        return probeResult(
          200,
          postProbe.endpointChecked,
          `已通过最小对话探活验证 ${label} 端点与模型「${requestedModel}」可用`,
          {
            latencyMs: postProbe.latencyMs,
            statusCode: postProbe.statusCode,
            verifiedBaseUrl: postProbe.verifiedBaseUrl,
            models: mergedModels,
            ok: true,
          },
        );
      }
      if (postProbe.outcome === 'redirect') {
        return probeResult(
          200,
          postProbe.endpointChecked,
          `模型端点返回重定向（HTTP ${postProbe.statusCode}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
          { latencyMs: postProbe.latencyMs, statusCode: postProbe.statusCode },
        );
      }
      if (postProbe.outcome === 'permission_denied') {
        const detail = existingModels && existingModels.length > 0
          ? '当前密钥无权调用所选模型：密钥已通过连接校验，但服务商拒绝了该模型的对话请求（HTTP 403，权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。'
          : `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已开通该模型权限`;
        return probeResult(
          200,
          postProbe.endpointChecked,
          detail,
          {
            latencyMs: postProbe.latencyMs,
            statusCode: postProbe.statusCode,
            ...(existingModels ? { models: [...existingModels] } : {}),
          },
        );
      }
      if (postProbe.outcome === 'auth_error') {
        return probeResult(
          200,
          postProbe.endpointChecked,
          `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已过期`,
          {
            latencyMs: postProbe.latencyMs,
            statusCode: postProbe.statusCode,
            ...(existingModels ? { models: [...existingModels] } : {}),
          },
        );
      }
      return null;
    };

    try {
      await using transport = await createPinnedFetch(preflight.pin, opts.fetchImpl, { env: opts.env });
      const { fetchFn } = transport;
      for (let i = 0; i < candidateTargets.length; i += 1) {
        const target = candidateTargets[i]!;
        const probeUrl = target.url;
        const safeEndpoint = redactSecrets(probeUrl);
        const safeBaseUrl = redactSecrets(target.baseUrl);
        lastEndpointChecked = safeEndpoint;
        const res = await fetchFn(probeUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        const latencyMs = Math.max(1, Date.now() - started);

        if (isProbeRedirectResponse(res)) {
          return probeResult(
            200, safeEndpoint,
            `模型端点返回重定向（HTTP ${res.status}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
            { latencyMs, statusCode: res.status },
          );
        }

        if (res.ok) {
          const parsedBody = await parseJsonResponseBody(res);
          const evaluation = evaluateProviderModelsCatalog(parsedBody, kind, {
            requestedModel,
            secretToFilter: trimmedKey,
          });
          if (evaluation.status === 'invalid_envelope') {
            if (i + 1 < candidateTargets.length) {
              continue;
            }
            return probeResult(
              200, safeEndpoint,
              `端点返回 HTTP ${res.status}，但响应不是合法的 ${label} 模型列表 JSON（可能命中了维护页、登录页或错误路径），请检查 Base URL`,
              { latencyMs, statusCode: res.status },
            );
          }
          if (evaluation.status === 'empty_catalog') {
            if (i + 1 < candidateTargets.length) {
              continue;
            }
            const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
            if (fallbackRes) return fallbackRes;
            return probeResult(
              200, safeEndpoint,
              kind === 'ollama' || kind === 'lmstudio'
                ? `已连通 ${label} 服务，但未检测到已加载的可用模型，请先拉取或加载模型后再验证`
                : `已连通 ${label} 服务，但未检测到可用模型（模型列表为空），请先加载或开通可用模型后再验证`,
              { latencyMs, statusCode: res.status, models: [] },
            );
          }
          if (evaluation.status === 'model_not_found') {
            if (i + 1 < candidateTargets.length) {
              continue;
            }
            const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl, evaluation.previewModels);
            if (fallbackRes) return fallbackRes;
            return probeResult(
              200, safeEndpoint,
              `已连通 ${label} 服务，但模型列表中未找到所选模型「${requestedModel}」（可用模型示例：${evaluation.previewModels.slice(0, 4).join('、')}）`,
              { latencyMs, statusCode: res.status, models: evaluation.previewModels },
            );
          }
          if (opts.verifyInference === true) {
            const modelToVerify =
              requestedModel ?? evaluation.previewModels.find((m) => !isNonChatUtilityModel(m));
            if (modelToVerify && !isNonChatUtilityModel(modelToVerify) && (kind !== 'gemini' || isGeminiOpenAiCompat)) {
              const postProbe = await runOneTokenInferenceProbe(inferenceUrl, {
                kind,
                isGeminiOpenAiCompat,
                candidateTargets,
                preferredBaseUrl: target.baseUrl,
                model: modelToVerify,
                headers,
                fetchFn,
                signal: controller.signal,
                started,
              });
              lastEndpointChecked = postProbe.endpointChecked;
              if (postProbe.outcome === 'permission_denied') {
                return probeResult(
                  200,
                  postProbe.endpointChecked,
                  '当前密钥无权调用所选模型：密钥已通过连接校验，但服务商拒绝了该模型的对话请求（HTTP 403，权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。',
                  {
                    latencyMs: postProbe.latencyMs,
                    statusCode: postProbe.statusCode,
                    verifiedBaseUrl: safeBaseUrl,
                    models: evaluation.previewModels,
                  },
                );
              }
              if (postProbe.outcome === 'auth_error') {
                return probeResult(
                  200,
                  postProbe.endpointChecked,
                  `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已过期`,
                  {
                    latencyMs: postProbe.latencyMs,
                    statusCode: postProbe.statusCode,
                    verifiedBaseUrl: safeBaseUrl,
                    models: evaluation.previewModels,
                  },
                );
              }
              if (postProbe.outcome === 'redirect') {
                return probeResult(
                  200,
                  postProbe.endpointChecked,
                  `模型端点返回重定向（HTTP ${postProbe.statusCode}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
                  { latencyMs: postProbe.latencyMs, statusCode: postProbe.statusCode, models: evaluation.previewModels },
                );
              }
              if (postProbe.outcome === 'ok') {
                return probeResult(
                  200,
                  postProbe.endpointChecked,
                  `已通过本地网关验证 ${label} 服务端点与模型「${modelToVerify}」可用（检测到 ${evaluation.totalModels} 个模型）`,
                  {
                    latencyMs: postProbe.latencyMs,
                    statusCode: postProbe.statusCode,
                    verifiedBaseUrl: postProbe.verifiedBaseUrl,
                    models: evaluation.previewModels,
                    ok: true,
                  },
                );
              }
            }
          }
          const modelHint = `（检测到 ${evaluation.totalModels} 个可用模型）`;
          return probeResult(
            200, safeEndpoint,
            `已通过本地网关成功连通 ${label} 服务端点${modelHint}`,
            { latencyMs, statusCode: res.status, verifiedBaseUrl: safeBaseUrl, models: evaluation.previewModels, ok: true },
          );
        }

        // Bare root (`/models` -> `/v1/models`) and Ollama (`/models` <-> `/api/tags`) fallback on 404/405
        if ((res.status === 404 || res.status === 405) && i + 1 < candidateTargets.length) {
          continue;
        }

        if (res.status === 404 || res.status === 405 || res.status === 403) {
          const fallbackRes = await tryOneTokenFallback(fetchFn);
          if (fallbackRes) return fallbackRes;
        }

        let detail: string;
        if (res.status === 401 || res.status === 403) {
          detail = `模型服务鉴权失败（HTTP ${res.status}），请检查 API Key 是否正确或已过期`;
        } else if (res.status === 404) {
          detail = `模型端点路径不存在（HTTP 404，已探测 ${safeEndpoint}），请检查 Base URL 是否包含正确版本路径`;
        } else if (res.status === 429) {
          detail = `模型服务触发限流（HTTP 429），请稍后重试或检查 API 配额`;
        } else if (res.status >= 500) {
          detail = `模型服务暂时不可用（HTTP ${res.status}），请稍后重试`;
        } else {
          detail = `模型服务返回异常状态（HTTP ${res.status}），请检查 Base URL 与协议类型`;
        }

        return probeResult(200, safeEndpoint, detail, { latencyMs, statusCode: res.status });
      }

      throw new Error(`No candidate probe URLs resolved for ${label}`);
    } catch (err: unknown) {
      const latencyMs = Math.max(1, Date.now() - started);
      const detail = onboardingNetworkErrorDetail(err, lastEndpointChecked, controller.signal);
      return probeResult(200, lastEndpointChecked, detail, { latencyMs });
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeProviderEndpoint(opts: {
    provider: ProviderStorageKind;
    baseUrl: string;
    apiKey?: string;
    apiMode?: ProviderApiMode;
    model?: string;
    fallbackModel?: string;
    fetchImpl?: typeof fetch;
    lookupImpl?: DnsLookupAllFn;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  }): Promise<ProviderEndpointProbeResult> {
    const started = Date.now();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(opts.baseUrl);
    } catch {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        endpointChecked: redactSecrets(opts.baseUrl),
        detail: 'Invalid baseUrl for endpoint probe',
      };
    }

    const host = parsedUrl.hostname.toLowerCase();
    const isAnthropic =
      opts.provider === 'anthropic' ||
      opts.apiMode === 'anthropic' ||
      matchOfficialProviderHost(host) === 'anthropic';
    const isGemini = !isAnthropic && opts.provider === 'gemini';
    const probeKind: GatewayVerifyProviderKind = isAnthropic ? 'anthropic' : isGemini ? 'gemini' : 'openai';

    const trimmed = opts.baseUrl.replace(/\/+$/, '');
    const { candidateTargets, isGeminiOpenAiCompat } = buildGatewayProviderProbeTargets(probeKind, trimmed, parsedUrl);
    let lastEndpointChecked = redactSecrets(candidateTargets[0]!.url);

    const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
    const deadline = started + timeoutMs;

    const failProbe = (
      detail: string,
      status?: number,
      latencyMs = Math.max(1, Date.now() - started),
      endpointChecked = lastEndpointChecked,
    ): ProviderEndpointProbeResult => ({
      ok: false,
      ...(status !== undefined ? { status } : {}),
      latencyMs,
      endpointChecked,
      detail,
    });

    const preflight = await runProbeSsrfPreflight(parsedUrl, deadline, opts);
    if (!preflight.ok) {
      if (preflight.kind === 'host_blocked' || preflight.kind === 'dns_blocked') {
        const prefix = preflight.kind === 'dns_blocked' ? 'resolved address ' : '';
        return {
          ...failProbe(`Endpoint probe blocked (SSRF protection): ${prefix}${preflight.reason}`),
          blockedBy: preflight.kind,
        };
      }
      if (preflight.kind === 'dns_timeout') {
        return failProbe(`Endpoint probe timed out during DNS lookup after ${timeoutMs}ms`);
      }
      return failProbe(`Endpoint probe aborted (DNS lookup failed): ${redactSecrets(preflight.reason)}`);
    }

    const trimmedKey = nonEmpty(opts.apiKey);
    const headers = buildGatewayProviderProbeHeaders(probeKind, isGeminiOpenAiCompat, trimmedKey);
    const requestedModel = nonEmpty(opts.model);
    const inferenceModel = requestedModel ?? nonEmpty(opts.fallbackModel);
    const canTryOneTokenFallback = Boolean(
      inferenceModel && !isNonChatUtilityModel(inferenceModel) && (probeKind !== 'gemini' || isGeminiOpenAiCompat),
    );
    const label = isAnthropic ? 'Anthropic' : isGemini ? 'Gemini' : 'OpenAI';

    const remainingFetchMs = deadline - Date.now();
    if (remainingFetchMs <= 0) {
      return failProbe(`Endpoint probe timed out after ${timeoutMs}ms`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingFetchMs);
    timer.unref?.();

    const tryOneTokenFallback = async (
      fetchFn: typeof fetch,
      preferredBaseUrl?: string,
    ): Promise<ProviderEndpointProbeResult | null> => {
      if (!canTryOneTokenFallback || !inferenceModel) return null;
      const postProbe = await runOneTokenInferenceProbe(inferenceUrl, {
        kind: probeKind,
        isGeminiOpenAiCompat,
        candidateTargets,
        ...(preferredBaseUrl ? { preferredBaseUrl } : {}),
        model: inferenceModel,
        headers,
        fetchFn,
        signal: controller.signal,
        started,
      });
      lastEndpointChecked = postProbe.endpointChecked;
      if (postProbe.outcome === 'ok') {
        return {
          ok: true,
          status: postProbe.statusCode,
          latencyMs: postProbe.latencyMs,
          endpointChecked: postProbe.endpointChecked,
          verifiedBaseUrl: postProbe.verifiedBaseUrl,
          detail: `${label}-compatible endpoint verified via minimal inference probe`,
        };
      }
      if (postProbe.outcome === 'redirect') {
        return failProbe(
          `Endpoint returned redirect (HTTP ${postProbe.statusCode}); redirects are disabled to prevent credential leakage`,
          postProbe.statusCode,
          postProbe.latencyMs,
          postProbe.endpointChecked,
        );
      }
      if (postProbe.outcome === 'auth_error' || postProbe.outcome === 'permission_denied') {
        return failProbe(
          `Endpoint returned HTTP ${postProbe.statusCode}`,
          postProbe.statusCode,
          postProbe.latencyMs,
          postProbe.endpointChecked,
        );
      }
      return null;
    };

    try {
      await using transport = await createPinnedFetch(preflight.pin, opts.fetchImpl, { env: opts.env });
      const { fetchFn } = transport;
      for (let i = 0; i < candidateTargets.length; i += 1) {
        const target = candidateTargets[i]!;
        const probeUrl = target.url;
        const safeEndpoint = redactSecrets(probeUrl);
        const safeBaseUrl = redactSecrets(target.baseUrl);
        lastEndpointChecked = safeEndpoint;
        const res = await fetchFn(probeUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        const latencyMs = Math.max(1, Date.now() - started);
        if (isProbeRedirectResponse(res)) {
          return failProbe(
            `Endpoint returned redirect (HTTP ${res.status}); redirects are disabled to prevent credential leakage`,
            res.status,
            latencyMs,
            safeEndpoint,
          );
        }
        if (res.ok) {
          const parsedBody = await parseJsonResponseBody(res);
          const evaluation = evaluateProviderModelsCatalog(parsedBody, probeKind, {
            requestedModel,
            secretToFilter: trimmedKey,
          });
          if (evaluation.status === 'invalid_envelope') {
            if (i + 1 < candidateTargets.length) continue;
            return failProbe(
              `Endpoint returned HTTP ${res.status} without a valid ${label} JSON models envelope`,
              res.status,
              latencyMs,
              safeEndpoint,
            );
          }
          if (evaluation.status === 'empty_catalog') {
            if (i + 1 < candidateTargets.length) continue;
            const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
            if (fallbackRes) return fallbackRes;
            return failProbe(
              `Endpoint returned HTTP ${res.status} with an empty model catalog (no usable chat models)`,
              res.status,
              latencyMs,
              safeEndpoint,
            );
          }
          if (evaluation.status === 'model_not_found') {
            if (i + 1 < candidateTargets.length) continue;
            const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
            if (fallbackRes) return fallbackRes;
            return failProbe(
              `Model "${redactSecrets(requestedModel!)}" was not found in the endpoint model catalog`,
              res.status,
              latencyMs,
              safeEndpoint,
            );
          }
          return {
            ok: true,
            status: res.status,
            latencyMs,
            endpointChecked: safeEndpoint,
            verifiedBaseUrl: safeBaseUrl,
            detail: `${label}-compatible endpoint reachable`,
          };
        }
        if ((res.status === 404 || res.status === 405) && i + 1 < candidateTargets.length) {
          continue;
        }
        if (res.status === 404 || res.status === 405 || res.status === 403) {
          const fallbackRes = await tryOneTokenFallback(fetchFn);
          if (fallbackRes) return fallbackRes;
        }
        return failProbe(`Endpoint returned HTTP ${res.status}`, res.status, latencyMs, safeEndpoint);
      }
      return failProbe('No candidate probe URLs resolved');
    } catch (err: unknown) {
      return failProbe(
        controller.signal.aborted
          ? 'Endpoint probe timed out'
          : `Endpoint unreachable: ${sanitizeErrorText(err, opts.apiKey)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return { verifyProviderConnectivity, probeProviderEndpoint };
}

type ProviderProbes = ReturnType<typeof createProviderProbes>;
export type VerifyProviderConnectivity = ProviderProbes['verifyProviderConnectivity'];
export type ProbeProviderEndpoint = ProviderProbes['probeProviderEndpoint'];
