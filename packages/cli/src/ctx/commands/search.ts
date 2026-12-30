import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_SEARCH_SCOPES,
  isSensitiveFilePath,
  normalizeSearchQuery,
  parseSearchScopes,
  type SearchScope,
} from '../../../../platform/src/index.ts';
import {
  MAX_SEARCH_OFFSET,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  fuseProxySearchResults,
  isForbiddenSearchRoot,
  openReadOnlyDb,
  parseCursorOffset,
  searchWorkspaceFilesWithRg,
  type RgFileHit,
  type RoFindHit,
  type RoSearchResult,
} from '../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  assertReadableStateDb,
  canUseReadProxyFallback,
  formatCliFlag,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  hasTableSafe,
  isLocalStateDbReadable,
  parseCliArgs,
  withKernelClient,
  writeOutput,
  type CtxEnv,
} from '../env.ts';

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 200;
const MAX_CONTEXT_LINES = 10;

const KNOWN_SEARCH_FLAGS = new Set([
  'help',
  'json',
  'scope',
  's',
  'limit',
  'l',
  'word',
  'w',
  'fixed',
  'F',
  'ignore-case',
  'i',
  'glob',
  'g',
  'context',
  'C',
  'path',
  'all-workspaces',
  'as-of',
  'include-invalidated',
  'include-self',
  'cursor',
]);

const VALID_SCOPE_TOKENS = new Set([
  'all',
  'issue',
  'issues',
  'inbox',
  'comment',
  'comments',
  'memory',
  'memories',
  'deliverable',
  'deliverables',
  'doc',
  'docs',
  'file',
  'files',
  'message',
  'messages',
]);

const SEARCH_HELP_TEXT = `Usage:
  ctx search <query> [options]

Options:
  --scope, -s <S>      Comma-separated scopes (default: all)
                       Valid: all, issues, inbox, memories, deliverables, docs/files, messages
  --limit, -l <N>      Max hits to return (default: ${DEFAULT_SEARCH_LIMIT}, max: ${MAX_SEARCH_LIMIT})
  --cursor <TOKEN>     Resume pagination from previous result's "next" cursor
  --word, -w           Match whole words only (for workspace file search)
  --fixed, -F          Treat query as literal fixed string / exact phrase
  --ignore-case, -i    Force case-insensitive file search (default: smart-case)
  --glob, -g <GLOB>    Include/exclude file glob for workspace search (repeatable)
  --context, -C <N>    Show N context lines around file matches (0-${MAX_CONTEXT_LINES})
  --path <DIR|FILE>    Search specific path(s) instead of scoped default roots (repeatable)
  --all-workspaces     Scan all recorded actor work_dir roots (instead of active roots)
  --as-of <MS>         Filter entities/edges by valid-time [valid_at, invalid_at) at epoch ms (mutable body text reflects latest state)
  --include-invalidated Include superseded/invalidated notes and memories (downweighted instead of filtered)
  --include-self       Include the caller's current in-progress input/draft in results
  --json               Emit structured JSON output
  --help, -h           Show this help
`;

function sanitizeInline(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

interface ValidatedExplicitPaths {
  validPaths: string[];
  warnings: string[];
}

function formatExplicitPathDisplay(raw: string, resolved: string): string {
  return raw === resolved ? JSON.stringify(raw) : `${JSON.stringify(raw)} (resolved: ${resolved})`;
}

function validateExplicitSearchPaths(
  rawPaths: readonly string[],
  cwd: string,
): ValidatedExplicitPaths {
  const validPaths: string[] = [];
  const skipped: Array<{ raw: string; resolved: string; reason: string }> = [];
  const seenSkipped = new Set<string>();

  for (const raw of rawPaths) {
    if (raw.includes('\0')) {
      throw new Error(`Invalid --path value ${JSON.stringify(raw)} (contains NUL byte).`);
    }
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);

    let real: string;
    let stat: fs.Stats;
    try {
      real = fs.realpathSync(resolved);
      stat = fs.statSync(real);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const reason =
        code === 'ENOENT' || code === 'ENOTDIR'
          ? 'path does not exist'
          : code
            ? `cannot access path (${code})`
            : 'cannot access path';
      const dedupeKey = `${raw}\0${resolved}`;
      if (!seenSkipped.has(dedupeKey)) {
        seenSkipped.add(dedupeKey);
        skipped.push({ raw, resolved, reason });
      }
      continue;
    }

    if (!stat.isDirectory() && !stat.isFile()) {
      const dedupeKey = `${raw}\0${resolved}`;
      if (!seenSkipped.has(dedupeKey)) {
        seenSkipped.add(dedupeKey);
        skipped.push({ raw, resolved, reason: 'path is neither a regular file nor a directory' });
      }
      continue;
    }

    if (isSensitiveFilePath(real).blocked) {
      const dedupeKey = `${raw}\0${resolved}`;
      if (!seenSkipped.has(dedupeKey)) {
        seenSkipped.add(dedupeKey);
        skipped.push({ raw, resolved, reason: 'sensitive path is blocked from search' });
      }
      continue;
    }

    if (isForbiddenSearchRoot(real)) {
      const dedupeKey = `${raw}\0${resolved}`;
      if (!seenSkipped.has(dedupeKey)) {
        seenSkipped.add(dedupeKey);
        skipped.push({ raw, resolved, reason: 'forbidden search root' });
      }
      continue;
    }

    validPaths.push(raw);
  }

  if (validPaths.length === 0 && skipped.length > 0) {
    if (skipped.length === 1) {
      const item = skipped[0]!;
      throw new Error(
        `Search --path ${formatExplicitPathDisplay(item.raw, item.resolved)} failed: ${item.reason}.`,
      );
    }
    const details = skipped
      .map((item) => `${formatExplicitPathDisplay(item.raw, item.resolved)} (${item.reason})`)
      .join('; ');
    throw new Error(`None of the specified --path targets exist or are searchable: ${details}.`);
  }

  const warnings = skipped.map(
    (item) => `--path ${formatExplicitPathDisplay(item.raw, item.resolved)} skipped: ${item.reason}`,
  );
  return { validPaths, warnings };
}

function validateScopeArg(rawScope: string): SearchScope[] {
  const trimmed = rawScope.trim();
  if (!trimmed) {
    throw new Error(
      `Invalid --scope value ${JSON.stringify(rawScope)}. Valid scopes: all, issues, inbox, memories, deliverables, docs, messages.`,
    );
  }
  if (trimmed.toLowerCase() === 'all') {
    return [...ALL_SEARCH_SCOPES];
  }
  const parts = trimmed.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error(
      `Invalid --scope value ${JSON.stringify(rawScope)}. Valid scopes: all, issues, inbox, memories, deliverables, docs, messages.`,
    );
  }
  for (const part of parts) {
    if (!VALID_SCOPE_TOKENS.has(part)) {
      throw new Error(
        `Invalid --scope value "${part}". Valid scopes: all, issues, inbox, memories, deliverables, docs, messages.`,
      );
    }
  }
  return [...parseSearchScopes(trimmed)];
}

function formatSearchHits(
  query: string,
  result: { hits: readonly RoFindHit[]; next: string | null; truncated: boolean; warnings?: string[] },
  limit: number,
): string {
  if (result.hits.length === 0) {
    if (result.truncated) return `No matches for "${query}" among the candidates checked. Search was truncated.`;
    return `No matches for "${query}".`;
  }

  const lines: string[] = [];
  for (const hit of result.hits) {
    const snippet = sanitizeInline(hit.snippet || '');
    const title = sanitizeInline(hit.title || hit.name || hit.id);
    const snippetSuffix = snippet && snippet !== title ? ` — ${snippet}` : '';

    switch (hit.kind) {
      case 'issue': {
        const statusTag = hit.status ? ` (${hit.status})` : '';
        lines.push(`[issue] ${hit.id}${statusTag} ${title}${snippetSuffix}`);
        break;
      }
      case 'inbox': {
        const route = hit.sender_id && hit.target_actor_id ? `${hit.sender_id}->${hit.target_actor_id}` : hit.from ?? '';
        const metaParts = [hit.message_kind, hit.ref_id ?? '', route].filter(Boolean);
        const metaTag = metaParts.length > 0 ? ` (${metaParts.join(' ')})` : '';
        lines.push(`[inbox] ${hit.id}${metaTag} ${title}${snippetSuffix}`);
        break;
      }
      case 'memory': {
        const scopeTag = hit.scope ? ` (${hit.scope})` : '';
        lines.push(`[memory] ${hit.id}${scopeTag} ${title}${snippetSuffix}`);
        break;
      }
      case 'deliverable': {
        const pathTag = hit.file_path ? ` (${hit.file_path})` : '';
        lines.push(`[deliverable] ${hit.file_name || title}${pathTag}${snippetSuffix}`);
        break;
      }
      case 'docs': {
        const loc = hit.file_path
          ? hit.line_number
            ? `${hit.file_path}:${hit.line_number}`
            : hit.file_path
          : '';
        const pathTag = loc ? ` (${loc})` : '';
        lines.push(`[docs] ${title}${pathTag}${snippetSuffix}`);
        break;
      }
      case 'message': {
        if (hit.message_kind === 'cli_history') {
          const originParts = [
            sanitizeInline(hit.source_kind || ''),
            sanitizeInline(hit.source_id || ''),
          ].filter(Boolean);
          const originTag = originParts.length > 0 ? ` [${originParts.join(' · ')}]` : '';
          lines.push(`[message] ${hit.id} (cli_history)${originTag} ${title}${snippetSuffix}`);
          break;
        }
        const metaParts = [hit.message_kind, hit.actor_id ? `@${hit.actor_id}` : ''].filter(Boolean);
        const metaTag = metaParts.length > 0 ? ` (${metaParts.join(' ')})` : '';
        lines.push(`[message] ${hit.id}${metaTag} ${title}${snippetSuffix}`);
        break;
      }
    }
  }

  if (result.truncated) {
    const hint = limit < MAX_SEARCH_LIMIT ? ' (pass --limit N to raise cap)' : '';
    lines.push(`... truncated at ${result.hits.length} hits${hint}`);
  }
  return lines.join('\n');
}

export async function cmdSearch(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  // Accept a leading dashed query when options follow it, while retaining the
  // normal `--` terminator and unknown-option diagnostics for option-only input.
  let leadingQuery: string | undefined;
  if (argv.length > 1 && argv[0]?.startsWith('-') && argv[0] !== '--') {
    const candidate = argv[0];
    const isKnownOption = candidate.startsWith('--')
      ? KNOWN_SEARCH_FLAGS.has(candidate.slice(2).split('=', 1)[0]!)
      : candidate.length === 2 && KNOWN_SEARCH_FLAGS.has(candidate.slice(1));
    const hasFollowingOption = argv.slice(1).some((token) => token === '--' || token.startsWith('-'));
    if (!isKnownOption && hasFollowingOption) {
      leadingQuery = candidate;
      argv = argv.slice(1);
    }
  }
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['word', 'fixed', 'ignore-case', 'all-workspaces', 'include-invalidated', 'include-self'],
    shortValueFlags: ['l', 's', 'g', 'C'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(SEARCH_HELP_TEXT);
    return 0;
  }

  assertAllowedFlags(
    parsed,
    KNOWN_SEARCH_FLAGS,
    'ctx search',
    'Run "ctx search --help" for valid options.',
    { inline: true },
  );

  if (
    parsed.danglingFlags?.has('limit') ||
    parsed.danglingFlags?.has('l') ||
    parsed.flags.get('limit') === true ||
    parsed.flags.get('l') === true
  ) {
    throw new Error(`Missing value for --limit. Expected integer between 1 and ${MAX_SEARCH_LIMIT}.`);
  }
  const limitRaw = getIntFlag(parsed, 'limit', 'l');
  const limit = limitRaw ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_SEARCH_LIMIT) {
    throw new Error(`Invalid --limit value (${limit}). Expected integer between 1 and ${MAX_SEARCH_LIMIT}.`);
  }

  if (
    parsed.danglingFlags?.has('scope') ||
    parsed.danglingFlags?.has('s') ||
    parsed.flags.get('scope') === true ||
    parsed.flags.get('s') === true
  ) {
    throw new Error(
      'Missing value for --scope. Valid scopes: all, issues, inbox, memories, deliverables, docs, messages.',
    );
  }
  const rawScope = getStringFlag(parsed, 'scope', 's');
  const resolvedScopes = rawScope !== undefined ? validateScopeArg(rawScope) : [...ALL_SEARCH_SCOPES];

  if (
    parsed.danglingFlags?.has('context') ||
    parsed.danglingFlags?.has('C') ||
    parsed.flags.get('context') === true ||
    parsed.flags.get('C') === true
  ) {
    throw new Error(`Missing value for --context/-C. Expected integer between 0 and ${MAX_CONTEXT_LINES}.`);
  }
  const contextRaw = getIntFlag(parsed, 'context', 'C');
  if (
    contextRaw !== undefined &&
    (!Number.isInteger(contextRaw) || contextRaw < 0 || contextRaw > MAX_CONTEXT_LINES)
  ) {
    throw new Error(
      `Invalid --context/-C value (${contextRaw}). Expected integer between 0 and ${MAX_CONTEXT_LINES}.`,
    );
  }

  if (
    parsed.danglingFlags?.has('glob') ||
    parsed.danglingFlags?.has('g') ||
    parsed.flags.get('glob') === true ||
    parsed.flags.get('g') === true
  ) {
    throw new Error('Missing value for --glob/-g. Example: ctx search "raft" -g "*.ts"');
  }
  if (parsed.danglingFlags?.has('path') || parsed.flags.get('path') === true) {
    throw new Error('Missing value for --path. Example: ctx search "raft" --path ./packages');
  }
  if (parsed.danglingFlags?.has('as-of') || parsed.flags.get('as-of') === true) {
    throw new Error('Missing value for --as-of. Expected positive integer epoch timestamp in ms.');
  }
  if (parsed.danglingFlags?.has('cursor') || parsed.flags.get('cursor') === true) {
    throw new Error('Missing value for --cursor. Pass the "next" token returned by a previous search.');
  }
  const cursorRaw = getStringFlag(parsed, 'cursor');
  if (cursorRaw !== undefined && cursorRaw.trim().length === 0) {
    throw new Error('Invalid --cursor value. Pass the "next" token returned by a previous search.');
  }
  const cursor = cursorRaw?.trim();
  const asOfRaw = getIntFlag(parsed, 'as-of');
  if (asOfRaw !== undefined && (!Number.isSafeInteger(asOfRaw) || asOfRaw <= 0)) {
    throw new Error(`Invalid --as-of value (${asOfRaw}). Expected positive integer epoch timestamp in ms.`);
  }

  const rawGlobs = [
    ...(parsed.multiFlags.get('glob') ?? []),
    ...(parsed.multiFlags.get('g') ?? []),
  ];
  for (const g of rawGlobs) {
    if (g.trim().length === 0) {
      throw new Error('Missing value for --glob/-g. Example: ctx search "raft" -g "*.ts"');
    }
  }
  const globs = rawGlobs.map((g) => g.trim());

  const rawPaths = parsed.multiFlags.get('path') ?? [];
  for (const p of rawPaths) {
    if (p.trim().length === 0) {
      throw new Error('Missing value for --path. Example: ctx search "raft" --path ./packages');
    }
  }
  const paths = rawPaths.map((p) => p.trim());
  const word = getBoolFlag(parsed, 'word', 'w');
  const fixed = getBoolFlag(parsed, 'fixed', 'F');
  const ignoreCase = getBoolFlag(parsed, 'ignore-case', 'i');
  const allWorkspaces = getBoolFlag(parsed, 'all-workspaces');
  const includeInvalidated = getBoolFlag(parsed, 'include-invalidated');
  const includeSelf = getBoolFlag(parsed, 'include-self');
  const turnId = ctxEnv.rawEnv.LEAF_TURN_ID?.trim();
  const proxySelfFilter = includeSelf ? { includeSelf: true } : turnId ? { excludeSelfTurnId: turnId } : {};

  if (!resolvedScopes.includes('docs')) {
    const fileOnlyBoolFlags = new Set(['word', 'w', 'ignore-case', 'i', 'all-workspaces']);
    const fileOnlyProvided = (
      ['word', 'w', 'ignore-case', 'i', 'glob', 'g', 'context', 'C', 'path', 'all-workspaces'] as const
    ).filter((k) => (fileOnlyBoolFlags.has(k) ? getBoolFlag(parsed, k) : parsed.flags.has(k)));
    if (fileOnlyProvided.length > 0) {
      throw new Error(
        `${fileOnlyProvided.map(formatCliFlag).join('/')} only apply to workspace file search (--scope docs or all) and cannot be combined with --scope ${JSON.stringify(rawScope)}.`,
      );
    }
  }
  if (paths.length > 0 && allWorkspaces) {
    throw new Error(
      'Cannot combine --path with --all-workspaces on "ctx search" (--path overrides workspace root discovery).',
    );
  }

  const query = [leadingQuery, ...parsed.positionals].filter(Boolean).join(' ').trim();
  if (!query) {
    throw new Error(
      'Missing search query for "ctx search". Example: ctx search "project setup" [--scope docs,issues,inbox] [--limit 20]',
    );
  }

  const proxyAvailable = canUseReadProxyFallback(ctxEnv);
  let useProxySearch = proxyAvailable && !isLocalStateDbReadable(ctxEnv.stateDbPath);
  if (!useProxySearch && !proxyAvailable) {
    assertReadableStateDb(ctxEnv.stateDbPath);
  }

  const { validPaths: effectivePaths, warnings: pathWarnings } =
    paths.length > 0
      ? validateExplicitSearchPaths(paths, ctxEnv.cwd)
      : { validPaths: paths, warnings: [] };

  const asJson = getBoolFlag(parsed, 'json');
  let db: ReturnType<typeof openReadOnlyDb> | null = null;
  if (!useProxySearch) {
    try {
      db = openReadOnlyDb(ctxEnv.stateDbPath);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (proxyAvailable && !rawMsg.includes('TEST_PROD_GUARD_BLOCKED')) {
        useProxySearch = true;
      } else {
        throw err;
      }
    }
  }

  let result: RoSearchResult;
  if (useProxySearch) {
    const hasDocsScope = resolvedScopes.includes('docs');
    const dbScopes = resolvedScopes.filter((s) => s !== 'docs');
    const offset = parseCursorOffset(cursor);
    if (offset >= MAX_SEARCH_OFFSET) {
      result = {
        hits: [],
        next: null,
        truncated: true,
        warnings: [
          `Search pagination offset ${offset} reached the maximum supported limit (${MAX_SEARCH_OFFSET}); narrow your query or scope to inspect further matches.`,
        ],
      };
    } else if (!hasDocsScope) {
      result =
        dbScopes.length > 0
          ? await withKernelClient(ctxEnv, (client) =>
              client.request<RoSearchResult>({
                op: 'search.query',
                query,
                scope: dbScopes.join(','),
                limit,
                ...(cursor ? { cursor } : {}),
                ...(fixed ? { fixed: true } : {}),
                ...(asOfRaw !== undefined ? { asOfTs: asOfRaw } : {}),
                ...(includeInvalidated ? { includeInvalidated: true } : {}),
                ...proxySelfFilter,
              }),
            )
          : { hits: [], next: null, truncated: false };
    } else {
      const candidateLimit = Math.min(MAX_SEARCH_OFFSET + 1, Math.max(limit + offset + 1, 30));

      const fetchDbCandidates = async (): Promise<{
        hits: RoFindHit[];
        truncated: boolean;
        warnings: string[];
      }> => {
        if (dbScopes.length === 0) return { hits: [], truncated: false, warnings: [] };
        return withKernelClient(ctxEnv, async (client) => {
          const collected: RoFindHit[] = [];
          const seenKeys = new Set<string>();
          const warnings: string[] = [];
          const seenWarnings = new Set<string>();
          let pageCursor: string | undefined;
          let dbTruncated = false;
          const maxPages = Math.ceil(candidateLimit / MAX_SEARCH_LIMIT) + 1;

          for (let page = 0; page < maxPages && collected.length < candidateLimit; page += 1) {
            const remaining = candidateLimit - collected.length;
            const pageLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, remaining));
            const pageRes = await client.request<RoSearchResult>({
              op: 'search.query',
              query,
              scope: dbScopes.join(','),
              limit: pageLimit,
              ...(pageCursor ? { cursor: pageCursor } : {}),
              ...(fixed ? { fixed: true } : {}),
              ...(asOfRaw !== undefined ? { asOfTs: asOfRaw } : {}),
              ...(includeInvalidated ? { includeInvalidated: true } : {}),
              ...proxySelfFilter,
            });
            for (const w of pageRes.warnings ?? []) {
              if (!seenWarnings.has(w)) {
                seenWarnings.add(w);
                warnings.push(w);
              }
            }
            for (const h of pageRes.hits) {
              const key = `${h.kind}:${h.id}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              collected.push(h);
              if (collected.length >= candidateLimit) break;
            }
            dbTruncated = Boolean(pageRes.truncated || pageRes.next);
            if (!pageRes.next || pageRes.next === pageCursor || pageRes.hits.length === 0) {
              break;
            }
            pageCursor = pageRes.next;
          }

          return { hits: collected, truncated: dbTruncated, warnings };
        });
      };

      const fetchLocalDocs = async (): Promise<{
        hits: RoFindHit[];
        truncated: boolean;
        warnings: string[];
      }> => {
        let localRoots: string[];
        if (effectivePaths.length > 0) {
          localRoots = effectivePaths.map((p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(ctxEnv.cwd, p)));
        } else if (allWorkspaces) {
          const actorWorkDirs = await withKernelClient(ctxEnv, (client) =>
            client.request<{ actors: Array<{ workDir?: string | null }> }>({ op: 'actor.list' }),
          )
            .then((res) =>
              res.actors
                .map((a) => a.workDir?.trim())
                .filter((d): d is string => typeof d === 'string' && d.length > 0 && fs.existsSync(d)),
            )
            .catch(() => [] as string[]);
          localRoots = actorWorkDirs.length > 0 ? actorWorkDirs : [ctxEnv.cwd];
        } else {
          localRoots = [ctxEnv.cwd];
        }
        const rgRes = await searchWorkspaceFilesWithRg(normalizeSearchQuery(query), {
          roots: localRoots,
          word,
          fixed,
          ignoreCase,
          ...(globs.length > 0 ? { globs } : {}),
          ...(contextRaw !== undefined ? { context: contextRaw } : {}),
          maxFiles: candidateLimit,
        });
        const filteredRg: RgFileHit[] =
          asOfRaw !== undefined ? rgRes.hits.filter((h) => h.mtimeMs <= asOfRaw) : rgRes.hits;
        const docHits: RoFindHit[] = filteredRg.map((h) => ({
          kind: 'docs' as const,
          id: `${h.filePath}:${h.lineNumber}`,
          name: h.fileName,
          title: h.title || path.basename(h.filePath),
          snippet: h.snippet,
          file_path: h.filePath,
          file_name: h.fileName,
          file_format: h.fileFormat,
          line_number: h.lineNumber,
          from: ctxEnv.actorId,
          at: h.mtimeMs,
          updated_at: h.mtimeMs,
        }));
        return { hits: docHits, truncated: rgRes.truncated, warnings: rgRes.warnings };
      };

      const [dbPart, docPart] = await Promise.all([fetchDbCandidates(), fetchLocalDocs()]);
      result = fuseProxySearchResults({
        query,
        dbHits: dbPart.hits,
        docHits: docPart.hits,
        limit,
        offset,
        dbTruncated: dbPart.truncated,
        rgTruncated: docPart.truncated,
        warnings: [...dbPart.warnings, ...docPart.warnings],
        asOfTs: asOfRaw,
      });
    }
  } else {
    const localDb = db!;
    try {
      const storeCtx = new ReadOnlyStoreContext({
        db: localDb,
        dbPath: ctxEnv.stateDbPath,
        tracesDir: ctxEnv.tracesDir,
      });
      const queries = new SearchReadOnlyQueries(storeCtx);
      // Some harnesses only pass the actor ID. The running claim is unique
      // for that actor and disappears on settlement.
      let excludeSelfTurnId = includeSelf ? undefined : turnId;
      if (!includeSelf && !turnId && ctxEnv.rawEnv.LEAF_ACTOR_ID?.trim() && hasTableSafe(localDb, 'turn_attempts')) {
        const running = localDb.prepare("SELECT turn_id FROM turn_attempts WHERE actor_id = ? AND status = 'running'")
          .get(ctxEnv.actorId);
        if (typeof running?.turn_id === 'string') excludeSelfTurnId = running.turn_id;
      }
      result = await queries.searchAsync(query, limit, rawScope ?? null, {
        ...(cursor ? { cursor } : {}),
        word,
        fixed,
        ignoreCase,
        ...(globs.length > 0 ? { globs } : {}),
        ...(contextRaw !== undefined ? { context: contextRaw } : {}),
        ...(effectivePaths.length > 0 ? { paths: effectivePaths } : {}),
        allWorkspaces,
        ...(asOfRaw !== undefined ? { asOfTs: asOfRaw } : {}),
        ...(includeInvalidated ? { includeInvalidated: true } : {}),
        ...(excludeSelfTurnId ? { excludeSelfTurnId } : {}),
        cwd: ctxEnv.cwd,
        actorId: ctxEnv.actorId,
        env: ctxEnv.rawEnv,
      });
    } finally {
      localDb.close();
    }
  }

  const warnings = [...pathWarnings, ...(result.warnings ?? [])];

  const payload = {
    query,
    scope: resolvedScopes,
    limit,
    count: result.hits.length,
    truncated: result.truncated,
    next: result.next,
    ...(warnings.length > 0 ? { warnings } : {}),
    hits: result.hits,
  };

  if (warnings.length > 0) {
    for (const w of warnings) {
      process.stderr.write(`[ctx search warning] ${w}\n`);
    }
  }

  if (asJson) {
    writeOutput(payload, true);
    return 0;
  }

  writeOutput(payload, false, formatSearchHits(query, { ...result, warnings }, limit));
  return 0;
}
