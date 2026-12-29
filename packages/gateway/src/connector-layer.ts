import path from 'node:path';
import type {
  ImAdapter,
  ImAdapterContext,
  ImAdapterHealth,
  ImDeliveryReceipt,
  ImOutboundMessage,
} from './adapters/interface.ts';

/** Stable identity for one isolated Gateway/partner instance. */
export interface ChannelConnectorScope {
  readonly instanceId: string;
  readonly dataDir: string;
}

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function cleanInstanceId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !INSTANCE_ID_RE.test(value)) return 'local';
  return value;
}

/**
 * Resolve the connector scope once at Gateway construction time. The data directory
 * comes from the settings file, so every partner process gets its own vault and
 * attachment roots without relying on a mutable request header.
 */
export function resolveChannelConnectorScope(
  settingsPath: string,
  env: NodeJS.ProcessEnv = process.env,
  explicit?: Partial<ChannelConnectorScope> | null,
): ChannelConnectorScope {
  const dataDir = path.resolve(
    typeof explicit?.dataDir === 'string' && explicit.dataDir.trim()
      ? explicit.dataDir
      : path.dirname(settingsPath),
  );
  const instanceId = cleanInstanceId(
    explicit?.instanceId ?? env.LEAF_PARTNER_INSTANCE_ID ?? env.LEAF_INSTANCE_ID,
  );
  return { instanceId, dataDir };
}

export function isPathInsideConnectorScope(targetPath: string, scope: ChannelConnectorScope): boolean {
  const target = path.resolve(targetPath);
  const root = path.resolve(scope.dataDir);
  return target === root || target.startsWith(`${root}${path.sep}`);
}

export function assertPathInsideConnectorScope(
  targetPath: string,
  scope: ChannelConnectorScope,
  label = 'connector resource',
): void {
  if (!isPathInsideConnectorScope(targetPath, scope)) {
    throw new Error(`${label} must stay inside the connector instance data directory`);
  }
}

export interface ChannelProbeResult {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface ChannelAdapter extends ImAdapter {
  /** Assigned by Gateway when the adapter is mounted. */
  connectorScope?: ChannelConnectorScope;
  /** Reconfigure an existing transport without leaving a live socket behind. */
  reload(ctx: ImAdapterContext): Promise<void>;
  /** A health snapshot that cannot expose credentials or pairing tokens. */
  healthSnapshot(): ImAdapterHealth;
  /** Bounded upstream credential/connectivity probe. */
  testProbe(): Promise<ChannelProbeResult>;
}

/**
 * Channel lifecycle contract used by hot-plug managers. Existing ImAdapter
 * implementations can opt into reload/testProbe while retaining start/stop.
 */
export interface ChannelConnector extends ChannelAdapter {
  readonly connectorScope: ChannelConnectorScope;
}

export type ChannelPairingStatus = 'pending' | 'authorized' | 'committed' | 'expired' | 'denied' | 'error';

export interface ChannelPairingSession {
  readonly sessionId: string;
  readonly channel: string;
  readonly scope: ChannelConnectorScope;
  readonly verificationUri?: string;
  readonly userCode?: string;
  readonly expiresAt: number;
  readonly intervalMs: number;
}

export interface ChannelPairingPollResult {
  readonly status: ChannelPairingStatus;
  readonly sessionId: string;
  readonly channel: string;
  readonly scope: ChannelConnectorScope;
  readonly config?: Record<string, unknown>;
  readonly error?: string;
}

/** Optional zero-config provider. Manual credentials remain a valid fallback. */
export interface ChannelPairingProvider {
  beginPairing(): Promise<ChannelPairingSession>;
  pollPairing(sessionId: string): Promise<ChannelPairingPollResult>;
  commitCredentials(sessionId: string, config: Record<string, unknown>): Promise<void>;
}

export interface ScopedOutboundConnector extends ChannelAdapter {
  send(message: ImOutboundMessage & { readonly connectorInstanceId?: string }): Promise<ImDeliveryReceipt>;
}

/** Small registry for code that needs connector lifecycle without vendor details. */
export class ChannelConnectorRegistry {
  private readonly connectors = new Map<string, ChannelConnector>();
  readonly scope: ChannelConnectorScope;

  constructor(scope: ChannelConnectorScope) {
    this.scope = scope;
  }

  register(connector: ChannelConnector): void {
    if (connector.connectorScope.instanceId !== this.scope.instanceId ||
        path.resolve(connector.connectorScope.dataDir) !== path.resolve(this.scope.dataDir)) {
      throw new Error('Channel connector scope does not match this instance');
    }
    if (this.connectors.has(connector.channel)) {
      throw new Error(`Channel connector already registered: ${connector.channel}`);
    }
    this.connectors.set(connector.channel, connector);
  }

  get(channel: string): ChannelConnector | undefined {
    return this.connectors.get(channel);
  }

  list(): ChannelConnector[] {
    return [...this.connectors.values()];
  }

  async stopAll(): Promise<void> {
    for (const connector of this.connectors.values()) await connector.stop();
  }
}
