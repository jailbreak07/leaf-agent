import type { ParsedSpendTurn, SpendRowKind } from './types.ts';

const SPEND_TURN_SLAB_SHIFT = 11;
const SPEND_TURN_SLAB_SIZE = 1 << SPEND_TURN_SLAB_SHIFT;
const SPEND_TURN_SLAB_MASK = SPEND_TURN_SLAB_SIZE - 1;
const SPEND_TURN_FLAG_IGNORED = 1 << 0;
const SPEND_TURN_FLAG_KIND_SHIFT = 1;
const SPEND_TURN_FLAG_KIND_MASK = 0b11 << SPEND_TURN_FLAG_KIND_SHIFT;
const SPEND_TURN_FLAG_PRICING_UNKNOWN = 1 << 3;
const SPEND_TURN_FLAG_DELETED = 1 << 4;
const SPEND_TURN_FLAG_OVERFLOW_TOKENS = 1 << 5;

interface SpendTurnSlab {
  readonly createdAt: Float64Array;
  readonly cents: Float64Array;
  readonly actorId: Uint32Array;
  readonly modelId: Uint32Array;
  readonly issueId: Int32Array;
  readonly promptTokens: Uint32Array;
  readonly uncachedInputTokens: Uint32Array;
  readonly cacheReadTokens: Uint32Array;
  readonly cacheWriteTokens: Uint32Array;
  readonly outputTokens: Uint32Array;
  readonly nextInHour: Int32Array;
  readonly flags: Uint8Array;
}

export class SpendTurnTable {
  private readonly slabs: SpendTurnSlab[] = [];
  private readonly stringToId = new Map<string, number>();
  private readonly idToString: string[] = [];
  private readonly overflowTokens = new Map<number, readonly [number, number, number, number, number]>();
  private count = 0;

  private intern(value: string): number {
    const existing = this.stringToId.get(value);
    if (existing !== undefined) return existing;
    const id = this.idToString.length;
    this.idToString.push(value);
    this.stringToId.set(value, id);
    return id;
  }

  private static fitsUint32(n: number): boolean {
    return Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
  }

  append(t: ParsedSpendTurn): number {
    const index = this.count;
    this.count = index + 1;
    const slabIdx = index >>> SPEND_TURN_SLAB_SHIFT;
    const offset = index & SPEND_TURN_SLAB_MASK;
    let slab = this.slabs[slabIdx];
    if (!slab) {
      slab = {
        createdAt: new Float64Array(SPEND_TURN_SLAB_SIZE),
        cents: new Float64Array(SPEND_TURN_SLAB_SIZE),
        actorId: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        modelId: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        issueId: new Int32Array(SPEND_TURN_SLAB_SIZE),
        promptTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        uncachedInputTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        cacheReadTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        cacheWriteTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        outputTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        nextInHour: new Int32Array(SPEND_TURN_SLAB_SIZE),
        flags: new Uint8Array(SPEND_TURN_SLAB_SIZE),
      };
      this.slabs.push(slab);
    }

    slab.createdAt[offset] = t.createdAt;
    slab.cents[offset] = t.rowKind === 'subscription_estimated' ? t.subEstCents : t.costCents;
    slab.actorId[offset] = this.intern(t.actorId);
    slab.modelId[offset] = this.intern(t.modelKey);
    slab.issueId[offset] =
      t.issueId === undefined ? -1 : t.issueId === null ? 0 : this.intern(t.issueId) + 1;
    slab.nextInHour[offset] = -1;

    let flags = 0;
    if (t.ignored) flags |= SPEND_TURN_FLAG_IGNORED;
    if (t.rowKind === 'subscription_estimated') flags |= 1 << SPEND_TURN_FLAG_KIND_SHIFT;
    else if (t.rowKind === 'local_free') flags |= 2 << SPEND_TURN_FLAG_KIND_SHIFT;
    if (t.pricingUnknown) flags |= SPEND_TURN_FLAG_PRICING_UNKNOWN;

    if (
      SpendTurnTable.fitsUint32(t.promptTokens) &&
      SpendTurnTable.fitsUint32(t.uncachedInputTokens) &&
      SpendTurnTable.fitsUint32(t.cacheReadTokens) &&
      SpendTurnTable.fitsUint32(t.cacheWriteTokens) &&
      SpendTurnTable.fitsUint32(t.outputTokens)
    ) {
      slab.promptTokens[offset] = t.promptTokens;
      slab.uncachedInputTokens[offset] = t.uncachedInputTokens;
      slab.cacheReadTokens[offset] = t.cacheReadTokens;
      slab.cacheWriteTokens[offset] = t.cacheWriteTokens;
      slab.outputTokens[offset] = t.outputTokens;
    } else {
      flags |= SPEND_TURN_FLAG_OVERFLOW_TOKENS;
      this.overflowTokens.set(index, [
        t.promptTokens,
        t.uncachedInputTokens,
        t.cacheReadTokens,
        t.cacheWriteTokens,
        t.outputTokens,
      ]);
    }
    slab.flags[offset] = flags;
    return index;
  }

  setNextInHour(index: number, nextIndex: number): void {
    this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!.nextInHour[index & SPEND_TURN_SLAB_MASK] = nextIndex;
  }

  getNextInHour(index: number): number {
    return this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!.nextInHour[index & SPEND_TURN_SLAB_MASK]!;
  }

  markDeleted(index: number): void {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT];
    if (!slab) return;
    slab.flags[index & SPEND_TURN_SLAB_MASK] |= SPEND_TURN_FLAG_DELETED;
    this.overflowTokens.delete(index);
  }

  isDeleted(index: number): boolean {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT];
    if (!slab) return true;
    return (slab.flags[index & SPEND_TURN_SLAB_MASK]! & SPEND_TURN_FLAG_DELETED) !== 0;
  }

  readInto(index: number, out: ParsedSpendTurn): boolean {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!;
    const offset = index & SPEND_TURN_SLAB_MASK;
    const flags = slab.flags[offset]!;
    if ((flags & SPEND_TURN_FLAG_DELETED) !== 0) return false;

    const kindBits = (flags & SPEND_TURN_FLAG_KIND_MASK) >>> SPEND_TURN_FLAG_KIND_SHIFT;
    const rowKind: SpendRowKind =
      kindBits === 1 ? 'subscription_estimated' : kindBits === 2 ? 'local_free' : 'billed';
    const cents = slab.cents[offset]!;
    const rawIssue = slab.issueId[offset]!;

    out.createdAt = slab.createdAt[offset]!;
    out.ignored = (flags & SPEND_TURN_FLAG_IGNORED) !== 0;
    out.actorId = this.idToString[slab.actorId[offset]!]!;
    out.modelKey = this.idToString[slab.modelId[offset]!]!;
    out.issueId = rawIssue < 0 ? undefined : rawIssue === 0 ? null : this.idToString[rawIssue - 1]!;
    out.rowKind = rowKind;
    out.costCents = rowKind === 'subscription_estimated' ? 0 : cents;
    out.subEstCents = rowKind === 'subscription_estimated' ? cents : 0;
    out.pricingUnknown = (flags & SPEND_TURN_FLAG_PRICING_UNKNOWN) !== 0;

    if ((flags & SPEND_TURN_FLAG_OVERFLOW_TOKENS) !== 0) {
      const ov = this.overflowTokens.get(index)!;
      out.promptTokens = ov[0];
      out.uncachedInputTokens = ov[1];
      out.cacheReadTokens = ov[2];
      out.cacheWriteTokens = ov[3];
      out.outputTokens = ov[4];
    } else {
      out.promptTokens = slab.promptTokens[offset]!;
      out.uncachedInputTokens = slab.uncachedInputTokens[offset]!;
      out.cacheReadTokens = slab.cacheReadTokens[offset]!;
      out.cacheWriteTokens = slab.cacheWriteTokens[offset]!;
      out.outputTokens = slab.outputTokens[offset]!;
    }
    return true;
  }
}
