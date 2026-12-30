// Linux strict starts with bubblewrap's empty filesystem. Never enumerate private
// siblings: this also excludes paths created while a sandbox is already running.
import path from "node:path";
import {
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	isPosixSubpath,
	safeRealpathStrict,
	safeStat,
} from "../../../platform/src/index.ts";
import { DEFAULT_DENY_READ, LINUX_TOOLCHAIN_ENV_KEYS } from "./env-sanitize.ts";

const SYSTEM_DIRS = ["/usr", "/opt", "/nix", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];
const SYSTEM_CONFIG = [
	"/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives",
	"/etc/hosts", "/etc/host.conf", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/gai.conf",
	"/etc/services", "/etc/protocols", "/etc/passwd", "/etc/group",
	"/etc/ssl/certs", "/etc/ssl/cert.pem", "/etc/ssl/openssl.cnf", "/etc/ca-certificates",
	"/etc/pki/ca-trust/extracted", "/etc/pki/tls/certs", "/etc/pki/tls/openssl.cnf",
	"/etc/localtime", "/etc/timezone", "/etc/locale.alias", "/etc/locale.conf", "/etc/default/locale",
	"/etc/os-release", "/etc/fonts", "/etc/java", "/etc/nix/nix.conf",
];

export function linuxSystemMounts(): string[] {
	const args: string[] = [];
	for (const dir of SYSTEM_DIRS) {
		const real = safeRealpathStrict(dir);
		if (!real) continue;
		// Preserve merged-/usr links so canonical path checks see the same tree.
		if (real !== dir && SYSTEM_DIRS.some((base) => base !== dir && isPosixSubpath(base, real))) {
			args.push("--symlink", real, dir);
		} else {
			args.push("--ro-bind", dir, dir);
		}
	}
	// Bind individual configuration files at their usual names. In particular,
	// resolver symlinks must work without exposing all of /run.
	for (const file of SYSTEM_CONFIG) {
		if (safeStat(file)) args.push("--ro-bind", file, file);
	}
	return args;
}

const HOME_TOOLS = [
	".cargo", ".rustup", ".nvm", ".fnm", ".volta", ".npm", ".pnpm-store", ".cache",
	".pyenv", ".uv", ".bun", ".asdf", ".sdkman", ".nix-profile",
];
const DATA_TOOLS = [
	"mise", "fnm", "pnpm", "uv", "pipx", "virtualenvs", "cargo", "rustup", "nvm", "bun",
	"pyenv", "volta", "go/bin", "go/pkg",
];
const LOCAL_TOOLS = ["bin", "lib", "lib64", "include", ...DATA_TOOLS.map((tool) => `share/${tool}`)];
const BIN_DIRS = new Set(["bin", "sbin", "shims", ".bin"]);
const BROAD_DIRS = new Set(["/", "/home", "/root", "/srv", "/mnt", "/media", "/var", "/var/lib", "/var/tmp", "/tmp"]);
const RESTRICTED_TREES = ["/proc", "/sys", "/dev", "/run", "/etc", "/var/lib/leaf", "/var/lib/leaf-dev"];

export function planToolchainMounts(home: string, hostEnv: NodeJS.ProcessEnv, worktree: string) {
	const local = path.join(home, ".local");
	const localDirs = LOCAL_TOOLS.map((sub) => path.join(local, sub));
	const restricted = [
		...SYSTEM_DIRS, ...RESTRICTED_TREES,
		...["Documents", "Desktop", "Downloads", ".leaf"]
			.map((sub) => path.join(home, sub)),
		...[...DEFAULT_DENY_READ, ...HOST_HOME_CLI_CREDENTIAL_PATHS]
			.filter((entry) => entry.startsWith("~/") && entry !== "~/.local")
			.map((entry) => path.join(home, entry.slice(2))),
	];
	const roots = new Set<string>();
	const add = (raw: string | undefined) => {
		if (!raw || !path.isAbsolute(raw) || raw.includes("\0")) return;
		const dir = path.resolve(raw);
		if (BROAD_DIRS.has(dir) || isPosixSubpath(dir, home) || isPosixSubpath(dir, worktree) ||
			isPosixSubpath(worktree, dir) || restricted.some((base) => isPosixSubpath(base, dir))) return;
		if (isPosixSubpath(local, dir) && !localDirs.some((base) => isPosixSubpath(base, dir))) return;
		// Never grant a new host tree by following a tool or PATH symlink.
		if (safeRealpathStrict(dir) === dir && safeStat(dir)?.isDirectory()) roots.add(dir);
	};
	for (const sub of HOME_TOOLS) add(path.join(home, sub));
	for (const dir of localDirs) add(dir);
	add("/home/linuxbrew/.linuxbrew");
	// PATH often contains the cwd or project roots. Only take absolute tool
	// directories from it, never the parent project or the command's own PATH.
	for (const dir of hostEnv.PATH?.split(":") ?? []) {
		if (!BIN_DIRS.has(path.basename(dir))) continue;
		add(dir);
		// The ctx shim needs the prebuilt bundle beside the installation's bin
		// directory. Keep the rest of the installation or source checkout hidden.
		if (roots.has(path.resolve(dir)) && safeStat(path.join(dir, "ctx.mjs"))?.isFile()) {
			const cli = dir.endsWith("/packages/cli/bin") ? path.dirname(dir) : path.resolve(dir, "../packages/cli");
			add(path.join(cli, "dist", "ctx-bundle"));
		}
	}
	for (const key of LINUX_TOOLCHAIN_ENV_KEYS) {
		if (key !== "GOPATH") add(hostEnv[key]);
	}
	// GOPATH/src can hold unrelated checkouts. XDG_DATA_HOME can also contain
	// application state and credentials. Export only their runtime subtrees.
	for (const go of [path.join(home, "go"), ...(hostEnv.GOPATH?.split(":") ?? [])]) {
		if (!path.isAbsolute(go)) continue;
		add(path.join(go, "bin"));
		add(path.join(go, "pkg"));
	}
	if (hostEnv.XDG_DATA_HOME) {
		for (const tool of DATA_TOOLS) add(path.join(hostEnv.XDG_DATA_HOME, tool));
	}
	const sorted = [...roots].sort((a, b) => a.length - b.length);
	const unique = sorted.filter((dir, i) => !sorted.slice(0, i).some((parent) => isPosixSubpath(parent, dir)));
	const cargoDirs = [
		path.join(home, ".cargo"), hostEnv.CARGO_HOME, path.join(local, "share/cargo"),
		hostEnv.XDG_DATA_HOME && path.join(hostEnv.XDG_DATA_HOME, "cargo"),
	]
		.filter((dir): dir is string => !!dir && roots.has(path.resolve(dir)));
	const profile = path.join(home, ".nix-profile");
	const nixTarget = safeRealpathStrict(profile);
	return {
		roots: unique.filter((dir) => !isPosixSubpath(local, dir)),
		local: unique.filter((dir) => isPosixSubpath(local, dir)),
		// Recreate the profile link only into the already visible Nix store.
		nixLink: nixTarget && isPosixSubpath("/nix/store", nixTarget) ? ["--symlink", nixTarget, profile] : [],
		denyRead: cargoDirs.flatMap((dir) => [path.join(dir, "credentials"), path.join(dir, "credentials.toml")]),
	};
}
