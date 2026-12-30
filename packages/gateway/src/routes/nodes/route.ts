// Gateway routes for Execution Node pairing, credential management, and CAS blob sync.
// Zero SQLite writes in Gateway: all credential/pairing persistence traverses Kernel UDS RPC.

import { sendError } from '../../auth.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';
import type { RouteRequest } from '../context.ts';
import { handleNodeCasMissingRoute } from './cas-missing.ts';
import { handleNodeCasRoute } from './cas.ts';
import { handleNodeInventoryRoutes } from './inventory.ts';
import { handleNodeLanConfigRoute } from './lan-config.ts';
import { handleNodePairingRoutes } from './pairing.ts';

export async function handleNodeRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;
  if (isManagedRuntimeMode(ctx.env ?? process.env) && pathname.startsWith('/api/nodes/') && method !== 'GET') {
    sendError(res, 403, 'FORBIDDEN', '托管在线工作台不支持修改主机节点配置');
    return true;
  }

  // Check raw URL path first so literal traversal (`/api/node/cas/../../etc/passwd`) hits CAS route & gets 401/400.
  const rawUrlPath = (req.url ?? '/').split('?')[0] ?? '/';
  if (rawUrlPath === '/api/node/cas/missing' || (!rawUrlPath.startsWith('/api/node/cas/') && pathname === '/api/node/cas/missing')) {
    return handleNodeCasMissingRoute(r);
  }
  if (rawUrlPath.startsWith('/api/node/cas/') || pathname.startsWith('/api/node/cas/')) {
    return handleNodeCasRoute(r, rawUrlPath.startsWith('/api/node/cas/') ? rawUrlPath : pathname);
  }

  if (await handleNodePairingRoutes(r)) return true;
  if (await handleNodeLanConfigRoute(r)) return true;
  return handleNodeInventoryRoutes(r);
}
