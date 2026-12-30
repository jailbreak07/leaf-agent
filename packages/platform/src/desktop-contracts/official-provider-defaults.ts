/** Lightweight browser-safe defaults shared by Console and runtime adapters. */
export const OFFICIAL_PROVIDER_DEFAULT_MODELS = {
  openai: 'gpt-6.2-sol',
  anthropic: 'claude-sonnet-5-6',
  gemini: 'gemini-3.8-flash',
} as const;

export type OfficialProviderProtocol = 'openai' | 'anthropic' | 'gemini';

export const OFFICIAL_PROVIDER_HOSTS = Object.freeze({
  openai: ['api', 'openai', 'com'].join('.'),
  anthropic: ['api', 'anthropic', 'com'].join('.'),
  gemini: ['generativelanguage', 'googleapis', 'com'].join('.'),
});

export function defaultModelForOfficialProvider(protocol?: OfficialProviderProtocol, baseUrl?: string | null): string | undefined {
  const trimmedUrl = baseUrl?.trim() ?? '';
  if (trimmedUrl) {
    try {
      const host = new URL(trimmedUrl).hostname.toLowerCase();
      if (host === OFFICIAL_PROVIDER_HOSTS.openai) return OFFICIAL_PROVIDER_DEFAULT_MODELS.openai;
      if (host === OFFICIAL_PROVIDER_HOSTS.anthropic) return OFFICIAL_PROVIDER_DEFAULT_MODELS.anthropic;
      if (host === OFFICIAL_PROVIDER_HOSTS.gemini) return OFFICIAL_PROVIDER_DEFAULT_MODELS.gemini;
      return undefined;
    } catch { return undefined; }
  }
  return protocol ? OFFICIAL_PROVIDER_DEFAULT_MODELS[protocol] : undefined;
}
