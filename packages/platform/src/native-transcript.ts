/** No filenames cross the harness boundary. Only advance the cursor after a
 * committed trace. A broken prefix starts a fresh snapshot at byte zero. */
export interface NativeTranscriptCursor {
  source: 'agy-full' | 'agy' | 'codex' | 'claude' | 'pi';
  sessionId: string;
  end: number;
  tailHash: string;
}

export interface NativeTranscriptSnapshot extends NativeTranscriptCursor {
  start: number;
  cutoff: number;
  records: Record<string, unknown>[];
}

export interface NativeTranscriptReadOptions {
  /** Freeze an online historical read at the selected turn's persisted time. */
  cutoff?: number;
}

export type NativeTranscriptReader = (
  sessionId: string,
  prompt: string,
  cursor?: NativeTranscriptCursor,
  options?: NativeTranscriptReadOptions,
) => Promise<NativeTranscriptSnapshot | undefined>;
