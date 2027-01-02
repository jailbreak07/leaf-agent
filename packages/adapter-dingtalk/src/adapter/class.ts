/** DingTalk Stream channel adapter lifecycle facade. */
import type {
  ChannelAdapter,
  ChannelConnectorScope,
  ChannelProbeResult,
  GatewayRoStore,
  ImAdapterContext,
  ImAdapterHealth,
  ImAdapterPairingState,
  ImDeliveryReceipt,
  ImOutboundMessage,
  ImStateStore,
} from '../../../gateway/src/index.ts';
import { DingTalkApiClient } from '../api-client.ts';
import {
  maskDingTalkOwnerId,
  prepareDingTalkPairing,
  readDingTalkPairingToken,
  type DingTalkPairingHandler,
} from '../pairing.ts';
import { runDingTalkStreamLoop } from '../stream-client.ts';
import type {
  DingTalkAdapterConfig,
  DingTalkStreamFrame,
  ResolvedDingTalkConfig,
} from '../types.ts';
import { resolveDingTalkConfig } from './config.ts';
import { handleDingTalkStreamCallback } from './class/inbound.ts';
import { sendDingTalkOutboundMessage } from './class/outbound.ts';
import { DingTalkAdapterState } from './class/state.ts';

export class DingTalkAdapter implements ChannelAdapter {
  readonly channel = 'dingtalk';
  readonly displayName = 'DingTalk';
  connectorScope?: ChannelConnectorScope;

  private readonly config: ResolvedDingTalkConfig;
  private readonly apiClient: DingTalkApiClient;
  private readonly usesPairing: boolean;
  private readonly state: DingTalkAdapterState;

  private pairingHandler: DingTalkPairingHandler | null = null;
  private store?: GatewayRoStore;
  private ctx: ImAdapterContext | null = null;
  private abortController: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private started = false;
  private connected = false;
  private lastError: string | null = null;
  private lastEventAt: number | undefined = undefined;

  constructor(rawConfig: DingTalkAdapterConfig) {
    this.config = resolveDingTalkConfig(rawConfig);
    this.connectorScope = this.config.connectorScope;
    this.apiClient = new DingTalkApiClient(this.config);
    this.usesPairing = !this.config.ownerStaffId;
    this.state = new DingTalkAdapterState({
      channel: this.channel,
      config: this.config,
      usesPairing: this.usesPairing,
    });
  }

  attachSyncWatcher(store: GatewayRoStore): void {
    this.store = store;
  }

  attachStateStore(store: ImStateStore): void {
    this.state.attachStateStore(store);
  }

  onWorkspaceEpochChange(_dbEpoch: string): void {
    this.state.clearDeliveredKeys();
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.started) return;
    if (ctx.connectorScope && !this.connectorScope) {
      this.connectorScope = ctx.connectorScope;
    }
    this.ctx = ctx;

    if (this.usesPairing) {
      const dbPath = this.config.stateDbPath;
      this.pairingHandler = prepareDingTalkPairing(this.config, dbPath, (staffId, conversationId) => {
        this.state.recordPairedConversation(conversationId, staffId);
      });
    }

    this.started = true;
    this.lastError = null;
    const ac = new AbortController();
    this.abortController = ac;

    this.streamTask = runDingTalkStreamLoop(
      {
        config: this.config,
        apiClient: this.apiClient,
        onCallback: (frame) => this.handleStreamCallback(frame),
        onStatus: ({ connected, error }) => {
          this.connected = connected;
          this.lastError = error;
          if (connected) {
            this.lastEventAt = this.config.now();
          }
        },
      },
      ac.signal,
    ).catch((err: unknown) => {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.connected = false;
    const ac = this.abortController;
    this.abortController = null;
    ac?.abort();
    const task = this.streamTask;
    this.streamTask = null;
    if (task) {
      await task.catch(() => {});
    }
    this.ctx = null;
  }

  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  health(): ImAdapterHealth {
    if (!this.started) {
      return { channel: this.channel, status: 'stopped', detail: 'DingTalk Stream adapter stopped' };
    }
    if (this.connected && !this.lastError) {
      return {
        channel: this.channel,
        status: 'ready',
        detail: 'DingTalk Stream WebSocket connected',
        ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      };
    }
    return {
      channel: this.channel,
      status: 'degraded',
      detail: this.lastError ?? 'Connecting to DingTalk Stream...',
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
    };
  }

  healthSnapshot(): ImAdapterHealth {
    return this.health();
  }

  async testProbe(): Promise<ChannelProbeResult> {
    return this.apiClient.probeCredentials(this.config.requestTimeoutMs);
  }

  getPairingState(): ImAdapterPairingState {
    if (!this.usesPairing) {
      return {
        required: false,
        paired: true,
        ...(this.config.ownerStaffId ? { ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId) } : {}),
      };
    }
    if (this.config.ownerStaffId) {
      return {
        required: true,
        paired: true,
        ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId),
      };
    }
    const token = readDingTalkPairingToken(this.config, this.config.stateDbPath);
    return {
      required: true,
      paired: false,
      ...(token ? { command: `/pair ${token}` } : {}),
    };
  }

  getLastConversationId(): string | null {
    return this.state.getLastDmConversationId();
  }

  getDefaultConversationId(): string | null {
    if (this.config.defaultConversationId) return this.config.defaultConversationId;
    const lastDm = this.state.getLastDmConversationId();
    if (lastDm) return lastDm;
    if (this.config.ownerStaffId) return `staff:${this.config.ownerStaffId}`;
    return null;
  }

  isKnownGroupConversationId(conversationId: string): boolean {
    return this.state.isKnownGroupConversationId(conversationId);
  }

  getConversationWaitError(
    conversationId: string | null,
  ): { code: string; message: string; retryable: true } | null {
    if (conversationId) return null;
    if (this.getDefaultConversationId()) return null;
    return {
      code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
      message: this.usesPairing
        ? 'Waiting for DingTalk Owner /pair DM before outbound delivery'
        : 'Waiting for first DingTalk conversation',
      retryable: true,
    };
  }

  async handleStreamCallback(frame: DingTalkStreamFrame): Promise<void> {
    return handleDingTalkStreamCallback(
      {
        channel: this.channel,
        config: this.config,
        apiClient: this.apiClient,
        state: this.state,
        getContext: () => this.ctx,
        store: this.store,
        getPairingHandler: () => this.pairingHandler,
        getConnectorScope: () => this.connectorScope,
        onEventAt: (ts) => {
          this.lastEventAt = ts;
        },
      },
      frame,
    );
  }

  async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    return sendDingTalkOutboundMessage(
      {
        channel: this.channel,
        config: this.config,
        apiClient: this.apiClient,
        state: this.state,
        usesPairing: this.usesPairing,
        getConnectorScope: () => this.connectorScope,
        getDefaultConversationId: () => this.getDefaultConversationId(),
      },
      message,
    );
  }
}
