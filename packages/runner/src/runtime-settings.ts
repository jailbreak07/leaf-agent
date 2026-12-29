import fs from 'node:fs';
import path from 'node:path';
import { asObj } from './runner-primitives.ts';
import type { ReadOnlyLocalStore } from './store-ro.ts';

export function resolveSettingsFilePath(opts: {
  settingsPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const env = opts.env ?? process.env;
  if (opts.settingsPath?.trim()) return path.resolve(opts.settingsPath.trim());
  if (env.LEAF_SETTINGS_PATH?.trim()) return path.resolve(env.LEAF_SETTINGS_PATH.trim());
  if (opts.dbPath?.trim()) return path.join(path.dirname(path.resolve(opts.dbPath.trim())), 'settings.json');
  return undefined;
}

export function readRuntimeSettings(opts: {
  settingsPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
}): Record<string, unknown> {
  const filePath = resolveSettingsFilePath(opts);
  if (!filePath) return {};
  try {
    return asObj(JSON.parse(fs.readFileSync(filePath, 'utf8'))) ?? {};
  } catch {
    return {};
  }
}

export function findLatestCompactId(store: ReadOnlyLocalStore, actorId: string): string {
  if (typeof store.messages.findLatestCompactId === 'function') {
    return store.messages.findLatestCompactId(actorId) ?? 'genesis';
  }
  const msgs = store.messages.listByActor(actorId);
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.kind === 'compact') return msgs[i]!.id;
  }
  return 'genesis';
}
