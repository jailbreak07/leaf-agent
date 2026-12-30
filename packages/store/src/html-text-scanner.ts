/**
 * Zero-ripgrep-dependency linear-time HTML lexical state-machine scanner & snippet
 * extractor for @leaf/store.
 *
 * Tracks `<script>`, `<style>`, `<svg>` (including nested `<svg>`), `<!--` comments,
 * and unclosed tags in strictly O(N) monotonic passes, decodes HTML entities, extracts
 * CJK natural-language string literals inside `<script>` blocks, and provides a bounded
 * stateful streaming line scanner for large (`> 512 KiB`) HTML files.
 */

export { stripHtmlTagsAndDecode } from './html-text-scanner/state-machine.ts';
export {
  buildHtmlSnippetForFile,
  extractCleanHtmlText,
} from './html-text-scanner/snippet-builder.ts';
