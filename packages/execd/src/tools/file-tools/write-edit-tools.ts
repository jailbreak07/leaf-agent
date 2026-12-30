// Contained file write (`runWrite`) and atomic unique-match patch editor (`runEdit`)
// with shared-group permission propagation for deliverables and setgid directories.

import fs from "node:fs";
import type fsp from "node:fs/promises";
import {
	applySharedGroupModeToDirHandle,
	applySharedGroupModeToFileHandle,
	isDeliverablesDirOrDescendant,
	isDeliverablesPath,
} from "../../../../platform/src/index.ts";
import { openContainedRegularFile } from "../safe-file-open.ts";
import { verifyFileAccessPolicy } from "./access-policy.ts";
import {
	assertTargetWritable,
	expandTilde,
	isDirWithinWriteScope,
	resolveToolPath,
	type SharedToolResult,
	type SharedToolRuntimeContext,
} from "./path-scope.ts";

async function writeFileHandleAll(fh: fsp.FileHandle, outBuf: Buffer): Promise<void> {
	await fh.truncate(0);
	let offset = 0;
	while (offset < outBuf.length) {
		const { bytesWritten } = await fh.write(outBuf, offset, outBuf.length - offset, offset);
		offset += bytesWritten;
	}
}

export async function runWrite(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'write: missing required "path" string', isError: true };
	}
	if (typeof args.content !== "string") {
		return { text: 'write: missing required "content" string', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("write", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetWritable(ctx, target);
		const safePath = anchored.targetPath;
		const safeDenied = verifyFileAccessPolicy("write", safePath, rawPath, ctx, anchored.anchorRoot);
		if (safeDenied) return safeDenied;

		const triggeredByDeliverables = isDeliverablesPath(safePath);

		const openRes = await openContainedRegularFile({
			op: "write",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: safePath,
			openFlags: fs.constants.O_WRONLY,
			createMissingDirs: true,
			createFileIfMissing: true,
			createFileMode: 0o666,
			onCreatedDir: async (dirFh, dirPath, existingAncestorStat) => {
				if (process.platform === "win32") return;
				const triggeredBySetgidAncestor = Boolean(
					existingAncestorStat?.isDirectory() && (existingAncestorStat.mode & 0o2000n) !== 0n,
				);
				if (!triggeredBySetgidAncestor && !triggeredByDeliverables) return;
				if (!triggeredBySetgidAncestor && !isDeliverablesDirOrDescendant(dirPath)) return;
				if (!isDirWithinWriteScope(ctx.worktreeRoot, dirPath, ctx.writeScope, ctx.sandboxPolicy?.rwBinds)) {
					return;
				}
				const sharedTargetGid = existingAncestorStat?.isDirectory()
					? Number(existingAncestorStat.gid)
					: undefined;
				await applySharedGroupModeToDirHandle(dirFh, sharedTargetGid);
			},
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("write", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const { opened } = openRes;
		const triggeredBySetgidAncestor = Boolean(
			opened.existingAncestorStat?.isDirectory() && (opened.existingAncestorStat.mode & 0o2000n) !== 0n,
		);
		const enforceSharedGroup =
			process.platform !== "win32" && (triggeredBySetgidAncestor || triggeredByDeliverables);
		const sharedTargetGid =
			enforceSharedGroup && opened.existingAncestorStat?.isDirectory()
				? Number(opened.existingAncestorStat.gid)
				: undefined;

		const outBuf = Buffer.from(args.content, "utf8");
		try {
			await writeFileHandleAll(opened.fh, outBuf);
			if (enforceSharedGroup) {
				await applySharedGroupModeToFileHandle(opened.fh, sharedTargetGid);
			}
		} finally {
			await opened.close();
		}
		return { text: `Wrote ${outBuf.length} bytes to ${rawPath}`, isError: false };
	} catch (err) {
		return {
			text: `write failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}

interface EditSpec {
	oldText: string;
	newText: string;
}

export async function runEdit(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'edit: missing required "path" string', isError: true };
	}

	const edits: EditSpec[] = [];
	if (Array.isArray(args.edits)) {
		for (const item of args.edits) {
			if (
				item &&
				typeof item === "object" &&
				typeof (item as { oldText?: unknown }).oldText === "string" &&
				typeof (item as { newText?: unknown }).newText === "string"
			) {
				edits.push({
					oldText: (item as { oldText: string }).oldText,
					newText: (item as { newText: string }).newText,
				});
			}
		}
	} else if (typeof args.oldText === "string" && typeof args.newText === "string") {
		edits.push({ oldText: args.oldText, newText: args.newText });
	}

	if (edits.length === 0) {
		return { text: 'edit: provide non-empty "edits" array or "oldText"+"newText"', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("edit", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetWritable(ctx, target);
		const safePath = anchored.targetPath;
		const safeDenied = verifyFileAccessPolicy("edit", safePath, rawPath, ctx, anchored.anchorRoot);
		if (safeDenied) return safeDenied;

		const openRes = await openContainedRegularFile({
			op: "edit",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: safePath,
			openFlags: fs.constants.O_RDWR,
			createMissingDirs: false,
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("edit", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const { opened } = openRes;
		try {
			const original = await opened.fh.readFile("utf8");

			// Locate each edit uniquely against the original content and check for overlaps.
			const located: Array<{ start: number; end: number; newText: string }> = [];
			for (let i = 0; i < edits.length; i += 1) {
				const { oldText, newText } = edits[i];
				if (oldText.length === 0) {
					return { text: `edit: edits[${i}].oldText must not be empty`, isError: true };
				}
				const firstIdx = original.indexOf(oldText);
				if (firstIdx === -1) {
					return { text: `edit: edits[${i}].oldText not found in "${rawPath}"`, isError: true };
				}
				const secondIdx = original.indexOf(oldText, firstIdx + 1);
				if (secondIdx !== -1) {
					return {
						text: `edit: edits[${i}].oldText matched multiple locations in "${rawPath}"`,
						isError: true,
					};
				}
				located.push({ start: firstIdx, end: firstIdx + oldText.length, newText });
			}

			located.sort((a, b) => a.start - b.start);
			for (let i = 1; i < located.length; i += 1) {
				if (located[i].start < located[i - 1].end) {
					return { text: `edit: overlapping edits detected in "${rawPath}"`, isError: true };
				}
			}

			let updated = original;
			for (let i = located.length - 1; i >= 0; i -= 1) {
				const { start, end, newText } = located[i];
				updated = `${updated.slice(0, start)}${newText}${updated.slice(end)}`;
			}

			const preWriteVerifyErr = await opened.verifyBeforeWrite();
			if (preWriteVerifyErr) return preWriteVerifyErr;

			const outBuf = Buffer.from(updated, "utf8");
			await writeFileHandleAll(opened.fh, outBuf);
			return {
				text: `Applied ${located.length} edit(s) to ${rawPath}`,
				isError: false,
			};
		} finally {
			await opened.close();
		}
	} catch (err) {
		return {
			text: `edit failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}
