import path from "node:path";
import { firstScreenGraph } from "./scripts/first-screen.ts";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type HtmlTagDescriptor, type Plugin, type ProxyOptions, type ResolvedConfig } from "vite";

const gatewayTarget = process.env.LEAF_GATEWAY_URL || "http://127.0.0.1:4318";
const gatewayProxy: ProxyOptions = {
	target: gatewayTarget,
	changeOrigin: false,
	proxyTimeout: 0,
	configure(proxy) {
		proxy.on("proxyReq", (proxyReq, req) => {
			if (req.url?.startsWith("/api/sync/stream")) proxyReq.setHeader("Accept", "text/event-stream");
		});
		proxy.on("proxyRes", (proxyRes, req) => {
			if (req.url?.startsWith("/api/sync/stream")) {
				proxyRes.headers["cache-control"] ??= "no-cache";
				proxyRes.headers["x-accel-buffering"] = "no";
			}
		});
	},
};

function firstScreenModulePreloadPlugin(): Plugin {
	let resolvedConfig: ResolvedConfig | undefined;
	return {
		name: "leaf:first-screen-modulepreload",
		enforce: "post",
		configResolved(config) {
			resolvedConfig = config;
		},
		transformIndexHtml: {
			order: "post",
			handler(html, ctx) {
				if (!ctx.bundle || !ctx.chunk) return html;
				const base = (resolvedConfig?.base ?? "/").replace(/\/?$/, "/");
				const chunks = Object.values(ctx.bundle).filter(item => item.type === "chunk");
				const { roots, closure } = firstScreenGraph(ctx.chunk, chunks);
				// Preserve Vite's entry preloads. Discover the additional pane imports
				// in the same HTML round trip, without warming unrelated routes.
				const existing = new Set([...html.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/g)].map(match => match[1]));
				const tags: HtmlTagDescriptor[] = [];
				for (const file of closure) {
					const href = base + file;
					if (file === ctx.chunk.fileName || existing.has(href)) continue;
					const role = roots.get(file);
					tags.push({
						tag: "link", injectTo: "head",
						attrs: {
							rel: "modulepreload", crossorigin: true, href,
							...(role && { "data-leaf-pane": role }),
							...(role === "mobile-header" && { media: "(width < 768px)" }),
						},
					});
				}
				return { html, tags };
			},
		},
	};
}

export default defineConfig({
	server: {
		proxy: {
			"/api": gatewayProxy,
			"/deliverables": gatewayProxy,
			"/traces": gatewayProxy,
		},
	},
	plugins: [
		tailwindcss(),
		react({
			babel: {
				plugins: [["babel-plugin-react-compiler", {}]],
			},
		}),
		firstScreenModulePreloadPlugin(),
	],
	resolve: {
		conditions: ["@leaf/source", ...defaultClientConditions],
		alias: {
			"@": path.resolve(import.meta.dirname, "src"),
		},
	},
	esbuild: {
		legalComments: "none",
	},
	build: {
		target: "es2023",
		sourcemap: false,
		modulePreload: { polyfill: false },
		rollupOptions: {
			output: {
				experimentalMinChunkSize: 2000,
				manualChunks(id) {
					const normalizedId = id.replaceAll("\\", "/");
					// Let the sync client cache independently of the workbench. Its drafts
					// share a barrel with the iframe script, which belongs to HTML previews.
					if (normalizedId.endsWith("/src/data/sync-engine.ts") || normalizedId.endsWith("/platform/src/artifact-draft.ts")) return "sync-engine";
					if (normalizedId.endsWith("/platform/src/artifact-bridge.ts") || normalizedId.endsWith("/src/core/security/artifact-host-inject.ts")) return "artifact-host-inject";
					if (normalizedId.endsWith("/src/features/chat/ManagedRuntimeWelcome.tsx") || normalizedId.endsWith("/src/features/chat/ManagedOnboardingTour.tsx")) return "managed-onboarding";
					// Otherwise Rollup coalesces native contract helpers with chat's IME guard.
					if (normalizedId.endsWith("/platform/src/desktop-contracts/contracts.ts") || normalizedId.endsWith("/platform/src/desktop-contracts/secrets.ts")) return "desktop-contracts";
					// The small login helpers otherwise merge with always-loaded composer utilities.
					if (normalizedId.endsWith("/src/features/chat/chat-runtime-recovery.ts") || normalizedId.endsWith("/src/data/runtime-reauth.ts")) return "runtime-reauth";
					if (
						normalizedId.includes("node_modules/react/") ||
						normalizedId.includes("node_modules/react-dom/") ||
						normalizedId.includes("node_modules/scheduler/")
					) {
						return "react-vendor";
					}
					if (
						normalizedId.includes("node_modules/react-markdown/") ||
						normalizedId.includes("node_modules/remark-") ||
						normalizedId.includes("node_modules/unified/") ||
						normalizedId.includes("node_modules/micromark") ||
						normalizedId.includes("node_modules/mdast-") ||
						normalizedId.includes("node_modules/hast-") ||
						normalizedId.includes("node_modules/remend/")
					) {
						return "markdown-vendor";
					}
					// Keep shared icons out of route-specific manual chunks.
					if (normalizedId.includes("node_modules/lucide-react/") || normalizedId.endsWith("/src/ui/primitives/LeafMark.tsx")) return "icons-vendor";
					if (normalizedId.includes("node_modules/@tanstack/")) return "virtual-vendor";
					return undefined;
				},
			},
		},
	},
});
