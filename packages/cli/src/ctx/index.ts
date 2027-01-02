#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { resolveCliRuntimeRoot } from '../cli-meta.ts';
import {
  CliUsageError,
  extractGlobalCtxFlags,
  hasJsonFlagInArgs,
  parseCatTarget,
  resolveCliErrorExitCode,
  runWithCtxGlobalFlags,
  type ParsedCatTarget,
} from './args.ts';
import type { CtxEnv } from './env.ts';
import { renderCtxHelpText } from './oss-boundary.ts';

export {
  CliUsageError,
  parseCatTarget,
  resolveCliErrorExitCode,
  type ParsedCatTarget,
};
export type { CtxEnv };
export {
  CTX_VERB_BOUNDARY_REGISTRY,
  HOST_OPS_CTX_VERBS,
  HOST_OPS_DOCS_PATH,
  HOST_OPS_HELP_HINT,
  HOST_OPS_SKILL_PATH,
  OSS_CORE_CTX_VERBS,
  renderCtxHelpText,
  type CanonicalCtxVerb,
  type CtxBoundaryTier,
  type CtxHelpSection,
  type CtxVerbBoundarySpec,
  type HostOpsCtxVerb,
  type OssCoreCtxVerb,
} from './oss-boundary.ts';

export async function runCtxCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  options?: { applyFetchProxy?: boolean },
): Promise<number> {
  if (!ctxIoStore.getStore() && (isMainEntry(import.meta.url) || isCliWrapperEntry())) {
    installStdoutEpipeGuard();
  }

  let globalJson = false;
  let effectiveArgv: readonly string[] = argv;
  try {
    const globalFlags = extractGlobalCtxFlags(argv);
    globalJson = globalFlags.json;
    effectiveArgv = globalFlags.argv;
    return await runWithCtxGlobalFlags({ json: globalFlags.json }, () =>
      dispatchCtx(globalFlags.argv, env, cwd, globalFlags.json, options),
    );
  } catch (err) {
    const exitCode = resolveCliErrorExitCode(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (hasJsonFlagInArgs(effectiveArgv, globalJson)) {
      const { cliErrorWriter } = await import('../cli-output.ts');
      cliErrorWriter(['--json'])(rawMsg);
      return exitCode;
    }
    if (!ctxIoStore.getStore() && isCliWrapperEntry()) {
      const { cliErrorWriter } = await import('../cli-output.ts');
      cliErrorWriter([])(`ctx error: ${rawMsg}\n`);
      return exitCode;
    }
    throw err;
  }
}

function readCtxVersion(env: NodeJS.ProcessEnv = process.env): string {
  const runtimeRoot = resolveCliRuntimeRoot(import.meta.url, '../../../..', env);
  for (const candidate of [
    path.join(runtimeRoot, 'package.json'),
    path.join(runtimeRoot, 'packages', 'cli', 'package.json'),
  ]) {
    try {
      const raw = readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return '0.1.0';
}

async function dispatchCtx(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  globalJson = false,
  options?: { applyFetchProxy?: boolean },
): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(renderCtxHelpText());
    return 0;
  }

  if (
    (cmd === '-v' || cmd === '-V' || cmd === '--version') &&
    (rest.length === 0 || (rest.length === 1 && rest[0] === '--json'))
  ) {
    const version = readCtxVersion(env);
    if (globalJson || rest[0] === '--json') {
      process.stdout.write(`${JSON.stringify({ name: 'ctx', version })}\n`);
    } else {
      process.stdout.write(`ctx v${version}\n`);
    }
    return 0;
  }

  const [
    { applyGlobalFetchProxyFromEnv },
    { assertNotProdResourceInTest, assertRuntimeResource },
    { loadCtxEnv },
  ] = await Promise.all([
    import('../../../platform/src/fetch-proxy.ts'),
    import('../../../platform/src/test-guard.ts'),
    import('./env.ts'),
  ]);

  if (options?.applyFetchProxy) {
    await applyGlobalFetchProxyFromEnv(env);
  }

  const ctxEnv: CtxEnv = { ...loadCtxEnv(env, cwd), json: globalJson };
  // A live capability proxy may itself be in /tmp. Check the associated
  // instance before even a write-only command can dispatch via the proxy.
  assertNotProdResourceInTest(ctxEnv.stateDbPath, 'db', env);
  if (!ctxEnv.hasCtxProxy) {
    assertRuntimeResource(ctxEnv.stateDbPath, 'db', 'client');
    assertRuntimeResource(ctxEnv.socketPath, 'socket', 'client');
  }
  if (ctxEnv.hasCtxProxy && env.LEAF_CTX_STATE_DB) {
    // Overriding only LEAF_STATE_DB does not redirect an inherited proxy.
    assertNotProdResourceInTest(env.LEAF_CTX_STATE_DB, 'db', env);
  }

  switch (cmd) {
    case 'show':
      return (await import('./commands/ops.ts')).cmdShow(rest, ctxEnv);
    case 'status':
      return (await import('./commands/context.ts')).cmdStatus(rest, ctxEnv);
    case 'ps':
      return (await import('./commands/work.ts')).cmdPs(rest, ctxEnv);
    case 'log':
      return (await import('./commands/context.ts')).cmdLog(rest, ctxEnv);
    case 'search':
      return (await import('./commands/search.ts')).cmdSearch(rest, ctxEnv);
    case 'sql':
      return (await import('./commands/sql.ts')).cmdSql(rest, ctxEnv);
    case 'post':
      return (await import('./commands/work.ts')).cmdPost(rest, ctxEnv);
    case 'inbox':
      return (await import('./commands/inbox.ts')).cmdInbox(rest, ctxEnv);
    case 'wait':
      return (await import('./commands/work.ts')).cmdWait(rest, ctxEnv);
    case 'issue':
      return (await import('./commands/issue.ts')).cmdIssue(rest, ctxEnv);
    case 'note':
      return (await import('./commands/context.ts')).cmdNote(rest, ctxEnv);
    case 'compact':
      return (await import('./commands/context.ts')).cmdCompact(rest, ctxEnv);
    case 'cancel':
      return (await import('./commands/cancel.ts')).cmdCancel(rest, ctxEnv);
    case 'delegate':
      return (await import('./commands/work.ts')).cmdDelegate(rest, ctxEnv);
    case 'actor':
      return (await import('./commands/actor.ts')).cmdActor(rest, ctxEnv);
    case 'eval':
      return (await import('./commands/eval.ts')).cmdEval(rest, ctxEnv);
    default:
      throw new CliUsageError(`Unknown ctx command: ${cmd}. Run \`ctx --help\` for usage.`);
  }
}

export interface RunCtxMainOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdin?: string;
}

export interface RunCtxMainResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

let runCtxMainLock: Promise<void> = Promise.resolve();
const ctxIoStore = new AsyncLocalStorage<{ stdout: string[]; stderr: string[] }>();

/**
 * In-process CLI entrypoint for tests and programmatic callers.
 * Captures stdout/stderr/exitCode cleanly without calling process.exit(),
 * while matching the error formatting and exit-code behavior of `bin/ctx`.
 */
export async function runCtxMain(
  argv: string[],
  opts: RunCtxMainOptions = {},
): Promise<RunCtxMainResult> {
  let releaseLock!: () => void;
  const prevLock = runCtxMainLock;
  runCtxMainLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  await prevLock;

  const io = { stdout: [] as string[], stderr: [] as string[] };

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origStdinDesc =
    opts.stdin !== undefined ? Object.getOwnPropertyDescriptor(process, 'stdin') : undefined;

  const makeCaptureWrite =
    (channel: 'stdout' | 'stderr', origWrite: typeof process.stdout.write) =>
    (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      // Only capture string writes originating inside this runCtxMain async context;
      // pass through binary Buffers and out-of-band runner output (e.g. node:test TAP) untouched.
      const activeIo = ctxIoStore.getStore();
      if (activeIo !== io || typeof chunk !== 'string') {
        return origWrite(chunk, encodingOrCb as BufferEncoding, cb);
      }
      activeIo[channel].push(chunk);
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      if (callback) callback(null);
      return true;
    };

  process.stdout.write = makeCaptureWrite('stdout', origStdoutWrite) as typeof process.stdout.write;
  process.stderr.write = makeCaptureWrite('stderr', origStderrWrite) as typeof process.stderr.write;

  if (opts.stdin !== undefined) {
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([opts.stdin]),
      configurable: true,
    });
  }

  let exitCode = 0;
  try {
    exitCode = await ctxIoStore.run(io, () =>
      runCtxCli(argv, opts.env ?? process.env, opts.cwd ?? process.cwd()),
    );
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const { cliErrorWriter } = await import('../cli-output.ts');
    cliErrorWriter([], (clean) => {
      io.stderr.push(clean);
    })(`ctx error: ${rawMsg}\n`);
    exitCode = resolveCliErrorExitCode(err);
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    if (opts.stdin !== undefined) {
      if (origStdinDesc) {
        Object.defineProperty(process, 'stdin', origStdinDesc);
      } else {
        delete (process as { stdin?: unknown }).stdin;
      }
    }
    releaseLock();
  }

  return {
    exitCode,
    stdout: io.stdout.join(''),
    stderr: io.stderr.join(''),
  };
}

let stdoutEpipeGuardInstalled = false;

function installStdoutEpipeGuard(): void {
  if (stdoutEpipeGuardInstalled) return;
  stdoutEpipeGuardInstalled = true;
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err && err.code === 'EPIPE') {
      process.exit(0);
    }
    throw err;
  });
}

function isCliWrapperEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry);
  return (
    base === 'ctx' ||
    base === 'ctx.mjs' ||
    base === 'leaf' ||
    base === 'leaf.mjs' ||
    base === 'leaf.ts' ||
    base === 'leaf.js'
  );
}

function isMainEntry(metaUrl: string, expectedRelFromRoot?: string): boolean {
  if (!process.argv[1]) return false;
  try {
    const argvPath = realpathSync(process.argv[1]);
    const selfPath = realpathSync(fileURLToPath(metaUrl));
    if (selfPath === argvPath) return true;
    if (expectedRelFromRoot) {
      const marker = `${path.sep}packages${path.sep}`;
      const idx = selfPath.lastIndexOf(marker);
      if (idx !== -1) {
        const expectedPath = realpathSync(path.join(selfPath.slice(0, idx), ...expectedRelFromRoot.split('/')));
        if (expectedPath === argvPath) return true;
      }
    }
    return false;
  } catch {
    return fileURLToPath(metaUrl) === path.resolve(process.argv[1]);
  }
}

if (isMainEntry(import.meta.url)) {
  installStdoutEpipeGuard();
  runCtxCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(async (err: unknown) => {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const { cliErrorWriter } = await import('../cli-output.ts');
      cliErrorWriter([])(`ctx error: ${rawMsg}\n`);
      process.exitCode = resolveCliErrorExitCode(err);
    });
}
