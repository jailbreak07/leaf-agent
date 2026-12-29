import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import boundaries from "eslint-plugin-boundaries";

export default [
	{
		ignores: ["dist/**", "node_modules/**", "coverage/**"],
	},
	{
		files: ["src/**/*.{ts,tsx}", "test/**/*.{ts,tsx}"],
		languageOptions: {
			parser: tsParser,
			parserOptions: {
				ecmaVersion: "latest",
				sourceType: "module",
				ecmaFeatures: { jsx: true },
			},
		},
		plugins: {
			"@typescript-eslint": tsPlugin,
			boundaries,
		},
		settings: {
			"boundaries/include": ["src/**/*.{ts,tsx}"],
			"boundaries/elements": [
				{ type: "core", pattern: "src/core/**" },
				{ type: "data", pattern: "src/data/**" },
				{ type: "ui", pattern: "src/ui/**" },
				{ type: "feature", pattern: "src/features/*/**", capture: ["feature"] },
				{ type: "app", pattern: "src/app/**" },
			],
		},
		rules: {
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
			"@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
			"boundaries/element-types": [
				"error",
				{
					default: "disallow",
					rules: [
						{ from: "core", allow: ["core"] },
						{ from: "data", allow: ["core", "data"] },
						{ from: "ui", allow: ["core", "ui"] },
						{ from: "feature", allow: ["core", "data", "ui", ["feature", { feature: "${feature}" }]] },
						{ from: "app", allow: ["core", "data", "ui", "feature", "app"] },
					],
				},
			],
		},
	},
	{
		files: ["src/core/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "react", message: "Layer 0 (src/core) must not import React." },
						{ name: "react-dom", message: "Layer 0 (src/core) must not import ReactDOM." },
					],
				},
			],
		},
	},
	{
		files: ["src/**/*.{ts,tsx}"],
		ignores: ["src/ui/frame/FrameHost.tsx"],
		rules: {
			"no-restricted-syntax": [
				"error",
				{
					selector: "JSXOpeningElement[name.name='iframe']",
					message: "Bare <iframe> is forbidden. Use src/ui/frame/FrameHost.tsx.",
				},
			],
		},
	},
	{
		files: ["src/features/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-syntax": [
				"error",
				{
					selector: "JSXOpeningElement[name.name='iframe']",
					message: "Bare <iframe> is forbidden. Use src/ui/frame/FrameHost.tsx.",
				},
				{
					selector: "CallExpression[callee.name='setInterval']",
					message: "setInterval is forbidden in src/features/. Use SyncStore/SyncEngine.",
				},
				{
					selector: "CallExpression[callee.property.name='setInterval']",
					message: "setInterval is forbidden in src/features/. Use SyncStore/SyncEngine.",
				},
			],
		},
	},
];
