import { execFile as execFileCb, execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export interface InitGitRepoOptions {
	files?: Record<string, string>;
	commitMessage?: string;
	branch?: string;
	email?: string;
	name?: string;
	env?: NodeJS.ProcessEnv;
}

interface GitTemplateEntry {
	dir: string;
	branch: string;
}

let templateRootDir: string | null = null;
let templateCounter = 0;
const committedTemplates = new Map<string, GitTemplateEntry>();
const pendingCommittedTemplates = new Map<string, Promise<GitTemplateEntry>>();
const emptyTemplates = new Map<string, GitTemplateEntry>();
const pendingEmptyTemplates = new Map<string, Promise<GitTemplateEntry>>();

function getTemplateRootDir(): string {
	if (templateRootDir) return templateRootDir;
	templateRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-execd-git-tpl-"));
	process.once("exit", () => {
		if (!templateRootDir) return;
		try {
			fs.rmSync(templateRootDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of per-process template repos.
		}
	});
	return templateRootDir;
}

function nextTemplateDir(tag: string): string {
	return path.join(getTemplateRootDir(), `${tag}-${++templateCounter}`);
}

function isDirNonEmpty(dir: string): boolean {
	try {
		return fs.readdirSync(dir).length > 0;
	} catch {
		return false;
	}
}

function normalizeInitOpts(opts: InitGitRepoOptions) {
	const branch = opts.branch ?? "";
	const email = opts.email ?? "test@leaf.local";
	const name = opts.name ?? "Leaf Test";
	const commitMessage = opts.commitMessage ?? "init";
	const files = opts.files ?? { "README.md": "# test\n" };
	const sortedFiles = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
	return { branch, email, name, commitMessage, files, sortedFiles };
}

export function gitSync(
	cwd: string,
	args: string[],
	opts?: { env?: NodeJS.ProcessEnv },
): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		...(opts?.env ? { env: opts.env } : {}),
	}).trim();
}

export async function gitAsync(
	cwd: string,
	args: string[],
	opts?: { env?: NodeJS.ProcessEnv },
): Promise<string> {
	const { stdout } = await execFile("git", ["-C", cwd, ...args], {
		...(opts?.env ? { env: opts.env } : {}),
	});
	return String(stdout ?? "").trim();
}

async function getEmptyTemplateAsync(branch: string, email: string, name: string): Promise<GitTemplateEntry> {
	const key = `${branch}\0${email}\0${name}`;
	const existing = emptyTemplates.get(key);
	if (existing) return existing;
	let pending = pendingEmptyTemplates.get(key);
	if (!pending) {
		pending = (async () => {
			const dir = nextTemplateDir("empty");
			await fsp.mkdir(dir, { recursive: true });
			const initArgs = branch ? ["init", "-q", "-b", branch, dir] : ["init", "-q", dir];
			await execFile("git", initArgs);
			await gitAsync(dir, ["config", "user.email", email]);
			await gitAsync(dir, ["config", "user.name", name]);
			const actualBranch = branch || (await gitAsync(dir, ["symbolic-ref", "--short", "HEAD"]));
			const entry = { dir, branch: actualBranch };
			emptyTemplates.set(key, entry);
			return entry;
		})().finally(() => {
			pendingEmptyTemplates.delete(key);
		});
		pendingEmptyTemplates.set(key, pending);
	}
	return pending;
}

function getEmptyTemplateSync(branch: string, email: string, name: string): GitTemplateEntry {
	const key = `${branch}\0${email}\0${name}`;
	const existing = emptyTemplates.get(key);
	if (existing) return existing;
	const dir = nextTemplateDir("empty");
	fs.mkdirSync(dir, { recursive: true });
	const initArgs = branch ? ["init", "-q", "-b", branch, dir] : ["init", "-q", dir];
	execFileSync("git", initArgs, { stdio: "ignore" });
	gitSync(dir, ["config", "user.email", email]);
	gitSync(dir, ["config", "user.name", name]);
	const actualBranch = branch || gitSync(dir, ["symbolic-ref", "--short", "HEAD"]);
	const entry = { dir, branch: actualBranch };
	emptyTemplates.set(key, entry);
	return entry;
}

async function getCommittedTemplateAsync(opts: InitGitRepoOptions): Promise<GitTemplateEntry> {
	const { branch, email, name, commitMessage, sortedFiles } = normalizeInitOpts(opts);
	const key = JSON.stringify([branch, email, name, commitMessage, sortedFiles]);
	const existing = committedTemplates.get(key);
	if (existing) return existing;
	let pending = pendingCommittedTemplates.get(key);
	if (!pending) {
		pending = (async () => {
			const base = await getEmptyTemplateAsync(branch, email, name);
			const dir = nextTemplateDir("repo");
			await fsp.cp(base.dir, dir, { recursive: true, force: true });
			for (const [relPath, content] of sortedFiles) {
				const full = path.join(dir, relPath);
				await fsp.mkdir(path.dirname(full), { recursive: true });
				await fsp.writeFile(full, content, "utf8");
			}
			await gitAsync(dir, ["add", "."]);
			await gitAsync(dir, ["commit", "-q", "-m", commitMessage]);
			const entry = { dir, branch: base.branch };
			committedTemplates.set(key, entry);
			return entry;
		})().finally(() => {
			pendingCommittedTemplates.delete(key);
		});
		pendingCommittedTemplates.set(key, pending);
	}
	return pending;
}

function getCommittedTemplateSync(opts: InitGitRepoOptions): GitTemplateEntry {
	const { branch, email, name, commitMessage, sortedFiles } = normalizeInitOpts(opts);
	const key = JSON.stringify([branch, email, name, commitMessage, sortedFiles]);
	const existing = committedTemplates.get(key);
	if (existing) return existing;
	const base = getEmptyTemplateSync(branch, email, name);
	const dir = nextTemplateDir("repo");
	fs.cpSync(base.dir, dir, { recursive: true, force: true });
	for (const [relPath, content] of sortedFiles) {
		const full = path.join(dir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	gitSync(dir, ["add", "."]);
	gitSync(dir, ["commit", "-q", "-m", commitMessage]);
	const entry = { dir, branch: base.branch };
	committedTemplates.set(key, entry);
	return entry;
}

export async function initGitRepo(
	repoDir: string,
	opts: InitGitRepoOptions = {},
): Promise<string> {
	if (!opts.env && !isDirNonEmpty(repoDir)) {
		const tpl = await getCommittedTemplateAsync(opts);
		await fsp.mkdir(path.dirname(repoDir), { recursive: true });
		await fsp.cp(tpl.dir, repoDir, { recursive: true, force: true });
		return tpl.branch;
	}
	await fsp.mkdir(repoDir, { recursive: true });
	const envOpt = opts.env ? { env: opts.env } : undefined;
	const initArgs = opts.branch ? ["init", "-q", "-b", opts.branch, repoDir] : ["init", "-q", repoDir];
	await execFile("git", initArgs, envOpt);
	await gitAsync(repoDir, ["config", "user.email", opts.email ?? "test@leaf.local"], envOpt);
	await gitAsync(repoDir, ["config", "user.name", opts.name ?? "Leaf Test"], envOpt);
	const files = opts.files ?? { "README.md": "# test\n" };
	for (const [relPath, content] of Object.entries(files)) {
		const full = path.join(repoDir, relPath);
		await fsp.mkdir(path.dirname(full), { recursive: true });
		await fsp.writeFile(full, content, "utf8");
	}
	await gitAsync(repoDir, ["add", "."], envOpt);
	await gitAsync(repoDir, ["commit", "-q", "-m", opts.commitMessage ?? "init"], envOpt);
	return gitAsync(repoDir, ["symbolic-ref", "--short", "HEAD"], envOpt);
}

export function initGitRepoSync(
	repoDir: string,
	opts: InitGitRepoOptions = {},
): void {
	if (!opts.env && !isDirNonEmpty(repoDir)) {
		const tpl = getCommittedTemplateSync(opts);
		fs.mkdirSync(path.dirname(repoDir), { recursive: true });
		fs.cpSync(tpl.dir, repoDir, { recursive: true, force: true });
		return;
	}
	fs.mkdirSync(repoDir, { recursive: true });
	const envOpt = opts.env ? { env: opts.env } : undefined;
	const initArgs = opts.branch ? ["init", "-q", "-b", opts.branch, repoDir] : ["init", "-q", repoDir];
	execFileSync("git", initArgs, { stdio: "ignore", ...envOpt });
	gitSync(repoDir, ["config", "user.email", opts.email ?? "test@leaf.local"], envOpt);
	gitSync(repoDir, ["config", "user.name", opts.name ?? "Leaf Test"], envOpt);
	const files = opts.files ?? { "README.md": "# test\n" };
	for (const [relPath, content] of Object.entries(files)) {
		const full = path.join(repoDir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	gitSync(repoDir, ["add", "."], envOpt);
	gitSync(repoDir, ["commit", "-q", "-m", opts.commitMessage ?? "init"], envOpt);
}
