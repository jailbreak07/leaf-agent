import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { computeSha256Async } from './blob-store.ts';
import type { WorkspaceStore } from './remote-cas-workspace.ts';
import {
  PRODUCT_CONTEXT_BLOCK, isPortableAttachmentName, parseAttachmentDownloadUrl, portableUploadKey,
  readFileSafelyAsync, resolveAttachmentUrlToLocalPath, resolveUpload,
} from '../../platform/src/index.ts';
import {
  DEFAULT_PINNED_NOTE_LIMIT,
  formatUserProfileBlock,
  partitionUserProfilePins,
  readPinnedNotesFromSource,
  renderMemoryBodyForPrompt,
  type PinnedNotesSource,
} from '../../store/src/index.ts';
import type { RunnableActorCandidate } from './node-turn-routing.ts';

function remoteSystemPrompt(
  candidate: RunnableActorCandidate,
  pinnedNotes?: PinnedNotesSource,
  deliverablesIssueId?: string,
) {
  const { actorId: id, kind, projectId, workspace } = candidate;
  const notes = pinnedNotes ? readPinnedNotesFromSource(pinnedNotes, { id, kind, projectId }, Infinity) : [];
  const { userProfile, memoryNotes } = partitionUserProfilePins(notes);
  const profileBlock = userProfile ? formatUserProfileBlock(userProfile).block : null;
  const omitted = memoryNotes.length - DEFAULT_PINNED_NOTE_LIMIT;
  return [
    '<leaf-system-context>',
    `You are ${id}, a remote ${kind}. Work in the supplied working directory and return your report in the final response.`,
    'Remote `remote-cas` execution nodes have no local `ctx` control-plane channel: `ctx` commands are unavailable — never invoke `ctx`; return results directly in your final response.',
    ...(candidate.sandboxMode ? [`Sandbox: ${candidate.sandboxMode}`] : []),
    ...(workspace && workspace.kind !== 'none' && workspace.writeScope ? [`Write scope: ${JSON.stringify(workspace.writeScope)}`] : []),
    ...(deliverablesIssueId ? [`Deliverables: write reports/HTML/artifacts for ${deliverablesIssueId} to $LEAF_DELIVERABLES_DIR (outside the code workspace) and cite them as deliverables/${deliverablesIssueId}/<filename>.`] : []),
    PRODUCT_CONTEXT_BLOCK,
    ...(profileBlock ? [profileBlock] : []),
    ...(kind === 'root' || memoryNotes.length > 0
      ? [
          '<memory>',
          ...memoryNotes
            .slice(0, DEFAULT_PINNED_NOTE_LIMIT)
            .map(n => `- [${n.id}] ${n.topic}: ${renderMemoryBodyForPrompt(n.content, n.topic)}`),
          ...(omitted > 0 ? [`- ... (${omitted} more pinned note${omitted === 1 ? '' : 's'} omitted due to ${DEFAULT_PINNED_NOTE_LIMIT}-note limit)`] : []),
          '</memory>',
        ]
      : []),
    '</leaf-system-context>', candidate.systemPrompt,
  ].filter(Boolean).join('\n');
}

// Inbox routing projects the delegation goal into remotePrompt. Match local
// references only, never a prefix of a longer path or a URL on another host.
const PROMPT_UPLOAD = /(?:^|[\s([<"'`:：,，、])(\/api\/(?:images|files|attachments)\/[^\s()<>`"',，。!！；;、\]]+)/gu;

// Only the IM attachments list supports legacy localPath entries. Reconstruct
// their URL from a direct child of the configured store, never open a supplied path.
function resolveRealNonSymlinkAttachmentsDir(dir: string | undefined): string | null {
  if (!dir) return null;
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink() ? fs.realpathSync(dir) : null;
  } catch {
    return null;
  }
}

function* attachmentSources(candidate: RunnableActorCandidate, store?: WorkspaceStore) {
  let count = 0;
  const seen = new Set<string>();
  let cachedRealAttachmentsDir: string | null | undefined;
  const getRealAttachmentsDir = () => {
    if (cachedRealAttachmentsDir === undefined) {
      cachedRealAttachmentsDir = resolveRealNonSymlinkAttachmentsDir(store?.attachmentsDir);
    }
    return cachedRealAttachmentsDir;
  };
  for (const [list, entries] of [['image', candidate.images], ['file', candidate.files], ['im', candidate.attachments]] as const) {
    for (const entry of entries ?? []) {
      const item = entry as { kind?: unknown; type?: unknown; url?: unknown; localPath?: unknown; sha256?: unknown } | null;
      const type = item?.kind ?? item?.type;
      if (list === 'im' && type === 'link') continue;
      if (!store || ++count > 32) throw new Error('remote_cas_invalid_attachment');
      let url = typeof entry === 'string' ? entry : item?.url;
      const download = parseAttachmentDownloadUrl(url);
      const expected = list === 'im' ? item?.sha256 : undefined;
      if (download && expected !== undefined && expected !== download.sha256) throw new Error('remote_cas_invalid_attachment');
      if (download) url = download.source;
      if (list === 'im' && typeof item?.localPath === 'string') {
        const id = path.basename(item.localPath);
        const realAttDir = getRealAttachmentsDir();
        const matchesConfigured = Boolean(
          store.attachmentsDir &&
            (item.localPath === path.join(store.attachmentsDir, id) ||
              item.localPath === path.join(path.resolve(store.attachmentsDir), id)),
        );
        const matchesReal = Boolean(realAttDir && item.localPath === path.join(realAttDir, id));
        if (!store.attachmentsDir || !isPortableAttachmentName(id) || (!matchesConfigured && !matchesReal)) {
          throw new Error('remote_cas_invalid_attachment');
        }
        const source = '/api/attachments/' + encodeURIComponent(id);
        if (url && url !== source) throw new Error('remote_cas_invalid_attachment');
        url = source;
      }
      if (typeof url !== 'string') throw new Error('remote_cas_invalid_attachment');
      const legacy = url.startsWith('/api/attachments/');
      const root = legacy ? store.attachmentsDir : store.uploadsDir;
      if (!root) throw new Error('remote_cas_invalid_attachment');
      const inferredImage = !type && !download && (url.startsWith('/api/images/') || (legacy && portableUploadKey(url)));
      const kind = list === 'im' ? (type === 'image' || inferredImage ? 'image' : 'file') : list;
      seen.add(portableUploadKey(url)?.url ?? url);
      yield { kind, url, legacy, root, expected: download?.sha256 ?? expected, cas: store.cas, inferred: false };
    }
  }
  if (!store || !candidate.remotePrompt) return;
  for (const match of candidate.remotePrompt.matchAll(PROMPT_UPLOAD)) {
    const raw = match[1]!.replace(/\.$/, '');
    if (raw.length > 1024) continue;
    const download = parseAttachmentDownloadUrl(raw);
    const key = portableUploadKey(raw);
    let url = download?.source ?? key?.url ?? raw;
    const legacy = url.startsWith('/api/attachments/');
    const root = legacy ? store.attachmentsDir : store.uploadsDir;
    if (!root || (!legacy && !key)) continue;
    if (!download && legacy && !key) {
      let id: string;
      try { id = decodeURIComponent(url.slice('/api/attachments/'.length)); } catch { continue; }
      if (!isPortableAttachmentName(id)) continue;
      url = '/api/attachments/' + encodeURIComponent(id);
    }
    if (seen.has(url)) continue;
    if (++count > 32) throw new Error('remote_cas_invalid_attachment');
    seen.add(url);
    const kind = key && key.kind !== 'files' ? 'image' : 'file';
    yield { kind, url, legacy, root, expected: download?.sha256, cas: store.cas, inferred: true };
  }
}

export async function remoteContextAsync(
  candidate: RunnableActorCandidate,
  pinnedNotes?: PinnedNotesSource,
  store?: WorkspaceStore,
  deliverablesIssueId?: string,
) {
  const systemPrompt = remoteSystemPrompt(candidate, pinnedNotes, deliverablesIssueId);
  const attachments = [];
  let remaining = 24 * 1024 * 1024;
  for (const { kind, url, legacy, root, expected, cas, inferred } of attachmentSources(candidate, store)) {
    try {
      if ((legacy || inferred) && !(await fsp.lstat(root).catch(() => null))?.isDirectory()) {
        if (inferred) continue;
        throw new Error();
      }
      const upload = legacy ? null : resolveUpload(url, root);
      const source = legacy ? resolveAttachmentUrlToLocalPath(url, await fsp.realpath(root)) : upload?.localPath;
      // Examples and stale URLs in prose are not required attachment entries.
      if (!source && inferred) continue;
      if (!source) throw new Error();
      const { buffer } = await readFileSafelyAsync(source, { allowRoots: [root], maxBytes: remaining });
      remaining -= buffer.length;
      if (expected !== undefined && expected !== await computeSha256Async(buffer)) throw new Error();
      attachments.push({ kind, name: upload?.name ?? path.basename(source), sha256: (await cas.put(buffer)).sha256 });
    } catch {
      throw new Error('remote_cas_invalid_attachment');
    }
  }
  return { systemPrompt, ...(attachments.length ? { attachments } : {}) };
}
