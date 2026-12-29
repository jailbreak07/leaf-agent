// The application installs resolvers before any Markdown components load.
export interface RefRecordPreview { id: string; sourceLabel: string; summary: string; title?: string; at?: number; expired?: boolean; }
export type RefPreviewLoader = (recordId: string, signal?: AbortSignal) => Promise<RefRecordPreview | null>;
export type IssueTitleResolver = (issueId: string) => string | undefined;
type IssueTitleLoader = (id: string) => Promise<string | undefined>;
export let registeredPreviewLoader: RefPreviewLoader | null = null;
export let registeredIssueTitleLoader: IssueTitleLoader | null = null;
export let registeredIssueTitleResolver: IssueTitleResolver | null = null;

export function registerMarkdownRefResolvers(opts: { loadIssueTitle?: IssueTitleLoader | null; loadRecordPreview?: RefPreviewLoader | null; resolveIssueTitle?: IssueTitleResolver | null }): void {
	if ("loadIssueTitle" in opts) registeredIssueTitleLoader = opts.loadIssueTitle ?? null;
	if ("loadRecordPreview" in opts) registeredPreviewLoader = opts.loadRecordPreview ?? null;
	if ("resolveIssueTitle" in opts) registeredIssueTitleResolver = opts.resolveIssueTitle ?? null;
}
