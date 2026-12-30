// Runtime Seatbelt launcher wrapper for wrapped OAR delegates on macOS.
// When execd's SandboxProcessSpawner wraps an OAR delegate with `/usr/bin/sandbox-exec`,
// `@botiverse/oar` generates per-launch temp files (`--mcp-config`, `--system-prompt-file`,
// `--append-system-prompt-file`, `OPENCODE_CONFIG_CONTENT`) AFTER `createLaunchWrapper()`
// has already returned. This wrapper intercepts the final argv/env, injects validated
// `<hostTmpDir>/oar-*` read-only literals into a private 0600 sibling `.sb` profile inside
// the same profile dir, and executes `sandbox-exec`.

import { spawn, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	hasOarRpcPipe,
	isMainModuleUrl,
	extractOarTempFilePaths,
	extractOarRpcDirectoryPaths,
	injectRoPathsIntoExistingSeatbelt,
	injectRwPathsIntoExistingSeatbelt,
	resolveLeafRuntimeRoot,
	withHeadlessPagerEnv,
} from "../../../platform/src/index.ts";

export interface WrappedSeatbeltInvocation {
	readonly seatbeltBin: string;
	readonly seatbeltArgs: readonly string[];
	readonly injectedFiles: readonly string[];
}

/** Resolves the JS/TS path of `seatbelt-oar-wrapper` across src, dist, and code-split layouts. */
export function resolveSeatbeltOarWrapperPath(): string {
	const selfFile = fileURLToPath(import.meta.url);
	const selfDir = path.dirname(selfFile);
	const ext = path.extname(selfFile);
	const preferred = path.join(selfDir, `seatbelt-oar-wrapper${ext === ".js" ? ".js" : ".ts"}`);
	if (fs.existsSync(preferred)) return preferred;
	const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, "../../../..");
	const codeSubdir = ext === ".ts" ? "src" : "dist";
	const runtimeCandidate = path.join(
		runtimeRoot,
		"packages",
		"execd",
		codeSubdir,
		"sandbox",
		`seatbelt-oar-wrapper${ext === ".ts" ? ".ts" : ".js"}`,
	);
	if (fs.existsSync(runtimeCandidate)) return runtimeCandidate;
	const alt = path.join(selfDir, `seatbelt-oar-wrapper${ext === ".js" ? ".ts" : ".js"}`);
	if (fs.existsSync(alt)) return alt;
	return preferred;
}

/**
 * Parses wrapper CLI flags (`--seatbelt-bin <bin> [--host-tmpdir <dir>] -f <profilePath> -- <cmd> ...`),
 * extracts OAR-managed `<hostTmpDir>/oar-*` temp files from the wrapped command args/env, and
 * injects them as read-only literals into a private 0600 sibling `.sb` profile when present.
 */
export function prepareWrappedSeatbeltInvocation(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): WrappedSeatbeltInvocation {
	const sepIdx = argv.indexOf("--");
	if (sepIdx === -1 || sepIdx + 1 >= argv.length) {
		throw new Error("seatbelt-oar-wrapper: missing '-- <command>' separator");
	}
	const wrapperArgs = argv.slice(0, sepIdx);
	const cmdAndArgs = argv.slice(sepIdx + 1);

	let seatbeltBin = "";
	let hostTmpDir: string | undefined;
	const seatbeltPrefixArgs: string[] = [];

	for (let i = 0; i < wrapperArgs.length; i += 1) {
		const tok = wrapperArgs[i]!;
		if (tok === "--seatbelt-bin" && i + 1 < wrapperArgs.length) {
			seatbeltBin = wrapperArgs[i + 1]!;
			i += 1;
			continue;
		}
		if (tok === "--host-tmpdir" && i + 1 < wrapperArgs.length) {
			hostTmpDir = wrapperArgs[i + 1]!;
			i += 1;
			continue;
		}
		seatbeltPrefixArgs.push(tok);
	}

	if (!seatbeltBin.trim()) {
		throw new Error("seatbelt-oar-wrapper: missing --seatbelt-bin");
	}

	const baseSeatbeltArgs = [...seatbeltPrefixArgs, "--", ...cmdAndArgs];
	const extraOarRoFiles = extractOarTempFilePaths(
		cmdAndArgs.slice(1),
		env,
		hostTmpDir,
		Boolean(hostTmpDir),
	);
	const rpcDirectories = extractOarRpcDirectoryPaths(env, hostTmpDir, Boolean(hostTmpDir));
	if (extraOarRoFiles.length === 0 && rpcDirectories.length === 0) {
		return {
			seatbeltBin,
			seatbeltArgs: baseSeatbeltArgs,
			injectedFiles: [],
		};
	}

	const rwArgs = injectRwPathsIntoExistingSeatbelt(
		seatbeltBin,
		baseSeatbeltArgs,
		rpcDirectories,
		{ allowCustomSeatbeltBin: true },
	);
	const effectiveArgs = injectRoPathsIntoExistingSeatbelt(
		seatbeltBin,
		rwArgs,
		extraOarRoFiles,
		{ allowCustomSeatbeltBin: true },
	);
	return {
		seatbeltBin,
		seatbeltArgs: effectiveArgs,
		injectedFiles: extraOarRoFiles,
	};
}

function runDirect(): void {
	let invocation: WrappedSeatbeltInvocation;
	try {
		invocation = prepareWrappedSeatbeltInvocation(process.argv.slice(2), process.env);
	} catch (err) {
		process.stderr.write(
			`[leaf-seatbelt-oar-wrapper] ${err instanceof Error ? err.message : String(err)}\n`,
		);
		process.exit(126);
	}

	const stdio: StdioOptions = hasOarRpcPipe(process.env)
		? ["inherit", "inherit", "inherit", 3]
		: "inherit";
	const child = spawn(invocation.seatbeltBin, [...invocation.seatbeltArgs], {
		stdio,
		env: withHeadlessPagerEnv(process.env),
	});

	const forwardSignal = (sig: NodeJS.Signals) => {
		if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
			try {
				child.kill(sig);
			} catch {
				// Ignore already-exited child
			}
		}
	};
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		process.on(sig, () => forwardSignal(sig));
	}

	child.on("error", (err) => {
		process.stderr.write(
			`[leaf-seatbelt-oar-wrapper] Failed to spawn "${invocation.seatbeltBin}": ${err.message}\n`,
		);
		process.exit(127);
	});

	child.on("exit", (code, signal) => {
		if (signal) {
			process.kill(process.pid, signal);
			return;
		}
		process.exit(code ?? 1);
	});
}

if (isMainModuleUrl(import.meta.url)) {
	runDirect();
}
