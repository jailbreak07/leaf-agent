import 'node:sqlite';

// The Console compiler uses Node 22 declarations. Node 24.10 added the
// authorizer API, which ctx sql feature-detects on earlier Node 24 releases.
declare module 'node:sqlite' {
  interface DatabaseSync {
    setAuthorizer?(callback: ((
      actionCode: number,
      arg1: string | null,
      arg2: string | null,
      dbName: string | null,
      triggerOrView: string | null,
    ) => number) | null): void;
  }

  namespace constants {
    const SQLITE_SELECT: number;
    const SQLITE_READ: number;
    const SQLITE_FUNCTION: number;
    const SQLITE_RECURSIVE: number;
    const SQLITE_PRAGMA: number;
    const SQLITE_OK: number;
    const SQLITE_DENY: number;
  }
}
