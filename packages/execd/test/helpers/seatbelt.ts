import assert from "node:assert/strict";

export function extractSbplRegexes(section: string): RegExp[] {
	return [...section.matchAll(/\(regex #"([^"]+)"\)/g)].map((m) => {
		const raw = m[1]!;
		assert.equal(
			raw.includes("(?:"),
			false,
			`SBPL POSIX ERE regex must not contain non-POSIX '(?:' group: ${raw}`,
		);
		return new RegExp(raw);
	});
}

export interface SeatbeltProfileBlocks {
	allowReadBlock: string;
	allowWriteBlock: string;
	hardDenyReadBlock: string;
	hardDenyWriteBlock: string;
	lastAllowIdx: number;
	hardDenyReadIdx: number;
	hardDenyWriteIdx: number;
}

export function splitSeatbeltProfileBlocks(profile: string): SeatbeltProfileBlocks {
	const allowReadIdx = profile.indexOf("(allow file-read*");
	const denyWriteAllIdx = profile.indexOf('(deny file-write* (subpath "/"))');
	const allowWriteIdx = profile.indexOf("(allow file-write*");
	const networkIdx = profile.indexOf(";; Network egress policy");
	const lastAllowIdx = profile.lastIndexOf("(allow ");
	const hardDenyReadIdx = profile.indexOf("(deny file-read*");
	const hardDenyWriteIdx = profile.lastIndexOf("(deny file-write*");
	return {
		allowReadBlock: profile.slice(allowReadIdx, denyWriteAllIdx),
		allowWriteBlock: profile.slice(allowWriteIdx, networkIdx),
		hardDenyReadBlock: profile.slice(hardDenyReadIdx, hardDenyWriteIdx),
		hardDenyWriteBlock: profile.slice(hardDenyWriteIdx),
		lastAllowIdx,
		hardDenyReadIdx,
		hardDenyWriteIdx,
	};
}
