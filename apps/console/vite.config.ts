import path from "node:path";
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

const FIRST_SCREEN_PRELOAD_ROOTS = [
	"/src/features/chat/ChatPane.tsx",
	"/src/features/workbench/TopBar.tsx",
	"/src/app/ref-resolvers.ts",
] as const;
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
				const trimmedHtml = html.replace(
					/<link\s+[^>]*\brel=["']modulepreload["'][^>]*\bhref=["'](?:\/|\.\/?)*assets\/[^"']+\.js["'][^>]*>/g,
					"",
				);
				const existingAssets = new Set<string>([ctx.chunk.fileName]);
				for (const match of trimmedHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
					const rawUrl = match[1];
					if (!rawUrl) continue;
					const normalized = rawUrl.startsWith(base) ? rawUrl.slice(base.length) : rawUrl.replace(/^\.?\//, "");
					existingAssets.add(normalized);
				}

				const chunks = Object.values(ctx.bundle).filter((item) => item.type === "chunk");
				const roots = FIRST_SCREEN_PRELOAD_ROOTS.map((suffix) => {
					const found = chunks.find(
						(chunk) =>
							chunk.facadeModuleId?.replaceAll("\\", "/").endsWith(suffix) ||
							Object.keys(chunk.modules).some((modId) => modId.replaceAll("\\", "/").endsWith(suffix)),
					);
					if (!found) {
						throw new Error(`[leaf:first-screen-modulepreload] Missing first-screen chunk for ${suffix}`);
					}
					return found;
				});

				const tags: HtmlTagDescriptor[] = [];
				for (const current of roots) {
					if (!existingAssets.has(current.fileName)) {
						tags.push({
							tag: "link",
							attrs: {
								rel: "modulepreload",
								crossorigin: true,
								href: `${base}${current.fileName}`,
							},
							injectTo: "head",
						});
					}
				}

				return tags.length > 0 ? { html: trimmedHtml, tags } : trimmedHtml;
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
		modulePreload: false,
		rollupOptions: {
			output: {
				experimentalMinChunkSize: 2000,
				manualChunks(id) {
					const normalizedId = id.replaceAll("\\", "/");
					// Keep the resolver preload independent of the lazy Markdown components.
					if (normalizedId.endsWith("/src/app/ref-resolvers.ts") || normalizedId.endsWith("/src/ui/markdown/ref-registry.ts")) return "ref-resolvers";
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
					// Keep the inline brand SVG eager and cache it with the other static icons.
					if (normalizedId.includes("node_modules/lucide-react/") || normalizedId.endsWith("/src/ui/primitives/LeafMark.tsx")) {
						return "icons-vendor";
					}
					if (normalizedId.includes("node_modules/@tanstack/")) return "virtual-vendor";
					return undefined;
				},
			},
		},
	},
});
