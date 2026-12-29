import net from "node:net";

export function sendProxyRpc(
	socketPath: string,
	payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(socketPath);
		sock.setEncoding("utf8");
		let buf = "";
		sock.once("error", reject);
		sock.once("connect", () => {
			sock.write(`${JSON.stringify(payload)}\n`);
		});
		sock.on("data", (chunk: string) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl !== -1) {
				const line = buf.slice(0, nl).trim();
				sock.destroy();
				try {
					resolve(JSON.parse(line) as Record<string, unknown>);
				} catch (err) {
					reject(err);
				}
			}
		});
	});
}

export async function listenUnixSocket(
	sockPath: string,
	onConnection?: (socket: net.Socket) => void,
): Promise<{ server: net.Server; close: () => Promise<void> }> {
	const server = onConnection ? net.createServer(onConnection) : net.createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		server,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}
