import os from 'node:os';
import { HostBridgeError, type CapabilityConfig, type NodeRuntimeStatus, type PanicSource, type QuickDispatchOpenRequest } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import type { DesktopSidecarHostOptions } from '../sidecar-host.ts';
import type { LocalGatewayAbortResult } from '../sidecar-extended.ts';
import { sanitizeFreeText } from '../redact.ts';
export function deriveSidecarIdentity(opts: DesktopSidecarHostOptions): { nodeId: string; nodeName: string } {
  const hostName = os.hostname() || 'leaf-desktop';
  return { nodeId: opts.nodeId ?? `node-${hostName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32)}`, nodeName: sanitizeFreeText(opts.nodeName ?? hostName) };
}
export function formatPanicStopAuditSummary(localAbort: LocalGatewayAbortResult): string {
  const prefix = '急停：已关闭桌面扩展';
  if (localAbort.status === 'unbound') return `${prefix}，未连接本地服务，未能确认中止本机任务`;
  const cause = localAbort.listError === 'timeout' ? '查询本机任务超时' : localAbort.listError === 'network_error' ? '本地服务未响应' : '查询本机任务失败';
  if (localAbort.status === 'unreachable') return `${prefix}，${cause}，未发出本机中止请求，未能确认任务已停止`;
  if (localAbort.status === 'incomplete') return `${prefix}，${cause}，列表不完整，已发现 ${localAbort.attempted} 个任务，成功中止 ${localAbort.aborted} 个`;
  if (localAbort.failed > 0) return `${prefix}，已中止 ${localAbort.aborted} 个本机任务，另有 ${localAbort.failed} 个未能确认中止`;
  if (localAbort.cancelledQueued) return `急停：已中止 ${localAbort.aborted} 个本机任务（含 ${localAbort.cancelledQueued} 个排队中的任务）并关闭桌面扩展`;
  if (localAbort.aborted > 0) return `急停：已中止 ${localAbort.aborted} 个运行中的本机任务并关闭桌面扩展`;
  return '急停：已关闭桌面扩展（当前无运行中的本机任务）';
}
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export async function pauseNode(host: any, req: { paused: boolean }): Promise<NodeRuntimeStatus> {
  host._assertOpen();
  if (!isPlainRecord(req) || typeof req.paused !== 'boolean') throw new HostBridgeError('fail_closed', '节点暂停参数无效');
  const clearedPanic = !req.paused && host._clearPanic();
  if (clearedPanic) host._persistNodeConfig();
  host._paused = req.paused; host._pausedMutatedInSession = true;
  if (clearedPanic) host._panicMutatedInSession = true;
  host._ext.setExecutionHold({ paused: host._paused, ...(clearedPanic ? { panicEngaged: false, panicEngagedAt: null, panicSource: null } : {}) });
  host._syncWssDrainState();
  host._recordAudit(host._paused ? 'node_paused' : 'node_resumed', 'info', host._paused ? '已暂停接收快速派发与远端节点任务' : '已恢复接收快速派发与远端节点任务');
  const runtime = host._buildNodeStatus(); host._emit({ type: 'runtime', status: runtime }); host._publishConfig();
  const stillPanicked = host._panic.engaged;
  await host._ext.syncExecutionHoldToLocalGateway({ paused: host._paused, ...(clearedPanic ? { panicEngaged: false, panicEngagedAt: null } : {}), effectiveHoldReason: stillPanicked ? 'panic_stop' : host._paused ? 'node_paused' : undefined });
  return runtime;
}
export async function reconcilePausedWithLocalGateway(host: any): Promise<boolean> {
  if (host._closed) return host._paused;
  const gatewayBase = host.getGatewayUrl(); if (!gatewayBase) return host._paused;
  if (host._pausedMutatedInSession || host._panicMutatedInSession) {
    const panicked = host._panic.engaged;
    await host._ext.syncExecutionHoldToLocalGateway({ ...(host._pausedMutatedInSession ? { paused: host._paused } : {}), ...(host._panicMutatedInSession ? { panicEngaged: panicked, panicEngagedAt: panicked ? host._panic.engagedAt : null } : {}), effectiveHoldReason: panicked ? 'panic_stop' : host._paused ? 'node_paused' : undefined });
    return host._paused;
  }
  const gwState = await host._ext.readLocalGatewayExecutionState();
  if (host._closed || host._pausedMutatedInSession || host._panicMutatedInSession || gatewayBase !== host.getGatewayUrl()) return host._paused;
  if (gwState === null) {
    const panicked = host._panic.engaged;
    if (host._paused || panicked) await host._ext.syncExecutionHoldToLocalGateway({ ...(host._paused ? { paused: true } : {}), ...(panicked ? { panicEngaged: true, panicEngagedAt: host._panic.engagedAt } : {}), effectiveHoldReason: panicked ? 'panic_stop' : 'node_paused' });
    return host._paused;
  }
  let stateChanged = false; let needsSettingsPush = false;
  const settingsToPush: { paused?: boolean; panicEngaged?: boolean; panicEngagedAt?: string | null } = {};
  if (gwState.paused === null) { if (host._paused) { needsSettingsPush = true; settingsToPush.paused = true; } }
  else if (gwState.paused !== host._paused) { host._paused = gwState.paused; host._ext.setPaused(gwState.paused); stateChanged = true; }
  const sidecarPanicked = host._panic.engaged;
  if (sidecarPanicked && gwState.panicEngaged !== true) { needsSettingsPush = true; settingsToPush.panicEngaged = true; settingsToPush.panicEngagedAt = host._panic.engagedAt; }
  else if (!sidecarPanicked && gwState.panicEngaged === true) { host._engagePanic('hotkey'); host._ext.setPanicState({ engaged: true, engagedAt: gwState.panicEngagedAt ?? host._panic.engagedAt, source: 'hotkey' }); host._persistNodeConfig(); stateChanged = true; }
  if (stateChanged) { host._syncWssDrainState(); host._emit({ type: 'runtime', status: host._buildNodeStatus() }); host._publishConfig(); }
  const effectiveHoldReason = host._panic.engaged ? 'panic_stop' : host._paused ? 'node_paused' : undefined;
  if (needsSettingsPush) await host._ext.syncExecutionHoldToLocalGateway({ ...settingsToPush, effectiveHoldReason });
  else if (effectiveHoldReason !== undefined) await host._ext.requestLocalGatewayDrain({ draining: true, reason: effectiveHoldReason });
  return host._paused;
}
export async function panicStop(host: any, req: { source: PanicSource; requestedAt?: number; reconcile?: boolean }): Promise<CapabilityConfig> {
  host._assertOpen(); const requestedAt = req?.requestedAt;
  if ((requestedAt !== undefined || req?.reconcile) && (typeof requestedAt !== 'number' || !Number.isSafeInteger(requestedAt) || requestedAt <= 0)) throw new HostBridgeError('fail_closed', '无效的急停时间');
  if (req?.reconcile && requestedAt !== undefined && requestedAt <= host._lastPanicAt) return host._buildCapabilityConfig();
  const source = req.source; if (!host._panic.engaged) host._engagePanic(source); host._panicMutatedInSession = true; host._syncWssDrainState();
  if (!req?.reconcile) host._wssClient?.abortActiveTurns?.(`panic_stop:${source}`);
  host._persistNodeConfig(); void host._sync.pushCurrentManifestNow(); let published = host._publishConfig();
  const localAbort = await host._ext.engagePanicAndAbortLocalGateway(`panic_stop:${source}`, host._panic.engagedAt, requestedAt, req?.reconcile);
  const confirmed = localAbort.status === 'ok' && !localAbort.failed; const summary = formatPanicStopAuditSummary(localAbort);
  if (requestedAt !== undefined && confirmed) host._lastPanicAt = Math.max(host._lastPanicAt, requestedAt);
  if (!host._closed) { host._panic.localAbort = confirmed ? 'confirmed' : 'unconfirmed'; published = host._publishConfig(); host._recordAudit('panic_stop', 'info', summary, 'owner'); if (localAbort.aborted > 0) host._emit({ type: 'runtime', status: host._buildNodeStatus() }); }
  if (requestedAt !== undefined && !confirmed) throw new HostBridgeError('unavailable', summary);
  return published;
}
export function openQuickDispatch(host: any, req: QuickDispatchOpenRequest): { opened: boolean } {
  host._assertOpen();
  if (!isPlainRecord(req) || !['hotkey', 'menubar', 'ui'].includes(req.origin) || (req.prefill !== undefined && typeof req.prefill !== 'string')) throw new HostBridgeError('fail_closed', '快速派发打开参数无效');
  const sanitizedReq: QuickDispatchOpenRequest = req.prefill === undefined ? { origin: req.origin } : { origin: req.origin, prefill: sanitizeFreeText(req.prefill) };
  host._emit({ type: 'quick_dispatch_requested', request: sanitizedReq }); return { opened: true };
}
