import { isAbortError, isSafeOpenUrl, isSameOriginUrl, resolveApiFetchCredentials } from "@/core/state/utils.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { AlertCircle, CornerUpLeft, Download, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BlockedUrlAlert, DOWNLOAD_BTN_CLS, MediaHeader, withImageQuery, type MediaProps } from "./ArtifactRenderers.tsx";

interface VttCue { startSec: number; endSec: number; label: string; }
interface VideoArtifactViewProps extends MediaProps {
	version?: string | number; sidecars?: readonly string[]; path?: string; cache?: ColdCache; fetchImpl?: typeof fetch;
	onQuoteTime?: (timeLabel: string, chapterLabel?: string, frameFile?: File | null, captureFailed?: boolean) => Promise<void> | void;
}
const PLAYBACK_RATES = [1, 1.5, 2] as const, RATE_STORAGE_KEY = "leaf.ui.videoRate", MAX_FRAME_EDGE = 1600;
const EMPTY_VTT: { trackSrc: string | null; cues: readonly VttCue[] } = { trackSrc: null, cues: [] };
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov)$/i, DELIVERABLE_RAW_RE = /\/api\/deliverables\/([^/?#]+)\/(\d+)\/raw\/?$/;
const readStoredRate = (): number => { try { const v = Number(typeof sessionStorage !== "undefined" ? sessionStorage.getItem(RATE_STORAGE_KEY) : ""); return Number.isFinite(v) && v >= 0.25 && v <= 4 ? v : 1; } catch { return 1; } };
const writeStoredRate = (r: number) => { try { if (typeof sessionStorage !== "undefined") sessionStorage.setItem(RATE_STORAGE_KEY, String(r)); } catch { /* ignore */ } };
function formatVideoTime(sec: number): string {
	const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0)), h = Math.floor(total / 3600);
	const mm = String(Math.floor((total % 3600) / 60)).padStart(2, "0"), ss = String(total % 60).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function parseVttTime(raw: string): number | null {
	const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
	if (!m) return null;
	const h = m[1] ? Number(m[1]) : 0, min = Number(m[2]), sec = Number(m[3]), ms = m[4] ? Number(m[4].padEnd(3, "0")) : 0;
	return (min >= 60 && m[1]) || sec >= 60 ? null : h * 3600 + min * 60 + sec + ms / 1000;
}

function parseWebVttCues(raw: string): VttCue[] {
	if (!/^\uFEFF?\s*WEBVTT(?:\s|$)/i.test(raw)) return [];
	const cues: VttCue[] = [];
	for (const block of raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/^[ \t]+$/gm, "").split(/\n{2,}/)) {
		const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
		if (!lines.length || /^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/i.test(lines[0]!)) continue;
		const arrowIdx = lines.findIndex((l) => l.includes("-->"));
		if (arrowIdx < 0) continue;
		const [startRaw = "", rest = ""] = lines[arrowIdx]!.split("-->", 2);
		const startSec = parseVttTime(startRaw), endSec = parseVttTime(rest.trim().split(/\s+/)[0] ?? "");
		if (startSec === null || endSec === null || endSec < startSec) continue;
		const label = lines.slice(arrowIdx + 1).map((l) => l.replace(/<[^>]+>/g, "").trim()).filter(Boolean).join(" · ");
		if (label) cues.push({ startSec, endSec, label });
	}
	return cues.sort((a, b) => a.startSec - b.startSec);
}

function deriveSiblingMediaUrl(videoUrl: string, ext: string): string | null {
	const [base = "", query] = videoUrl.split("#", 1)[0]!.split("?", 2), deliv = DELIVERABLE_RAW_RE.exec(base);
	if (!deliv) return VIDEO_EXT_RE.test(base) ? `${base.replace(VIDEO_EXT_RE, ext)}${query ? `?${query}` : ""}` : null;
	let decoded = deliv[1]!;
	try { decoded = decodeURIComponent(decoded); } catch { /* preserve raw */ }
	return VIDEO_EXT_RE.test(decoded) ? `${base.slice(0, deliv.index)}/api/deliverables/${encodeURIComponent(decoded.replace(VIDEO_EXT_RE, ext))}/${deliv[2]}/raw` : null;
}
async function captureVideoFrameFile(el: HTMLVideoElement, title: string, timeLabel: string): Promise<File | null> {
	if (el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0 || typeof document === "undefined") return null;
	try {
		const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(el.videoWidth, el.videoHeight)), c = document.createElement("canvas");
		c.width = Math.max(1, Math.round(el.videoWidth * scale)); c.height = Math.max(1, Math.round(el.videoHeight * scale));
		const ctx = c.getContext("2d");
		if (!ctx || typeof c.toBlob !== "function") return null;
		ctx.drawImage(el, 0, 0, c.width, c.height);
		let blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/webp", 0.88));
		if (!blob || blob.size === 0) blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
		if (!blob || blob.size === 0) return null;
		const mime = blob.type === "image/png" ? "image/png" : "image/webp", stem = (title.split(/[\\/]/).pop() ?? "video").replace(/\.[^.]+$/, "") || "video";
		return new File([blob], `${stem}-${timeLabel.replace(/:/g, "-")}.${mime === "image/png" ? "png" : "webp"}`, { type: mime });
	} catch { return null; }
}

export function VideoArtifactView({ url, title, version, sidecars, downloadUrl, downloadName, cache = coldCache, fetchImpl, onQuoteTime }: VideoArtifactViewProps) {
	const videoRef = useRef<HTMLVideoElement>(null), pendingSeekRef = useRef<number | null>(null);
	const chapterBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const [broken, setBroken] = useState(false), [noCors, setNoCors] = useState(false), [retryCount, setRetryCount] = useState(0), [frameReady, setFrameReady] = useState(false), [quoting, setQuoting] = useState(false);
	const [rate, setRate] = useState<number>(readStoredRate), [currentTime, setCurrentTime] = useState(0);
	const safeUrl = isSafeOpenUrl(url) ? url.trim() : null, videoSrc = safeUrl ? withImageQuery(safeUrl, retryCount, version) : "";
	const vttBase = safeUrl && sidecars?.includes("vtt") ? deriveSiblingMediaUrl(safeUrl, ".vtt") : null;
	const posterBase = safeUrl && sidecars?.includes("poster.webp") ? deriveSiblingMediaUrl(safeUrl, ".poster.webp") : null;
	const vttFetchUrl = vttBase && isSafeOpenUrl(vttBase) ? withImageQuery(vttBase, retryCount, version) : null;
	const posterUrl = posterBase && isSafeOpenUrl(posterBase) ? withImageQuery(posterBase, retryCount, version) : null;
	const vttKey = vttFetchUrl ? `video-vtt:${vttFetchUrl}` : null;
	const [vtt, setVtt] = useState(() => (vttKey ? cache.peek<typeof EMPTY_VTT>(vttKey) : undefined) ?? EMPTY_VTT);
	const updateRate = (next: number) => { setRate(next); writeStoredRate(next); };
	useEffect(() => { pendingSeekRef.current = null; setFrameReady(false); setNoCors(false); }, [videoSrc]);

	useEffect(() => {
		const fetcher = fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
		if (!vttFetchUrl || !vttKey || !fetcher) { setVtt(EMPTY_VTT); return; }
		const hit = cache.peek<typeof EMPTY_VTT>(vttKey);
		if (hit) { setVtt(hit); return; }
		const ctrl = new AbortController();
		setVtt(EMPTY_VTT);
		void fetcher(vttFetchUrl, { method: "GET", credentials: resolveApiFetchCredentials(vttFetchUrl), signal: ctrl.signal })
			.then(async (res) => {
				if (ctrl.signal.aborted) return;
				if (!res.ok) { if (res.status === 404) cache.set(vttKey, EMPTY_VTT); return; }
				const text = await res.text();
				if (ctrl.signal.aborted) return;
				if (!/^\uFEFF?\s*WEBVTT(?:\s|$)/i.test(text)) { cache.set(vttKey, EMPTY_VTT); return; }
				const cues = parseWebVttCues(text);
				const sameOrigin = vttFetchUrl.startsWith("/") || (typeof location !== "undefined" && vttFetchUrl.startsWith(location.origin));
				const next = cues.length > 0 ? { trackSrc: sameOrigin ? vttFetchUrl : `data:text/vtt;charset=utf-8,${encodeURIComponent(text)}`, cues } : EMPTY_VTT;
				cache.set(vttKey, next); setVtt(next);
			})
			.catch((err) => { if (!isAbortError(err)) setVtt(EMPTY_VTT); });
		return () => ctrl.abort();
	}, [vttFetchUrl, vttKey, cache, fetchImpl]);

	useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = rate; }, [rate, videoSrc]);
	useEffect(() => {
		const track = vtt.trackSrc ? videoRef.current?.textTracks?.[0] : undefined;
		if (track && track.mode === "disabled") track.mode = "showing";
	}, [vtt.trackSrc]);

	let activeCueIdx = -1;
	for (let i = vtt.cues.length - 1; i >= 0; i--) {
		const c = vtt.cues[i]!;
		if (currentTime >= c.startSec && (currentTime < c.endSec || (i === vtt.cues.length - 1 && currentTime <= c.endSec + 0.5))) { activeCueIdx = i; break; }
	}
	useEffect(() => {
		if (activeCueIdx < 0) return;
		chapterBtnRefs.current[activeCueIdx]?.scrollIntoView?.({ block: "nearest" });
	}, [activeCueIdx, vtt.cues]);

	if (!safeUrl) return <BlockedUrlAlert dataAttr={{ "data-artifact-video-blocked": "" }} message={`已拦截不安全的视频地址：${title}`} />;
	const activeCue = activeCueIdx >= 0 ? vtt.cues[activeCueIdx] : undefined, timeLabel = formatVideoTime(currentTime);
	const safeDownloadUrl = (downloadUrl && isSafeOpenUrl(downloadUrl) ? downloadUrl.trim() : null) ?? safeUrl;
	const effectiveSrc = !posterUrl && videoSrc && !videoSrc.includes("#") ? `${videoSrc}#t=0.001` : videoSrc;
	const useCors = !noCors && /^https?:\/\//i.test(effectiveSrc) && !isSameOriginUrl(effectiveSrc);
	const syncFrame = (el: HTMLVideoElement) => setFrameReady(el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0);
	const handleRefresh = () => { setBroken(false); setNoCors(false); setRetryCount((n) => n + 1); };
	const handleQuote = async () => {
		if (!onQuoteTime || quoting) return;
		const el = videoRef.current, canGrab = Boolean(el && el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0);
		if (el && !el.paused) try { el.pause(); } catch { /* ignore unimplemented jsdom pause */ }
		if (!canGrab) { void onQuoteTime(timeLabel, activeCue?.label, null, false); return; }
		setQuoting(true);
		try { const file = await captureVideoFrameFile(el!, downloadName || title, timeLabel); await onQuoteTime(timeLabel, activeCue?.label, file, !file); }
		finally { setQuoting(false); }
	};
	const handleSeekCue = (startSec: number) => {
		setCurrentTime(startSec);
		const el = videoRef.current;
		if (!el) { pendingSeekRef.current = startSec; return; }
		pendingSeekRef.current = el.readyState < 1 ? startSec : null; el.currentTime = startSec;
		try { void el.play()?.catch?.(() => {}); } catch { /* ignore unimplemented jsdom play */ }
	};
	return <div data-artifact-video="" tabIndex={0} role="group" aria-label={title} onKeyDown={event => {
		const el = videoRef.current, key = event.key;
		if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
			(key !== " " && key !== "ArrowLeft" && key !== "ArrowRight")) return;
		event.preventDefault();
		event.stopPropagation();
		if (key === " ") {
			if (event.repeat) return;
			if (el.paused) void el.play().catch(() => {});
			else el.pause();
		} else if (el.readyState >= 1) {
			el.currentTime = Math.max(0, Math.min(el.duration, el.currentTime + (key === "ArrowRight" ? 5 : -5)));
		}
	}} className="[container-type:inline-size] flex h-full min-h-0 flex-col bg-well/40">
		<MediaHeader title={title} compactActions titleCls="min-w-0 flex-1 truncate font-medium text-ink @max-[480px]:sr-only" downloadUrl={downloadUrl} downloadName={downloadName}>
			{onQuoteTime &&
				<button
					type="button" data-video-quote-time="" disabled={quoting} aria-busy={quoting || undefined} aria-label={quoting ? "正在截取画面…" : frameReady ? "引用当前视频画面与时间点" : "引用当前视频时间点"}
					onClick={() => void handleQuote()}
					className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border border-accent/40 bg-accent-surface px-2 text-[11.5px] font-medium text-ink transition-colors hover:border-edge hover:bg-hover disabled:opacity-60"
				>
					<CornerUpLeft className="size-3 text-accent" aria-hidden="true" />
					<span className="num-tabular @max-[360px]:sr-only">{quoting ? "正在截取画面…" : frameReady ? `引用当前画面 (${timeLabel})` : `引用当前时间点 (${timeLabel})`}</span><span className="num-tabular @[360px]:hidden">{timeLabel}</span>
				</button>}
			<div role="group" aria-label="播放倍速" data-video-rates="" className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-sm border border-rule bg-well p-0.5 num-tabular">
				{PLAYBACK_RATES.map((r) =>
					<button
						key={r} type="button" data-video-rate={String(r)} aria-pressed={rate === r} disabled={broken} onClick={() => { updateRate(r); if (videoRef.current) videoRef.current.playbackRate = r; }}
						className={`min-h-6 min-w-6 rounded-[4px] px-2 @max-[480px]:px-1 text-[11px] font-medium transition-colors ${rate === r ? "bg-sheet text-ink shadow-xs" : "text-muted hover:text-ink"}`}>{r}x
					</button>)}
			</div>
			<button type="button" data-artifact-refresh="" aria-label="刷新预览" title="刷新预览" className={DOWNLOAD_BTN_CLS + " @max-[480px]:px-1.5"} onClick={handleRefresh}><RefreshCw className="size-3" aria-hidden="true" /><span className="@max-[480px]:sr-only">刷新</span></button>
		</MediaHeader>
		<div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 scroll-stable">
			{broken ? <div role="alert" data-artifact-video-error="" className="m-auto flex flex-col items-center justify-center gap-3 p-6 text-center text-meta text-danger-ink">
				{posterUrl && <img src={posterUrl} alt={title} data-video-error-poster="" className="max-h-52 max-w-full rounded-sm border border-card-edge bg-sheet object-contain shadow-soft" />}
				<AlertCircle className="h-5 w-5" aria-hidden="true" /><p>{posterUrl ? `当前环境不支持该视频编码：${title}` : `视频加载失败：${title}`}</p>
				<div className="flex flex-wrap items-center justify-center gap-2">
					<Button size="sm" variant="secondary" data-artifact-video-retry="" onClick={handleRefresh}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /><span>重试</span></Button>
					{safeDownloadUrl && <a href={safeDownloadUrl} download={downloadName ?? title} data-artifact-video-error-download="" className={DOWNLOAD_BTN_CLS}><Download className="size-3.5" aria-hidden="true" /><span>下载原片</span></a>}
				</div>
			</div> : <video ref={videoRef} key={`${videoSrc}:${noCors ? 1 : 0}`} src={effectiveSrc} crossOrigin={useCors ? "anonymous" : undefined} poster={posterUrl ? posterUrl : undefined} controls playsInline preload="metadata" aria-label={title} data-artifact-video-player=""
				onLoadedMetadata={(e) => { const el = e.currentTarget, seek = pendingSeekRef.current; el.playbackRate = rate; syncFrame(el); if (seek !== null) { pendingSeekRef.current = null; el.currentTime = seek; setCurrentTime(seek); } else setCurrentTime(el.currentTime || 0); }}
				onLoadedData={(e) => syncFrame(e.currentTarget)} onCanPlay={(e) => syncFrame(e.currentTarget)}
				onTimeUpdate={(e) => { setCurrentTime(e.currentTarget.currentTime || 0); syncFrame(e.currentTarget); }}
				onSeeked={(e) => { setCurrentTime(e.currentTarget.currentTime || 0); syncFrame(e.currentTarget); }}
				onRateChange={(e) => { if (e.currentTarget.readyState >= 1) updateRate(e.currentTarget.playbackRate); }}
				onError={(e) => { if (e.target === e.currentTarget) { if (useCors) setNoCors(true); else setBroken(true); } }}
				className="max-h-full max-w-full rounded-sm border border-card-edge bg-sheet shadow-soft">
				{vtt.trackSrc && <track kind="captions" src={vtt.trackSrc} srcLang="zh" label="章节字幕" default />}
			</video>}
		</div>
		{!broken && vtt.cues.length > 0 && <nav aria-label="视频章节" data-video-chapters="" data-touch-compact="" className="flex max-h-28 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-t border-rule bg-sheet px-3.5 py-2">
			{vtt.cues.map((cue, idx) => {
				const active = idx === activeCueIdx, cueTime = formatVideoTime(cue.startSec);
				return <button key={`${idx}-${cue.startSec}`} ref={(el) => { chapterBtnRefs.current[idx] = el; }} type="button" data-video-chapter={String(idx)} data-chapter-start={String(cue.startSec)} data-active={active ? "true" : "false"} aria-current={active ? "step" : undefined}
					title={`${cueTime} ${cue.label}`} onClick={() => handleSeekCue(cue.startSec)}
					className={`inline-flex max-w-full items-center gap-1 rounded-pill border px-2.5 py-1 text-caption transition-colors ${active ? "border-accent bg-accent-surface font-medium text-ink" : "border-rule bg-well/60 text-ink-2 hover:border-edge hover:bg-hover hover:text-ink"}`}>
					<span aria-hidden="true" className={active ? "text-accent" : "text-muted"}>▶</span>
					<span className="shrink-0 font-mono text-[11px] text-muted num-tabular">{cueTime}</span><span className="truncate">{cue.label}</span>
				</button>;
			})}
		</nav>}
	</div>;
}