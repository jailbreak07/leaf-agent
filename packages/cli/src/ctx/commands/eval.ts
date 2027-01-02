import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { CliUsageError, parseCliArgs, readStdinText, getBoolFlag, getIntFlag, requireOptionalStringFlag, assertAllowedFlags, type CtxEnv } from '../env.ts';
// Keep the SDK on the production module graph as well as in the child prelude.
import { createCtxSdk } from '../sdk.ts';

void createCtxSdk;
export { createCtxSdk };

const USAGE = 'Usage: ctx eval [--file <script.ts|->] [--data JSON | --body-file <path>] [--timeout MS] [--json]';
const FLAGS = new Set(['help', 'json', 'file', 'f', 'data', 'body-file', 'body', 'timeout']);

function sdkModuleUrl(): string {
	// Importing this command module in the child also exposes the statically bundled SDK.
	// This works for source, split dist chunks, and the single-file ctx bundle.
	return import.meta.url;
}

async function readScript(parsed: ReturnType<typeof parseCliArgs>): Promise<string> {
	const file = requireOptionalStringFlag(parsed, ['file', 'f'], '--file');
	if (parsed.positionals.length > 1) throw new CliUsageError(`${USAGE}\nUnexpected extra script argument.`);
	if (file !== undefined && parsed.positionals.length > 0) throw new CliUsageError(`${USAGE}\nUse either --file or a script path, not both.`);
	const source = file ?? parsed.positionals[0] ?? '-';
	return source === '-' ? readStdinText() : fs.readFile(source, 'utf8');
}

function parseData(parsed: ReturnType<typeof parseCliArgs>): { data?: unknown; bodyText?: string } {
	const rawData = requireOptionalStringFlag(parsed, ['data'], '--data');
	const bodyFile = requireOptionalStringFlag(parsed, ['body-file', 'body'], '--body-file');
	if (rawData !== undefined && bodyFile !== undefined) throw new CliUsageError('Use either --data or --body-file, not both.');
	if (rawData !== undefined) {
		try { return { data: JSON.parse(rawData) as unknown }; }
		catch (err) { throw new CliUsageError(`Invalid --data JSON: ${err instanceof Error ? err.message : String(err)}`); }
	}
	return bodyFile === undefined ? {} : { bodyText: bodyFile === '-' ? undefined : bodyFile };
}

async function resolveBody(parsed: ReturnType<typeof parseCliArgs>): Promise<{ data?: unknown; bodyText?: string }> {
	const bodyFile = requireOptionalStringFlag(parsed, ['body-file', 'body'], '--body-file');
	const data = parseData(parsed);
	if (bodyFile !== undefined && bodyFile !== '-') return { bodyText: await fs.readFile(bodyFile, 'utf8') };
	return data;
}

export async function cmdEval(argv: string[], ctxEnv: CtxEnv): Promise<number> {
	const parsed = parseCliArgs(argv);
	if (getBoolFlag(parsed, 'help')) { process.stdout.write(`${USAGE}\n`); return 0; }
	assertAllowedFlags(parsed, FLAGS, 'ctx eval', USAGE);
	const script = await readScript(parsed);
	const body = await resolveBody(parsed);
	const timeoutMs = getIntFlag(parsed, 'timeout');
	if (timeoutMs !== undefined && (timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
		throw new CliUsageError('--timeout must be between 1 and 2147483647 milliseconds.');
	}
	const payload = JSON.stringify({ data: body.data, bodyText: body.bodyText });
	const importUrl = sdkModuleUrl();
	const prelude = [
		`import { createCtxSdk } from ${JSON.stringify(importUrl)};`,
		`const __ctxInput = JSON.parse(${JSON.stringify(payload)});`,
		`const ctx = await createCtxSdk(${JSON.stringify(ctxEnv)}, { ...__ctxInput, timeoutMs: ${timeoutMs ?? 30_000} });`,
		'globalThis.ctx = ctx;',
		'globalThis.data = ctx.data;',
		'globalThis.bodyText = ctx.bodyText;',
		'try {', script, '\n} finally { await ctx.close(); }',
	].join('\n');
	const childEnv = { ...process.env, ...ctxEnv.rawEnv };
	const child = spawn(process.execPath, ['--input-type=module-typescript', '-'], {
		cwd: ctxEnv.cwd,
		env: childEnv,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
	child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
	const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs ?? 30_000);
	const exitCode = await new Promise<number>((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
		child.stdin.end(prelude);
	});
	clearTimeout(timer);
	if (stdout) process.stdout.write(stdout);
	if (stderr) process.stderr.write(stderr);
	if (exitCode !== 0 && !stderr.trim()) throw new Error(`ctx eval exited with code ${exitCode}`);
	return exitCode;
}
