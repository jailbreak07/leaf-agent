import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function makeTempDir(prefix = "leaf-execd-test-", baseDir?: string): string {
	return fs.mkdtempSync(path.join(baseDir ?? fs.realpathSync(os.tmpdir()), prefix));
}

export async function makeTempDirAsync(prefix = "leaf-execd-test-", baseDir?: string): Promise<string> {
	return fsp.mkdtemp(path.join(baseDir ?? await fsp.realpath(os.tmpdir()), prefix));
}

// Darwin inherits /tmp's wheel group and silently clears setgid for nonmembers.
// Give the fresh fixture a group the test process can use before creating children.
export function prepareSetgidFixture(dir: string): void {
	if (process.platform === "darwin") fs.chownSync(dir, -1, process.getegid!());
}

export function rmTempDir(dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true });
}

export function darwinNorm(p: string): string {
	return fs.realpathSync(p).replace(/^\/(tmp|var|etc)(?=\/|$)/, "/private/$1");
}
