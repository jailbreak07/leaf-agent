import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface ControlledPiConfig {
	readonly token: string;
	readonly baseUrl: string;
	readonly socketPath?: string;
	readonly model: {
		readonly id: string;
		readonly api: string;
		readonly contextWindow: number;
		readonly maxTokens: number;
		readonly reasoning: boolean;
		readonly compat?: Record<string, unknown>;
	};
}

// Only execd knows the leased HOME. Keep Pi's sessions between turns but
// publish a new local capability for each launch, never a host credential.
export async function prepareControlledPi(home: string, config: ControlledPiConfig) {
	const { token, baseUrl, model, socketPath } = config;
	if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl) || !/^[a-f0-9]{64}$/.test(token)) {
		throw new Error("Invalid local Pi endpoint");
	}
	if (socketPath !== undefined) {
		const dir = path.dirname(socketPath);
		if (baseUrl !== "http://127.0.0.1:0" || !path.isAbsolute(socketPath) ||
			path.basename(socketPath) !== "provider.sock" || !/^leaf-pi-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) {
			throw new Error("Invalid controlled Pi socket path");
		}
		const parent = await fs.lstat(dir);
		const socket = await fs.lstat(socketPath);
		if (!parent.isDirectory() || (parent.mode & 0o077) !== 0 || !socket.isSocket() || socket.uid !== parent.uid) {
			throw new Error("Unsafe controlled Pi socket");
		}
	}
	const agentDir = path.join(home, ".leaf-pi");
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	if (!(await fs.lstat(agentDir)).isDirectory()) throw new Error("Unsafe Pi agent directory");
	const write = async (name: string, data: unknown) => {
		const target = path.join(agentDir, name);
		const tmp = target + "." + randomUUID();
		try {
			await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
			await fs.rename(tmp, target);
		} finally {
			await fs.rm(tmp, { force: true });
		}
	};
	const { id, api, contextWindow, maxTokens, reasoning, compat } = model;
	await write("models.json", { providers: { leaf: {
		baseUrl, api, models: [{ id, name: id, api, contextWindow, maxTokens, reasoning, compat, input: ["text", "image"] }],
	} } });
	await write("settings.json", { retry: { enabled: false } });
	await write("auth.json", { leaf: { type: "api_key", key: token } });
	return {
		agentDir,
		async cleanup() {
			if ((await fs.lstat(agentDir)).isDirectory()) await fs.rm(path.join(agentDir, "auth.json"), { force: true });
		},
	};
}
