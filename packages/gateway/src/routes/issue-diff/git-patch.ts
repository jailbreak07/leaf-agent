import path from 'node:path';
import { redactSecrets, isPathWithinOrEqual } from '../../../../platform/src/index.ts';
import { maskSecretText } from '../../deliverables/paths.ts';
import { runSafeGit, ISSUE_DIFF_GIT_TIMEOUT_MS, ISSUE_DIFF_MAX_PATCH_BYTES, ISSUE_DIFF_MAX_PATCH_LINES, FULL_GIT_SHA_RE, type IssueDiffPatchReason, type ParsedRawDiffEntry, type IssueDiffFileStatus } from './git-core.ts';
import { parseGitDiffRawZ, dropIncompleteTrailingLine } from './git-parse.ts';

const POSIX_HOST_ABS_PATH_RE =
  /(?<![A-Za-z0-9+.-]:\/\/)(?<![A-Za-z0-9_./-])\/(?:Users|home|root|srv|opt|var|private|etc|mnt|Volumes|tmp)\/[^\s'"`<>|;,)}\]]+/g;
const WINDOWS_HOST_ABS_PATH_RE =
  /\b[A-Za-z]:\\(?:Users|Windows|Program Files(?: \(x86\))?|ProgramData|Temp|tmp)\\[^\s'"`<>|;,)}\]]+/gi;
const GENERIC_TMP_ROOTS = new Set(['/', '/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp']);

export function redactDiffPatch(rawPatch: string, knownRoots: readonly string[]): string {
  if (!rawPatch) return '';
  // Strip exactly one marker in hunks. A deleted CLI flag can itself look
  // like a file header, and a typechange may start another diff section.
  let inHunk = false;
  const markers: string[] = [];
  let out = rawPatch.split('\n').map((line, i) => {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@ ')) inHunk = true;
    if (!inHunk || !/^[+ -]/.test(line)) return line;
    markers[i] = line[0]!;
    return line.slice(1);
  }).join('\n');

  out = out.replace(POSIX_HOST_ABS_PATH_RE, '[REDACTED_PATH]');
  out = out.replace(WINDOWS_HOST_ABS_PATH_RE, '[REDACTED_PATH]');

  const uniqueRoots = Array.from(
    new Set(
      knownRoots
        .map((r) => r.trim().replace(/[\\/]+$/, ''))
        .filter((r) => r.length >= 2 && !GENERIC_TMP_ROOTS.has(r.toLowerCase())),
    ),
  ).sort((a, b) => b.length - a.length);

  for (const root of uniqueRoots) {
    if (out.includes(root)) out = out.split(root).join('[REDACTED_PATH]');
    const posixVariant = root.replace(/\\/g, '/');
    if (posixVariant !== root && out.includes(posixVariant)) {
      out = out.split(posixVariant).join('[REDACTED_PATH]');
    }
  }

  if (!markers.length) {
    // Untracked previews are intentionally just `+` lines without a unified
    // diff header. Treat that shape as a patch so empty assignments remain
    // line-local during secret redaction.
    const plainLines = out.split('\n');
    if (plainLines.every((line) => line.length === 0 || line.startsWith('+'))) {
      const plainMarkers = plainLines.map((line) => line[0] ?? '');
      const plainText = plainLines.map((line) => line.slice(1)).join('\n');
      const hadCrlf = plainText.split('\n').map((line) => line.endsWith('\r'));
      const redactedLines = redactSecrets(plainText.replace(/\r(?=\n|$)/g, ''), { preserveLines: true }).split('\n');
      return redactedLines
        .map((line, i) => (plainMarkers[i] ?? '') + maskSecretText(line) + (hadCrlf[i] ? '\r' : ''))
        .join('\n');
    }
    return maskSecretText(redactSecrets(out));
  }
  // Secret assignment scanning treats `\r` as whitespace. Remove CRs while
  // redacting each logical line, then put the original CRLF boundaries back.
  const hadCrlf = out.split('\n').map((line) => line.endsWith('\r'));
  const redactedLines = redactSecrets(out.replace(/\r(?=\n|$)/g, ''), { preserveLines: true }).split('\n');
  return redactedLines
    .map((line, i) => (markers[i] ?? '') + maskSecretText(line) + (hadCrlf[i] ? '\r' : ''))
    .join('\n');
}

export function enforcePatchLimits(
  text: string,
  initialTruncated: boolean,
  initialReason: IssueDiffPatchReason,
): { patch: string; truncated: boolean; reason: IssueDiffPatchReason } {
  let patch = text;
  let truncated = initialTruncated;
  let reason = initialReason;

  const lines = patch.split('\n');
  const effectiveLineCount = patch.endsWith('\n') ? lines.length - 1 : lines.length;
  const maxPatchLines = lines[0]?.startsWith('@@ -0,0 +1,') ? ISSUE_DIFF_MAX_PATCH_LINES + 1 : ISSUE_DIFF_MAX_PATCH_LINES;
  if (effectiveLineCount > maxPatchLines) {
    patch = `${lines.slice(0, maxPatchLines).join('\n')}\n`;
    truncated = true;
    reason = 'line_limit';
  }

  if (Buffer.byteLength(patch, 'utf8') > ISSUE_DIFF_MAX_PATCH_BYTES) {
    const buf = Buffer.from(patch, 'utf8').subarray(0, ISSUE_DIFF_MAX_PATCH_BYTES);
    let str = buf.toString('utf8');
    if (str.endsWith('\uFFFD')) str = str.slice(0, -1);
    const lastNl = str.lastIndexOf('\n');
    patch = lastNl > 0 ? str.slice(0, lastNl + 1) : str;
    truncated = true;
    reason = 'size_limit';
  }

  return { patch, truncated, reason };
}

export function isolateTargetFilePatch(
  rawPatch: string,
  target: { oldPath: string | null; path: string },
): string {
  if (!rawPatch.includes('\ndiff --git ')) return rawPatch;
  const sections = rawPatch.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length <= 1) return rawPatch;
  const expectedOld = target.oldPath ?? target.path;
  const expectedNew = target.path;
  const matched: string[] = [];
  for (const sec of sections) {
    const nl = sec.indexOf('\n');
    const firstLine = nl === -1 ? sec : sec.slice(0, nl);
    if (
      firstLine === `diff --git a/${expectedOld} b/${expectedNew}` ||
      firstLine === `diff --git "a/${expectedOld}" "b/${expectedNew}"`
    ) {
      matched.push(sec);
    }
  }
  return matched.length > 0 ? matched.join('') : (sections[0] ?? '');
}

export function parseWorkspaceFilePatch(
  stdout: Buffer,
  target: { pathBytes: Buffer; oldPath: string | null; path: string },
): { rawText: string; reason: IssueDiffPatchReason } {
  // A typechange can emit a deletion hunk large enough to truncate the
  // subsequent addition. Read both modes from the same Git invocation,
  // before the double NUL separating --raw -z records from patch text.
  const end = stdout.indexOf('\0\0');
  const entries = end < 0 ? [] : parseGitDiffRawZ(stdout.subarray(0, end));
  const entry = entries.find(e => e.pathBytes.equals(target.pathBytes));
  if (!entry) return { rawText: '', reason: 'unsafe' };
  if (entry.oldMode === '120000' || entry.newMode === '120000') return { rawText: '', reason: 'symlink' };

  const patch = stdout.subarray(end + 2).toString('utf8');
  const rawText = entries.length === 1 ? patch : isolateTargetFilePatch(patch, target);
  if (entry.oldMode === '160000' || entry.newMode === '160000') return { rawText, reason: 'submodule' };
  if (rawText.includes('\nBinary files ')) return { rawText: '', reason: 'binary' };
  return { rawText, reason: null };
}

function isZeroGitSha(sha: string): boolean {
  return /^0+$/.test(sha);
}

function shortGitSha(sha: string): string {
  return sha.slice(0, 7);
}

function sanitizeDiffHeaderPath(relPath: string): string {
  return relPath.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function buildSubmodulePointerPatch(target: {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: IssueDiffFileStatus;
  oldPath: string | null;
  path: string;
}): string {
  const dispOld = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
  const dispNew = sanitizeDiffHeaderPath(target.path);
  const lines: string[] = [`diff --git a/${dispOld} b/${dispNew}`];
  if (target.oldMode === '000000') {
    lines.push(`new file mode ${target.newMode}`);
  } else if (target.newMode === '000000') {
    lines.push(`deleted file mode ${target.oldMode}`);
  }
  if (target.status === 'renamed' && target.oldPath) {
    lines.push(`rename from ${dispOld}`);
    lines.push(`rename to ${dispNew}`);
  } else if (target.status === 'copied' && target.oldPath) {
    lines.push(`copy from ${dispOld}`);
    lines.push(`copy to ${dispNew}`);
  }
  const sameMode =
    target.oldMode !== '000000' && target.newMode !== '000000' && target.oldMode === target.newMode;
  if (target.oldSha !== target.newSha || target.oldMode === '000000' || target.newMode === '000000') {
    lines.push(
      `index ${shortGitSha(target.oldSha)}..${shortGitSha(target.newSha)}${sameMode ? ` ${target.newMode}` : ''}`,
    );
    lines.push(target.oldMode === '000000' ? '--- /dev/null' : `--- a/${dispOld}`);
    lines.push(target.newMode === '000000' ? '+++ /dev/null' : `+++ b/${dispNew}`);
    if (target.oldMode === '000000') {
      lines.push('@@ -0,0 +1 @@');
      lines.push(`+Subproject commit ${target.newSha}`);
    } else if (target.newMode === '000000') {
      lines.push('@@ -1 +0,0 @@');
      lines.push(`-Subproject commit ${target.oldSha}`);
    } else {
      lines.push('@@ -1 +1 @@');
      lines.push(`-Subproject commit ${target.oldSha}`);
      lines.push(`+Subproject commit ${target.newSha}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function buildSingleSideBlobPatch(
  side: 'added' | 'deleted',
  meta: { oldMode: string; newMode: string; oldSha: string; newSha: string; oldPath: string | null; path: string },
  content: Buffer,
  truncated: boolean,
): { binary: true } | { binary: false; patch: string } {
  if (content.includes(0)) return { binary: true };
  const dispPath = sanitizeDiffHeaderPath(side === 'deleted' ? (meta.oldPath ?? meta.path) : meta.path);
  const lines: string[] = [
    `diff --git a/${dispPath} b/${dispPath}`,
    side === 'added' ? `new file mode ${meta.newMode}` : `deleted file mode ${meta.oldMode}`,
    `index ${shortGitSha(meta.oldSha)}..${shortGitSha(meta.newSha)}`,
  ];
  if (content.length === 0) {
    return { binary: false, patch: `${lines.join('\n')}\n` };
  }
  const text = content.toString('utf8');
  const hasTrailingNewline = text.endsWith('\n');
  const rawLines = hasTrailingNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  const prefix = side === 'added' ? '+' : '-';
  lines.push(side === 'added' ? '--- /dev/null' : `--- a/${dispPath}`);
  lines.push(side === 'added' ? `+++ b/${dispPath}` : '+++ /dev/null');
  lines.push(
    side === 'added'
      ? `@@ -0,0 +1,${rawLines.length} @@`
      : `@@ -1,${rawLines.length} +0,0 @@`,
  );
  for (const line of rawLines) {
    lines.push(`${prefix}${line}`);
  }
  if (!hasTrailingNewline && !truncated) {
    lines.push('\\ No newline at end of file');
  }
  return { binary: false, patch: `${lines.join('\n')}\n` };
}

export interface ObjectBackedPatchTarget {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: IssueDiffFileStatus;
  oldPath: string | null;
  path: string;
}

export interface ObjectBackedPatchResult {
  rawText: string;
  truncatedBytes: boolean;
  truncatedLines: boolean;
  timedOut: boolean;
  reasonOverride: IssueDiffPatchReason;
}

async function readSingleSideBlobPatch(
  repoDir: string,
  side: 'added' | 'deleted',
  target: ObjectBackedPatchTarget,
): Promise<ObjectBackedPatchResult> {
  const sha = side === 'added' ? target.newSha : target.oldSha;
  if (!FULL_GIT_SHA_RE.test(sha) || isZeroGitSha(sha)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }
  const blobRes = await runSafeGit(repoDir, ['cat-file', 'blob', sha], {
    timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS,
    maxBytes: ISSUE_DIFF_MAX_PATCH_BYTES + 1,
    maxLines: ISSUE_DIFF_MAX_PATCH_LINES + 1,
  });
  if (blobRes.timedOut) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: true, reasonOverride: 'timeout' };
  }
  if (!blobRes.ok && !blobRes.truncatedBytes && !blobRes.truncatedLines) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }
  // Detect binary bytes before dropping a truncated final line. A NUL after
  // the last complete newline must still classify the object as binary.
  const built = buildSingleSideBlobPatch(
    side,
    target,
    blobRes.stdout.includes(0)
      ? blobRes.stdout
      : dropIncompleteTrailingLine(blobRes.stdout, blobRes.truncatedBytes || blobRes.truncatedLines),
    blobRes.truncatedBytes || blobRes.truncatedLines,
  );
  if (built.binary) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'binary' };
  }
  return {
    rawText: built.patch,
    truncatedBytes: blobRes.truncatedBytes,
    truncatedLines: blobRes.truncatedLines,
    timedOut: false,
    reasonOverride: null,
  };
}

/**
 * Reads a single-file unified diff directly from Git object SHAs (without passing
 * raw non-UTF-8 path bytes through Node's UTF-8-encoded argv).
 */
export async function readObjectBackedFilePatch(
  repoDir: string,
  target: ObjectBackedPatchTarget,
): Promise<ObjectBackedPatchResult> {
  if (target.oldMode === '120000' || target.newMode === '120000') {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'symlink' };
  }

  const oldIsSub = target.oldMode === '160000';
  const newIsSub = target.newMode === '160000';
  if (oldIsSub || newIsSub) {
    if ((oldIsSub || target.oldMode === '000000') && (newIsSub || target.newMode === '000000')) {
      return {
        rawText: buildSubmodulePointerPatch(target),
        truncatedBytes: false,
        truncatedLines: false,
        timedOut: false,
        reasonOverride: 'submodule',
      };
    }
    // Typechange between a regular file and a submodule gitlink.
    const zeroSha = '0'.repeat(Math.max(target.oldSha.length, target.newSha.length, 40));
    if (oldIsSub) {
      const subPatch = buildSubmodulePointerPatch({
        ...target,
        newMode: '000000',
        newSha: zeroSha,
        status: 'deleted',
      });
      const blobPart = await readSingleSideBlobPatch(repoDir, 'added', {
        ...target,
        oldMode: '000000',
        oldSha: zeroSha,
        status: 'added',
      });
      if (blobPart.timedOut || blobPart.reasonOverride === 'unsafe') return blobPart;
      const disp = sanitizeDiffHeaderPath(target.path);
      const second = blobPart.reasonOverride === 'binary'
        ? `diff --git a/${disp} b/${disp}\nnew file mode ${target.newMode}\nBinary files /dev/null and b/${disp} differ\n`
        : blobPart.rawText;
      return {
        rawText: `${subPatch}${second}`,
        truncatedBytes: blobPart.truncatedBytes,
        truncatedLines: blobPart.truncatedLines,
        timedOut: false,
        reasonOverride: 'submodule',
      };
    }
    const blobPart = await readSingleSideBlobPatch(repoDir, 'deleted', {
      ...target,
      newMode: '000000',
      newSha: zeroSha,
      status: 'deleted',
    });
    if (blobPart.timedOut || blobPart.reasonOverride === 'unsafe') return blobPart;
    const subPatch = buildSubmodulePointerPatch({
      ...target,
      oldMode: '000000',
      oldSha: zeroSha,
      status: 'added',
    });
    const disp = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
    const first = blobPart.reasonOverride === 'binary'
      ? `diff --git a/${disp} b/${disp}\ndeleted file mode ${target.oldMode}\nBinary files a/${disp} and /dev/null differ\n`
      : blobPart.rawText;
    return {
      rawText: `${first}${subPatch}`,
      truncatedBytes: blobPart.truncatedBytes,
      truncatedLines: blobPart.truncatedLines,
      timedOut: false,
      reasonOverride: 'submodule',
    };
  }

  const oldZero = target.oldMode === '000000' || isZeroGitSha(target.oldSha);
  const newZero = target.newMode === '000000' || isZeroGitSha(target.newSha);
  if (oldZero && !newZero) {
    return readSingleSideBlobPatch(repoDir, 'added', target);
  }
  if (!oldZero && newZero) {
    return readSingleSideBlobPatch(repoDir, 'deleted', target);
  }
  if (!FULL_GIT_SHA_RE.test(target.oldSha) || !FULL_GIT_SHA_RE.test(target.newSha)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }

  const dispOld = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
  const dispNew = sanitizeDiffHeaderPath(target.path);
  const metaLines: string[] = [`diff --git a/${dispOld} b/${dispNew}`];
  if (target.oldMode && target.newMode && target.oldMode !== target.newMode) {
    metaLines.push(`old mode ${target.oldMode}`);
    metaLines.push(`new mode ${target.newMode}`);
  }
  if (target.status === 'renamed' && target.oldPath) {
    metaLines.push(`rename from ${dispOld}`);
    metaLines.push(`rename to ${dispNew}`);
  } else if (target.status === 'copied' && target.oldPath) {
    metaLines.push(`copy from ${dispOld}`);
    metaLines.push(`copy to ${dispNew}`);
  }

  if (target.oldSha === target.newSha) {
    return {
      rawText: `${metaLines.join('\n')}\n`,
      truncatedBytes: false,
      truncatedLines: false,
      timedOut: false,
      reasonOverride: null,
    };
  }

  const diffRes = await runSafeGit(
    repoDir,
    ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', target.oldSha, target.newSha],
    {
      timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS,
      maxBytes: ISSUE_DIFF_MAX_PATCH_BYTES + 1,
      maxLines: ISSUE_DIFF_MAX_PATCH_LINES + 1,
      neutralizeDrivers: true,
    },
  );
  if (diffRes.timedOut) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: true, reasonOverride: 'timeout' };
  }
  if (!diffRes.ok && !diffRes.truncatedBytes && !diffRes.truncatedLines) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }

  const rawDiff = dropIncompleteTrailingLine(
    diffRes.stdout,
    diffRes.truncatedBytes || diffRes.truncatedLines,
  ).toString('utf8');
  const header = rawDiff.split('\n@@', 1)[0] ?? '';
  if (/^Binary files /m.test(header)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'binary' };
  }
  const sameMode = target.oldMode && target.oldMode === target.newMode;
  metaLines.push(
    `index ${shortGitSha(target.oldSha)}..${shortGitSha(target.newSha)}${sameMode ? ` ${target.newMode}` : ''}`,
  );
  metaLines.push(`--- a/${dispOld}`);
  metaLines.push(`+++ b/${dispNew}`);
  const hunkIdx = rawDiff.indexOf('\n@@');
  const rawText = hunkIdx !== -1 ? `${metaLines.join('\n')}${rawDiff.slice(hunkIdx)}` : `${metaLines.join('\n')}\n`;
  return {
    rawText,
    truncatedBytes: diffRes.truncatedBytes,
    truncatedLines: diffRes.truncatedLines,
    timedOut: false,
    reasonOverride: null,
  };
}
