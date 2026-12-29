import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { installVitePreloadErrorHandler } from "@/core/state/chunk-reload.ts";
import { flushConsoleRumNow, initConsoleRum } from "@/core/telemetry/rum.ts";
import { resolveApiUrl } from "@/data/api.ts";
import "../styles/skin-theme.css";
import "../styles/base.css";
import { App } from "./App.tsx";

installVitePreloadErrorHandler();
initConsoleRum({ resolveUrl: resolveApiUrl });
window.__LEAF_RUM__ = { flush: () => flushConsoleRumNow(false) };

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
