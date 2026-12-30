// Official Claude Code CLI execute invocation, stream-json line extractor,
// and final output parser for @leaf/node setup RuntimeDriver.

import {
  shouldDeliverPromptViaStdin,
  type CliExecuteAdapterSpec,
  type CliStreamLineExtractor,
  type ParsedCliExecuteOutput,
} from './cli-contracts.ts';
import {
  asRecord,
  extractContentBlockText,
  extractNonEmptyString,
  parseJsonObjectsFromStdout,
  resultMetrics,
} from './output-metrics.ts';
import { extractToolExitCode } from './stream-progress.ts';

function parseClaudeExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  let sessionId: string | undefined;
  let resultText: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const assistantParts: string[] = [];
  const deltaParts: string[] = [];
  for (const obj of objs) {
    const sid = extractNonEmptyString(obj, ['session_id', 'sessionId']);
    if (sid) sessionId = sid;
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (kind === 'result') {
      if (obj.is_error === true) {
        isError = true;
        errorMessage = extractNonEmptyString(obj, ['result', 'error', 'message']);
      } else if (typeof obj.result === 'string' && obj.result.trim()) {
        resultText = obj.result;
      }
    } else if (kind === 'assistant') {
      const msg = asRecord(obj.message);
      const t = extractContentBlockText(msg?.content);
      if (t) assistantParts.push(t);
    } else if (kind === 'content_block_delta') {
      const delta = asRecord(obj.delta);
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        deltaParts.push(delta.text);
      }
    }
  }
  const text = (resultText ?? (assistantParts.join('') || deltaParts.join(''))).trim();
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

function createClaudeStreamLineExtractor(): CliStreamLineExtractor {
  let streamedClaudeDeltaText = false;
  return ({ obj, kind, events, pushAssistantText, pushThinking, extractContentBlocks, makeToolStart, makeToolEnd }) => {
    if (kind === 'content_block_start') {
      const cb = asRecord(obj.content_block);
      if (cb?.type === 'tool_use') {
        const name = extractNonEmptyString(cb, ['name', 'toolName']) ?? 'tool';
        const cid = extractNonEmptyString(cb, ['id', 'call_id', 'callId']);
        const ev = makeToolStart(name, cid, cb.input);
        if (ev) events.push(ev);
      } else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
        const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
        if (t) pushThinking(t);
      } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text) {
        streamedClaudeDeltaText = true;
        pushAssistantText(cb.text);
      }
    } else if (kind === 'content_block_delta') {
      const delta = asRecord(obj.delta);
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        streamedClaudeDeltaText = true;
        pushAssistantText(delta.text);
      } else if (delta?.type === 'thinking_delta') {
        const t = typeof delta.thinking === 'string' ? delta.thinking : typeof delta.text === 'string' ? delta.text : '';
        if (t) pushThinking(t);
      }
    } else if (kind === 'assistant') {
      extractContentBlocks(asRecord(obj.message)?.content, !streamedClaudeDeltaText);
    } else if (kind === 'user') {
      extractContentBlocks(asRecord(obj.message)?.content, false);
    } else if (kind === 'tool_use') {
      const name = extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']) ?? 'tool';
      const cid = extractNonEmptyString(obj, ['id', 'call_id', 'callId']);
      const ev = makeToolStart(name, cid, obj.input ?? obj.args);
      if (ev) events.push(ev);
    } else if (kind === 'tool_result') {
      const cid = extractNonEmptyString(obj, ['tool_use_id', 'call_id', 'callId', 'id']);
      const name = extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']);
      const exitCode = extractToolExitCode(obj);
      const ev = makeToolEnd(name, cid, obj.content ?? obj.output ?? obj.result, {
        exitCode,
        isError: obj.is_error === true || obj.isError === true,
      });
      if (ev) events.push(ev);
    } else if (kind === 'thinking') {
      const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : '';
      if (t) pushThinking(t);
    } else if (kind === 'result' && obj.is_error !== true && typeof obj.result === 'string' && obj.result.trim()) {
      if (!streamedClaudeDeltaText) pushAssistantText(obj.result, true);
    }
  };
}

export const claudeExecuteAdapter: CliExecuteAdapterSpec = {
  versionArgs: ['--version'],
  buildExecuteInvocation: ({ prompt, model, mode, effort, resumeSessionId }) => {
    const base = [
      ...(mode === 'full_access' ? ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions'] : []),
      '-p',
      '--output-format',
      'stream-json', '--verbose', // Per-message usage is absent from the aggregate JSON result.
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
    ];
    return shouldDeliverPromptViaStdin(prompt)
      ? { args: base, stdin: prompt }
      : { args: [...base, '--', prompt] };
  },
  parseExecuteOutput: parseClaudeExecuteOutput,
  createStreamLineExtractor: createClaudeStreamLineExtractor,
  // Verbose Claude records can span the line buffer. Never forward raw
  // tool payload fragments as plain-text progress.
  ignorePlainStdoutProgress: true,
  postResultReclaimMs: 5_000,
  supportsInterruptedStepUsage: true,
  signInAction: 'Run `claude` in your terminal to sign in with your official Anthropic account.',
};
