import { createRequire } from "node:module";
import path from "node:path";

export { startRealGatewayHarness } from "../../../helpers/real-gateway.ts";

const load = createRequire(path.resolve(import.meta.dirname, "../../../../../../package.json"));

// Load server modules only after the harness has isolated the data and socket paths.
export function createKernelClient(socketPath: string) {
	const { KernelClient } = load("./packages/kernel/src/index.ts");
	return new KernelClient(socketPath, { authToken: null, env: {} });
}

interface Frame {
	event: string;
	data: unknown;
}

export function readSseEvents(url: string, opts: {
	count: number;
	predicate(frame: Frame): boolean;
	onConnected?(): void;
}): Promise<Frame[]> {
	return load("./packages/gateway/test/helpers/http.ts").readSseEvents(url, opts);
}
