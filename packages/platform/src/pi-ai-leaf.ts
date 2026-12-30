// Small dependency-free Pi AI model and loopback helpers.

const PROVIDER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  aistudio: 'gemini',
  'google-ai': 'gemini',
  google: 'gemini',
  gemini: 'gemini',
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  'openai-compatible': 'custom',
  custom: 'custom',
  lm_studio: 'lmstudio',
  'lm-studio': 'lmstudio',
  lmstudio: 'lmstudio',
  ollama: 'ollama',
  openrouter: 'openrouter',
});

export type PiApiName = 'anthropic-messages' | 'openai-completions' | 'openai-responses' | 'google-generative-ai';

function normalizeProvider(raw: string): string {
  return PROVIDER_ALIASES[raw] ?? raw;
}

export function stripApiModelPrefix(model: string, providerKind?: string | null): string {
  const trimmed = model.trim();
  if (!/^api:/i.test(trimmed)) return trimmed;
  const afterApi = trimmed.slice(4).trim();
  const normalizedKind = providerKind?.trim() ? normalizeProvider(providerKind.trim().toLowerCase()) : undefined;
  if (!normalizedKind) return afterApi;
  const slash = afterApi.indexOf('/');
  if (slash <= 0) return afterApi;
  const prefix = afterApi.slice(0, slash).trim().toLowerCase();
  const rest = afterApi.slice(slash + 1).trim();
  return normalizeProvider(prefix) === normalizedKind && rest ? rest : afterApi;
}

export function usesGoogleThinkingLevel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) || /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === 'gemini-flash-latest' || id === 'gemini-flash-lite-latest' || /gemma-?4/.test(id);
}

export function isLoopbackBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const ipv4 = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
    const mapped = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i;
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
      host === '0:0:0:0:0:0:0:1' || ipv4.test(host) || mapped.test(host);
  } catch { return false; }
}
