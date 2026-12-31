import fsp from 'node:fs/promises';
import { normalizePathKey, scanCliHistoryImport } from '../../../../node/src/index.ts';
import { codingCliByImportId, localModelByLegacyCli } from '@leaf/platform/provider-descriptors';
import { sendError, sendJson } from '../../auth.ts';
import { assertOriginCsrfHeaders, readJsonBody, type RouteRequest } from '../context.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { nonEmpty } from './validation.ts';
import { resolveEnvHomeDir } from './workspace.ts';

export function canonicalDesktopCliId(raw: unknown): string | undefined {
  const value = nonEmpty(raw);
  return value ? codingCliByImportId(value.toLowerCase())?.catalogId : undefined;
}

export function sanitizeDesktopImportsForPersistence(rawImports: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawImports };
  const cleanStringList = (arr: unknown): string[] => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    const res: string[] = [];
    for (const item of arr) {
      const s = nonEmpty(item);
      if (s && !seen.has(s)) {
        seen.add(s);
        res.push(s);
      }
    }
    return res;
  };

  const migratedLegacyRuntimeIds: string[] = [];
  if (Array.isArray(rawImports.codingCliIds)) {
    const cleanClis: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawImports.codingCliIds) {
      const trimmed = nonEmpty(rawId);
      if (!trimmed) continue;
      const legacyLocal = localModelByLegacyCli(trimmed);
      if (legacyLocal) {
        if (!migratedLegacyRuntimeIds.includes(legacyLocal.runtimeId)) {
          migratedLegacyRuntimeIds.push(legacyLocal.runtimeId);
        }
        continue;
      }
      const canonical = canonicalDesktopCliId(trimmed);
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        cleanClis.push(canonical);
      }
    }
    out.codingCliIds = cleanClis;
    const rawPrimary = nonEmpty(rawImports.primaryCodingCliId)?.toLowerCase();
    const canonicalPrimary = canonicalDesktopCliId(rawPrimary);
    if (canonicalPrimary && cleanClis.includes(canonicalPrimary)) {
      out.primaryCodingCliId = canonicalPrimary;
    } else {
      delete out.primaryCodingCliId;
    }
  } else {
    delete out.primaryCodingCliId;
  }

  if (Array.isArray(rawImports.modelRuntimeIds) || migratedLegacyRuntimeIds.length > 0) {
    const models = cleanStringList(rawImports.modelRuntimeIds);
    for (const runtimeId of migratedLegacyRuntimeIds) {
      if (!models.includes(runtimeId)) models.push(runtimeId);
    }
    out.modelRuntimeIds = models;
  }
  if (Array.isArray(rawImports.mcpServerIds)) out.mcpServerIds = cleanStringList(rawImports.mcpServerIds);
  if (Array.isArray(rawImports.gitRepoIds)) out.gitRepoIds = cleanStringList(rawImports.gitRepoIds);
  if (Array.isArray(rawImports.browserProfileIds)) out.browserProfileIds = cleanStringList(rawImports.browserProfileIds);
  return out;
}

export async function handleCliHistory({ ctx, req, res, method, url }: RouteRequest, managed: boolean): Promise<boolean> {
  if (managed) {
    const msg = '托管在线工作台不支持扫描服务端本机历史会话';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }
  if (method === 'GET') {
    const preview = await scanCliHistoryImport({ env: ctx.env ?? process.env, homeDir: resolveEnvHomeDir(ctx.env) });
    const projects = preview.projects.map(({ projectPath, projectName, sources, segmentCount, lastActiveAt }) => ({
      projectPath, projectName, sources, segmentCount, lastActiveAt,
    }));
    sendJson(res, 200, { scannedAt: preview.scannedAt, projects, warnings: preview.warnings });
    return true;
  }
  if (method === 'DELETE') {
    assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
    const source = url.searchParams.get('source') ?? undefined;
    const projectPath = url.searchParams.get('projectPath') || undefined;
    if (source !== undefined && source !== 'claude' && source !== 'codex') {
      sendError(res, 400, 'BAD_REQUEST', 'source must be claude or codex');
      return true;
    }
    const result = await ctx.bridge.deleteCliHistory({ source, projectPath });
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }
  const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 512 * 1024));
  const selected = Array.isArray(body.projects) ? body.projects : [];
  const selections = selected.flatMap(value => {
    if (typeof value === 'string') {
      const projectPath = value.trim();
      return projectPath ? [{ projectPath, source: undefined as 'claude' | 'codex' | undefined }] : [];
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const item = value as { projectPath?: unknown; source?: unknown };
    if (typeof item.projectPath !== 'string' || !item.projectPath.trim()) return [];
    return [{ projectPath: item.projectPath.trim(), source: item.source === 'claude' || item.source === 'codex' ? item.source : undefined }];
  });
  if (!selections.length) { sendJson(res, 200, { imported: 0, skipped: 0 }); return true; }
  // Pre-filter session files by `includeProjects` while preserving nearest-root
  // discovery for nested repositories inside a selected project. When every
  // selection specifies a source, also narrow the scanned CLI stores.
  const explicitSources: ('claude' | 'codex')[] | undefined = selections.every(
    (selection): selection is { projectPath: string; source: 'claude' | 'codex' } => selection.source !== undefined,
  )
    ? [...new Set(selections.map(selection => selection.source))]
    : undefined;
  const preview = await scanCliHistoryImport({
    env: ctx.env ?? process.env,
    homeDir: resolveEnvHomeDir(ctx.env),
    includeProjects: selections.map(selection => selection.projectPath),
    ...(explicitSources ? { sources: explicitSources } : {}),
  });
  const canonicalCache = new Map<string, string>();
  const canonicalSelection = async (projectPath: string): Promise<string> => {
    const trimmed = projectPath.trim();
    const cached = canonicalCache.get(trimmed);
    if (cached !== undefined) return cached;
    let resolved = trimmed;
    try { resolved = await fsp.realpath(resolved); } catch { /* keep lexical path */ }
    const key = normalizePathKey(resolved, process.platform);
    canonicalCache.set(trimmed, key);
    return key;
  };
  const selectionEntries = await Promise.all(
    selections.map(async (selection) => [await canonicalSelection(selection.projectPath), selection] as const),
  );
  const selectionsByPath = new Map(selectionEntries);
  const projectKeys = await Promise.all(
    preview.projects.map((project) => canonicalSelection(project.projectPath)),
  );
  const segments = preview.projects.flatMap((project, idx) => project.segments.filter(segment => {
    const selection = selectionsByPath.get(projectKeys[idx]!);
    if (!selection) return false;
    return !selection?.source || selection.source === segment.source;
  }).map(segment => ({
    source: segment.source, projectPath: project.projectPath, projectName: project.projectName,
    ...(segment.sessionId ? { sessionId: segment.sessionId } : {}), timestamp: segment.timestamp, text: segment.text,
  })));
  const result = await ctx.bridge.importCliHistory({ segments });
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, { ok: true, ...result });
  return true;
}
