// Run after build:console. Compare literal TSX utilities against the emitted selectors,
// since skin-theme.css resets Tailwind's default colors, text sizes and radii.
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const cwd = resolve(import.meta.dirname, "..");
const read = file => readFileSync(resolve(cwd, file), "utf8");
const css = globSync("dist/assets/*.css", { cwd }).map(read).join("\n");
if (!css) throw new Error("Run npm run build:console before checking theme utilities");

const theme = readFileSync(new URL(import.meta.resolve("tailwindcss/theme.css")), "utf8") + read("src/styles/skin-theme.css");
const tokens = new Set(Array.from(theme.matchAll(/--((?:color|text|radius)-[\w-]+):/g), m => m[1]));
const colorPrefix = /^(?:accent|bg|border(?:-[xytrblse])?|caret|decoration|divide|fill|from|outline|placeholder|ring(?:-offset)?|inset-ring|shadow|inset-shadow|stroke|text|to|via)-/;
const selectors = new Set(Array.from(css.matchAll(/\.((?:[\w-]|\\.)+)/g), m => m[1].replace(/\\(.)/g, "$1")));

const checked = new Set();
for (const file of globSync("src/**/*.tsx", { cwd })) {
	for (const candidate of read(file).split(/[\s'"`{}]+/)) {
		const utility = candidate.split(":").at(-1).split("/")[0].replace(/^!|!$/g, "");
		const token = utility.replace(/^rounded(?:-[trblse]{1,2})?-/, "radius-").replace(colorPrefix, "color-");
		if (!tokens.has(utility) && !tokens.has(token)) continue;
		checked.add(candidate);
		if (!selectors.has(candidate)) {
			console.error(`${file}: missing CSS for ${candidate}`);
			process.exitCode = 1;
		}
	}
}
console.log(`Checked ${checked.size} distinct theme utilities`);
