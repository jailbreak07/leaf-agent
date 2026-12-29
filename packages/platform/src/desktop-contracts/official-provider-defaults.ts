/** Lightweight browser-safe defaults shared by Console and runtime adapters. */
export const OFFICIAL_PROVIDER_DEFAULT_MODELS = {
  openai: 'gpt-6.2-sol',
  anthropic: 'claude-sonnet-5-6',
  gemini: 'gemini-3.8-flash',
} as const;

export type OfficialProviderProtocol = 'openai' | 'anthropic' | 'gemini';

export function defaultModelForOfficialProvider(protocol?: OfficialProviderProtocol, baseUrl?: string | null): string | undefined {
  const trimmedUrl = baseUrl?.trim() ?? '';
  if (trimmedUrl) {
    try {
      const host = new URL(trimmedUrl).hostname.toLowerCase();
      const openaiHost = ['api', 'openai', 'com'].join('.');
      const anthropicHost = ['api', 'anthropic', 'com'].join('.');
      const geminiHost = ['generativelanguage', 'googleapis', 'com'].join('.');
      if (host !== openaiHost && host !== anthropicHost && host !== geminiHost) return undefined;
      if (host === anthropicHost) return OFFICIAL_PROVIDER_DEFAULT_MODELS.anthropic;
      if (host === geminiHost) return OFFICIAL_PROVIDER_DEFAULT_MODELS.gemini;
      return OFFICIAL_PROVIDER_DEFAULT_MODELS.openai;
    } catch { return undefined; }
  }
  return protocol ? OFFICIAL_PROVIDER_DEFAULT_MODELS[protocol] : undefined;
}
