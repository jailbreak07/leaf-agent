// Root-only dispatch facts. Never probe, acquire slots, refresh the registry or include
// account identifiers, connection IDs, timestamps or instantaneous free capacity here.
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  cliDispatchBlockReason, lookupBinaryOnPath, normalizeCliCatalogId,
  readCliProbeDiskCache, remoteRuntimeId, resolveCliProbeCachePath, resolvePlatformScanEnv, sanitizeCliModelId,
  type PassiveCliModelOption,
} from '../../node/src/index.ts';
import {
  apiEffortLevels, CANONICAL_CLI_FAMILIES, cliEffortLevels, detectInstalledCliOnPath,
  inspectConfiguredApiProviders, isSentinelMockModel, normalizeCanonicalEngineKey, parseApiTargetSpec,
  resolveActorCanonicalEngineKey, resolveActorRoleModelPolicy,
  resolveRuntimeModelFamily, selectDelegateTarget, type LeafRuntimePolicy,
} from '../../platform/src/index.ts';
import { isApiOrLocalRuntime } from '@leaf/platform/provider-descriptors';
import { safeParseJson } from '../../store/src/index.ts';
import { resolveSettingsFilePath } from './harness-turn-helpers.ts';
import { readRuntimePolicy } from './prompt-builder.ts';
import { asObj } from './runner-primitives.ts';
import { cliCapacity } from './runtime-capacity.ts';
import { projectSnapshotForModelFamily, type RuntimeRegistry, type RuntimeSnapshot } from './runtime-registry.ts';
import { getStateFileSignature } from './runtime-registry-store.ts';

export interface WorldRuntimeContext {
  env: NodeJS.ProcessEnv;
  dbPath?: string;
  settingsPath?: string;
  policy?: LeafRuntimePolicy | null;
  nowMs?: number;
  runtimeRegistry?: Pick<RuntimeRegistry, 'observeSnapshots' | 'nowMs'>;
}

// Capture time and policy at the caller boundary, outside the deterministic world builder.
export function captureWorldRuntime(opts: WorldRuntimeContext & { policyFilePath?: string }): WorldRuntimeContext {
  const { env, dbPath, settingsPath, runtimeRegistry } = opts;
  return {
    env, dbPath, settingsPath, runtimeRegistry,
    nowMs: runtimeRegistry?.nowMs() ?? Date.now(),
    policy: readRuntimePolicy(env, opts),
  };
}

const emptyPolicy: LeafRuntimePolicy = { schemaVersion: 1 };

interface Catalog {
  authState?: string;
  installationState?: string;
  defaultModel?: string;
  models?: PassiveCliModelOption[];
}

interface RuntimeRow {
  id: string;
  attrs: string;
  family?: string;
  model?: string;
  cliLimit?: number;
  actorModel: string;
  engineKey: string;
}

interface Menu {
  rows: RuntimeRow[];
  authorized: Set<string>;
  auto?: string;
  binaries: Map<string, string | null>;
  expiresAt: number;
}

// Cache the redacted projection only. Read live slot state separately on every call.
const menus = new WeakMap<NodeJS.ProcessEnv, { key: string; policy: LeafRuntimePolicy; menu: Menu }>();

function readObject(file: string | undefined): Record<string, unknown> {
  if (!file) return {};
  try {
    const parsed = asObj(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
    if (!parsed) throw new Error('invalid configuration');
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function modelAttrs(id: string | null, efforts: readonly string[]): string {
  return (id ? ` default_model="${id}"` : '') + (efforts.length ? ` efforts="${efforts.join('|')}"` : '');
}

function readMenu(ctx: WorldRuntimeContext, actorModel: string | null, cwd: string, pools: Set<string>, now: number): Menu {
  const { env } = ctx;
  const settingsPath = resolveSettingsFilePath(ctx);
  const dataDir = env.LEAF_DATA_DIR || (ctx.dbPath && path.dirname(ctx.dbPath));
  const keysPath = env.LEAF_PROVIDER_KEYS_FILE || (dataDir && path.join(dataDir, 'provider-keys.json'));
  const cachePath = resolveCliProbeCachePath({ env });
  const policy = ctx.policy ?? emptyPolicy;
  const key = JSON.stringify([actorModel, cwd, [...pools], env.PATH, env.PATHEXT, env.LEAF_API_PROVIDER_SUMMARY,
    env.LEAF_MODEL_PROVIDER, env.LEAF_TEST_FORCE_DRIVER,
    ...[settingsPath, keysPath, cachePath].map(file => file && [file, getStateFileSignature(file)])]);
  const cached = menus.get(env);
  if (cached && cached.key === key && cached.policy === policy && now < cached.menu.expiresAt &&
      [...cached.menu.binaries].every(([file, sig]) => getStateFileSignature(file) === sig)) return cached.menu;

  const settings = readObject(settingsPath);
  let keyDoc: Record<string, unknown> = {};
  try { keyDoc = readObject(keysPath); } catch { /* Independent CLI routes still work. */ }
  const api = inspectConfiguredApiProviders(keyDoc, env);
  const rolePolicy = resolveActorRoleModelPolicy(policy, { id: '', kind: 'worker' });
  const target = (requestedCli: string) => selectDelegateTarget({
    requestedCli, runtimePolicy: policy, settings,
    rolePolicy,
    getApiInfo: () => api, getActorModel: () => isSentinelMockModel(actorModel) ? null : actorModel,
    detectCli: () => detectInstalledCliOnPath(env),
  });
  const authorized = new Set<string>(CANONICAL_CLI_FAMILIES.filter(id => !cliDispatchBlockReason(settings, id)));
  const menu: Menu = { authorized, rows: [], binaries: new Map(), expiresAt: Infinity };
  const workspace = typeof settings.workspaceDir === 'string' && settings.workspaceDir.trim();
  if (pools.size || getStateFileSignature(cachePath)) {
    const scan = resolvePlatformScanEnv(env, undefined, process.platform);
    for (const id of authorized) {
      const cliId = normalizeCliCatalogId(id);
      if (!cliId) continue;
      const binaryPath = lookupBinaryOnPath(id, scan, process.platform);
      if (!binaryPath) continue;
      menu.binaries.set(binaryPath, getStateFileSignature(binaryPath));
      const { entry } = readCliProbeDiskCache<Catalog>({
        cliId, cwd: workspace ? path.resolve(workspace) : cwd, binaryPath, cachePath, env,
        now: () => now, allowOtherCwds: true, allowExpired: true,
      });
      // Pool authentication belongs to isolated slot homes, independent of host login.
      // Standalone CLIs stay advertised until an explicit auth failure invalidates the disk cache
      // or the executable fingerprint changes on disk (do not drop them solely when the 5m UI TTL elapses).
      if (!pools.has(id) && entry?.data?.authState !== 'authenticated') continue;
      const catalog = entry?.data;
      if (catalog?.installationState && catalog.installationState !== 'available') continue;
      const models = Array.isArray(catalog?.models) ? catalog.models : [];
      const { actorModel, effectiveCli } = target(id);
      const configured = effectiveCli.slice(id.length + 1);
      const model = sanitizeCliModelId(configured || catalog?.defaultModel);
      if (configured && !model) continue;
      if (model && models.some(option => option?.id === model && option.disabledReason)) continue;
      const efforts = cliEffortLevels(cliId, model ?? '', models);
      const others: string[] = [];
      for (const option of models) {
        const name = sanitizeCliModelId(option?.id);
        if (!name || option.disabledReason || name === model) continue;
        const levels = cliEffortLevels(cliId, name, models).join('|');
        const label = name + (levels === efforts.join('|') ? '' : `(${levels || 'none'})`);
        if (others.join(',').length + label.length > 160) continue;
        others.push(label);
        if (others.length >= 4) break;
      }
      const attrs = modelAttrs(model, efforts) +
        (others.length ? ` models="${others.join(',')}"` : '');
      const engineKey = resolveActorCanonicalEngineKey(
        { id: '', kind: 'worker', model: actorModel },
        { settings, env, policy },
      );
      menu.rows.push({ id, attrs, actorModel, engineKey, cliLimit: cliCapacity(settings, id)?.limit, family: resolveRuntimeModelFamily({ rawCli: id, cliModel: model }), ...(model ? { model } : {}) });
    }
  }

  if (api.configured.size) {
    const spec = parseApiTargetSpec(target('api').actorModel);
    const provider = spec?.provider ?? api.defaultProvider ?? api.configured.keys().next().value;
    const model = sanitizeCliModelId(spec?.model);
    if (provider && api.configured.has(provider) && (!spec?.model || model)) {
      const apiActorModel = model ? `api:${provider}/${model}` : `api:${provider}`;
      const engineKey = resolveActorCanonicalEngineKey(
        { id: '', kind: 'worker', model: apiActorModel },
        { settings, env, policy },
      );
      menu.rows.push({ id: 'api', actorModel: `api:${provider}`, engineKey, attrs: modelAttrs(model && `${provider}/${model}`, model ? apiEffortLevels(model, provider) : []), ...(model ? { model } : {}) });
    }
  }
  if (menu.rows.length) {
    try {
      const auto = target('auto');
      const name = sanitizeCliModelId(auto.effectiveCli);
      const spec = auto.transport === 'api' ? parseApiTargetSpec(auto.actorModel) : null;
      if (name && (!spec?.provider || api.configured.has(spec.provider)) &&
          menu.rows.some(r => r.id === auto.cliLabel)) menu.auto = name;
    } catch { /* No auto route. Explicit targets remain valid. */ }
  }
  menus.set(env, { key, policy, menu });
  return menu;
}

export function buildCapabilitySections(db: DatabaseSync, ctx: WorldRuntimeContext | undefined,
  actor: { model?: string | null; workDir?: string | null }, runnerSlots: number | null,
  attr: (value: unknown) => string, now = ctx?.nowMs ?? 0): string[] {
  const sections: string[] = [];
  const snapshots = ctx?.runtimeRegistry?.observeSnapshots(undefined, now) ?? [];
  const pools = new Set(snapshots.map(s => s.profile.agentType));
  const menu = ctx && readMenu(ctx, actor.model ?? null, actor.workDir ?? '', pools, now);
  if (menu?.rows.length) {
    const halted = new Set<string>();
    try {
      for (const row of db.prepare("SELECT engine FROM engine_health WHERE state = 'halted_fatal'").all()) {
        const raw = typeof row.engine === 'string' ? row.engine.trim().toLowerCase() : '';
        if (!raw) continue;
        halted.add(raw);
        const canonical = normalizeCanonicalEngineKey(raw);
        if (canonical) halted.add(canonical);
      }
    } catch { /* Legacy stores may not track engine halts. */ }
    const runtimes = runtimeSection(menu, snapshots, halted, runnerSlots, now);
    if (runtimes) sections.push(runtimes);
  }
  try {
    const nodes = remoteNodeSection(db, attr, menu?.authorized, ctx?.env);
    if (nodes) sections.push(nodes);
  } catch { /* Legacy databases may lack node capability columns. */ }
  return sections;
}

function runtimeSection(menu: Menu, snapshots: RuntimeSnapshot[], halted: Set<string>,
  runnerSlots: number | null, now: number): string | null {
  const lines: string[] = [];
  let auto: string | undefined;
  for (const row of menu.rows) {
    if (halted.size && (halted.has(row.engineKey) || halted.has(row.actorModel.toLowerCase()))) continue;
    const pool = snapshots.filter(s => s.profile.agentType === row.id);
    const projectedPool = pool.map(s => projectSnapshotForModelFamily(s, row.family, now, row.model));
    const usable = projectedPool.filter(s => s.state === 'active' || s.state === 'cooldown');
    const allModelUnavailable = projectedPool.length > 0 && projectedPool
      .filter(s => s.profile.enabled).every(s => s.state === 'model_unavailable');
    if (pool.length && !usable.length && !allModelUnavailable) continue;
    const poolSlots = allModelUnavailable ? 0 : pool.length ? pool.reduce((sum, s) => sum + (s.profile.enabled ? s.profile.maxConcurrency : 0), 0)
      : row.id === 'api' ? null : runnerSlots;
    const slots = row.cliLimit ? Math.min(row.cliLimit, poolSlots ?? Infinity, runnerSlots ?? Infinity) : poolSlots;
    const limited = usable.length > 0 && usable.every(s => {
      const projected = projectSnapshotForModelFamily(s, row.family, now, row.model);
      return projected.state === 'cooldown' && projected.consecutive429s > 0 &&
        (projected.cooldownUntil ?? 0) - now >= 60_000;
    });
    if (menu.auto?.split(/[/:]/, 1)[0] === row.id) auto = menu.auto;
    const status = allModelUnavailable ? 'model_unavailable' : limited ? 'rate_limited' : '';
    lines.push(`    <runtime id="${row.id}"${slots ? ` slots="${slots}"` : ''}${row.attrs}${status ? ` status="${status}"` : ''} />`);
  }
  return lines.length ? [`  <runtimes${auto ? ` auto="${auto}"` : ''}>`, ...lines, '  </runtimes>'].join('\n') : null;
}

function resolveHostIdentity(db: DatabaseSync, env?: NodeJS.ProcessEnv): { version: string; sha: string } {
  const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const rawBuildId = clean(env?.LEAF_BUILD_ID);
  const plus = rawBuildId ? /^(\d+\.\d+\.\d+(?:-[^+]+)?)\+([A-Za-z0-9._-]+)$/.exec(rawBuildId) : null;
  let localVer = '';
  let localSha = '';
  try {
    const row = db.prepare(`SELECT app_version, node_sha FROM nodes
      WHERE status = 'online' AND transport_mode = 'local-fs' ORDER BY updated_at DESC LIMIT 1`).get() as
      | { app_version?: unknown; node_sha?: unknown }
      | undefined;
    localVer = clean(row?.app_version);
    localSha = clean(row?.node_sha);
  } catch { /* Legacy databases may lack app_version/node_sha. */ }
  const version = clean(env?.LEAF_APP_VERSION) || plus?.[1] || localVer;
  const rawSha = clean(env?.LEAF_DESKTOP_BUILD_SHA) || clean(env?.LEAF_NODE_SHA) || clean(env?.LEAF_RELEASE_SHA) || plus?.[2] || localSha;
  const sha = /^(?:dev|leaf-agent)$/i.test(rawSha) ? '' : rawSha;
  return { version, sha };
}

function remoteNodeSection(
  db: DatabaseSync,
  attr: (value: unknown) => string,
  authorized?: Set<string>,
  env?: NodeJS.ProcessEnv,
): string | null {
  let nodes: Record<string, unknown>[];
  try {
    nodes = db.prepare(`SELECT node_id, os, arch, app_version, node_sha, runtimes_json, capabilities_json
      FROM nodes WHERE status = 'online' AND transport_mode = 'remote-cas' ORDER BY node_id`).all();
  } catch {
    nodes = db.prepare(`SELECT node_id, os, arch, runtimes_json, capabilities_json
      FROM nodes WHERE status = 'online' AND transport_mode = 'remote-cas' ORDER BY node_id`).all();
  }
  const lines: string[] = [];
  for (const node of nodes) {
    const runtimes = safeParseJson(node.runtimes_json as string);
    const capabilities = safeParseJson(node.capabilities_json as string);
    if (!Array.isArray(runtimes)) continue;
    const names = new Set<string>();
    let slots = 0;
    for (const rt of runtimes) {
      if (rt?.health === 'unavailable' || typeof rt?.agentType !== 'string' ||
          !Number.isSafeInteger(rt.maxConcurrency) || rt.maxConcurrency <= 0) continue;
      const id = remoteRuntimeId(rt.agentType);
      if (authorized && !authorized.has(id) && !isApiOrLocalRuntime(id)) continue;
      names.add(id);
      slots += rt.maxConcurrency;
    }
    if (!names.size) continue;
    const clis = [...names].sort();
    const caps = Array.isArray(capabilities) ? capabilities.filter(c => typeof c === 'string').sort() : [];
    const appVersion = typeof node.app_version === 'string' ? node.app_version.trim() : '';
    const nodeSha = typeof node.node_sha === 'string' ? node.node_sha.trim() : '';
    lines.push(`    <node id="${attr(node.node_id)}" platform="${attr(node.os)}/${attr(node.arch)}"${appVersion ? ` app_version="${attr(appVersion)}"` : ''}${nodeSha ? ` node_sha="${attr(nodeSha)}"` : ''} clis="${attr(clis.join(','))}" slots="${slots}"${caps.length ? ` caps="${attr(caps.join(','))}"` : ''} />`);
  }
  if (!lines.length) return null;
  const host = resolveHostIdentity(db, env);
  const hostAttrs = `${host.version ? ` host_version="${attr(host.version)}"` : ''}${host.sha ? ` host_sha="${attr(host.sha)}"` : ''}`;
  return [`  <remote_nodes${hostAttrs}>`, ...lines, '  </remote_nodes>'].join('\n');
}
