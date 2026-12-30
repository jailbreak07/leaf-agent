import { ImStateStore } from '../adapters/im-state-store.ts';
import type { GatewayRoStore } from '../ro-store.ts';

export interface OutboundConfirmationStoreOptions {
  store: GatewayRoStore;
  stateStore?: ImStateStore | null;
  stateDbPath?: string | null;
  maxConfirmedSeqs: number;
  now: () => number;
}

/**
 * Tracks workspace DB epochs and confirmed outbound inbox sequence numbers across both
 * a bounded in-memory ring set and optional persistent `ImStateStore`.
 */
export class OutboundConfirmationStore {
  private readonly store: GatewayRoStore;
  private readonly maxConfirmedSeqs: number;
  private readonly now: () => number;
  private stateStore: ImStateStore | null = null;
  private ownsStateStore = false;
  private readonly confirmedSeqs = new Set<string>();
  private activeDbEpoch: string | null = null;

  constructor(opts: OutboundConfirmationStoreOptions) {
    this.store = opts.store;
    this.maxConfirmedSeqs = opts.maxConfirmedSeqs;
    this.now = opts.now;
    if (opts.stateStore) {
      this.stateStore = opts.stateStore;
      this.ownsStateStore = false;
    } else if (opts.stateDbPath) {
      this.stateStore = new ImStateStore(opts.stateDbPath);
      this.ownsStateStore = true;
    }
  }

  readCurrentDbEpoch(): string {
    if (typeof this.store.getDbEpoch !== 'function') return '';
    const raw = this.store.getDbEpoch();
    return typeof raw === 'string' ? raw.trim() : '';
  }

  hasEpochChanged(expectedDbEpoch: string): boolean {
    if (!expectedDbEpoch) return false;
    return this.readCurrentDbEpoch() !== expectedDbEpoch;
  }

  syncDbEpoch(): { dbEpoch: string; changed: boolean } {
    const dbEpoch = this.readCurrentDbEpoch();
    let changed = false;
    if (this.activeDbEpoch === null) {
      if (dbEpoch && this.stateStore && !this.stateStore.isClosed()) {
        this.stateStore.syncWorkspaceEpoch(dbEpoch);
      }
    } else if (this.activeDbEpoch !== dbEpoch) {
      changed = true;
      this.confirmedSeqs.clear();
      if (dbEpoch && this.stateStore && !this.stateStore.isClosed()) {
        this.stateStore.onWorkspaceEpochChange(dbEpoch);
      }
    }
    this.activeDbEpoch = dbEpoch;
    return { dbEpoch, changed };
  }

  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    const nextEpoch = typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : this.readCurrentDbEpoch();
    this.confirmedSeqs.clear();
    this.activeDbEpoch = nextEpoch;
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.onWorkspaceEpochChange(nextEpoch);
    }
  }

  isConfirmedSeq(channel: string, seq: number, dbEpoch: string): boolean {
    const key = `${dbEpoch}:${channel}:${seq}`;
    if (this.confirmedSeqs.has(key)) return true;
    if (this.stateStore && !this.stateStore.isClosed() && this.stateStore.hasOutboundConfirmed(channel, seq, dbEpoch)) {
      this.confirmedSeqs.add(key);
      return true;
    }
    return false;
  }

  recordConfirmedSeq(channel: string, seq: number, dbEpoch: string): void {
    const key = `${dbEpoch}:${channel}:${seq}`;
    if (this.confirmedSeqs.size >= this.maxConfirmedSeqs) {
      const first = this.confirmedSeqs.values().next().value;
      if (first !== undefined) this.confirmedSeqs.delete(first);
    }
    this.confirmedSeqs.add(key);
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.recordOutboundConfirmed(channel, seq, this.now(), this.maxConfirmedSeqs, dbEpoch);
    }
  }

  close(): void {
    if (this.ownsStateStore && this.stateStore) {
      if (!this.stateStore.isClosed()) {
        this.stateStore.close();
      }
      this.stateStore = null;
      this.ownsStateStore = false;
    }
  }
}
