// Persistent and ephemeral actor seeded HOME preparation and slot credential syncing.

import fs from 'node:fs';
import path from 'node:path';
import {
  prepareSeededHome,
  resolveEphemeralHomeRoot,
  resolvePersistentHomePath,
  sanitizeHomeSegment,
  type SeededHomeHandle,
} from '../../../harness/src/index.ts';
import { parseCanonicalCliDriverName } from '../../../platform/src/index.ts';
import {
  preflightSeedCredentials,
  resolveSlotCredentialLockBase,
  SeedCredentialPreflightError,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  type CredentialFileSnapshot,
} from '../credential-lock.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import { resolvePersistentHomeRootDir } from './env-scrubbing.ts';

export interface PreparedActorSeededHome {
  readonly handle: SeededHomeHandle;
  readonly credentialSnapshots?: {
    readonly actor: Map<string, CredentialFileSnapshot>;
    readonly seed: Map<string, CredentialFileSnapshot>;
  };
}

export async function prepareActorSeededHome(opts: {
  seedHomeDir: string;
  slotId: string;
  actorId: string;
  ephemeral?: boolean;
  trackActiveLease?: boolean;
  dbPath?: string;
  engine?: string;
  baseEnv?: NodeJS.ProcessEnv;
  credentialSyncPaths?: readonly string[];
  requireSeedCredentials?: boolean;
}): Promise<PreparedActorSeededHome> {
  const resolvedSeedDir = path.resolve(opts.seedHomeDir);
  const lockBase = resolveSlotCredentialLockBase({
    dbPath: opts.dbPath,
    env: opts.baseEnv,
    seedHomeDir: resolvedSeedDir,
  });

  return withSlotCredentialLock(lockBase, opts.slotId, async () => {
    const canonicalEngine = parseCanonicalCliDriverName(opts.engine) ?? opts.engine?.trim().toLowerCase();
    const hasCodexApiKey = Boolean(opts.baseEnv?.OPENAI_API_KEY?.trim() || opts.baseEnv?.CODEX_API_KEY?.trim());
    const codexSubdirExists =
      canonicalEngine === 'codex' &&
      !hasCodexApiKey &&
      (() => {
        try {
          return fs.statSync(path.join(resolvedSeedDir, '.codex')).isDirectory();
        } catch (err) {
          const code = getErrnoCode(err);
          return code !== 'ENOENT' && code !== 'ENOTDIR';
        }
      })();
    const requirePresent = Boolean(opts.requireSeedCredentials || codexSubdirExists);
    const preflight = preflightSeedCredentials({
      seedHomeDir: resolvedSeedDir,
      agentType: opts.engine,
      credentialSyncPaths: opts.credentialSyncPaths,
      env: opts.baseEnv,
      requireAtLeastOnePresent: requirePresent,
    });
    if (!preflight.ok) {
      throw new SeedCredentialPreflightError(preflight);
    }

    const persistentRootDir = resolvePersistentHomeRootDir(opts.dbPath, opts.engine);
    if (!opts.ephemeral) {
      const existingActorDir = resolvePersistentHomePath({
        persistentRootDir,
        slotId: opts.slotId,
        actorId: opts.actorId,
      }).homeDir;
      try {
        if (fs.existsSync(existingActorDir) && fs.existsSync(resolvedSeedDir)) {
          writebackSlotCredentialsFromActorHome(existingActorDir, resolvedSeedDir, {
            requireNewerTimestamp: true,
            credentialSyncPaths: opts.credentialSyncPaths,
            agentType: opts.engine,
            env: opts.baseEnv,
          });
        }
      } catch {
        // Best-effort pre-seed writeback; never block startup on writeback errors.
      }
    }

    const avoidDevShm = (opts.engine ?? '').trim().toLowerCase().includes('codex');
    const handle = opts.ephemeral
      ? await prepareSeededHome({
          mode: 'ephemeral',
          ephemeralRootDir: resolveEphemeralHomeRoot(opts.baseEnv, { avoidDevShm }),
          ephemeralPrefix: `leaf-oneshot-p${process.pid}-${sanitizeHomeSegment(opts.actorId, 'actor').slice(0, 24)}-`,
          actorId: opts.actorId,
          seedHomeDir: opts.seedHomeDir,
          seedSkipFilePatterns: [/^last_conversations\.json$/i],
          baseEnv: opts.baseEnv,
        })
      : await prepareSeededHome({
          mode: 'persistent',
          persistentRootDir,
          slotId: opts.slotId,
          actorId: opts.actorId,
          seedHomeDir: opts.seedHomeDir,
          seedSkipFilePatterns: [/^last_conversations\.json$/i],
          refreshSeedCredentials: true,
          baseEnv: opts.baseEnv,
          trackActiveLease: opts.trackActiveLease === true,
        });

    try {
      if (opts.ephemeral) {
        try {
          fs.writeFileSync(
            path.join(handle.homeDir, '.leaf-oneshot-owner.json'),
            JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
            { mode: 0o600 },
          );
        } catch {
          // Best-effort owner metadata; PID is also embedded in the dirname.
        }
      }
      let seedIsDir = false;
      try {
        seedIsDir = fs.statSync(resolvedSeedDir).isDirectory();
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      if (seedIsDir) {
        syncSlotCredentialsToActorHome(resolvedSeedDir, handle.homeDir, {
          credentialSyncPaths: opts.credentialSyncPaths,
          agentType: opts.engine,
          requirePresent,
          env: opts.baseEnv,
        });
      }
      const credOpts = {
        credentialSyncPaths: opts.credentialSyncPaths,
        agentType: opts.engine,
        env: opts.baseEnv,
      };
      const credentialSnapshots = seedIsDir
        ? {
            actor: snapshotSlotCredentialFiles(handle.homeDir, credOpts),
            seed: snapshotSlotCredentialFiles(resolvedSeedDir, credOpts),
          }
        : undefined;
      return {
        handle,
        ...(credentialSnapshots ? { credentialSnapshots } : {}),
      };
    } catch (err) {
      await handle.cleanup().catch(() => {});
      throw err;
    }
  });
}

export async function ensurePersistentActorHome(opts: {
  seedHomeDir: string;
  slotId: string;
  actorId: string;
  dbPath?: string;
  engine?: string;
  baseEnv?: NodeJS.ProcessEnv;
  credentialSyncPaths?: readonly string[];
  requireSeedCredentials?: boolean;
}): Promise<string> {
  const prepared = await prepareActorSeededHome({ ...opts, ephemeral: false, trackActiveLease: false });
  return prepared.handle.homeDir;
}
