// Official AGY CLI execute invocation, stream-json line extractor,
// and final output parser for @leaf/node setup RuntimeDriver.

import type {
  CliExecuteAdapterSpec,
  CliStreamLineContext,
  ParsedCliExecuteOutput,
} from './cli-contracts.ts';
import {
  asRecord,
  cliErrorMessage,
  extractContentBlockText,
  extractNonEmptyString,
  parseJsonObjectsFromStdout,
  resultMetrics,
} from './output-metrics.ts';
import { extractToolExitCode, extractToolInputDetailAndCwd } from './stream-progress.ts';

function parseAgyExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  const sidKeys = ['session_id', 'sessionId', 'conversation_id', 'conversationId'] as const;
  let sessionId: string | undefined;
  let resultText: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const deltaParts: string[] = [];
  const assistantParts: string[] = [];
  for (const obj of objs) {
    const initObj = asRecord(obj.init);
    const stepObj = asRecord(obj.step_update);
    const resObj = asRecord(obj.result);
    const sid =
      extractNonEmptyString(obj, sidKeys) ??
      extractNonEmptyString(initObj, sidKeys) ??
      extractNonEmptyString(stepObj, sidKeys) ??
      extractNonEmptyString(resObj, sidKeys);
    if (sid) sessionId = sid;

    const evKind = typeof obj.event === 'string' ? obj.event : '';
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (evKind === 'error' || kind === 'error') {
      isError = true;
      errorMessage = cliErrorMessage(obj) ?? errorMessage;
    } else if (evKind === 'result' && resObj) {
      const status = typeof resObj.status === 'string' ? resObj.status.toLowerCase() : '';
      if (resObj.is_error === true || status === 'error' || status === 'failed') {
        isError = true;
        errorMessage = cliErrorMessage(resObj) ?? errorMessage ?? extractNonEmptyString(resObj, ['response']);
      } else {
        const t = extractNonEmptyString(resObj, ['response', 'text', 'final_text']);
        if (t) resultText = t;
      }
    } else if (kind === 'result') {
      if (obj.is_error === true) {
        isError = true;
        errorMessage = cliErrorMessage(obj) ?? extractNonEmptyString(obj, ['result']);
      } else {
        const t = extractNonEmptyString(obj, ['result', 'response', 'text']);
        if (t) resultText = t;
      }
    } else if (evKind === 'step_update' && stepObj) {
      if (stepObj.step_type === 'agent_response' && typeof stepObj.text_delta === 'string' && stepObj.text_delta) {
        deltaParts.push(stepObj.text_delta);
      }
    } else if (kind === 'final_text' && typeof obj.text === 'string' && obj.text.trim()) {
      resultText = obj.text;
    } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
      deltaParts.push(obj.text);
    } else if (kind === 'content_block_delta') {
      const delta = asRecord(obj.delta);
      if (typeof delta?.text === 'string' && delta.text) deltaParts.push(delta.text);
    } else if (kind === 'assistant') {
      const msg = asRecord(obj.message);
      const t = extractContentBlockText(msg?.content);
      if (t) assistantParts.push(t);
    }
  }
  const text = (resultText ?? (deltaParts.join('') || assistantParts.join(''))).trim();
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

function extractAgyStreamLine({
  obj,
  kind,
  evKind,
  events,
  pushAssistantText,
  pushThinking,
  extractContentBlocks,
  makeToolStart,
  makeToolEnd,
}: CliStreamLineContext): void {
  const stepObj = asRecord(obj.step_update);
  const resObj = asRecord(obj.result);
  if (evKind === 'step_update' && stepObj) {
    const st = typeof stepObj.step_type === 'string' ? stepObj.step_type : '';
    const rawState = typeof stepObj.state === 'string' ? stepObj.state : typeof stepObj.status === 'string' ? stepObj.status : '';
    const state = rawState.toUpperCase();
    if (st === 'agent_response' && typeof stepObj.text_delta === 'string' && stepObj.text_delta) {
      pushAssistantText(stepObj.text_delta);
    } else if (st === 'thinking' || st === 'thought' || st === 'reasoning') {
      const t = extractNonEmptyString(stepObj, ['text_delta', 'thinking', 'text']);
      if (t) pushThinking(t);
    } else {
      const info = asRecord(stepObj.tool_info);
      const toolName =
        extractNonEmptyString(stepObj, ['tool_name', 'toolName']) ??
        extractNonEmptyString(info, ['name', 'tool_name', 'toolName']) ??
        (st === 'tool' || st === 'tool_call' || st === 'tool_use' || st === 'tool_result' ? 'tool' : undefined);
      if (toolName) {
        const cid =
          extractNonEmptyString(stepObj, ['call_id', 'callId', 'tool_use_id', 'step_id', 'id']) ??
          (typeof stepObj.step_index === 'number' ? `step:${stepObj.step_index}` : undefined);
        const rawInput = info?.parameters ?? stepObj.input ?? stepObj.args ?? stepObj.arguments ?? stepObj;
        const failed = state === 'ERROR' || state === 'FAILED' || stepObj.is_error === true || info?.is_error === true;
        if (st === 'tool_result' || state === 'DONE' || state === 'COMPLETED' || failed) {
          const ev = makeToolEnd(
            toolName,
            cid,
            info?.output ?? stepObj.output ?? stepObj.result ?? stepObj.content,
            {
              ...extractToolInputDetailAndCwd(rawInput),
              exitCode: extractToolExitCode(info) ?? extractToolExitCode(stepObj),
              isError: failed,
            },
          );
          if (ev) events.push(ev);
        } else {
          const ev = makeToolStart(toolName, cid, rawInput);
          if (ev) events.push(ev);
        }
      }
    }
  } else if (kind === 'content_block_start') {
    const cb = asRecord(obj.content_block);
    if (cb?.type === 'tool_use') {
      const ev = makeToolStart(extractNonEmptyString(cb, ['name', 'toolName']) ?? 'tool', extractNonEmptyString(cb, ['id', 'call_id', 'callId']), cb.input);
      if (ev) events.push(ev);
    } else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
      const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
      if (t) pushThinking(t);
    } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text) {
      pushAssistantText(cb.text);
    }
  } else if (kind === 'thinking' || kind === 'thinking_delta') {
    const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
    if (t) pushThinking(t);
  } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
    pushAssistantText(obj.text);
  } else if (kind === 'content_block_delta') {
    const delta = asRecord(obj.delta);
    if (delta?.type === 'thinking_delta') {
      const t = typeof delta.thinking === 'string' ? delta.thinking : typeof delta.text === 'string' ? delta.text : '';
      if (t) pushThinking(t);
    } else if (typeof delta?.text === 'string' && delta.text) {
      pushAssistantText(delta.text);
    }
  } else if (kind === 'assistant') {
    extractContentBlocks(asRecord(obj.message)?.content, true);
  } else if (kind === 'user') {
    extractContentBlocks(asRecord(obj.message)?.content, false);
  } else if (kind === 'tool_use') {
    const ev = makeToolStart(extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']) ?? 'tool', extractNonEmptyString(obj, ['id', 'call_id', 'callId']), obj.input ?? obj.args);
    if (ev) events.push(ev);
  } else if (kind === 'tool_result') {
    const ev = makeToolEnd(extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']), extractNonEmptyString(obj, ['tool_use_id', 'call_id', 'callId', 'id']), obj.content ?? obj.output ?? obj.result, {
      exitCode: extractToolExitCode(obj),
      isError: obj.is_error === true || obj.isError === true,
    });
    if (ev) events.push(ev);
  } else if (kind === 'final_text' && typeof obj.text === 'string' && obj.text.trim()) {
    pushAssistantText(obj.text, true);
  } else if (evKind === 'result' && resObj) {
    const status = typeof resObj.status === 'string' ? resObj.status.toLowerCase() : '';
    if (resObj.is_error !== true && status !== 'error' && status !== 'failed') {
      const t = extractNonEmptyString(resObj, ['response', 'text', 'final_text']);
      if (t) pushAssistantText(t, true);
    }
  } else if (kind === 'result' && obj.is_error !== true) {
    const t = extractNonEmptyString(obj, ['result', 'response', 'text']);
    if (t) pushAssistantText(t, true);
  }
}

export const agyExecuteAdapter: CliExecuteAdapterSpec = {
  versionArgs: ['--version'],
  // `agy` reads prompts from `-p=<text>` or stdin (never positional args after `--`);
  // always deliver prompts via `--input-format stream-json` on stdin to match `AgyStreamJsonDriver`
  // and avoid argv flag parsing ambiguities, OS argv limits, and prompt exposure in process listings.
  buildExecuteInvocation: ({ prompt, model, mode, effort, resumeSessionId }) => {
    const modeArgs = mode === 'full_access' ? ['--mode', 'auto', '--dangerously-skip-permissions'] : [];
    const tailArgs = [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
    ];
    return {
      args: [...modeArgs, '--input-format', 'stream-json', '--output-format', 'stream-json', ...tailArgs],
      stdin: `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`,
    };
  },
  parseExecuteOutput: parseAgyExecuteOutput,
  createStreamLineExtractor: () => extractAgyStreamLine,
  postResultReclaimMs: 1_000,
  supportsInterruptedStepUsage: true,
  signInAction: 'Run `agy` in your terminal to sign in with your official account.',
};
