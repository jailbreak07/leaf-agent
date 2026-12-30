// Desktop LAN pairing bind toggle and 0600 passphrase management route (/api/nodes/lan-config).

import path from 'node:path';
import {
  DESKTOP_LAN_BIND_FILENAME,
  DESKTOP_LAN_PASSPHRASE_FILENAME,
  MIN_LAN_PASSPHRASE_LENGTH,
  PrivateFileError,
  readDesktopLanPassphrase,
  writeAtomicPrivateFileSync,
} from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import { admitAuth, readJsonBody, type RouteRequest } from '../context.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import {
  AUTO_NODE_DISPATCH_LAN_ACTOR,
  assertOwnerOrLoopbackLocal,
  ensureNodeDispatchEnabledForPairing,
  listPrivateLanIpv4Addresses,
  maybeDisableAutoNodeDispatchForLanOff,
  readPersistedLanConfigState,
  requireMethod,
  resolveEffectivePort,
  resolveGatewayDataDir,
} from './network-and-policy.ts';

const MAX_LAN_CONFIG_BODY_BYTES = 8 * 1024;
const MAX_LAN_PASSPHRASE_LENGTH = 512;
const PASSPHRASE_FORBIDDEN_CHAR_RE = /[\r\n\0]/;

export async function handleNodeLanConfigRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // POST /api/nodes/lan-config (authenticated Owner or loopback local Owner: toggle desktop LAN pairing + 0600 passphrase)
  if (pathname !== '/api/nodes/lan-config') return false;
  if (!requireMethod(res, method, 'POST')) return true;
  const session = admitAuth(ctx, req, res, 'owner');
  if (!session) return true;
  if (!assertOwnerOrLoopbackLocal(ctx, req, res, session)) return true;
  const callerInspected = ctx.auth.inspectDetailed(req, ctx.env);
  const callerHadOwnerSession =
    callerInspected.session.signedIn &&
    callerInspected.session.role === 'owner' &&
    Boolean(callerInspected.sessionTokenId);

  const body = await readJsonBody(req, MAX_LAN_CONFIG_BODY_BYTES);
  if (typeof body.enabled !== 'boolean') {
    sendError(res, 400, 'BAD_REQUEST', '参数 enabled 必须为布尔值');
    return true;
  }
  if (req.headers['x-leaf-root-token'] !== undefined && (body.enabled || body.passphrase !== undefined)) {
    sendError(res, 403, 'FORBIDDEN', 'Enable LAN and manage credentials in the desktop app');
    return true;
  }
  const enabled = body.enabled;
  if (body.passphrase !== undefined && typeof body.passphrase !== 'string') {
    sendError(res, 400, 'INVALID_PASSPHRASE', '访问口令格式无效');
    return true;
  }

  let nextPassphrase: string | null = null;
  if (typeof body.passphrase === 'string') {
    if (PASSPHRASE_FORBIDDEN_CHAR_RE.test(body.passphrase)) {
      sendError(res, 400, 'INVALID_PASSPHRASE', '局域网访问口令不能包含换行符或空字符');
      return true;
    }
    const trimmed = body.passphrase.trim();
    if (trimmed.length > 0) {
      if (trimmed.length < MIN_LAN_PASSPHRASE_LENGTH) {
        sendError(res, 400, 'INVALID_PASSPHRASE', `局域网访问口令至少需要 ${MIN_LAN_PASSPHRASE_LENGTH} 位字符`);
        return true;
      }
      if (trimmed.length > MAX_LAN_PASSPHRASE_LENGTH) {
        sendError(res, 400, 'INVALID_PASSPHRASE', `局域网访问口令最多支持 ${MAX_LAN_PASSPHRASE_LENGTH} 位字符`);
        return true;
      }
      nextPassphrase = trimmed;
    }
  }

  const dataDir = resolveGatewayDataDir(ctx);
  const prevDiskPassphrase = readDesktopLanPassphrase(dataDir) ?? null;
  const prevState = readPersistedLanConfigState(dataDir, ctx.env);
  if (enabled && !nextPassphrase && !prevState.hasPassphrase) {
    sendError(
      res,
      400,
      'PASSPHRASE_REQUIRED',
      `开启局域网配对前，请先设置至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位的访问口令`,
    );
    return true;
  }

  const bindPath = path.join(dataDir, DESKTOP_LAN_BIND_FILENAME);
  const passphrasePath = path.join(dataDir, DESKTOP_LAN_PASSPHRASE_FILENAME);
  const updatedAt = new Date(ctx.now ? ctx.now() : Date.now()).toISOString();

  try {
    if (nextPassphrase !== null) {
      writeAtomicPrivateFileSync(passphrasePath, `${nextPassphrase}\n`, {
        mode: 0o600,
        dirMode: 0o700,
        ensureDir: true,
      });
    }
    writeAtomicPrivateFileSync(
      bindPath,
      `${JSON.stringify({ enabled, updatedAt }, null, 2)}\n`,
      {
        mode: 0o600,
        dirMode: 0o700,
        ensureDir: true,
      },
    );
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      sendError(res, 400, 'INVALID_CONFIG_FILE', '检测到异常配置文件（符号链接或非普通文件），已拒绝写入局域网配置');
      return true;
    }
    sendError(res, 500, 'LAN_CONFIG_WRITE_FAILED', '保存局域网配对配置失败，请检查数据目录写入权限');
    return true;
  }

  let sessionsRevoked = false;
  if (enabled) {
    const hotPassphrase =
      nextPassphrase ?? (!ctx.config.authPassphrase ? readDesktopLanPassphrase(dataDir) ?? null : null);
    if (hotPassphrase) {
      sessionsRevoked = ctx.auth.setAuthPassphrase(hotPassphrase);
      ctx.config.authPassphrase = hotPassphrase;
    }
    ensureNodeDispatchEnabledForPairing(ctx, AUTO_NODE_DISPATCH_LAN_ACTOR);
  } else {
    if (nextPassphrase !== null) {
      if (ctx.config.authPassphrase) {
        sessionsRevoked = ctx.auth.setAuthPassphrase(nextPassphrase);
        ctx.config.authPassphrase = nextPassphrase;
      } else if (prevDiskPassphrase !== nextPassphrase) {
        ctx.auth.revokeRoleSessions('owner');
        sessionsRevoked = true;
      }
    }
    await maybeDisableAutoNodeDispatchForLanOff(ctx);
  }

  if (sessionsRevoked && callerHadOwnerSession) {
    ctx.auth.reissueSessionCookie('owner', res, req);
  }

  const effectiveIsLoopback = isLoopbackAddress(ctx.config.host);
  const persistedAfter = readPersistedLanConfigState(dataDir, ctx.env);
  const hasPassphrase = persistedAfter.hasPassphrase;
  const restartRequired = enabled === effectiveIsLoopback;
  publishSettingsUpdated(ctx, ['nodes.lanConfig']);
  sendJson(res, 200, {
    ok: true,
    enabled,
    hasPassphrase,
    restartRequired,
    effectiveIsLoopback,
    port: resolveEffectivePort(req, ctx.config.port),
    lanAddresses: listPrivateLanIpv4Addresses(),
  });
  return true;
}
