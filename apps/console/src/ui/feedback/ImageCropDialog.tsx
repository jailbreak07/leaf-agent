import { cropThumbnail, isManagedCropSource, lookupCropOrigin, lookupCropSourceFile, tagCropResult, type CropRect } from "@/core/state/crop-origin.ts";
import { createLocalBlobUrl, resolveLocalBlobUrl, resolveLocalImageDimensions, revokeLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { errorMessage, isSameOriginUrl, resolveApiPathUrl } from "@/core/state/utils.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";

const MAX_CROP_EDGE = 4096, MAX_CROP_PIXELS = 12_000_000;
const clamp = (n: number, limit = 1) => Math.max(0, Math.min(limit, n));
interface Point { x: number; y: number; }
interface Drag extends Point { pointer: number; rect: CropRect | null; handle: string; }
function hitTest(r: CropRect | null, p: Point, bounds: DOMRect, touch: boolean): string {
	if (!r) return "";
	const pad = touch ? 16 : 8;
	const dx = Math.min(r.w / 3, pad / bounds.width), dy = Math.min(r.h / 3, pad / bounds.height);
	const x = p.x - r.x, y = p.y - r.y;
	if (x < -dx || y < -dy || x > r.w + dx || y > r.h + dy) return "";
	const vertical = y <= dy ? "n" : y >= r.h - dy ? "s" : "";
	const horizontal = x <= dx ? "w" : x >= r.w - dx ? "e" : "";
	return vertical + horizontal || "move";
}
function draggedRect(start: Drag, p: Point): CropRect {
	const { rect: r, handle } = start;
	if (!r || !handle) return { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
	const dx = p.x - start.x, dy = p.y - start.y;
	if (handle === "move") return { ...r, x: clamp(r.x + dx, 1 - r.w), y: clamp(r.y + dy, 1 - r.h) };
	const x = handle.includes("w") ? clamp(r.x + dx, r.x + r.w - 0.02) : r.x;
	const y = handle.includes("n") ? clamp(r.y + dy, r.y + r.h - 0.02) : r.y;
	const right = handle.includes("e") ? Math.max(x + 0.02, clamp(r.x + r.w + dx)) : r.x + r.w;
	const bottom = handle.includes("s") ? Math.max(y + 0.02, clamp(r.y + r.h + dy)) : r.y + r.h;
	return { x, y, w: right - x, h: bottom - y };
}
function previewSize(width: number, height: number) {
	const scale = Math.min(1, 640 / width, 440 / height);
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
interface ImageCropDialogProps {
	open: boolean; src: string; name: string; mime?: string; title?: string; description?: string; confirmLabel?: string;
	originalSrc?: string; originalName?: string; originalMime?: string; initialRect?: CropRect | null;
	onClose: () => void; onConfirm: (file: File) => Promise<void> | void; onConfirmAsCopy?: (file: File) => Promise<void> | void; onRestoreOriginal?: () => Promise<void> | void;
}

async function exportImageRegion(img: HTMLImageElement, rect: CropRect, fileName: string, mime?: string, appendCropSuffix = true): Promise<File> {
	const nw = img.naturalWidth || img.width || 320, nh = img.naturalHeight || img.height || 240;
	const sx = Math.round(rect.x * nw), sy = Math.round(rect.y * nh), sw = Math.max(1, Math.round(rect.w * nw)), sh = Math.max(1, Math.round(rect.h * nh));
	const cap = Math.min(1, MAX_CROP_EDGE / Math.max(sw, sh), Math.sqrt(MAX_CROP_PIXELS / (sw * sh)));
	const ow = Math.max(1, Math.round(sw * cap)), oh = Math.max(1, Math.round(sh * cap));
	const out = document.createElement("canvas"); out.width = ow; out.height = oh;
	const ctx = out.getContext("2d");
	if (!ctx || typeof out.toBlob !== "function") throw new Error("无法创建裁剪画布");
	ctx.drawImage(img, sx, sy, sw, sh, 0, 0, ow, oh);
	const normMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "", lower = fileName.toLowerCase();
	const preferredType = normMime === "image/jpeg" || /\.jpe?g$/.test(lower) ? "image/jpeg" : normMime === "image/webp" || lower.endsWith(".webp") ? "image/webp" : "image/png";
	// Export at source resolution. The upload pipeline alone handles the transport budget.
	const blob = await new Promise<Blob | null>((res) => out.toBlob(res, preferredType, preferredType === "image/png" ? undefined : 0.9));
	if (!blob || blob.size === 0) throw new Error("裁剪导出失败");
	const actualType = blob.type || preferredType;
	const actualExt = actualType === "image/jpeg" ? "jpg" : actualType === "image/webp" ? "webp" : "png";
	const outName = appendCropSuffix ? `${fileName.replace(/\.[^.]+$/, "") || "image"}-crop.${actualExt}` : (fileName || `image.${actualExt}`);
	return new File([blob], outName, { type: blob.type || actualType });
}

export function ImageCropDialog({
	open, src, name, mime, title = "框选裁剪图片", description = "在图片上拖拽框选要保留的区域，原图将保留，可随时重新调整或恢复原图", confirmLabel = "应用裁剪",
	originalSrc, originalName, originalMime, initialRect, onClose, onConfirm, onConfirmAsCopy, onRestoreOriginal,
}: ImageCropDialogProps) {
	const canvasRef = useRef<HTMLCanvasElement>(null), dragRef = useRef<Drag | null>(null);
	const [img, setImg] = useState<HTMLImageElement | null>(null), [rect, setRect] = useState<CropRect | null>(null);
	const [fallbackActive, setFallbackActive] = useState(false), [savingAction, setSavingAction] = useState<"confirm" | "copy" | "restore" | null>(null), [err, setErr] = useState<string | null>(null);

	const trackedOrigin = open && src ? lookupCropOrigin(src) : null;
	const resolvedOriginalSrc = originalSrc || (trackedOrigin ? resolveApiPathUrl(resolveLocalBlobUrl(trackedOrigin.originalUrl)) : "");
	const hasOriginal = Boolean((resolvedOriginalSrc && resolvedOriginalSrc !== src) || trackedOrigin || onRestoreOriginal);
	const source = resolvedOriginalSrc || src;
	const loadPrimarySrc = cropThumbnail(source) ?? source, fallbackSrcRef = useLatest(src), initialCropRef = useLatest(initialRect ?? trackedOrigin?.cropRect ?? null);

	useEffect(() => {
		if (!open || !loadPrimarySrc) return;
		let cancelled = false;
		setImg(null); setRect(null); setErr(null); setFallbackActive(false); dragRef.current = null;
		const loadImage = (targetUrl: string, allowFallback: boolean) => {
			const el = new Image();
			if (/^https?:\/\//i.test(targetUrl) && !isSameOriginUrl(targetUrl)) el.crossOrigin = "anonymous";
			el.onload = () => {
				if (cancelled) return;
				setImg(el);
				if (allowFallback) { const seed = initialCropRef.current; if (seed && seed.w >= 0.02 && seed.h >= 0.02) setRect({ ...seed }); }
			};
			el.onerror = () => {
				if (cancelled) return;
				const fallback = fallbackSrcRef.current;
				if (allowFallback && fallback && fallback !== targetUrl) { setFallbackActive(true); loadImage(fallback, false); return; }
				setErr("图片加载失败，无法裁剪");
			};
			el.src = targetUrl;
		};
		// A crop applied during upload has a local-only original. Its old
		// upload URL was revoked when the request was superseded.
		const cached = trackedOrigin?.originalUrl.startsWith("blob:") || !loadPrimarySrc.startsWith("blob:")
			? lookupCropSourceFile(trackedOrigin?.originalUrl ?? loadPrimarySrc) : undefined;
		const local = cached ? createLocalBlobUrl(cached) : null;
		loadImage(local ?? loadPrimarySrc, true);
		return () => { cancelled = true; revokeLocalBlobUrl(local); };
	}, [open, loadPrimarySrc, trackedOrigin?.originalUrl, fallbackSrcRef, initialCropRef]);

	const cachedSize = resolveLocalImageDimensions(loadPrimarySrc);
	const size = img ? previewSize(img.naturalWidth || img.width || 320, img.naturalHeight || img.height || 240)
		: cachedSize ? previewSize(cachedSize.width, cachedSize.height) : null;
	useLayoutEffect(() => {
		const c = canvasRef.current;
		if (!c || !img) return;
		const nw = img.naturalWidth || img.width || 320, nh = img.naturalHeight || img.height || 240;
		const dpr = Math.min(window.devicePixelRatio || 1, 3), preview = previewSize(nw, nh);
		const cw = Math.round(preview.width * dpr), ch = Math.round(preview.height * dpr);
		if (c.width !== cw) c.width = cw;
		if (c.height !== ch) c.height = ch;
		const ctx = c.getContext("2d");
		if (!ctx) return;
		ctx.clearRect(0, 0, cw, ch); ctx.drawImage(img, 0, 0, cw, ch);
		if (rect && rect.w > 0 && rect.h > 0) {
			const rx = rect.x * cw, ry = rect.y * ch, rw = rect.w * cw, rh = rect.h * ch;
			ctx.fillStyle = "rgba(0, 0, 0, 0.48)"; ctx.fillRect(0, 0, cw, ch);
			ctx.drawImage(img, rect.x * nw, rect.y * nh, rect.w * nw, rect.h * nh, rx, ry, rw, rh);
			ctx.strokeStyle = "rgba(0, 0, 0, 0.65)"; ctx.lineWidth = 3 * dpr; ctx.strokeRect(rx, ry, rw, rh);
			ctx.strokeStyle = "rgb(255, 255, 255)"; ctx.lineWidth = 1.5 * dpr; ctx.strokeRect(rx, ry, rw, rh);
			const half = 3.5 * dpr;
			ctx.fillStyle = "white";
			for (const x of [0, 0.5, 1]) for (const y of [0, 0.5, 1]) {
				if (x !== 0.5 || y !== 0.5) ctx.fillRect(rx + x * rw - half, ry + y * rh - half, half * 2, half * 2);
			}
		}
	}, [img, rect]);

	const pointOf = (e: PointerEvent<HTMLCanvasElement>) => {
		const b = e.currentTarget.getBoundingClientRect();
		const p = { x: clamp((e.clientX - b.left) / (b.width || size?.width || 1)), y: clamp((e.clientY - b.top) / (b.height || size?.height || 1)) };
		const handle = hitTest(rect, p, b, e.pointerType === "touch");
		return { ...p, handle };
	};
	const saving = savingAction !== null, hasCrop = Boolean(rect && rect.w >= 0.02 && rect.h >= 0.02);
	const originalFile = lookupCropSourceFile(trackedOrigin?.originalUrl ?? source);
	const baseName = (!fallbackActive && (originalName || originalFile?.name || trackedOrigin?.originalName)) || name;
	const baseMime = (!fallbackActive && (originalMime || originalFile?.type || trackedOrigin?.originalMime)) || mime;
	const canRestore = hasOriginal && !fallbackActive, canSaveCopy = Boolean(onConfirmAsCopy || (open && src && isManagedCropSource(src)));

	const confirm = async (mode: "confirm" | "copy") => {
		if (!img || !rect || !hasCrop || saving) return;
		setSavingAction(mode); setErr(null);
		try {
			const croppedFile = await exportImageRegion(img, rect, baseName, baseMime, true);
			tagCropResult(croppedFile, { mode: mode === "copy" ? "copy" : "replace", cropRect: { ...rect } });
			// Stage the local file immediately. A slow upload must not keep the crop
			// modal blocking the composer for the whole network timeout. Give fast
			// local/mock uploads a microtask turn to commit so callers still observe
			// the replaced attachment when the dialog closes.
			let settled = false, failure: unknown;
			const operation = Promise.resolve(mode === "copy" && onConfirmAsCopy ? onConfirmAsCopy(croppedFile) : onConfirm(croppedFile))
				.then(() => { settled = true; }, (error) => { settled = true; failure = error; });
			await Promise.race([operation, new Promise<void>((resolve) => setTimeout(resolve, 32))]);
			if (settled && failure) throw failure;
			onClose();
		} catch (e) { setErr(errorMessage(e, "裁剪上传失败，请重试")); }
		finally { setSavingAction(null); }
	};

	const restoreOriginal = async () => {
		if (!canRestore || saving) return;
		setSavingAction("restore"); setErr(null);
		try {
			if (onRestoreOriginal) { await onRestoreOriginal(); onClose(); return; }
			if (trackedOrigin) {
				const cached = lookupCropSourceFile(trackedOrigin.originalUrl), type = cached?.type || trackedOrigin.originalMime || "image/png";
				// The original File is an in-memory convenience. After a reload only the
				// remote original URL may remain, so export the loaded full image instead
				// of uploading an empty placeholder.
				if (!cached && !img) throw new Error("原图尚未加载完成，请稍候重试");
				const restoreFile = cached
					? new File([cached], trackedOrigin.originalName, { type })
					: await exportImageRegion(img!, { x: 0, y: 0, w: 1, h: 1 }, trackedOrigin.originalName, type, false);
				tagCropResult(restoreFile, { mode: "restore", origin: trackedOrigin });
				await onConfirm(restoreFile); onClose(); return;
			}
			if (!img) throw new Error("原图尚未加载完成，请稍候重试");
			await onConfirm(await exportImageRegion(img, { x: 0, y: 0, w: 1, h: 1 }, baseName, baseMime, false));
			onClose();
		} catch (e) { setErr(errorMessage(e, "恢复原图失败，请重试")); }
		finally { setSavingAction(null); }
	};

	return <Dialog open={open} dismissible={!saving} onClose={onClose} dialogRoleAttr="image-crop" title={title} description={description} className="[--container-dialog:44rem]"
		footer={<>
			{canRestore && <Button size="sm" variant="ghost" data-crop-restore-original="" disabled={saving} loading={savingAction === "restore"} onClick={() => void restoreOriginal()} className="mr-auto">恢复原图</Button>}
			{hasCrop && <Button size="sm" variant="ghost" data-crop-reset="" disabled={saving} onClick={() => setRect(null)}>重选</Button>}
			<Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
			{canSaveCopy && <Button size="sm" variant="secondary" data-crop-save-copy="" disabled={!img || !hasCrop || saving} loading={savingAction === "copy"} onClick={() => void confirm("copy")}>保留原图另存</Button>}
			<Button size="sm" variant="primary" data-crop-confirm="" disabled={!img || !hasCrop || saving} loading={savingAction === "confirm"} onClick={() => void confirm("confirm")}>{confirmLabel}</Button>
		</>}>
		<div data-image-crop-dialog="" className="space-y-2.5">
			{hasOriginal && !fallbackActive && <p data-crop-original-hint="" className="text-caption text-muted">已保留原图，当前基于原图调整裁剪范围，可随时重新框选或一键恢复原图。</p>}
			{fallbackActive && <p data-crop-original-hint="fallback" className="text-caption text-warn-ink">原图暂不可用，已回退到当前图片继续裁剪。</p>}
			<div className="relative flex items-center justify-center overflow-hidden rounded-lg border border-rule bg-well p-2">
				<canvas ref={canvasRef} data-autofocus="" data-crop-canvas={img ? "" : undefined}
					style={{ width: size ? `min(100%, ${size.width}px, ${56 * size.width / size.height}dvh)` : "100%",
						height: size ? "auto" : "min(440px, 56dvh)", aspectRatio: size ? `${size.width}/${size.height}` : undefined }} tabIndex={0} role="application" aria-label={`${title}画布：按回车生成默认选区，方向键平移，Shift+方向键缩放`}
					onKeyDown={(e) => {
						if (saving || !img || e.nativeEvent.isComposing) return;
						if (e.key === "Enter" && hasCrop) {
							e.preventDefault();
							if (!e.repeat) void confirm("confirm");
							return;
						}
						const step = e.altKey ? 0.01 : 0.05, r = hasCrop && rect ? rect : { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
						if ((e.key === "Enter" || e.key === " ") && !hasCrop) { e.preventDefault(); setRect(r); setErr(null); return; }
						const d = e.key === "ArrowLeft" ? [-step, 0] : e.key === "ArrowRight" ? [step, 0] : e.key === "ArrowUp" ? [0, -step] : e.key === "ArrowDown" ? [0, step] : null;
						if (!d) return;
						e.preventDefault(); const nw = e.shiftKey ? Math.min(1 - r.x, Math.max(0.05, r.w + d[0]!)) : r.w, nh = e.shiftKey ? Math.min(1 - r.y, Math.max(0.05, r.h + d[1]!)) : r.h;
						setRect({ x: e.shiftKey ? r.x : Math.min(1 - nw, Math.max(0, r.x + d[0]!)), y: e.shiftKey ? r.y : Math.min(1 - nh, Math.max(0, r.y + d[1]!)), w: nw, h: nh });
					}}
					onPointerDown={e => {
						if (!img || saving || e.button > 0 || dragRef.current) return;
						e.currentTarget.focus({ preventScroll: true });
						e.currentTarget.setPointerCapture?.(e.pointerId);
						const p = pointOf(e);
						dragRef.current = { ...p, pointer: e.pointerId, rect };
						if (!p.handle) setRect(null);
						setErr(null);
					}}
					onPointerMove={e => {
						const start = dragRef.current, p = pointOf(e);
						if (start) {
							if (start.pointer === e.pointerId) setRect(draggedRect(start, p));
						} else e.currentTarget.style.cursor = !p.handle ? "crosshair" : p.handle === "move" ? "move" : `${p.handle}-resize`;
					}}
					onPointerUp={e => { if (dragRef.current?.pointer === e.pointerId) dragRef.current = null; }}
					onPointerCancel={e => {
						if (dragRef.current?.pointer === e.pointerId) { setRect(dragRef.current.rect); dragRef.current = null; }
					}}
					className="cursor-crosshair touch-none select-none rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" />
				{!img && !err && <span className="absolute text-caption text-muted">正在加载图片…</span>}
			</div>
			<span className="sr-only" role="status" data-crop-live="">{hasCrop && rect ? `已框选 左 ${Math.round(rect.x * 100)}% 顶 ${Math.round(rect.y * 100)}% 宽 ${Math.round(rect.w * 100)}% 高 ${Math.round(rect.h * 100)}%` : ""}</span>
			{err && <p role="alert" data-crop-error="" className="text-caption text-danger">{err}</p>}
		</div>
	</Dialog>;
}
