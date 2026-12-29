import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function makeTempDir(prefix = "leaf-execd-test-", baseDir?: string): string {
	return fs.mkdtempSync(path.join(baseDir ?? os.tmpdir(), prefix));
}

export function makeTempDirAsync(prefix = "leaf-execd-test-", baseDir?: string): Promise<string> {
	return fsp.mkdtemp(path.join(baseDir ?? os.tmpdir(), prefix));
}

export function rmTempDir(dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true });
}

export function darwinNorm(p: string): string {
	return fs.realpathSync(p).replace(/^\/(tmp|var|etc)(?=\/|$)/, "/private/$1");
}
