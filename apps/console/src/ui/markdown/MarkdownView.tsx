import {
	ASYNC_BLOCK_BATCH, CHUNK_PARSE_THRESHOLD_BYTES, LEAF_EMBED_HREF_PREFIX, LEAF_MATH_DISPLAY_PREFIX, LEAF_MATH_INLINE_PREFIX, LEAF_REF_HREF_PREFIX, classifyRefKind, collectBlockFootnoteTargets,
	describeRefSource, formatRefLabel, isInternalFootnoteKind, isSafeMarkdownHref, linkDefinitions, normalizeAttachmentIssues, normalizeEscapedNewlines, parseBareLine, parseBareMathBlock,
	parseInlineCodeRef, parseLatexMath, prepareMarkdownAsync, prepareFrozenBlock, prepareMarkdownBlock, prepareStreamingMarkdown, splitMarkdownBlocks, type MarkdownRefKind, type MathNode,
	type PreparedBlock } from "@/core/markdown/index.ts";
import { extractFootnoteDefinitionEntries, extractFootnoteReferences } from "@/core/markdown/block-splitter.ts";
import { slugifyMarkdownHeading } from "@/core/markdown/render.ts";
import { canonicalizeArtifactPath, formatArtifactShortPath, inferFileArtifactKind, isForcedAttachmentPath, isSameArtifactTarget, videoSidecars } from "@/core/state/issue-artifacts.ts";
import { resolveEffectiveTheme } from "@/core/state/platform.ts";
import { formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { readUi, subscribeUi } from "@/core/state/ui-prefs.ts";
import { cx, resolveApiFetchCredentials, resolveApiPathUrl, resolveApiUrl, standaloneDeliverableUrl } from "@/core/state/utils.ts";
import { Check, Copy, CornerDownRight, CornerUpLeft, ExternalLink, Eye, FileText, Film, Hash, Paperclip, Quote, type LucideIcon } from "lucide-react";
import { createContext, createElement, isValidElement, memo, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "../primitives/Dialog.tsx";
import ReactMarkdown, { type Components } from "react-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { remarkBlockCache } from "./remark-block-cache.ts";
import { MarkdownImageLightbox, parseUploadedFileKind, resolveMarkdownDownloadName, UploadedFileLink } from "./AttachmentPreview.tsx";
import { VirtualRowContext } from "./VirtualList.tsx";
import { FootnoteRef, IssueRefLink, type IssueTitleResolver, type RefPreviewLoader } from "./FootnoteRef.tsx";
import { useCopyFeedback } from "../feedback/draft-undo-hooks.ts";
import { useMinuteNow } from "../view-memory.ts";
// ReactMarkdown consumes mdast directly. Register only GFM parsing.
function remarkGfm(this: { data(): object }) {
	const data: {
		micromarkExtensions?: ReturnType<typeof gfm>[];
		fromMarkdownExtensions?: ReturnType<typeof gfmFromMarkdown>[];
	} = this.data();
	(data.micromarkExtensions ??= []).push(gfm());
	(data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}

interface MarkdownViewProps {
	source: string; issueId?: string | null; streaming?: boolean; className?: string; onRefClick?: (refTarget: string) => void;
	loadRecordPreview?: RefPreviewLoader; resolveIssueTitle?: IssueTitleResolver;
	activeArtifactTarget?: string | null; newArtifactTargets?: ReadonlySet<string>; compactArtifactTargets?: ReadonlySet<string>;
	artifactMetaByTarget?: ReadonlyMap<string, { kind: string; updatedAt?: number; fileMtime?: number; title?: string }>;
	bodyUpdatedAt?: number; mobileMode?: boolean;
}

function extractMdastText(node: any): string {
	if (!node || typeof node !== "object") return "";
	if (typeof node.value === "string") return node.value;
	if (Array.isArray(node.children)) return node.children.map(extractMdastText).join("");
	return "";
}
function createHeadingIdPlugin(priorCounts?: ReadonlyMap<string, number>) {
	return () => (tree: any) => {
		const counts = new Map<string, number>(priorCounts);
		const visit = (node: any) => {
			if (!node || typeof node !== "object") return;
			if (node.type === "heading") {
				const base = slugifyMarkdownHeading(extractMdastText(node));
				if (base) {
					const seen = counts.get(base) ?? 0;
					counts.set(base, seen + 1);
					const id = seen === 0 ? base : `${base}-${seen}`;
					const data = (node.data ??= {});
					const hProps = (data.hProperties ??= {});
					if (!hProps.id) hProps.id = id;
				}
			}
			if (Array.isArray(node.children)) for (const child of node.children) visit(child);
		};
		visit(tree);
	};
}
const ATX_HEADING_RE = /^\s{0,3}(?:>\s*)*#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
function stripInlineMarkdownForSlug(text: string): string {
	return text
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/[*_~]+/g, "");
}
function extractRawBlockHeadingSlugs(raw: string): string[] {
	if (!raw.includes("#") && !raw.includes("\n=" ) && !raw.includes("\n-")) return [];
	const lines = raw.split("\n"), slugs: string[] = [];
	let fenceChar = "", fenceLen = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (fenceChar) {
			const trimmed = line.trim();
			if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && trimmed.replaceAll(fenceChar, "").length === 0) { fenceChar = ""; fenceLen = 0; }
			continue;
		}
		const fm = FENCE_OPEN_RE.exec(line);
		if (fm) { fenceChar = fm[1]![0]!; fenceLen = fm[1]!.length; continue; }
		const atx = ATX_HEADING_RE.exec(line);
		if (atx) {
			const slug = slugifyMarkdownHeading(stripInlineMarkdownForSlug(atx[1]!));
			if (slug) slugs.push(slug);
			continue;
		}
		if (i > 0 && /^\s{0,3}(?:=+|-+)\s*$/.test(line) && lines[i - 1]!.trim() && !/^\s{0,3}(?:>|[-*+]|\d+\.)\s/.test(lines[i - 1]!)) {
			const slug = slugifyMarkdownHeading(stripInlineMarkdownForSlug(lines[i - 1]!));
			if (slug) slugs.push(slug);
		}
	}
	return slugs;
}
function computePriorHeadingCounts(blocks: readonly Pick<PreparedBlock, "raw">[]): Array<ReadonlyMap<string, number> | undefined> {
	const counts = new Map<string, number>(), result: Array<ReadonlyMap<string, number> | undefined> = [];
	for (const block of blocks) {
		const slugs = extractRawBlockHeadingSlugs(block.raw);
		if (!slugs.length) { result.push(undefined); continue; }
		const snapshot = new Map<string, number>();
		for (const slug of slugs) {
			const prev = counts.get(slug);
			if (prev) snapshot.set(slug, prev);
		}
		result.push(snapshot.size ? snapshot : undefined);
		for (const slug of slugs) counts.set(slug, (counts.get(slug) ?? 0) + 1);
	}
	return result;
}
function findScopedHashTarget(anchor: HTMLAnchorElement, rawHash: string): Element | null {
	const rawId = rawHash.slice(1);
	if (!rawId) return null;
	let decodedId = rawId;
	try { decodedId = decodeURIComponent(rawId); } catch { /* preserve raw */ }
	const scopeEl = anchor.closest(".prose");
	const findIn = (root: ParentNode | null, id: string): Element | null => {
		if (!root) return null;
		for (const el of root.querySelectorAll("[id]")) if (el.id === id) return el;
		return null;
	};
	return findIn(scopeEl, decodedId)
		?? (decodedId !== rawId ? findIn(scopeEl, rawId) : null)
		?? (typeof document !== "undefined" ? (document.getElementById(decodedId) ?? (decodedId !== rawId ? document.getElementById(rawId) : null)) : null);
}
const DEFAULT_HEADING_PLUGIN = createHeadingIdPlugin();
const STALE_ATTACHMENT_THRESHOLD_MS = 30 * 60 * 1000, REMARK_PLUGINS = [remarkGfm, DEFAULT_HEADING_PLUGIN];
const BLOCK_PLUGINS = [remarkGfm, remarkBlockCache, DEFAULT_HEADING_PLUGIN];
const EMBED_KIND_LABEL: Record<MarkdownRefKind, string> = { issue: "工单", file: "文件", input: "引用输入", record: "关联记录", unknown: "引用" };
const FILE_KIND_DISPLAY: Record<string, string> = { html: "HTML", md: "Markdown", image: "图片", img: "图片", video: "视频", csv: "CSV", pdf: "PDF", binary: "文件", diff: "Diff", txt: "文本", code: "代码" };
interface MarkdownRenderCtxValue extends Pick<MarkdownViewProps, "loadRecordPreview" | "resolveIssueTitle" | "artifactMetaByTarget"> {
	resolveFootnoteOrdinal: (target: string) => number; onRefClickRef: MutableRefObject<((refTarget: string) => void) | undefined>; isCompactViewport: boolean;
}
const MarkdownRenderContext = createContext<MarkdownRenderCtxValue>({ resolveFootnoteOrdinal: () => 1, onRefClickRef: { current: undefined }, isCompactViewport: false });
const InPreContext = createContext(false), InAnchorContext = createContext(false);
const safeUrlTransform = (url: string): string =>
	url.startsWith(LEAF_REF_HREF_PREFIX) || url.startsWith(LEAF_EMBED_HREF_PREFIX) || url.startsWith(LEAF_MATH_INLINE_PREFIX) || url.startsWith(LEAF_MATH_DISPLAY_PREFIX) ? url : isSafeMarkdownHref(url) ? url : "";
function decodeRefTarget(rawTarget: string): string { try { return decodeURIComponent(rawTarget); } catch { return rawTarget; } }
function buildFileNewTabUrl(filePath: string, issueId?: string | null): string | null {
	const clean = filePath.split(/[?#]/)[0]!.trim(), base = `/api/deliverables/${encodeURIComponent(clean)}/1`;
	return /\.(?:html?|mdx?|markdown)$/i.test(clean) ? standaloneDeliverableUrl(resolveApiUrl(base + "/page"), issueId) : isForcedAttachmentPath(clean) ? null : resolveApiUrl(base + "/raw");
}
const extractPlainText = (children: ReactNode): string | null =>
	typeof children === "string" ? children : Array.isArray(children) && children.every((c) => typeof c === "string") ? children.join("") : null;
function extractNodeText(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractNodeText).join("");
	return node && typeof node === "object" && "props" in node ? extractNodeText((node as { props?: { children?: ReactNode } }).props?.children) : "";
}
const renderMathNodes = (nodes: readonly MathNode[], keyPrefix = "m", depth = 0): ReactNode[] => nodes.map((n, i) => renderMathNode(n, `${keyPrefix}-${i}`, depth));
const wrapRow = (nodes: readonly MathNode[], key: string, depth: number): ReactNode =>
	nodes.length === 1 ? renderMathNode(nodes[0]!, key, depth) : createElement("mrow", { key }, renderMathNodes(nodes, key, depth));
function renderMathNode(node: MathNode, key: string, depth = 0): ReactNode {
	if (depth > 36) return createElement("mtext", { key }, "…");
	switch (node.t) {
		case "id": return createElement("mi", { key, ...(node.roman ? { mathvariant: "normal" } : {}) }, node.v);
		case "num": return createElement("mn", { key }, node.v);
		case "op": return createElement("mo", { key }, node.v);
		case "text": return createElement("mtext", { key, ...(node.bold ? { style: { fontWeight: 600 } } : {}) }, node.v);
		case "row": return createElement("mrow", { key }, renderMathNodes(node.body, key, depth + 1));
		case "frac": return createElement("mfrac", { key }, wrapRow(node.num, `${key}n`, depth + 1), wrapRow(node.den, `${key}d`, depth + 1));
		case "sqrt": return node.idx ? createElement("mroot", { key }, wrapRow(node.body, `${key}b`, depth + 1), wrapRow(node.idx, `${key}i`, depth + 1)) : createElement("msqrt", { key }, renderMathNodes(node.body, key, depth + 1));
		case "over": return createElement("mover", { key, accent: "true" }, wrapRow(node.body, `${key}b`, depth + 1), createElement("mo", { key: `${key}a` }, node.accent));
		case "script": {
			const base = renderMathNode(node.base, `${key}b`, depth + 1);
			if (node.sub && node.sup) return createElement(node.limits ? "munderover" : "msubsup", { key }, base, wrapRow(node.sub, `${key}s`, depth + 1), wrapRow(node.sup, `${key}p`, depth + 1));
			if (node.sub) return createElement(node.limits ? "munder" : "msub", { key }, base, wrapRow(node.sub, `${key}s`, depth + 1));
			return createElement(node.limits ? "mover" : "msup", { key }, base, wrapRow(node.sup ?? [], `${key}p`, depth + 1));
		}
		case "matrix": {
			const tbl = createElement("mtable", { key: `${key}t` }, node.rows.map((row, ri) =>
				createElement("mtr", { key: `${key}r${ri}` }, row.map((cell, ci) => createElement("mtd", { key: `${key}c${ci}` }, renderMathNodes(cell, `${key}r${ri}c${ci}`, depth + 1)))),
			));
			return createElement("mrow", { key }, node.open ? createElement("mo", { key: `${key}o` }, node.open) : null, tbl, node.close ? createElement("mo", { key: `${key}x` }, node.close) : null);
		}
	}
}
function MathFormula({ expr, display }: { expr: string; display: boolean }) {
	const ast = useMemo(() => parseLatexMath(expr), [expr]);
	const mode = display ? "display" : "inline";
	return <span data-math={mode} data-math-source={expr} className={`math-${mode}`}>{createElement("math", { display: display ? "block" : "inline", "aria-label": expr }, renderMathNodes(ast))}</span>;
}
function renderInlineRef(ctx: MarkdownRenderCtxValue, opts: { target: string; href: string; kind: MarkdownRefKind; isEmbed: boolean; label?: string }): ReactNode {
	const { target, href, kind, isEmbed, label } = opts;
	if (isInternalFootnoteKind(kind)) {
		const footnote = <FootnoteRef target={target} href={href} kind={kind} ordinal={ctx.resolveFootnoteOrdinal(target)} isEmbed={isEmbed} onRefClick={(t) => ctx.onRefClickRef.current?.(t)} loadRecordPreview={ctx.loadRecordPreview} />;
		const explicitLabel = label && label !== target ? label : undefined;
		return explicitLabel ? <span className="inline-flex items-baseline gap-0.5"><span className="rounded-sm bg-well px-1 py-px text-caption font-medium text-ink-2">{explicitLabel}</span>{footnote}</span> : footnote;
	}
	if (kind === "issue") return <IssueRefLink target={target} href={href} label={label} isEmbed={isEmbed} onRefClick={(t) => ctx.onRefClickRef.current?.(t)} resolveIssueTitle={ctx.resolveIssueTitle} />;
	return null;
}
function renderInlineFileLink(ctx: MarkdownRenderCtxValue, target: string, href: string, kind: MarkdownRefKind, isEmbed: boolean, content: ReactNode): ReactNode {
	const friendlyName = formatRefLabel(target);
	if (isEmbed && kind === "file") {
		const rawText = extractPlainText(content)?.trim(), shortPath = formatArtifactShortPath(target);
		const metaTitle = ctx.artifactMetaByTarget?.get(canonicalizeArtifactPath(target))?.title ?? ctx.artifactMetaByTarget?.get(shortPath)?.title;
		const labelText = (rawText && rawText !== friendlyName ? rawText : metaTitle) || rawText || friendlyName;
		// Leave the suffix in normal inline text so closing punctuation stays with it.
		const chars = Array.from(labelText), tailLength = 12;
		const tipTarget = shortPath && shortPath !== labelText ? `${labelText} · ${shortPath}` : labelText;
		return <a href={href} data-ref={target} data-ref-kind="file" data-ref-embed="inline" data-ref-chip="file"
			title={`预览 ${tipTarget}`} aria-label={`预览 ${tipTarget}`}
			onClick={(event) => { event.preventDefault(); ctx.onRefClickRef.current?.(target); }}
			className="mx-px inline rounded-[5px] border border-rule bg-well/80 px-1 align-baseline text-[0.86em] font-medium leading-tight whitespace-nowrap text-ink no-underline transition-colors hover:border-edge hover:bg-hover">
			<FileText className="mr-0.5 inline size-3 align-[-0.15em] text-muted" aria-hidden="true" />
			{chars.length > tailLength && <span className="inline-flex max-w-[3em]"><span className="truncate">{chars.slice(0, -tailLength).join("")}</span></span>}
			{chars.slice(-tailLength).join("")}
		</a>;
	}
	return <a href={href} data-ref={target} data-ref-kind={kind} data-ref-embed={isEmbed ? "inline" : undefined}
		title={friendlyName}
		onClick={(event) => { event.preventDefault(); ctx.onRefClickRef.current?.(target); }}
		className="inline font-[inherit] text-ink underline decoration-muted/60 decoration-1 underline-offset-[3px] transition-colors hover:decoration-ink">{content}</a>;
}
function MarkdownAnchor(props: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
	const { href = "", children, node: _node, ...rest } = props;
	void _node;
	const ctx = useContext(MarkdownRenderContext), gfm = useContext(GfmContext);
	if (gfm && rest["aria-describedby"] === "footnote-label") rest["aria-describedby"] = gfm.label;
	if (href.startsWith(LEAF_MATH_INLINE_PREFIX)) return <MathFormula expr={decodeRefTarget(href.slice(LEAF_MATH_INLINE_PREFIX.length))} display={false} />;
	if (href.startsWith(LEAF_MATH_DISPLAY_PREFIX)) return <MathFormula expr={decodeRefTarget(href.slice(LEAF_MATH_DISPLAY_PREFIX.length))} display />;
	const isEmbed = href.startsWith(LEAF_EMBED_HREF_PREFIX), isRef = isEmbed || href.startsWith(LEAF_REF_HREF_PREFIX);
	if (isRef) {
		const target = decodeRefTarget(href.slice(isEmbed ? LEAF_EMBED_HREF_PREFIX.length : LEAF_REF_HREF_PREFIX.length));
		const kind = classifyRefKind(target);
		const rawLabel = extractPlainText(children);
		const rendered = renderInlineRef(ctx, { target, href, kind, isEmbed, label: isInternalFootnoteKind(kind) ? rawLabel?.trim() : (rawLabel ?? undefined) });
		if (rendered) return rendered;
		return <InAnchorContext.Provider value={true}>{renderInlineFileLink(ctx, target, href, kind, isEmbed, children)}</InAnchorContext.Provider>;
	}
	if (!href || !isSafeMarkdownHref(href)) return <span>{children}</span>;
	if (href.startsWith("#")) {
		if ("data-footnote-backref" in rest) {
			const extra = Array.isArray(children) ? children.filter((c) => typeof c !== "string") : null;
			return <InAnchorContext.Provider value={true}><a href={href} {...rest} className={cx(rest.className, "ml-0.5 inline-flex items-baseline gap-0.5 align-baseline text-muted no-underline hover:text-ink")}><CornerUpLeft className="size-[0.85em] shrink-0 self-center" aria-hidden="true" />{extra}</a></InAnchorContext.Provider>;
		}
		if ("data-footnote-ref" in rest) return <InAnchorContext.Provider value={true}><a href={href} {...rest}>{children}</a></InAnchorContext.Provider>;
		const handleHashClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
			rest.onClick?.(event);
			if (event.defaultPrevented) return;
			const target = findScopedHashTarget(event.currentTarget, href);
			if (target) {
				event.preventDefault();
				target.scrollIntoView?.({ behavior: "smooth", block: "start" });
			}
		};
		return <InAnchorContext.Provider value={true}><a href={href} {...rest} onClick={handleHashClick}>{children}</a></InAnchorContext.Provider>;
	}
	const rawLabel = (extractPlainText(children) ?? extractNodeText(children)).trim();
	const uploadKind = rawLabel ? parseUploadedFileKind(href, rawLabel) : null;
	if (uploadKind) return <UploadedFileLink href={href} label={rawLabel} kind={uploadKind} onRefClick={target => ctx.onRefClickRef.current?.(target)}
		renderMarkdown={(src, openRef) => <MarkdownView source={normalizeAttachmentIssues(src)} onRefClick={openRef} />} />;
	const resolvedHref = resolveApiPathUrl(href), downloadName = resolveMarkdownDownloadName(resolvedHref, rawLabel);
	if (downloadName !== null) return <InAnchorContext.Provider value={true}><a href={resolvedHref} download={downloadName} {...rest}>{children}</a></InAnchorContext.Provider>;
	return <InAnchorContext.Provider value={true}><a href={resolvedHref} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a></InAnchorContext.Provider>;
}
function readMermaidThemeKey(): string {
	const ds = typeof document !== "undefined" ? document.documentElement.dataset : undefined, attr = ds?.theme;
	const effective = attr === "dark" || attr === "light" ? attr : resolveEffectiveTheme(readUi("theme"));
	return `${effective}:${ds?.skin || readUi("skin")}:${attr ?? ""}`;
}
function useMermaidThemeKey(): string {
	const [key, setKey] = useState(readMermaidThemeKey);
	useEffect(() => {
		const sync = () => setKey(readMermaidThemeKey());
		sync();
		const unsub = subscribeUi(sync), mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
		mq?.addEventListener?.("change", sync);
		return () => { unsub(); mq?.removeEventListener?.("change", sync); };
	}, []);
	return key;
}
function MermaidDiagram({ source, children }: { source: string; children: ReactNode }) {
	const [url, setUrl] = useState(""), [reservedHeight, setReservedHeight] = useState<number>(), [zoomed, setZoomed] = useState(false), [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver !== "function"), themeKey = useMermaidThemeKey();
	const frameRef = useRef<HTMLDivElement>(null), previousSource = useRef(source);
	useEffect(() => {
		const frame = frameRef.current;
		if (!frame || typeof IntersectionObserver !== "function") return;
		const observer = new IntersectionObserver(([entry]) => {
			if (entry) setNearViewport(entry.isIntersecting);
		}, { rootMargin: "256px" });
		observer.observe(frame);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (!nearViewport) return;
		const sourceChanged = previousSource.current !== source;
		if (sourceChanged) {
			const height = frameRef.current ? Math.ceil(frameRef.current.getBoundingClientRect().height) : 0;
			setReservedHeight(height > 0 ? height : undefined);
			previousSource.current = source;
			setUrl("");
		}
		// Bound layout work on the main thread. Keep source for oversized or unsupported diagrams.
		if (source.length > 16_384 || source.split(/\r\n|\r|\n|;|-->|==>|-\.->/).length > 256) {
			setUrl("");
			setReservedHeight(undefined);
			return;
		}
		let cancelled = false;
		void import("beautiful-mermaid").then(async ({ DEFAULTS, THEMES, renderMermaid }) => {
			if (cancelled) return;
			const root = typeof document !== "undefined" ? document.documentElement : null, attr = root?.dataset.theme;
			const effective = attr === "dark" || attr === "light" ? attr : resolveEffectiveTheme(readUi("theme"));
			const base = (effective === "dark" ? THEMES["zinc-dark"] : undefined) ?? DEFAULTS;
			const cs = root && (attr === effective || (!attr && effective === "light")) && typeof getComputedStyle === "function" ? getComputedStyle(root) : null;
			const pick = (k: string) => cs?.getPropertyValue(k).trim() || "";
			const bg = pick("--well") || pick("--sheet") || base.bg, fg = pick("--ink") || base.fg;
			const surface = pick("--sheet"), accent = pick("--accent"), muted = pick("--muted");
			// Dagre renderer expects one statement per line and reads A-- in A-->B as an id.
			const input = /^\s*(?:graph|flowchart)\s/i.test(source)
				? source.replace(/"[^"\n]*"|\[[^[\]\n]*\]|\([^()\n]*\)|\{[^{}\n]*\}|;|-->/g,
					token => token === ";" ? "\n" : token === "-->" ? " -->" : token)
				: source;
			const svg = await renderMermaid(input, {
				bg, fg, ...(surface ? { surface } : {}), ...(accent ? { accent } : {}), ...(muted ? { muted } : {}),
				line: "color-mix(in srgb, var(--fg) 42%, var(--bg))", border: "color-mix(in srgb, var(--fg) 26%, var(--bg))",
			});
			// Keep untrusted SVG out of the document and omit the renderer's remote font imports.
			if (!cancelled) {
				if (svg.includes("<text ")) {
					setUrl("data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg.replace(/^\s*@import url\(.+$/gm, "")));
				} else {
					setUrl("");
					setReservedHeight(undefined);
				}
			}
		}).catch(() => {
			if (!cancelled) {
				setUrl("");
				setReservedHeight(undefined);
			}
		});
		return () => { cancelled = true; };
	}, [source, themeKey, nearViewport]);
	const handleSvgLoad = (event: SyntheticEvent<HTMLImageElement>) => {
		const rectHeight = Math.ceil(event.currentTarget.getBoundingClientRect().height);
		const naturalHeight = Math.ceil(event.currentTarget.naturalHeight || 0);
		const measured = rectHeight > 0 ? rectHeight : naturalHeight;
		setReservedHeight(measured > 0 ? measured : undefined);
	};
	const rendered = url ? (
		<button type="button" aria-label="Mermaid 图表" onClick={() => setZoomed(true)} className="block w-full cursor-zoom-in text-left">
			<div className="overflow-x-auto">
				<img
					className="mx-auto max-w-none!"
					src={url}
					alt="Mermaid 图表"
					onLoad={handleSvgLoad}
					onError={() => { setUrl(""); setReservedHeight(undefined); }}
				/>
			</div>
		</button>
	) : children;
	return (
		<div ref={frameRef} style={reservedHeight ? { minHeight: reservedHeight } : undefined}>
			{rendered}
			{zoomed && url && createPortal(
				<Dialog open onClose={() => setZoomed(false)} title="架构图预览" aria-label="架构图预览" closeLabel="关闭预览" initialFocus="close"
					data-mermaid-lightbox="" className="[--container-dialog:100vw]" bodyClassName="bg-well p-0"
					onKeyDown={event => {
						if (event.key !== "Escape") return;
						event.preventDefault();
						event.stopPropagation();
						setZoomed(false);
					}}>
					<img src={url} alt="Mermaid 图表" className="max-h-[calc(100dvh-112px)] w-full object-contain" />
				</Dialog>, document.body,
			)}
		</div>
	);
}
function MarkdownPre({ children, node: _node, ...rest }: ComponentPropsWithoutRef<"pre"> & { node?: unknown }) {
	void _node;
	const { copyState, copy } = useCopyFeedback();
	const language = isValidElement<{ className?: string }>(children) ? children.props.className?.match(/\blanguage-(\S+)/)?.[1] : undefined;
	const label = copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制代码";
	const code = <InPreContext.Provider value={true}><pre {...rest} className={cx("m-0 border-0", language ? "pt-1.5" : "mr-10")}>{children}</pre></InPreContext.Provider>;
	const source = language?.toLowerCase() === "mermaid" ? extractNodeText(children) : "";
	const copyButton = <button type="button" aria-live="polite" aria-label={label} onClick={() => void copy(extractNodeText(children).replace(/\n$/, ""))}
		className={cx("inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 transition-opacity hover:bg-hover hover:text-ink",
			copyState === "idle" && "pointer-fine:opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100", copyState === "error" && "text-danger")}>
		{copyState === "copied" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{language && <span>{label}</span>}
	</button>;
	return <div className="group/code relative my-[0.6em] rounded-sm border border-rule bg-well">
		{language ? <div data-touch-compact="" className="sticky -top-1 z-[1] flex items-center justify-between gap-2 rounded-t-sm border-b border-rule bg-well px-2 py-1 text-caption text-muted select-none">
			<span className="truncate pl-1 font-mono">{language}</span>{copyButton}
		</div> : <div data-touch-compact="" className="absolute right-1 top-1 z-[1] flex text-muted">{copyButton}</div>}
		{source ? <MermaidDiagram source={source}>{code}</MermaidDiagram> : code}
	</div>;
}
function MarkdownCode({ children, node: _node, ...rest }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) {
	void _node;
	const inPre = useContext(InPreContext), inAnchor = useContext(InAnchorContext), ctx = useContext(MarkdownRenderContext);
	if (!inPre && !inAnchor) {
		const rawText = extractPlainText(children), parsed = rawText ? parseInlineCodeRef(rawText) : null;
		if (parsed) {
			const href = `${parsed.embed ? LEAF_EMBED_HREF_PREFIX : LEAF_REF_HREF_PREFIX}${encodeURIComponent(parsed.target)}`;
			const rendered = renderInlineRef(ctx, { target: parsed.target, href, kind: parsed.kind, isEmbed: parsed.embed, label: parsed.kind === "issue" ? parsed.alias : undefined });
			if (rendered) return rendered;
			if (parsed.kind === "file" && parsed.embed) return renderInlineFileLink(ctx, parsed.target, href, "file", true, formatRefLabel(parsed.target));
		}
	}
	return <code {...rest}>{children}</code>;
}
function MarkdownImg({ node: _node, ...rest }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
	void _node;
	const inAnchor = useContext(InAnchorContext);
	return <MarkdownImageLightbox inAnchor={inAnchor} {...rest} />;
}
const MARKDOWN_COMPONENTS: Components = {
	a: MarkdownAnchor, pre: MarkdownPre, code: MarkdownCode, img: MarkdownImg,
		table: ({ children }) => <div className="markdown-table-scroll"><table>{children}</table></div>,
};
function VideoEmbedThumb({ target }: { target: string }) {
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		const clean = target.split(/[?#]/)[0]!.trim();
		if (!/\.(mp4|webm|mov)$/i.test(clean) || typeof fetch !== "function") return;
		const raw = (path: string) => resolveApiUrl(`/api/deliverables/${encodeURIComponent(path)}/1/raw`);
		const video = raw(clean), ctrl = new AbortController();
		void fetch(video, { method: "HEAD", credentials: resolveApiFetchCredentials(video), signal: ctrl.signal }).then(res => {
			if (res.ok && !ctrl.signal.aborted && videoSidecars(res.headers)?.includes("poster.webp")) setUrl(raw(clean.replace(/\.[^.]+$/, ".poster.webp")));
		}).catch(() => {});
		return () => ctrl.abort();
	}, [target]);
	if (!url) return <Film className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />;
	return <span data-video-embed-thumb="" className="relative h-[54px] w-[88px] shrink-0 overflow-hidden rounded-sm border border-rule bg-sheet">
		<img loading="lazy" src={url} alt="" onError={() => setUrl(undefined)} className="size-full object-cover" />
		<span aria-hidden="true" className="pointer-events-none absolute right-1 bottom-1 inline-flex size-4 items-center justify-center rounded-pill bg-scrim text-[9px] leading-none text-sig-ink">▶</span>
	</span>;
}
const EMBED_ACTION_BASE = "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-sm px-2 text-caption whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
const EMBED_KIND_ICON: Record<MarkdownRefKind, LucideIcon> = { issue: Hash, file: Paperclip, input: Quote, record: CornerDownRight, unknown: FileText };
function EmbedCardIcon({ kind }: { kind: MarkdownRefKind }) { const Icon = EMBED_KIND_ICON[kind] ?? FileText; return <Icon className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />; }
interface FootnoteReferenceInfo { id: string; ordinal: number; occurrence: number; }
type FootnoteRenderMode = "body" | "footer";
function createFootnoteAdapter(mode: FootnoteRenderMode, scope: string, refs: readonly FootnoteReferenceInfo[]) {
	let cursor = 0;
	const plugin = () => (tree: any) => {
		if (mode !== "body") return;
		const prune = (node: any) => {
			if (!Array.isArray(node?.children)) return;
			node.children = node.children.filter((child: any) => child?.type !== "footnoteDefinition");
			for (const child of node.children) prune(child);
		};
		prune(tree);
	};
	const footnoteReference = (state: any, node: any) => {
		const id = String(node.identifier ?? "").trim().toLowerCase(), info = refs[cursor++];
		const safeId = encodeURI(id).replace(/%25([A-Fa-f0-9]{2})/g, "%$1"), ordinal = info?.id === id ? info.ordinal : (info?.ordinal ?? 1), occurrence = info?.id === id ? info.occurrence : 1;
		const upper = id.toUpperCase();
		if (mode === "footer") {
			if (!state.footnoteOrder.includes(upper)) state.footnoteOrder.push(upper);
			state.footnoteCounts.set(upper, (state.footnoteCounts.get(upper) ?? 0) + 1);
			return { type: "text", value: "" };
		}
		return {
			type: "element", tagName: "sup", properties: {}, children: [{
				type: "element", tagName: "a",
				properties: {
					href: `#${scope}fn-${safeId}`,
					id: `${scope}fnref-${safeId}${occurrence > 1 ? `-${occurrence}` : ""}`,
					dataFootnoteRef: true,
					ariaDescribedBy: [`${scope}-footnote-label`],
				},
				children: [{ type: "text", value: String(ordinal) }],
			}],
		};
	};
	return { plugin, footnoteReference };
}
const OFFSCREEN_BLOCK_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 120px" };
const INTERNAL_FOOTNOTE_CANDIDATE_RE = /\[\[|`\s*(?:(?:input|message|note|tool|agent|round|ev|event|trace)\d|inbox:|body:I\d|note[:_-]|mem[-_]|cli-history-)/i;
const EMPTY_FOOTNOTE_META = {
	definitions: "",
	refsByBlock: new Map<string, FootnoteReferenceInfo[]>(),
	footerRefs: [] as FootnoteReferenceInfo[],
};
interface FrozenBlockProps extends Pick<MarkdownViewProps, "issueId" | "activeArtifactTarget" | "newArtifactTargets" | "compactArtifactTargets" | "bodyUpdatedAt" | "artifactMetaByTarget"> {
	raw: string; definitions: string; preparedSource?: string; onRefClickRef: MarkdownRenderCtxValue["onRefClickRef"];
	scope?: string; footnoteScope?: string; footnoteMode?: FootnoteRenderMode; footnoteDefinitions?: string; footnoteRefs?: readonly FootnoteReferenceInfo[];
	priorHeadingCounts?: ReadonlyMap<string, number>; isCompactViewport: boolean; now: number; offscreen?: boolean;
}
const GfmContext = createContext<{ props: FrozenBlockProps; lines: string[]; label: string } | null>(null);
const GFM_COMPONENTS: Components = {
	...MARKDOWN_COMPONENTS,
	h2: function Heading({ children, className, id }) {
		const { label } = useContext(GfmContext)!;
		return <h2 className={className} id={id === "footnote-label" ? label : id}>{children}</h2>;
	},
	p: function Paragraph({ node, children }) {
		const { lines, props } = useContext(GfmContext)!, pos = node?.position;
		const line = node?.children.length === 1 && pos && pos.start.column === 1 && pos.start.line === pos.end.line && lines[pos.start.line - 1];
		return line && parseBareLine(line)?.embed ? <FrozenBlockView {...props} scope={undefined} raw={line} preparedSource={undefined} /> : <p>{children}</p>;
	},
};
// Selection, badges and relative times change even on hidden panes. Parse
// only when the block's inputs change. Links and code inside this boundary
// still receive the current MarkdownRenderContext and GfmContext.
type ParsedBlockProps = Pick<FrozenBlockProps, "scope" | "footnoteScope" | "footnoteMode" | "footnoteRefs" | "priorHeadingCounts"> & { source: string };
const ParsedBlock = memo(function ParsedBlock({ source, scope, footnoteScope, footnoteMode, footnoteRefs, priorHeadingCounts }: ParsedBlockProps) {
	const adapter = footnoteMode && footnoteScope ? createFootnoteAdapter(footnoteMode, footnoteScope, footnoteRefs ?? []) : null;
	const headingPlugin = useMemo(() => (priorHeadingCounts ? createHeadingIdPlugin(priorHeadingCounts) : DEFAULT_HEADING_PLUGIN), [priorHeadingCounts]);
	const remarkPlugins = useMemo(() => (adapter ? [remarkGfm, remarkBlockCache, headingPlugin, adapter.plugin] : priorHeadingCounts ? [remarkGfm, remarkBlockCache, headingPlugin] : BLOCK_PLUGINS), [adapter, headingPlugin, priorHeadingCounts]);
	const remarkRehypeOptions = {
		...(scope ? { clobberPrefix: scope } : {}),
		...(adapter ? { handlers: { footnoteReference: adapter.footnoteReference } } : {}),
	};
	return <ReactMarkdown remarkPlugins={remarkPlugins} remarkRehypeOptions={remarkRehypeOptions as any} urlTransform={safeUrlTransform} components={scope ? GFM_COMPONENTS : MARKDOWN_COMPONENTS}>{source}</ReactMarkdown>;
});
const FrozenBlockView = memo(function FrozenBlockView(props: FrozenBlockProps) {
	const { raw, preparedSource, definitions, onRefClickRef, activeArtifactTarget, newArtifactTargets, compactArtifactTargets, bodyUpdatedAt, artifactMetaByTarget, isCompactViewport, now, scope, footnoteScope, footnoteMode, footnoteDefinitions, footnoteRefs, priorHeadingCounts, offscreen } = props;
	const blockStyle = offscreen ? OFFSCREEN_BLOCK_STYLE : undefined;
	const bareEmbed = useMemo(() => { const m = parseBareLine(raw); return m?.embed ? m : null; }, [raw]);
	const bareMath = useMemo(() => (bareEmbed ? null : parseBareMathBlock(raw)), [bareEmbed, raw]);
	const markdown = useMemo(() => (bareEmbed || bareMath ? "" : preparedSource !== undefined ? preparedSource : prepareMarkdownBlock(raw)), [bareEmbed, bareMath, raw, preparedSource]);
	if (bareMath) return <div data-math-block="" style={blockStyle}><MathFormula expr={bareMath} display /></div>;
	if (bareEmbed) {
		const isInternalRecord = isInternalFootnoteKind(bareEmbed.kind), isFileEmbed = bareEmbed.kind === "file", isArtifactEmbed = bareEmbed.kind !== "issue";
		const canonTarget = canonicalizeArtifactPath(bareEmbed.target), shortPath = isFileEmbed ? formatArtifactShortPath(bareEmbed.target) : "";
		const meta = isFileEmbed ? (artifactMetaByTarget?.get(canonTarget) ?? (shortPath ? artifactMetaByTarget?.get(shortPath) : undefined)) : undefined;
		const fileName = isFileEmbed ? formatRefLabel(bareEmbed.target) : "";
		const label = isInternalRecord ? bareEmbed.alias || describeRefSource(bareEmbed.target) : isFileEmbed ? (bareEmbed.alias?.trim() || meta?.title?.trim() || fileName) : formatRefLabel(bareEmbed.raw, bareEmbed.alias);
		const kindKey = meta?.kind ?? (isFileEmbed ? inferFileArtifactKind(bareEmbed.target) : "");
		const kindLabel = isFileEmbed ? (FILE_KIND_DISPLAY[kindKey] ?? (kindKey ? kindKey.toUpperCase() : "文件")) : "";
		const displayUpdatedAt = meta?.updatedAt ?? meta?.fileMtime;
		const updatedPart = displayUpdatedAt ? `更新于 ${formatRelativeTime(displayUpdatedAt, now || undefined)}` : "";
		const versionRel = shortPath.replace(/^(?:deliverables\/I\d+|deliver)\//i, "");
		const fileSub = isFileEmbed ? (label !== fileName ? [versionRel || fileName, kindLabel, updatedPart] : [kindLabel, updatedPart, shortPath !== fileName ? shortPath : ""]).filter(Boolean).join(" · ") : null;
		const isSafeNonPathSub = !isFileEmbed && !isInternalRecord && bareEmbed.target !== label && !bareEmbed.target.startsWith("/") && !bareEmbed.target.includes(":~/");
		const subtitle = fileSub ?? (isSafeNonPathSub ? bareEmbed.target : null), cardTitle = isFileEmbed && shortPath && shortPath !== label ? `${label} · ${shortPath}` : label;
		const isCompactDuplicate = isFileEmbed && Boolean(compactArtifactTargets && compactArtifactTargets.size > 0 && (compactArtifactTargets.has(canonTarget) || (shortPath && compactArtifactTargets.has(shortPath))));
		if (isCompactDuplicate) {
			return <div data-ref-embed-compact={bareEmbed.target} style={blockStyle} className="my-1.5 flex items-center">
				<button type="button" data-ref={bareEmbed.target} data-ref-kind="file" data-ref-embed="compact" data-ref-chip="file" title={`查看正文已附交付物：${cardTitle}`} onClick={() => onRefClickRef.current?.(bareEmbed.target)}
					className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[6px] border border-rule bg-well/70 px-2 py-1 text-caption text-ink-2 transition-colors hover:border-edge hover:bg-hover hover:text-ink">
					{kindKey === "video" ? <Film className="size-3 shrink-0 text-muted" aria-hidden="true" /> : <Paperclip className="size-3 shrink-0 text-muted" aria-hidden="true" />}<span className="truncate font-medium text-ink">{label}</span><span className="shrink-0 text-[11px] text-muted">· 正文已附，点击查看</span>
				</button>
			</div>;
		}
		const isStaleBeforeBody = Boolean(isFileEmbed && bodyUpdatedAt && meta?.fileMtime && bodyUpdatedAt - meta.fileMtime > STALE_ATTACHMENT_THRESHOLD_MS);
		const newTabUrl = isFileEmbed ? buildFileNewTabUrl(bareEmbed.target, props.issueId) : null, isOpenInPane = isArtifactEmbed && isSameArtifactTarget(activeArtifactTarget, canonTarget);
		const isNewTarget = isFileEmbed && Boolean(newArtifactTargets?.has(canonTarget)), openLabel = isCompactViewport ? "打开预览" : "预览";
		const viewingLabel = <><Eye className="size-3.5 shrink-0" aria-hidden="true" />预览中</>;
		return (
			<div data-ref-embed-card={bareEmbed.target} data-touch-compact="" style={blockStyle} className="my-2 flex flex-wrap items-center gap-2 py-2.5">
				<button type="button" data-ref={bareEmbed.target} data-ref-kind={bareEmbed.kind} data-ref-embed="card" title={cardTitle} onClick={() => onRefClickRef.current?.(bareEmbed.target)} className="flex min-w-[min(9rem,100%)] flex-1 basis-[9rem] items-center gap-2.5 text-left">
					{isFileEmbed && kindKey === "video" ? <VideoEmbedThumb key={bareEmbed.target} target={bareEmbed.target} /> : <EmbedCardIcon kind={bareEmbed.kind} />}
					<span className="min-w-0 flex-1">
						<span className="flex flex-wrap items-center gap-1.5">
							<span className="truncate text-meta font-medium text-ink">{label}</span>
							{isNewTarget && <span data-ref-embed-new={bareEmbed.target} className="shrink-0 text-caption text-live-ink">新</span>}
							{isStaleBeforeBody && <span data-ref-embed-stale={bareEmbed.target} title={`文件最后修改于 ${formatShortMonthDayTime(meta!.fileMtime!, now || undefined)}，早于正文更新超过 30 分钟`} className="shrink-0 text-caption text-warn-ink">早于正文更新</span>}
						</span>
						{subtitle && <span className="block truncate text-caption text-muted">{subtitle}</span>}
					</span>
				</button>
				<div data-ref-embed-actions="" className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
					{isArtifactEmbed ? <>
						<button type="button" data-ref-action="open-pane" data-ref-target={bareEmbed.target} data-ref-open-state={isOpenInPane ? "open" : "closed"} aria-current={isOpenInPane ? "true" : undefined}
							title={isOpenInPane ? "预览中" : `${openLabel} ${label}`} onClick={() => onRefClickRef.current?.(bareEmbed.target)}
							className={isOpenInPane ? `${EMBED_ACTION_BASE} bg-selected text-muted` : `${EMBED_ACTION_BASE} text-ink-2 hover:bg-hover hover:text-ink`}>
							{isOpenInPane ? viewingLabel : <><Eye className="size-3.5 shrink-0" aria-hidden="true" /><span>{openLabel}</span></>}
						</button>
						{newTabUrl &&
							<a href={newTabUrl} target="_blank" rel="noopener noreferrer" data-ref-action="open-tab" title="新标签页打开" data-ref-target={bareEmbed.target} className={`${EMBED_ACTION_BASE} text-muted no-underline hover:bg-hover hover:text-ink`}>
								<ExternalLink className="size-3.5 shrink-0" aria-hidden="true" /><span>新标签页打开</span>
							</a>}
					</> : <span className="shrink-0 rounded-sm border border-rule bg-sheet px-1.5 py-0.5 text-caption text-muted">{EMBED_KIND_LABEL[bareEmbed.kind]}</span>}
				</div>
			</div>
		);
	}
	if (!markdown) return null;
	const sourceWithFootnotes = footnoteMode === "body" && footnoteDefinitions ? `${definitions + markdown}\n\n${footnoteDefinitions}`
		: footnoteMode === "footer" && footnoteRefs?.length ? `${definitions + markdown}\n\n${footnoteRefs.map((ref) => `[^${ref.id}]`).join("\n\n")}`
		: definitions + markdown;
	const content = <ParsedBlock source={sourceWithFootnotes} scope={scope} footnoteScope={footnoteScope}
		footnoteMode={footnoteMode} footnoteRefs={footnoteRefs} priorHeadingCounts={priorHeadingCounts} />;
	return <div style={blockStyle}>{scope ? <GfmContext.Provider value={{ props, lines: raw.split("\n"), label: scope + "-footnote-label" }}>{content}</GfmContext.Provider> : content}</div>;
});
export function MarkdownView({
	source, issueId, streaming = false, className = "", onRefClick, loadRecordPreview, resolveIssueTitle,
	activeArtifactTarget = null, newArtifactTargets, compactArtifactTargets, bodyUpdatedAt, artifactMetaByTarget, mobileMode,
}: MarkdownViewProps) {
	const virtualized = useContext(VirtualRowContext);
	const isCompactViewport = mobileMode ?? (typeof window !== "undefined" && Boolean(window.matchMedia?.("(max-width: 767.98px)")?.matches));
	const scope = useId(), minuteNow = useMinuteNow(), embedNow = artifactMetaByTarget && artifactMetaByTarget.size > 0 ? minuteNow : 0;
	const normalizedSource = useMemo(() => (streaming ? source : normalizeEscapedNewlines(source)), [source, streaming]);
	const isLarge = !streaming && normalizedSource.length > CHUNK_PARSE_THRESHOLD_BYTES;
	const allRawBlocks = useMemo(() => (streaming ? null : splitMarkdownBlocks(normalizedSource, false).frozen), [streaming, normalizedSource]);
	const initialLarge = useMemo(() => {
		if (!isLarge || !allRawBlocks) return undefined;
		const initial = allRawBlocks.slice(0, ASYNC_BLOCK_BATCH);
		const promotedIndices = new Set<number>(initial.map((block) => block.index));
		const footnotes = allRawBlocks.find((block) => block.id.startsWith("footnotes-"));
		if (footnotes) {
			const knownIds = new Set(extractFootnoteDefinitionEntries(normalizedSource).map((entry) => entry.id));
			if (!promotedIndices.has(footnotes.index)) {
				initial.push(footnotes);
				promotedIndices.add(footnotes.index);
			}
			for (const block of allRawBlocks) {
				if (promotedIndices.has(block.index)) continue;
				if (block.raw.includes("[^") && extractFootnoteReferences(block.raw).some((id) => knownIds.has(id))) {
					initial.push(block);
					promotedIndices.add(block.index);
				}
			}
			initial.sort((a, b) => a.index - b.index);
		}
		return { blocks: initial.map(prepareFrozenBlock), promotedIndices };
	}, [isLarge, allRawBlocks, normalizedSource]);
	const [progressiveState, setProgressiveState] = useState<{ source: string; extra: PreparedBlock[] } | null>(null);
	const streamCacheRef = useRef<Map<string, PreparedBlock>>(new Map()), prevStreamSourceRef = useRef(""), onRefClickRef = useRef(onRefClick);
	const footnoteStateRef = useRef({ streaming: false, frozenCount: 0, lastId: "", lastRaw: "", frozen: new Map<string, number>(), effective: new Map<string, number>(), epoch: 0 });
	useEffect(() => { onRefClickRef.current = onRefClick; }, [onRefClick]);
	useEffect(() => { if (!streaming) { streamCacheRef.current.clear(); prevStreamSourceRef.current = ""; } }, [streaming]);
	useEffect(() => {
		if (!isLarge || !allRawBlocks || !initialLarge || allRawBlocks.length <= initialLarge.blocks.length) { setProgressiveState(null); return; }
		let cancelled = false;
		setProgressiveState({ source: normalizedSource, extra: [] });
		void prepareMarkdownAsync(normalizedSource, {
			frozen: allRawBlocks, startIndex: ASYNC_BLOCK_BATCH, skipRefs: true, isCancelled: () => cancelled,
			onBatch: batch => {
				const fresh = batch.filter((block) => !initialLarge.promotedIndices.has(block.index));
				if (!fresh.length) return;
				setProgressiveState(prev => prev?.source === normalizedSource ? { source: normalizedSource, extra: [...prev.extra, ...fresh] } : prev);
			},
		}).catch(() => { /* ignore */ });
		return () => { cancelled = true; };
	}, [isLarge, allRawBlocks, initialLarge, normalizedSource]);
	const rendered = useMemo(() => {
		if (streaming) {
			const prev = prevStreamSourceRef.current, streamReset = Boolean(prev && !normalizedSource.startsWith(prev));
			if (streamReset) streamCacheRef.current.clear();
			prevStreamSourceRef.current = normalizedSource;
			const stream = prepareStreamingMarkdown(normalizedSource, streamCacheRef.current);
			return { blocks: stream.frozen, activeTailRaw: stream.activeTailRaw, activeSource: stream.activeTailSource, hasMore: false, streamReset };
		}
		if (isLarge && initialLarge) {
			const extra = progressiveState && progressiveState.source === normalizedSource ? progressiveState.extra : [];
			const blocks = extra.length > 0 ? [...initialLarge.blocks, ...extra].sort((a, b) => a.index - b.index) : initialLarge.blocks;
			return { blocks, activeTailRaw: "", activeSource: "", hasMore: Boolean(allRawBlocks && blocks.length < allRawBlocks.length), streamReset: false };
		}
		const blocks = (allRawBlocks ?? []).map((b) => ({ id: b.id, index: b.index, raw: b.raw, source: undefined as string | undefined }));
		return { blocks, activeTailRaw: "", activeSource: "", hasMore: false, streamReset: false };
	}, [streaming, isLarge, initialLarge, progressiveState, allRawBlocks, normalizedSource]);
	const streamBlocks = streaming ? rendered.blocks : null, streamTailRaw = streaming ? rendered.activeTailRaw : "", streamReset = streaming ? rendered.streamReset : false;
	const rawBlocks = allRawBlocks ?? rendered.blocks;
	const footnoteMeta = useMemo(() => {
		if (!normalizedSource.includes("[^")) return EMPTY_FOOTNOTE_META;
		const entries = extractFootnoteDefinitionEntries(normalizedSource);
		if (!entries.length) return EMPTY_FOOTNOTE_META;
		const definitions = entries.map((entry) => entry.raw).join("\n\n"), known = new Set(entries.map((entry) => entry.id));
		const order: string[] = [], counts = new Map<string, number>(), refsByBlock = new Map<string, FootnoteReferenceInfo[]>();
		const blocksForFootnotes = allRawBlocks ?? rendered.blocks;
		for (const block of blocksForFootnotes) {
			if (block.id.startsWith("footnotes-")) continue;
			const refs: FootnoteReferenceInfo[] = [];
			for (const id of extractFootnoteReferences(block.raw)) {
				if (!known.has(id)) continue;
				if (!order.includes(id)) order.push(id);
				const occurrence = (counts.get(id) ?? 0) + 1;
				counts.set(id, occurrence);
				refs.push({ id, ordinal: order.indexOf(id) + 1, occurrence });
			}
			if (refs.length) refsByBlock.set(block.id, refs);
		}
		const footerRefs = order.flatMap((id) => Array.from({ length: counts.get(id) ?? 0 }, (_, index) => ({ id, ordinal: order.indexOf(id) + 1, occurrence: index + 1 })));
		return { definitions, refsByBlock, footerRefs };
	}, [normalizedSource, allRawBlocks, rendered.blocks]);
	const definitions = useMemo(() => linkDefinitions(normalizedSource, rawBlocks, streamTailRaw), [normalizedSource, rawBlocks, streamTailRaw]);
	const priorHeadingCountsByIndex = useMemo(() => computePriorHeadingCounts(rawBlocks), [rawBlocks]);
	const footnoteEpoch = useMemo(() => {
		const st = footnoteStateRef.current, prevFrozen = st.frozen;
		const addTargets = (map: Map<string, number>, raw: string) => { for (const t of collectBlockFootnoteTargets(raw)) if (!map.has(t)) map.set(t, map.size + 1); };
		const hasShift = (next: Map<string, number>) => { for (const [k, v] of prevFrozen) if (next.get(k) !== v) return true; return false; };
		let nextFrozen: Map<string, number>, shifted = false;
		if (streaming && streamBlocks) {
			const canExtend = st.streaming && !streamReset && streamBlocks.length >= st.frozenCount
				&& (st.frozenCount === 0 || (streamBlocks[st.frozenCount - 1]?.id === st.lastId && streamBlocks[st.frozenCount - 1]?.raw === st.lastRaw));
			if (canExtend) {
				nextFrozen = prevFrozen;
				for (let i = st.frozenCount; i < streamBlocks.length; i++) addTargets(nextFrozen, streamBlocks[i]!.raw);
			} else {
				nextFrozen = new Map();
				for (const b of streamBlocks) addTargets(nextFrozen, b.raw);
				shifted = hasShift(nextFrozen);
			}
			const last = streamBlocks[streamBlocks.length - 1];
			Object.assign(st, { streaming: true, frozenCount: streamBlocks.length, lastId: last?.id ?? "", lastRaw: last?.raw ?? "", frozen: nextFrozen });
			const tailTargets = streamTailRaw ? collectBlockFootnoteTargets(streamTailRaw) : [];
			st.effective = tailTargets.length === 0 ? nextFrozen : (() => { const m = new Map(nextFrozen); for (const t of tailTargets) if (!m.has(t)) m.set(t, m.size + 1); return m; })();
		} else {
			nextFrozen = new Map();
			if (INTERNAL_FOOTNOTE_CANDIDATE_RE.test(normalizedSource)) {
				for (const b of allRawBlocks ?? []) addTargets(nextFrozen, b.raw);
			}
			shifted = hasShift(nextFrozen);
			const last = allRawBlocks?.[allRawBlocks.length - 1];
			Object.assign(st, { streaming: false, frozenCount: allRawBlocks?.length ?? 0, lastId: last?.id ?? "", lastRaw: last?.raw ?? "", frozen: nextFrozen, effective: nextFrozen });
		}
		if (shifted) st.epoch += 1;
		return st.epoch;
	}, [streaming, streamBlocks, streamTailRaw, streamReset, allRawBlocks, normalizedSource]);
	const resolveFootnoteOrdinal = useMemo(() => {
		void footnoteEpoch;
		return (target: string): number => {
			const st = footnoteStateRef.current, map = st.effective, existing = map.get(target);
			if (existing !== undefined) return existing;
			const targetMap = map === st.frozen ? (st.effective = new Map(map)) : map, assigned = targetMap.size + 1;
			targetMap.set(target, assigned);
			return assigned;
		};
	}, [footnoteEpoch]);
	const renderCtx = useMemo<MarkdownRenderCtxValue>(
		() => ({ resolveFootnoteOrdinal, onRefClickRef, loadRecordPreview, resolveIssueTitle, artifactMetaByTarget, isCompactViewport }),
		[resolveFootnoteOrdinal, loadRecordPreview, resolveIssueTitle, artifactMetaByTarget, isCompactViewport],
	);
	return <MarkdownRenderContext.Provider value={renderCtx}>
		<div className={cx("prose max-w-none", className)}>
			{rendered.blocks.map((block, index) => {
				const isFootnoteBlock = block.id.startsWith("footnotes-"), blockRefs = footnoteMeta.refsByBlock.get(block.id);
				return <FrozenBlockView key={block.id} issueId={issueId} scope={isFootnoteBlock ? scope : undefined}
					footnoteScope={footnoteMeta.definitions ? scope : undefined} footnoteMode={isFootnoteBlock ? "footer" : blockRefs ? "body" : undefined}
					footnoteDefinitions={footnoteMeta.definitions} footnoteRefs={isFootnoteBlock ? footnoteMeta.footerRefs : blockRefs}
					raw={block.raw} preparedSource={block.source} definitions={definitions[block.index] ?? ""} priorHeadingCounts={priorHeadingCountsByIndex[block.index]} onRefClickRef={onRefClickRef}
					activeArtifactTarget={activeArtifactTarget} newArtifactTargets={newArtifactTargets} compactArtifactTargets={compactArtifactTargets} bodyUpdatedAt={bodyUpdatedAt}
					artifactMetaByTarget={artifactMetaByTarget} isCompactViewport={isCompactViewport} now={embedNow} offscreen={!virtualized && isLarge && index >= 8} />;
			})}
			{rendered.hasMore && <div data-markdown-progressive="" className="py-2 text-caption text-muted">正在加载其余内容…</div>}
			{rendered.activeSource &&
				<div data-markdown-active=""><ReactMarkdown remarkPlugins={REMARK_PLUGINS} urlTransform={safeUrlTransform} components={MARKDOWN_COMPONENTS}>{(definitions[rendered.blocks.length] ?? "") + rendered.activeSource}</ReactMarkdown></div>}
		</div>
	</MarkdownRenderContext.Provider>;
}
