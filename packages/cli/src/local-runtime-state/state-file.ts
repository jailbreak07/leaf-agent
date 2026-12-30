import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeGatewayConnectUrl,
  parseLocalRuntimeRunnersState,
  renameWithRetrySync,
  type LocalRuntimeRunnersState,
  type ProcessIdentity,
} from '../../../platform/src/index.ts';

const LOCAL_INLINE_RUNTIME_FILENAME = 'local-inline.json';

export interface LocalInlineRuntimeState {
  readonly ownerStartTime?: string;
  readonly shutdownToken?: string;
  readonly instance?: string;
  readonly forced?: boolean;
  readonly children?: readonly ProcessIdentity[];
  readonly pid: number;
  readonly mode: 'local' | 'server';
  readonly processModel: 'inline' | 'multi';
  readonly gatewayUrl: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly stateDbPath: string;
  readonly socketPath: string;
  readonly startedAt: number;
  readonly worktreeGcMounted: boolean;
  readonly runners?: LocalRuntimeRunnersState;
}

export function resolveLocalInlineRuntimeStatePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'run', LOCAL_INLINE_RUNTIME_FILENAME);
}

export function writeLocalInlineRuntimeState(
  dataDir: string,
  state: LocalInlineRuntimeState,
): string {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  const runDir = path.dirname(statePath);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${statePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameWithRetrySync(tmpPath, statePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return statePath;
}

export function readLocalInlineRuntimeState(dataDir: string): LocalInlineRuntimeState | null {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 1 || raw.pid > 0x7fffffff ||
      typeof raw.gatewayUrl !== 'string' ||
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      typeof raw.dataDir !== 'string' ||
      typeof raw.socketPath !== 'string'
    ) {
      return null;
    }
    const runners = parseLocalRuntimeRunnersState(raw.runners);
    return {
      pid: raw.pid,
      ...(typeof raw.shutdownToken === 'string' && /^[a-f0-9]{64}$/.test(raw.shutdownToken) &&
        { shutdownToken: raw.shutdownToken }),
      ...(typeof raw.ownerStartTime === 'string' && { ownerStartTime: raw.ownerStartTime }),
      ...(raw.processModel === 'multi' && typeof raw.instance === 'string' &&
        /^[a-f0-9-]{36}$/.test(raw.instance) && Array.isArray(raw.children) && {
          instance: raw.instance,
          ...(raw.forced === true && { forced: true }),
          children: raw.children.filter(child => child && Number.isSafeInteger(child.pid) &&
            child.pid > 1 && child.pid <= 0x7fffffff && child.ppid === raw.pid &&
            typeof child.startTime === 'string' && child.startTime),
        }),
      mode: raw.mode === 'server' ? 'server' : 'local',
      processModel: raw.processModel === 'multi' ? 'multi' : 'inline',
      gatewayUrl: normalizeGatewayConnectUrl(raw.gatewayUrl),
      host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
      port: raw.port,
      dataDir: raw.dataDir,
      stateDbPath:
        typeof raw.stateDbPath === 'string'
          ? raw.stateDbPath
          : path.join(raw.dataDir, 'state.db'),
      socketPath: raw.socketPath,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      worktreeGcMounted: raw.worktreeGcMounted === true,
      ...(runners ? { runners } : {}),
    };
  } catch {
    return null;
  }
}

export function removeLocalInlineRuntimeState(
  dataDir: string,
  expectedPid?: number,
): boolean {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (expectedPid !== undefined) {
      const current = readLocalInlineRuntimeState(dataDir);
      if (current && current.pid !== expectedPid) return false;
    }
    fs.unlinkSync(statePath);
    return true;
  } catch {
    return false;
  }
}
