import { EXISTING_CONTEXT_READ_OPS, isContextRead } from '../context-read.ts';
import { contextReader, execContextRead } from '../handlers/context-read.ts';
import { execSqlRead } from '../handlers/sql-read.ts';
import { extractCallerIdentity } from '../handlers/subtree-authz.ts';
import type { KernelRequest } from '../types.ts';
import { dispatchActorsRpc } from './actors-rpc.ts';
import { dispatchContextAndHistoryRpc } from './context-and-history-rpc.ts';
import { UNHANDLED_RPC, type RpcDispatcherDeps } from './dispatcher-context.ts';
import { dispatchIssuesRpc } from './issues-rpc.ts';
import { dispatchFallbackRpc, dispatchRuntimeControlRpc } from './runtime-control-rpc.ts';
import { dispatchTurnsRpc } from './turns-rpc.ts';

export async function dispatchKernelRequest(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): Promise<unknown> {
  if (isContextRead(req)) return await execContextRead(deps.ctx, req, extractCallerIdentity(req));
  if (req.op === 'sql.query') return execSqlRead(deps.ctx, req, extractCallerIdentity(req));
  if (EXISTING_CONTEXT_READ_OPS.has(req.op) && extractCallerIdentity(req)) {
    contextReader(deps.ctx, req);
  }

  const turnRes = dispatchTurnsRpc(deps, req, connId);
  if (turnRes !== UNHANDLED_RPC) return turnRes;

  const actorRes = dispatchActorsRpc(deps, req, connId);
  if (actorRes !== UNHANDLED_RPC) return actorRes;

  const issueRes = dispatchIssuesRpc(deps, req);
  if (issueRes !== UNHANDLED_RPC) return issueRes;

  const contextRes = dispatchContextAndHistoryRpc(deps, req, connId);
  if (contextRes !== UNHANDLED_RPC) return contextRes;

  const runtimeRes = dispatchRuntimeControlRpc(deps, req, connId);
  if (runtimeRes !== UNHANDLED_RPC) return runtimeRes;

  return dispatchFallbackRpc(deps, req);
}
