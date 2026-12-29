import fs from 'node:fs';
import path from 'node:path';
import { watchFilenameKey } from './scan/platform-paths.ts';
import type { PersistedRemoteNodeIdentity } from './remote-pairing.ts';

export function identityFingerprint(id: PersistedRemoteNodeIdentity): string {
  return `${id.nodeId}|${id.credentialId}|${id.publicKeyPem.trim()}|${id.wsUrl}`;
}

function statSignature(targetPath: string): string {
  try {
    const st = fs.lstatSync(targetPath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}`;
  } catch (err: unknown) {
    return `ERR:${(err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'}`;
  }
}

export class IdentityFileWatcher {
  readonly #identityPath: string;
  readonly #platform: NodeJS.Platform;
  readonly #pollIntervalMs: number;
  readonly #watchCliLocks: boolean;
  readonly #onPoll?: () => void;
  readonly #onChange: () => void;

  #lastStatSig: string;
  #watcher: fs.FSWatcher | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;

  constructor(opts: {
    identityPath: string;
    platform: NodeJS.Platform;
    pollIntervalMs: number;
    watchCliLocks?: boolean;
    onPoll?: () => void;
    onChange: () => void;
  }) {
    this.#identityPath = opts.identityPath;
    this.#platform = opts.platform;
    this.#pollIntervalMs = opts.pollIntervalMs;
    this.#watchCliLocks = opts.watchCliLocks ?? false;
    this.#onPoll = opts.onPoll;
    this.#onChange = opts.onChange;
    this.#lastStatSig = statSignature(opts.identityPath);
  }

  refreshStatSignature(): void {
    this.#lastStatSig = statSignature(this.#identityPath);
  }

  start(): void {
    if (this.#stopped) return;
    this.#attachDirWatcher();
    if (this.#pollTimer !== null) return;
    this.#pollTimer = setInterval(() => {
      if (this.#stopped) return;
      this.#onPoll?.();
      if (!this.#watcher) this.#attachDirWatcher();
      const sig = statSignature(this.#identityPath);
      if (sig !== this.#lastStatSig) {
        this.#lastStatSig = sig;
        this.#scheduleChange();
      }
    }, this.#pollIntervalMs);
    this.#pollTimer.unref?.();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
    if (this.#watcher) {
      this.#watcher.close();
      this.#watcher = null;
    }
  }

  #attachDirWatcher(): void {
    if (this.#stopped || this.#watcher) return;
    const dir = path.dirname(this.#identityPath);
    if (!fs.existsSync(dir)) return;
    const targetName = watchFilenameKey(path.basename(this.#identityPath), this.#platform);
    try {
      this.#watcher = fs.watch(dir, (_eventType, filename) => {
        if (this.#stopped) return;
        const key = filename && watchFilenameKey(filename.toString(), this.#platform);
        if (key && key !== targetName) {
          if (this.#watchCliLocks && /^node-[a-f0-9]{64}\.cli\.lock$/.test(key)) this.#onChange();
          return;
        }
        this.#scheduleChange();
      });
      this.#watcher.on('error', () => {
        this.#watcher?.close();
        this.#watcher = null;
      });
      this.#watcher.unref?.();
    } catch {
      this.#watcher = null;
    }
  }

  #scheduleChange(): void {
    if (this.#stopped) return;
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      if (!this.#stopped) this.#onChange();
    }, 25);
    this.#debounceTimer.unref?.();
  }
}
