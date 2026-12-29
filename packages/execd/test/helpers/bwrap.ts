import { probeBwrapAvailable, resolveBwrapBin } from "../../src/sandbox/bwrap.ts";

export function extractMountTargets(
	args: readonly string[],
	flag: "--ro-bind" | "--bind",
): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	for (let i = 0; i < args.length - 2; i += 1) {
		if (args[i] === flag) {
			out.push([args[i + 1]!, args[i + 2]!]);
			i += 2;
		}
	}
	return out;
}

export function extractMaskedTmpfsDirs(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length - 3; i += 1) {
		if (args[i] === "--perms" && args[i + 1] === "0000" && args[i + 2] === "--tmpfs") {
			out.push(args[i + 3]!);
			i += 3;
		}
	}
	return out;
}

export function hasTmpfsMaskFor(args: readonly string[], target: string): boolean {
	return extractMaskedTmpfsDirs(args).includes(target);
}

export function tryResolveLiveBwrap(): string | null {
	if (process.platform !== "linux") return null;
	try {
		const bin = resolveBwrapBin();
		probeBwrapAvailable(bin, "linux");
		return bin;
	} catch {
		return null;
	}
}
