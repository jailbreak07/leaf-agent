export { artifactDraftTools, type DraftAnnotation, type DraftChoice, type DraftQuote, type DraftState } from "./artifact-draft.ts";
export {
  ARTIFACT_QUOTE_LIMIT,
  extractHtmlPlainText,
  formatArtifactQuote,
  forwardPageState,
  indexAnnotationText,
  revealArtifactMatch,
} from "./artifact-bridge/helpers.ts";

import { BRIDGE_RUNTIME_CORE } from "./artifact-bridge/runtime-core.ts";
import { BRIDGE_RUNTIME_INTERACTIONS } from "./artifact-bridge/runtime-interactions.ts";

/* Executed inside the sandboxed (opaque-origin) artifact document. */
export const BRIDGE_RUNTIME = `${BRIDGE_RUNTIME_CORE}\n${BRIDGE_RUNTIME_INTERACTIONS}`;
