import type { GroupCommitTx } from "../../store/group-commit.ts";
export type EngineHealthState = "healthy" | "halted_fatal";
export interface EngineHealthRecord {
  engine: string;
  state: EngineHealthState;
  reason: string | null;
  errorCode: string | null;
  trippedAt: number | null;
  trippedByActor: string | null;
  updatedAt: number;
}
export interface EngineHaltInput {
  engine: string;
  reason: string;
  errorCode?: string;
  trippedByActor?: string | null;
  now?: number;
  tx?: GroupCommitTx;
}
export interface EngineHaltResult extends EngineHealthRecord {
  alreadyHalted: boolean;
}
export interface EngineResetResult extends EngineHealthRecord {
  previousState: EngineHealthState;
}
