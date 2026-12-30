import type { KernelDb } from '../db.ts';

export interface ActorLedger {
  budgetCents: number; // < 0 means unlimited
  spentCents: number;
  reservedCents: number;
}

export interface ReservationRecord {
  reservationId: string;
  actorId: string;
  amountCents: number;
  createdAt: number;
  ownerId?: string;
}

export interface ReserveResult {
  ok: boolean;
  reason?: 'actor_not_found' | 'duplicate_reservation' | 'invalid_amount' | 'budget_exceeded';
  reservationId: string;
  reservedCents: number;
  remainingCents: number | null;
}

export interface ReleaseResult {
  ok: boolean;
  actorId?: string;
  releasedCents: number;
}

export class SpendLedgerMap {
  private readonly actors = new Map<string, ActorLedger>();
  private readonly reservations = new Map<string, ReservationRecord>();

  hydrateFromDb(db: KernelDb): number {
    this.actors.clear();
    this.reservations.clear();
    const rows = db.raw
      .prepare(`SELECT id, budget_cents, spent_cents FROM actors`)
      .all() as Array<{ id: string; budget_cents: number; spent_cents: number }>;

    for (const row of rows) {
      this.actors.set(row.id, {
        budgetCents: Number(row.budget_cents),
        spentCents: Number(row.spent_cents),
        reservedCents: 0,
      });
    }
    return rows.length;
  }

  upsertActor(actorId: string, budgetCents: number, spentCents?: number): void {
    const existing = this.actors.get(actorId);
    if (existing) {
      existing.budgetCents = budgetCents;
      if (spentCents !== undefined) {
        existing.spentCents = spentCents;
      }
      return;
    }
    this.actors.set(actorId, {
      budgetCents,
      spentCents: spentCents ?? 0,
      reservedCents: 0,
    });
  }

  getActor(actorId: string): (ActorLedger & { remainingCents: number | null }) | undefined {
    const entry = this.actors.get(actorId);
    if (!entry) return undefined;
    const remainingCents =
      entry.budgetCents < 0
        ? null
        : Math.max(0, entry.budgetCents - entry.spentCents - entry.reservedCents);
    return {
      budgetCents: entry.budgetCents,
      spentCents: entry.spentCents,
      reservedCents: entry.reservedCents,
      remainingCents,
    };
  }

  /**
   * Synchronous in-memory reservation to prevent double-spending across concurrent runners.
   * Zero SQLite round-trip on the hot path.
   */
  reserve(
    actorId: string,
    reservationId: string,
    amountCents: number,
    now: number = Date.now(),
    ownerId?: string,
  ): ReserveResult {
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      return {
        ok: false,
        reason: 'invalid_amount',
        reservationId,
        reservedCents: 0,
        remainingCents: null,
      };
    }

    const actor = this.actors.get(actorId);
    if (!actor) {
      return {
        ok: false,
        reason: 'actor_not_found',
        reservationId,
        reservedCents: 0,
        remainingCents: 0,
      };
    }

    if (this.reservations.has(reservationId)) {
      const remaining =
        actor.budgetCents < 0
          ? null
          : Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);
      return {
        ok: false,
        reason: 'duplicate_reservation',
        reservationId,
        reservedCents: actor.reservedCents,
        remainingCents: remaining,
      };
    }

    if (actor.budgetCents >= 0) {
      const projected = actor.spentCents + actor.reservedCents + amountCents;
      if (projected > actor.budgetCents) {
        const remaining = Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);
        return {
          ok: false,
          reason: 'budget_exceeded',
          reservationId,
          reservedCents: actor.reservedCents,
          remainingCents: remaining,
        };
      }
    }

    actor.reservedCents += amountCents;
    this.reservations.set(reservationId, {
      reservationId,
      actorId,
      amountCents,
      createdAt: now,
      ownerId,
    });

    const remaining =
      actor.budgetCents < 0
        ? null
        : Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);

    return {
      ok: true,
      reservationId,
      reservedCents: actor.reservedCents,
      remainingCents: remaining,
    };
  }

  /**
   * Synchronous release of an unused reservation (e.g. aborted/failed LLM call).
   */
  releaseReservation(reservationId: string): ReleaseResult {
    const rec = this.reservations.get(reservationId);
    if (!rec) {
      return { ok: false, releasedCents: 0 };
    }
    this.reservations.delete(reservationId);
    const actor = this.actors.get(rec.actorId);
    if (actor) {
      actor.reservedCents = Math.max(0, actor.reservedCents - rec.amountCents);
    }
    return {
      ok: true,
      actorId: rec.actorId,
      releasedCents: rec.amountCents,
    };
  }

  /**
   * Applied in post-commit hook after SQLite transaction commits the spend.
   * Atomically increments spentCents and releases the matching reservation if provided.
   */
  applyCommittedSpend(
    actorId: string,
    actualCostCents: number,
    reservationId?: string,
  ): number {
    let actor = this.actors.get(actorId);
    if (!actor) {
      actor = { budgetCents: -1, spentCents: 0, reservedCents: 0 };
      this.actors.set(actorId, actor);
    }

    if (actualCostCents > 0) {
      actor.spentCents += actualCostCents;
    }

    if (reservationId) {
      const rec = this.reservations.get(reservationId);
      if (rec && rec.actorId === actorId) {
        this.reservations.delete(reservationId);
        actor.reservedCents = Math.max(0, actor.reservedCents - rec.amountCents);
      }
    }

    return actor.spentCents;
  }

  /**
   * Release all dangling reservations held by a disconnected connection/owner,
   * optionally deferring reservations that are still in-flight in GroupCommitQueue
   * (either by explicit reservationId or because the actor has an in-flight commit).
   */
  releaseByOwner(
    ownerId: string,
    excludeReservationIds?: ReadonlySet<string>,
    excludeActorIds?: ReadonlySet<string>,
  ): ReleaseResult[] {
    const released: ReleaseResult[] = [];
    for (const [resId, rec] of this.reservations) {
      if (rec.ownerId === ownerId) {
        if (excludeReservationIds?.has(resId)) continue;
        if (excludeActorIds?.has(rec.actorId)) continue;
        released.push(this.releaseReservation(resId));
      }
    }
    return released;
  }

  /**
   * Release all remaining reservations held by a specific (ownerId, actorId) pair,
   * optionally excluding reservationIds still referenced by another in-flight commit.
   */
  releaseByOwnerAndActor(
    ownerId: string,
    actorId: string,
    excludeReservationIds?: ReadonlySet<string>,
  ): ReleaseResult[] {
    const released: ReleaseResult[] = [];
    for (const [resId, rec] of this.reservations) {
      if (rec.ownerId === ownerId && rec.actorId === actorId) {
        if (excludeReservationIds?.has(resId)) continue;
        released.push(this.releaseReservation(resId));
      }
    }
    return released;
  }

  getReservation(reservationId: string): ReservationRecord | undefined {
    return this.reservations.get(reservationId);
  }

  activeReservationsForActor(actorId: string): number {
    let count = 0;
    for (const rec of this.reservations.values()) {
      if (rec.actorId === actorId) count += 1;
    }
    return count;
  }

  get activeReservationCount(): number {
    return this.reservations.size;
  }

  get actorCount(): number {
    return this.actors.size;
  }

  /**
   * Remove a reaped/deleted actor's in-memory ledger entry once it has zero active reservations.
   */
  deleteActor(actorId: string): boolean {
    if (this.activeReservationsForActor(actorId) > 0) return false;
    return this.actors.delete(actorId);
  }
}
