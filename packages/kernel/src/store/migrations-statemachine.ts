// Canonical state-machine schema marker retained for fast-path metadata.
// The current schema is created atomically by schema.ts on cold bootstrap.
export const STATE_MACHINE_HYGIENE_SENTINEL = 'state_machine_schema_ready';
