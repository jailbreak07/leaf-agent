/** Bound length, depth and node count. */
import { findProtectedMarkdownSpans } from "./bare-deliverables.ts";
import { mapProseOutsideCode } from "./refs.ts";

export const LEAF_MATH_INLINE_PREFIX = "#leaf-math-inline:", LEAF_MATH_DISPLAY_PREFIX = "#leaf-math-display:";
const MAX_MATH_INPUT_LEN = 4096, MAX_MATH_DEPTH = 32, MAX_MATH_NODES = 600;
export type MathNode =
	| { t: "id" | "num" | "op" | "text"; v: string; bold?: boolean; roman?: boolean }
	| { t: "frac"; num: MathNode[]; den: MathNode[] }
	| { t: "sqrt"; body: MathNode[]; idx?: MathNode[] }
	| { t: "script"; base: MathNode; sub?: MathNode[]; sup?: MathNode[]; limits?: boolean }
	| { t: "over"; accent: string; body: MathNode[] }
	| { t: "row"; body: MathNode[] }
	| { t: "matrix"; rows: MathNode[][][]; open?: string; close?: string };

const SYMBOLS: Record<string, string> = {
	alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η",
	theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ",
	pi: "π", varpi: "ϖ", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "ϕ", varphi: "φ",
	chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ",
	Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
	times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘", bullet: "•",
	le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
	nleq: "≰", ngeq: "≱", ncong: "≇", nsim: "≁", nmid: "∤", nparallel: "∦", ni: "∋",
	to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦",
	infty: "∞", partial: "∂", nabla: "∇", forall: "∀", exists: "∃", neg: "¬", land: "∧", lor: "∨",
	in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇", cup: "∪", cap: "∩", emptyset: "∅",
	sum: "∑", prod: "∏", int: "∫", iint: "∬", oint: "∮", ldots: "…", cdots: "⋯", dots: "…",
	langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋", mid: "∣", parallel: "∥", perp: "⊥",
	",": "\u2009", ";": "\u2005", ":": "\u2005", "!": "", quad: "\u2001", qquad: "\u2001\u2001",
	"{": "{", "}": "}", "%": "%", _: "_", "#": "#", "&": "&", "$": "$", "|": "‖", "\\": "\\",
};
const BIG_OPS = new Set(["sum", "prod", "int", "iint", "oint", "lim", "max", "min", "sup", "inf", "argmax", "argmin"]);
const FUNC_OPS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "log", "ln", "exp", "lim", "max", "min", "sup", "inf", "det", "dim", "ker", "Pr", "arg", "argmax", "argmin", "gcd", "mod", "deg"]);
const ACCENTS: Record<string, string> = { hat: "^", widehat: "^", bar: "¯", overline: "¯", vec: "→", tilde: "~", widetilde: "~", dot: "˙", ddot: "¨" };
const BLACKBOARD: Record<string, string> = { R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ", E: "𝔼", P: "ℙ", F: "𝔽" };
const MATRIX_DELIMS: Record<string, [string, string]> = { pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"], cases: ["{", ""], matrix: ["", ""], aligned: ["", ""], align: ["", ""] };

const encodeMathHref = (raw: string): string => encodeURIComponent(raw).replace(/\(/g, "%28").replace(/\)/g, "%29");

export function parseBareMathBlock(raw: string): string | null {
	const t = raw.trim(), close = t.startsWith("$$") ? "$$" : t.startsWith("\\[") ? "\\]" : null;
	if (!close || t.length < 5 || !t.endsWith(close)) return null;
	const inner = t.slice(2, -2).trim();
	return inner && !inner.includes(close) ? inner : null;
}

const hasMath = (text: string) => text.includes("$") || text.includes("\\(") || text.includes("\\[");

function replaceMathInProse(prose: string): string {
	let out = "", cursor = 0;
	for (const [start, end, math] of findProtectedMarkdownSpans(prose)) {
		if (!math) continue;
		const single = prose[start] === "$" && prose[start + 1] !== "$";
		const size = single ? 1 : 2, prefix = single || prose.startsWith("\\(", start) ? LEAF_MATH_INLINE_PREFIX : LEAF_MATH_DISPLAY_PREFIX;
		out += prose.slice(cursor, start) + `[math](${prefix}${encodeMathHref(prose.slice(start + size, end - size).trim())})`;
		cursor = end;
	}
	return out + prose.slice(cursor);
}

export function linkifyMarkdownMath(markdown: string): string {
	return markdown && hasMath(markdown) ? mapProseOutsideCode(markdown, hasMath, replaceMathInProse) : markdown;
}

function findMatchingEnvEnd(src: string, start: number, env: string): { bodyEnd: number; nextPos: number } {
	const openTag = `\\begin{${env}}`, closeTag = `\\end{${env}}`;
	let depth = 1, i = start;
	while (i < src.length && depth > 0) {
		if (src.startsWith(openTag, i)) { depth++; i += openTag.length; continue; }
		if (src.startsWith(closeTag, i)) {
			depth--;
			if (depth === 0) return { bodyEnd: i, nextPos: i + closeTag.length };
			i += closeTag.length;
			continue;
		}
		i++;
	}
	return { bodyEnd: src.length, nextPos: src.length };
}

function splitTopLevel(src: string, sep: string): string[] {
	const out: string[] = [];
	let cur = "", i = 0, braceDepth = 0, envDepth = 0;
	while (i < src.length) {
		if (src.startsWith("\\begin{", i)) envDepth++;
		else if (src.startsWith("\\end{", i) && envDepth > 0) envDepth--;
		else if (src[i] === "{" && src[i - 1] !== "\\") braceDepth++;
		else if (src[i] === "}" && src[i - 1] !== "\\" && braceDepth > 0) braceDepth--;
		if (braceDepth === 0 && envDepth === 0 && src.startsWith(sep, i)) {
			out.push(cur);
			cur = "";
			i += sep.length;
			continue;
		}
		cur += src[i++];
	}
	out.push(cur);
	return out;
}

export function parseLatexMath(input: string): MathNode[] {
	const s = input.trim();
	if (!s) return [];
	if (s.length > MAX_MATH_INPUT_LEN) return [{ t: "text", v: `${s.slice(0, MAX_MATH_INPUT_LEN)}…` }];
	const budget = { nodes: 0, overflow: false };
	const take = <T extends MathNode>(node: T): T | null => {
		if (budget.overflow || ++budget.nodes > MAX_MATH_NODES) { budget.overflow = true; return null; }
		return node;
	};
	const parseSource = (src: string, baseDepth: number): MathNode[] => {
		if (budget.overflow || baseDepth > MAX_MATH_DEPTH) { budget.overflow = true; return []; }
		let pos = 0;
		const skipWs = () => { while (pos < src.length && /\s/.test(src[pos]!)) pos++; };
		const readRawGroup = (): string => {
			skipWs();
			if (src[pos] !== "{") return "";
			pos++;
			let depth = 1, start = pos;
			while (pos < src.length && depth > 0) {
				if (src[pos] === "\\" && pos + 1 < src.length) { pos += 2; continue; }
				if (src[pos] === "{") depth++;
				else if (src[pos] === "}") depth--;
				if (depth > 0) pos++;
			}
			const out = src.slice(start, pos);
			if (src[pos] === "}") pos++;
			return out;
		};
		const readGroup = (depth: number): MathNode[] => {
			if (budget.overflow || depth > MAX_MATH_DEPTH) { budget.overflow = true; return []; }
			skipWs();
			if (src[pos] === "{") { pos++; const body = parseSeq("}", depth + 1); if (src[pos] === "}") pos++; return body; }
			const atom = parseAtom(depth + 1);
			return atom ? [atom] : [];
		};
		const readBracketGroup = (depth: number): MathNode[] | undefined => {
			if (budget.overflow || depth > MAX_MATH_DEPTH) { budget.overflow = true; return undefined; }
			skipWs();
			if (src[pos] !== "[") return undefined;
			pos++;
			const body = parseSeq("]", depth + 1);
			if (src[pos] === "]") pos++;
			return body;
		};
		const parseAtom = (depth: number): MathNode | null => {
			if (budget.overflow || depth > MAX_MATH_DEPTH) { budget.overflow = true; return null; }
			skipWs();
			if (pos >= src.length) return null;
			const ch = src[pos]!;
			if (ch === "{") { pos++; const body = parseSeq("}", depth + 1); if (src[pos] === "}") pos++; return take({ t: "row", body }); }
			if (ch === "\\") {
				pos++;
				if (pos >= src.length) return take({ t: "op", v: "\\" });
				if (!/[A-Za-z]/.test(src[pos]!)) { const sym = src[pos++]!; return take({ t: "op", v: SYMBOLS[sym] ?? sym }); }
				const start = pos;
				while (pos < src.length && /[A-Za-z]/.test(src[pos]!)) pos++;
				const cmd = src.slice(start, pos);
				if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") return take({ t: "frac", num: readGroup(depth + 1), den: readGroup(depth + 1) });
				if (cmd === "sqrt") { const idx = readBracketGroup(depth + 1); return take({ t: "sqrt", idx, body: readGroup(depth + 1) }); }
				if (cmd === "left" || cmd === "right") {
					skipWs();
					if (src[pos] === ".") { pos++; return take({ t: "row", body: [] }); }
					if (src[pos] === "\\") return parseAtom(depth + 1);
					return pos < src.length ? take({ t: "op", v: src[pos++]! }) : null;
				}
				if (cmd === "text" || cmd === "textrm" || cmd === "mathrm" || cmd === "operatorname") return take({ t: "text", v: readRawGroup() });
				if (cmd === "mathbf" || cmd === "textbf" || cmd === "boldsymbol") return take({ t: "text", v: readRawGroup(), bold: true });
				if (cmd === "mathbb") { const raw = readRawGroup(); return take({ t: "id", v: [...raw].map((c) => BLACKBOARD[c] ?? c).join(""), roman: true }); }
				if (cmd === "begin") {
					const env = readRawGroup(), { bodyEnd, nextPos } = findMatchingEnvEnd(src, pos, env);
					const inner = src.slice(pos, bodyEnd);
					pos = nextPos;
					const [open, close] = MATRIX_DELIMS[env] ?? ["", ""];
					const rows = splitTopLevel(inner, "\\\\").map((r) => r.trim()).filter(Boolean).map((r) => splitTopLevel(r, "&").map((c) => parseSource(c.trim(), depth + 1)));
					return take({ t: "matrix", rows, open, close });
				}
				if (ACCENTS[cmd]) return take({ t: "over", accent: ACCENTS[cmd]!, body: readGroup(depth + 1) });
				if (FUNC_OPS.has(cmd)) return take({ t: "id", v: cmd, roman: true });
				if (SYMBOLS[cmd] !== undefined) return take({ t: BIG_OPS.has(cmd) || !/[A-Za-zα-ωΑ-Ω]/.test(SYMBOLS[cmd]!) ? "op" : "id", v: SYMBOLS[cmd]! });
				return take({ t: "text", v: cmd });
			}
			if (/[0-9]/.test(ch)) {
				const start = pos;
				while (pos < src.length && /[0-9.]/.test(src[pos]!)) pos++;
				return take({ t: "num", v: src.slice(start, pos) });
			}
			if (/[A-Za-z]/.test(ch)) return take({ t: "id", v: src[pos++]! });
			return take({ t: "op", v: src[pos++]! });
		};
		const parseSeq = (stopChar: string | undefined, depth: number): MathNode[] => {
			const nodes: MathNode[] = [];
			if (budget.overflow || depth > MAX_MATH_DEPTH) { budget.overflow = true; return nodes; }
			while (pos < src.length && !budget.overflow) {
				skipWs();
				if (pos >= src.length || (stopChar && src[pos] === stopChar)) break;
				if (src[pos] === "}") { pos++; continue; }
				const atom = parseAtom(depth);
				if (!atom || budget.overflow) break;
				let sub: MathNode[] | undefined, sup: MathNode[] | undefined;
				while (pos < src.length && !budget.overflow) {
					skipWs();
					if (src[pos] === "_") { pos++; sub = readGroup(depth + 1); }
					else if (src[pos] === "^") { pos++; sup = readGroup(depth + 1); }
					else break;
				}
				if (sub || sup) {
					const limits = (atom.t === "op" && (atom.v === "∑" || atom.v === "∏" || atom.v === "∫")) || (atom.t === "id" && (atom.v === "lim" || atom.v === "max" || atom.v === "min" || atom.v === "argmax" || atom.v === "argmin"));
					const sc = take({ t: "script", base: atom, sub, sup, limits });
					if (sc) nodes.push(sc);
				} else nodes.push(atom);
			}
			return nodes;
		};
		return parseSeq(undefined, baseDepth);
	};
	const parsed = parseSource(s, 0);
	return budget.overflow ? [{ t: "text", v: s }] : parsed;
}
