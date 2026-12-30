// Official Gemini CLI execute invocation, stream line extractor,
// and JSON output parser for @leaf/node setup RuntimeDriver.

import { readTurnUsage, type TurnUsage } from '../../protocol.ts';
import {
  shouldDeliverPromptViaStdin,
  type CliExecuteAdapterSpec,
  type CliStreamLineContext,
  type ParsedCliExecuteOutput,
} from './cli-contracts.ts';
import {
  asRecord,
  cliErrorMessage,
  explicitContext,
  parseJsonObjectsFromStdout,
  positiveTokens,
} from './output-metrics.ts';

function parseGeminiExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const obj = parseJsonObjectsFromStdout(stdout).at(-1);
  if (!obj) return { text: stdout.trim() };
  const stats = asRecord(obj.stats);
  const models = asRecord(stats?.models) ?? {};
  const names = Object.keys(models).sort();
  const modelUsage: { model: string; usage: TurnUsage }[] = [];
  const singleModel = names.length === 1 ? asRecord(models[names[0]!]) : null;
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0;
  for (const model of names) {
    const tokens = asRecord(asRecord(models[model])?.tokens);
    const usage = readTurnUsage({
      inputTokens: tokens?.prompt, outputTokens: tokens?.candidates,
      cacheReadTokens: tokens?.cached, inputTokensIncludesCache: true,
    });
    if (!usage) continue;
    modelUsage.push({ model, usage });
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cacheReadTokens += usage.cacheReadTokens ?? 0;
  }
  const contextTokens = explicitContext(stats) ?? explicitContext(asRecord(singleModel?.tokens))
    ?? (asRecord(singleModel?.api)?.totalRequests === 1 ? positiveTokens(inputTokens) : undefined);
  const isError = obj.error || obj.type === 'error' || obj.is_error === true;
  return {
    ...(isError ? { text: '', isError: true, errorMessage: cliErrorMessage(obj) }
      : { text: typeof obj.response === 'string' ? obj.response : stats ? '' : stdout.trim() }),
    model: names.length === 1 ? names[0] : modelUsage.length === 1 ? modelUsage[0]!.model : undefined,
    ...(modelUsage.length > 1 ? { modelUsage } : {}),
    usage: modelUsage.length ? readTurnUsage({
      inputTokens, outputTokens, cacheReadTokens, contextTokens, inputTokensIncludesCache: true,
    }) : undefined,
  };
}

function extractGeminiStreamLine({
  obj,
  kind,
  pushAssistantText,
  extractContentBlocks,
}: CliStreamLineContext): void {
  if (typeof obj.response === 'string' && obj.response.trim()) {
    pushAssistantText(obj.response, true);
  } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
    pushAssistantText(obj.text);
  } else if (kind === 'content_block_delta') {
    const delta = asRecord(obj.delta);
    if (typeof delta?.text === 'string' && delta.text) pushAssistantText(delta.text);
  } else if (kind === 'assistant') {
    extractContentBlocks(asRecord(obj.message)?.content, true);
  } else if (kind === 'user') {
    extractContentBlocks(asRecord(obj.message)?.content, false);
  }
}

export const geminiExecuteAdapter: CliExecuteAdapterSpec = {
  versionArgs: ['--version'],
  // Bind short prompts to `--prompt=<text>` so a leading `-` prompt can never be parsed as a CLI option;
  // deliver long prompts on stdin to avoid OS argv E2BIG / Windows 32 KiB command-line limits.
  buildExecuteInvocation: ({ prompt, model, mode }) => {
    const prefix = mode === 'full_access' ? ['--approval-mode', 'yolo'] : [];
    const suffix = ['--output-format', 'json', ...(model ? ['--model', model] : [])];
    return shouldDeliverPromptViaStdin(prompt)
      ? { args: [...prefix, ...suffix], stdin: prompt }
      : { args: [...prefix, `--prompt=${prompt}`, ...suffix] };
  },
  parseExecuteOutput: parseGeminiExecuteOutput,
  createStreamLineExtractor: () => extractGeminiStreamLine,
  signInAction: 'Run `gemini` in your terminal to sign in with your official Google account.',
};
