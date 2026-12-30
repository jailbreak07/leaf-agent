import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { viewMemory } from "../view-memory.ts";

const WINDOW_THRESHOLD = 400, ROW_HEIGHT = 20, OVERSCAN = 8, BLOCK_SIZE = 256;
const DIFF_ROW_TONE: Record<string, string> = {
	add: "bg-diff-add-surface text-diff-add-ink",
	del: "bg-diff-del-surface text-diff-del-ink",
	hunk: "bg-info-surface text-info-ink",
	meta: "text-muted font-medium",
	context: "",
};

type DiffLineKind = "add" | "del" | "hunk" | "meta" | "context";
const HEADER_META_RE = /^(?:\+\+\+ |--- |index |(?:new|deleted|old) (?:file )?mode |rename (?:from|to) |similarity index |Binary files )/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface DiffLineNumbers { old?: number; new?: number; }
interface DiffScanState { inHunk: boolean; oldLine: number; newLine: number; numInHunk: boolean; }
const INITIAL_DIFF_SCAN_STATE: DiffScanState = { inHunk: false, oldLine: 1, newLine: 1, numInHunk: false };

function scanDiffChunk(
	lines: readonly string[],
	lookahead: readonly string[],
	prevState: DiffScanState,
): { kinds: DiffLineKind[]; numbers: DiffLineNumbers[]; nextState: DiffScanState } {
	let { inHunk, oldLine, newLine, numInHunk } = prevState;
	const kinds: DiffLineKind[] = new Array(lines.length);
	const numbers: DiffLineNumbers[] = new Array(lines.length);
	const lineAt = (i: number): string | undefined => (i < lines.length ? lines[i] : lookahead[i - lines.length]);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		let kind: DiffLineKind;
		if (line.startsWith("diff --git ")) { inHunk = false; kind = "meta"; }
		else if (line.startsWith("@@")) { inHunk = true; kind = "hunk"; }
		else if (inHunk && line.startsWith("--- ") && lineAt(i + 1)?.startsWith("+++ ") && lineAt(i + 2)?.startsWith("@@")) { inHunk = false; kind = "meta"; }
		else if (!inHunk && HEADER_META_RE.test(line)) kind = "meta";
		else if (line.startsWith("+")) kind = "add";
		else if (line.startsWith("-")) kind = "del";
		else kind = inHunk && line.startsWith("\\ ") ? "meta" : "context";
		kinds[i] = kind;

		if (kind === "hunk") {
			const match = HUNK_HEADER_RE.exec(line);
			if (match) { oldLine = Number(match[1]); newLine = Number(match[3]); numInHunk = true; }
			numbers[i] = {};
		} else if (!numInHunk || kind === "meta") {
			numbers[i] = {};
		} else if (kind === "del") {
			numbers[i] = { old: oldLine++ };
		} else if (kind === "add") {
			numbers[i] = { new: newLine++ };
		} else {
			numbers[i] = { old: oldLine++, new: newLine++ };
		}
	}
	return { kinds, numbers, nextState: { inHunk, oldLine, newLine, numInHunk } };
}

// Index offsets once. Keep one scan checkpoint per block so jumping between
// distant hunks preserves both gutters without retaining a string per line.
function indexLines(text: string, isDiff: boolean) {
	const end = text.length - (text.endsWith("\r\n") ? 2 : text.endsWith("\n") ? 1 : 0);
	const offsets = [0];
	for (let nl = text.indexOf("\n"); nl !== -1 && nl < end; nl = text.indexOf("\n", nl + 1)) offsets.push(nl + 1);
	const line = (start: number, i: number) => {
		const stop = i + 1 < offsets.length ? offsets[i + 1]! - 1 : end;
		return text.slice(start, stop > start && text.charCodeAt(stop - 1) === 13 ? stop - 1 : stop);
	};
	const read = (start: number, stop: number) => offsets.slice(start, stop).map((pos, i) => line(pos, start + i));
	const checkpoints = [INITIAL_DIFF_SCAN_STATE];
	return {
		count: offsets.length,
		window(start: number, stop: number) {
			if (!isDiff) return { lines: read(start, stop), scan: null, skip: 0 };
			const block = Math.floor(start / BLOCK_SIZE);
			while (checkpoints.length <= block) {
				const limit = checkpoints.length * BLOCK_SIZE;
				checkpoints.push(scanDiffChunk(read(limit - BLOCK_SIZE, limit), read(limit, limit + 2), checkpoints.at(-1)!).nextState);
			}
			const from = block * BLOCK_SIZE, lines = read(from, stop), skip = start - from;
			return { lines: lines.slice(skip), scan: scanDiffChunk(lines, read(stop, stop + 2), checkpoints[block]!), skip };
		},
	};
}

const savedTop = (key?: string) => key ? viewMemory.scroll.get(key) ?? 0 : 0;

export function CodeDiffView({ text, isDiff, className = "", scrollKey }: { text: string; isDiff: boolean; className?: string; scrollKey?: string }) {
	const index = useMemo(() => indexLines(text, isDiff), [text, isDiff]);
	const virtual = index.count > WINDOW_THRESHOLD;
	const viewport = useRef<HTMLDivElement>(null);
	const [first, setFirst] = useState(() => Math.floor(savedTop(scrollKey) / ROW_HEIGHT));
	const [visible, setVisible] = useState(32);
	useLayoutEffect(() => {
		const node = viewport.current;
		if (!node) return;
		const saved = savedTop(scrollKey);
		let pending = true;
		const measure = () => {
			if (pending) {
				node.scrollTop = saved;
				// An issue may finish loading behind a deliverable tab. Retry
				// when it gets a viewport instead of clamping its offset to zero.
				pending = node.scrollTop < saved && !node.clientHeight;
				if (!pending) setFirst(Math.floor(node.scrollTop / ROW_HEIGHT));
			}
			if (virtual && node.clientHeight) setVisible(Math.ceil(node.clientHeight / ROW_HEIGHT) + 1);
		};
		measure();
		if ((!pending && !virtual) || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [index, virtual, scrollKey]);
	const start = virtual ? Math.max(0, Math.min(first, index.count - visible) - OVERSCAN) : 0;
	const stop = virtual ? Math.min(index.count, first + visible + OVERSCAN) : index.count;
	const { lines, scan, skip } = useMemo(() => index.window(start, stop), [index, start, stop]);

	return <div ref={viewport} data-artifact-code={isDiff ? "diff" : "code"} data-code-lines={index.count}
		onScroll={virtual || scrollKey ? e => {
			const top = Math.max(0, e.currentTarget.scrollTop);
			if (scrollKey) viewMemory.scroll.set(scrollKey, top);
			if (virtual) setFirst(Math.floor(top / ROW_HEIGHT));
		} : undefined}
		className={["h-full overflow-auto bg-code-surface font-mono text-caption text-code-ink scroll-stable", className].filter(Boolean).join(" ")}>
		<div className="w-max min-w-full py-2" style={virtual ? { paddingTop: start * ROW_HEIGHT + 8, paddingBottom: (index.count - stop) * ROW_HEIGHT + 8, overflowAnchor: "none" } : undefined}>
			{lines.map((line, i) => {
				const idx = start + i, diffKind = scan?.kinds[skip + i] ?? "context";
				const lineNumbers = scan?.numbers[skip + i];
				return <div key={idx} data-line-index={idx + 1} data-diff-line={isDiff ? diffKind : undefined}
					data-old-line={isDiff && lineNumbers?.old !== undefined ? lineNumbers.old : undefined}
					data-new-line={isDiff && lineNumbers?.new !== undefined ? lineNumbers.new : undefined}
					style={virtual ? { height: ROW_HEIGHT, lineHeight: `${ROW_HEIGHT}px` } : undefined}
					className={["flex px-3 leading-relaxed", DIFF_ROW_TONE[diffKind]].filter(Boolean).join(" ")}>
					{isDiff ? <><span className="mr-2 w-10 shrink-0 select-none text-right text-faint num-tabular">{lineNumbers?.old ?? ""}</span><span className="mr-3 w-10 shrink-0 select-none text-right text-faint num-tabular">{lineNumbers?.new ?? ""}</span></> :
						<span className="mr-3 w-10 shrink-0 select-none text-right text-faint num-tabular">{idx + 1}</span>}
					<span className="flex-1 whitespace-pre">{line || " "}</span>
				</div>;
			})}
		</div>
	</div>;
}
