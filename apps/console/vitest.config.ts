import path from "node:path";
import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

// lucide-react is immutable and safe to share across isolated files.
const SHARED_CONSOLE_DEPS = ["lucide-react"];
const SOURCE_SERVER_CONDITIONS = ["@leaf/source", ...defaultServerConditions];

export default defineConfig({
	resolve: {
		conditions: SOURCE_SERVER_CONDITIONS,
		alias: {
			"@": path.resolve(import.meta.dirname, "src"),
		},
	},
	ssr: {
		resolve: {
			conditions: SOURCE_SERVER_CONDITIONS,
		},
	},
	test: {
		environment: "node",
		setupFiles: ["./test/setup.ts"],
		include: ["test/**/*.test.ts", "test/**/*.test.tsx", "src/**/__tests__/**/*.test.ts", "src/**/__tests__/**/*.test.tsx"],
		testTimeout: 15_000,
		// Keep per-file workers isolated while reusing immutable dependency
		// transforms across workers. This removes repeated React/icon parsing
		// without sharing jsdom or test globals between files.
		pool: "forks",
		isolate: true,
		poolOptions: {
			forks: { isolate: true },
		},
		deps: {
			optimizer: {
				ssr: { enabled: true, include: SHARED_CONSOLE_DEPS },
				web: {
					enabled: true,
					include: [
						...SHARED_CONSOLE_DEPS,
						"react",
						"react-dom",
						"react-dom/client",
						"@testing-library/react",
						"@tanstack/react-virtual",
					],
				},
			},
		},
	},
});
