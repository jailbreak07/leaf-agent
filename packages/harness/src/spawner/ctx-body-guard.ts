export const CTX_BODY_EXPANSION_REASON =
	"ctx body would expand in the shell. Use --file - <<'EOF' or single-quote the text.";

// Lexical check for direct ctx writes. Never expand shell words or inspect heredoc contents.
interface Word {
	value: string;
	quoted: boolean;
	substitution: boolean;
}

function unsafeWrite(words: Word[], bareHeredoc: boolean): boolean {
	let i = 0;
	while (/^(?:\w+=|(?:command|env|if|then|else|do|!|\{)$)/.test(words[i]?.value ?? "")) i++;
	if (!/(?:^|\/)ctx$/.test(words[i++]?.value ?? "")) return false;
	while (words[i]?.value === "--json") i++;
	const verb = words[i++]?.value;
	if (verb === "issue") {
		if (!["create", "set", "say", "close"].includes(words[i++]?.value)) return false;
	} else if (!["post", "note", "compact", "delegate"].includes(verb)) return false;
	if (bareHeredoc) return true;

	let positional = 0;
	for (; i < words.length; i++) {
		const { value, substitution } = words[i]!;
		if (/^(?:-m|--body|--summary|--message|--goal|--result)(?:=|$)/.test(value)) {
			if (value.includes("=") ? substitution : words[++i]?.substitution) return true;
		} else if (verb === "delegate") {
			if (value.startsWith("-")) {
				if (!value.includes("=") && !/^--(?:worktree|isolate|subagents|json|help)$/.test(value)) i++;
			} else if (++positional === 2 && substitution) return true;
		}
	}
	return false;
}

export function unsafeCtxBody(command: string): boolean {
	if (!command.includes("ctx")) return false;
	let i = 0;
	let words: Word[] = [];
	let bareHeredoc = false;
	const pending: { delimiter: string; stripTabs: boolean }[] = [];

	function readWord(): Word {
		let value = "", quote = "";
		let quoted = false, substitution = false;
		while (i < command.length) {
			const c = command[i]!;
			if (!quote && /[ \t\n;&|()<>]/.test(c)) break;
			i++;
			if (c === quote) {
				quote = "";
			} else if (!quote && (c === "'" || c === '"')) {
				quote = c;
				quoted = true;
			} else if (quote !== "'" && c === "\\" && i < command.length) {
				const next = command[i++]!;
				if (next === "\n") continue;
				quoted = true;
				if (quote && !'\\$"`'.includes(next)) value += "\\";
				value += next;
			} else {
				if (quote === '"' && (c === "`" || (c === "$" && command[i] === "("))) substitution = true;
				value += c;
			}
		}
		return { value, quoted, substitution };
	}

	while (i < command.length) {
		const c = command[i]!;
		if (c === "#") {
			while (i < command.length && command[i] !== "\n") i++;
		} else if (command.startsWith("\\\n", i)) {
			i += 2;
		} else if (c === " " || c === "\t") {
			i++;
		} else if (/[;&|()\n]/.test(c)) {
			if (unsafeWrite(words, bareHeredoc)) return true;
			words = [];
			bareHeredoc = false;
			i++;
			// All redirects on a pipeline/command list take their bodies at the next newline.
			if (c !== "\n") continue;
			for (const { delimiter, stripTabs } of pending) {
				while (i < command.length) {
					const end = command.indexOf("\n", i);
					const line = command.slice(i, end < 0 ? command.length : end);
					i = end < 0 ? command.length : end + 1;
					if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
				}
			}
			pending.length = 0;
		} else if (c === "<" || c === ">") {
			const redirect = /^(?:<<<|<<-?|>>|[<>]&?)/.exec(command.slice(i))![0];
			i += redirect.length;
			while (command[i] === " " || command[i] === "\t") i++;
			const target = readWord();
			if (redirect === "<<" || redirect === "<<-") {
				bareHeredoc ||= !target.quoted;
				pending.push({ delimiter: target.value, stripTabs: redirect === "<<-" });
			}
		} else {
			words.push(readWord());
		}
	}
	return unsafeWrite(words, bareHeredoc);
}
