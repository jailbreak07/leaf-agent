// Tool execution, delegate lifecycle, and RPC dispatch facade.
export type {
	ExecdPingTelemetryResult, InFlightToolMeta, DaemonToolHandlerDeps,
} from "./daemon-tool-handler/execute-tool.ts";
export { handleDaemonExecuteTool } from "./daemon-tool-handler/execute-tool.ts";
export { cancelDaemonDelegateOrActor, killDaemonActor } from "./daemon-tool-handler/lifecycle.ts";
export { buildExecdPingResult, dispatchDaemonRpcMethod } from "./daemon-tool-handler/rpc-dispatch.ts";
