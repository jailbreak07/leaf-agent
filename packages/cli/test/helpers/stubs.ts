import fs from 'node:fs';
import path from 'node:path';
import {
  validateActionScopeText,
  type FetchLike,
  type RuntimeDriver,
  type TurnEvent,
  type TurnRequest,
} from '../../../node/src/index.ts';
import type { ModelProvider } from '../../../runner/src/index.ts';

export function makeFakeExecutable(dir: string, name: string, script = '#!/bin/sh\nexit 0\n'): string {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = process.platform === 'win32' ? `${name}.cmd` : name;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, process.platform === 'win32' ? '@echo off\r\n' : script, {
    mode: 0o755,
  });
  return fullPath;
}

export function makeFakePiAiStub(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const stubPath = path.join(dir, 'fake-pi-ai.mjs');
  fs.writeFileSync(
    stubPath,
    'export function normalizeContext(ctx) { return ctx; }\nexport async function loadApi() { return { stream() { throw new Error("stub"); } }; }\n',
    'utf8',
  );
  return stubPath;
}

export function createOfflineFetch(
  overrides: Record<string, { status: number; body: unknown }> = {},
): FetchLike {
  return async (url) => {
    const match = overrides[String(url)];
    if (!match) {
      throw new Error(`ECONNREFUSED ${url}`);
    }
    return {
      ok: match.status >= 200 && match.status < 300,
      status: match.status,
      json: async () => match.body,
    };
  };
}

export function makeFakeDriver(
  id: string,
  handler: (req: TurnRequest, signal: AbortSignal, env: NodeJS.ProcessEnv) => AsyncIterable<TurnEvent>,
): RuntimeDriver {
  return {
    id,
    label: `Fake ${id}`,
    kind: 'cli',
    sandboxModes: ['read_only', 'workspace_write', 'full_access'],
    supportsCapabilityMount: () => true,
    async discover() {
      return [{ runtimeId: id, label: `Fake ${id}`, kind: 'cli', binaryPath: `/fake/bin/${id}` }];
    },
    async inspect(candidate) {
      return {
        runtimeId: id,
        label: candidate.label,
        kind: 'cli',
        state: 'verified',
        checkedAt: Date.now(),
        inference: 'succeeded',
        binaryPath: candidate.binaryPath,
      };
    },
    execute(request, signal, ctx) {
      return handler(request, signal, ctx?.env ?? {});
    },
  };
}

export function makeFastMockProvider(tag: string, prefix = 'ack'): ModelProvider {
  return {
    kind: 'mock',
    async generate(req) {
      req.onEvent?.({ type: 'text_delta', text: `${prefix}:${tag}` });
      req.onEvent?.({ type: 'done', stopReason: 'stop' });
      return {
        text: `${prefix}:${tag}`,
        toolCalls: [],
        usage: { inputTokens: 4, outputTokens: 2, costCents: 0 },
        stopReason: 'stop',
      };
    },
  };
}

export function makeWorkerScope(goal: string, baseline = 'c3349c3'): string {
  const text = `env: linux/x64 | cwd=/work/repo | branch=main | base=${baseline}\nwrite: packages/** | PORT=4123\ngoal: ${goal}`;
  validateActionScopeText(text);
  return text;
}
