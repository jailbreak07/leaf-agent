import { billingProviderId, isLocalModelId } from '../provider-descriptors.ts';

// Resolve the billing contract before dispatch. Unknown drivers remain subject
// to the API cap because some CLI integrations report metered usage.
export function turnBillingMode(target: string, env: NodeJS.ProcessEnv) {
  const trimmed = target.trim().toLowerCase();
  const explicitApi = trimmed.startsWith('api:');
  const id = trimmed.replace(/^(?:delegate:|api:)/, '').split('/')[0];
  const provider = billingProviderId(id);
  if (id === 'local' || isLocalModelId(provider)) return 'local_free';
  switch (provider) {
    case 'claude':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() ? 'billed' : 'subscription_estimated';
    case 'codex':
      if (explicitApi) return 'billed';
      return env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'agy':
    case 'gemini':
      if (explicitApi) return 'billed';
      return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'kimi':
      if (explicitApi) return 'billed';
      return env.KIMI_MODEL_API_KEY?.trim() || env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'devin':
      if (explicitApi) return 'billed';
      return env.DEVIN_API_KEY?.trim() || env.WINDSURF_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'opencode':
      if (explicitApi) return 'billed';
      return env.OPENCODE_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    case 'pi':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || env.KIMI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    default:
      return undefined;
  }
}
