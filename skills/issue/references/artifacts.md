# Writing an issue deliverable

Start with the reader and the place they will use the result. Most issue updates, trade-off decisions and bug reports need no deliverable file at all — write a file only when standalone presentation or interaction adds real value beyond issue prose (see `../SKILL.md` §4). A file may be read in a resizable pane, opened in a separate tab, printed or passed on. Preserve the requested audience, content, template and medium. Put the information needed for that use in the file. Keep unrelated work history, private context, internal agent identities and unrequested engineering counters out of it.

Read **Delivery** and **Plain-language guardrails** for every file. For HTML, also read **What changes on screen** and **Resources**. Use the later sections only for features you need.

## Delivery

- Follow `../SKILL.md` for issue ownership, replies and approvals. Write under the injected `Deliverables dir` for the issue (`<persistentWorkDir>/deliverables/<issueId>/<slug>.html` or `.md`), never in `/tmp`, a repository or a worktree. Workers without a writable deliverables directory return the content to `parent`. For shared, parent-owned, Owner-exposed or pending-decision issues, report the result and persistent path to `parent` and leave the issue to its owner.
- Reserve self-contained `.html` strictly for **(1) UI, web or visual prototypes** that must be inspected as rendered pages, or **(2) heavy interactive data views** prose cannot carry (`>= 15`-sample raw-record drill-downs, live threshold sliders or calculators, multi-lens switchable ledgers). Use Markdown (`.md`) for linear long-form text, audit ledgers or literal documents — never wrap `.md` in a custom HTML reader shell or build `.html` merely to host decision buttons. Give HTML a descriptive `<title>` near the start of `<head>` and a viewport meta tag. Start Markdown with `# Title`. Gateway title discovery looks within the first 16 KiB of HTML or 8 KiB of Markdown. An explicit card label can differ.
- In an authorized issue overview or reply, embed once on a line of its own using `![[deliverables/<issueId>/<slug>.html|Readable title]]` or `![[deliverables/<issueId>/<slug>.md]]`. The reader clicks the card to open it. Use `[[Ixxxx]]` for an inline issue link. Give the takeaway in the thread and keep existing cards on edits.
- Console renders Markdown in its own reading view. Gateway can also convert it to a styled GFM page, escaping raw HTML and filtering link targets. Do not rely on inline HTML, scripts, custom CSS or identical Markdown extensions across readers. The Markdown page preview limit is 2 MiB.

## Plain-language guardrails

Whenever a standalone `.html` or `.md` file is genuinely warranted, keep prose as clear and natural as a direct conversation:

1. **Full-width complete sentences over narrow-cell fragmentation.** Explain causal reasoning, mechanisms and trade-offs in full-width natural paragraphs. Never chop sentences into subjectless telegraphic fragments, PPT-style parallel slogans or forced `<br>` couplets just to fit narrow split columns, multi-column card grids or tiny KPI boxes. If a narrow track squeezes prose into shorthand, switch to a single full-width reading column instead of mutilating the sentence structure.
2. **Name real domain concepts directly.** Omit meaningless internal runtime IDs (`agent1`, `del-*`), but call technical and product concepts by their real names (`Session`, `Worker`, `Compact`, `Worktree`, `<world>`). Never invent coy anthropomorphic metaphors ("three newcomers", "six predecessors", "default responder", "switched windows") that force readers to decode riddles back into system terms.
3. **Zero defensive disclaimer fine print.** Never pad section footers with throat-clearing caveats or CYA grey footnotes ("high and low are relative estimates", "cannot extrapolate cost from this count", "scenario range rather than a statistical confidence interval"). State real measurement boundaries or denominators once inside the main sentence where the figure appears, or cut them.
4. **Zero fake toy controls or paragraph-long choice buttons.** Never insert "demo-only / local preview" mock controls just to simulate interactivity, and never create HTML solely to carry `data-leaf-choice` buttons (routine decisions state a recommended default in plain issue prose). Add `data-leaf-choice` buttons only on genuine visual prototypes or variant selection benches, keeping button labels short and scannable rather than tongue-twister paragraphs.

## What changes on screen

**Container.** Console HTML scrolls in an iframe. Media queries see its width, often 480–780px in the three-column desktop view and sometimes below 360px. A4 is wider (210mm ≈ 794 CSS px), so use `width: min(210mm, 100%)` in `@media screen` and reserve fixed paper dimensions for `@media print`. Other embeds may grow with content up to a host limit. Keep content reachable when narrowed or zoomed.

**Document.** Use ordinary HTML5 with a head and body. Gateway normally adds a resource base and a stylesheet. On its usual `srcDoc` path Console scans the text, strips base tags, removes marked elements with their contents, normalizes the document and inserts a CSP, an optional trusted base, the stylesheet and bridge before author content. Do not supply `<base>` or use any of these reserved attributes on your own nodes.

- `data-leaf-artifact-csp`
- `data-leaf-artifact-base`
- `data-leaf-artifact-layout`
- `data-leaf-artifact-bridge`
- `data-leaf-artifact-clipboard`

**Defaults.** `@layer leaf-base` sets border-box, a 14px/1.6 root, a body with no margin or padding, 20/16/14px headings at weight 600, collapsed full-width tables and focus indicators. Images, SVG and canvas get max-width 100% and height auto. Headings, prose, links and code inherit the parent's `color`. Inline code and `pre` use a 6% tint of `currentColor` for their backgrounds. Direct defaults on controls such as `button` and text inputs beat inheritance. Style the controls or override their variables on a container.

**Layout.** Grid tracks and table structure stay as authored. Allow for gaps when sizing columns. For a wide table you can wrap it in a container with class `leaf-table-scroll` to enable horizontal scrolling on screen. Check wide content separately in print.

**Theme.** Console supplies `data-skin` and fills in a missing `data-theme` on `html`. On handshake the bridge sets `data-leaf-embedded="1"` and can follow later host theme changes. It writes live variables and `color-scheme` into `@layer leaf-base` alongside the fallbacks. Normal unlayered CSS wins on the same element and property, including variables on `:root`. Printing does not automatically switch to a light palette or paginate a scrolling pane.

## Resources and other entry points

- Console uses `sandbox="allow-scripts allow-downloads"` with no referrer and an opaque origin. Storage and cookies can throw. Inline CSS, classic inline JS, inline SVG, data or blob images and media, and data fonts work within the CSP. Trusted host assets also need a valid path, type and applicable CORS permissions. Use simple relative paths for permitted sibling assets. The host supplies access details.
- Console downloads the full `.html` text before mounting `srcDoc` and skips background prefetch above `512 KiB`. Keeping the root `.html` lightweight and placing multi-image sets, media or large data corpora in permitted relative sibling files avoids blank loading waits.
- No remote dependencies, fetch, XHR, WebSocket, eval, dynamic Function, submitted forms or nested frames. Console does not grant popups or native modals, including the print dialog. Use inline feedback. A requested link can be opened by the host on a user action.
- Direct Gateway `/page` normally adds base CSS and a resource base without a bridge. `?frame=1` includes the bridge but needs a parent handshake. Console may use it instead of `srcDoc`, including for large pages. It skips the client markup cleanup. The `?standalone=1` outer viewer hosts that frame, supplies theme and skin without the full Console variable snapshot, permits modals in its child and may be read-only.
- The original file opened from disk has no host defaults, bridge or bundled libraries. Gateway HTML download via `/raw?download=1` normally adds fallback CSS and can inline the bundled classic `<script src="/artifact-libs/chart.umd.js"></script>`. It does not package arbitrary siblings, current page state or the bridge. When portability matters, include the needed styles and data, guard library use and keep the result useful without a connection.

## Optional styling and interactions

Choose layout, type, color, chart and control by what the reader needs to understand or do. For a Console look, start with `--sheet`, `--well`, `--ink`, `--ink-2`, `--muted`, `--rule`, `--accent` and `--font-ui`. Pair `--accent-ink` with solid `--accent`. Check contrast separately on `--accent-surface`. Status colors, `.leaf-metrics`, `.leaf-metric` and `.leaf-svg-*` helpers are available. Custom styling is fine.

- When a visual prototype or variant comparison bench genuinely benefits from host-managed draft choices, a concise button such as `<button type="button" data-leaf-choice="pilot" data-leaf-draft="Start a pilot" aria-pressed="false">Pilot</button>` gets click, keyboard and selection handling. Put alternatives inside a `data-leaf-group="scope"` container for mutual exclusion. Omit the group for independent toggles. Avoid a second handler writing the same choice. A local pressed appearance alone does not prove a draft changed.
- For tabs, use `data-leaf-tabs` around buttons with `data-tab` values matching panel IDs. The bridge manages keyboard behavior, selection and hidden panels. These enhancements need the runtime. Keep essential information available in other intended entry points.
- The outer composer owns actual replies. Routine decisions belong in plain issue prose with a recommended default, not in HTML buttons — only add `data-leaf-choice` controls where visual side-by-side picking genuinely helps, and keep labels brief. A page can have its own working inputs, but never include non-functional mock widgets. Never simulate submission, approval or a second issue composer. Drafts can already contain user edits. The reader reviews and sends.

## Optional JavaScript bridge

Use `window.leafBridge` when present. Author scripts can run before the post-load handshake. Check `isConnected()` at the moment of a draft action. It returns false before handshake and in read-only mode. Draft writes, copying, opening links and downloads require a real user gesture. Invoke them directly in the handler. Handle a missing bridge or rejection honestly.

- `await setDraft(text, {mode: "replace_block"})` requests replacement of this artifact's last untouched block. That mode is the default. `await appendDraft(text)` or mode `"append"` adds text. `await toggleDraftItem(id, text, {group})` toggles one option. The options argument is optional. Keep text nonblank and within 20,000 JS code units. Use stable IDs and optional group names matching `/^[\w:.-]{1,128}$/`.
- Draft results include `ok`, with possible `status`, `error` and `selected`. Respect preserved edits and use the returned selection on success. `getDraftItems()` returns `{id,group?}[]`. `onDraftSync(fn)` subscribes to host updates and returns an unsubscribe function. Custom `[data-item][aria-pressed]` elements can participate in sync with `data-group` and `data-draft`. They need your click handler.
- `await copyText(text)` returns a boolean. `openLink(url)` and `openRef(issueId)` synchronously report whether a request was posted. Use external HTTP(S), allowed deliverable links or an issue ID. The host also handles eligible anchors, issue references, selection quotes and shortcuts.
- `await getPageState()` returns `{ok,state,revision}`. `await setPageState(state,{expectedRevision})` saves a JSON object up to 32 KiB when the host supports it. Use the revision just read and handle `conflict` with the returned current state. State requests can wait for handshake and time out after five seconds. Handle failure in memory. Page state is separate from draft text and unsuitable for secrets.

## Check the result

Open it as the reader will. Check that the core content is understandable without the chat. Inspect the rendered layout at the intended widths and themes. DOM heights alone miss clipping and poor contrast. Test actions with keyboard and pointer and exercise relevant failure paths. If the file is meant to travel or print, also inspect that actual output. State any meaningful check you could not run.
