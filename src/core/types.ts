export type BlockType = "text" | "thinking" | "tool_call" | "tool_result" | "stop" | (string & {});

/** A normalized content block within a harness message. */
export interface Block {
  type: BlockType;
  text?: string;
  toolName?: string;
  toolInput?: string;
  toolCallId?: string;
  /** Native tool result status; absent when the outcome is unknown. */
  isError?: boolean;
  /** Native reason a `stop` block's turn ended early, such as `error` or `aborted`. */
  stopReason?: string;
}

/** Origin metadata retained when a harness exposes channels. */
export interface Channel {
  platform: string;
  platformId?: string;
  name?: string;
  type?: string;
}

/** Author metadata retained when a harness exposes participants. */
export interface Participant {
  platform: string;
  platformId?: string;
  name: string;
  isBot?: boolean;
}

/** The model a harness recorded on one assistant message, kept exactly as written. */
export interface Model {
  id: string;
  /** Present only when the harness stores it next to the model. */
  provider?: string;
}

/**
 * Tokens one model request spent, split so the fields add up to everything it processed.
 * Summed over a session they come to the harness's own total, less whatever replies
 * with nothing to show spent.
 */
export interface Usage {
  /** Prompt tokens that neither came from a cache nor went into one. */
  input: number;
  /** Reply tokens, reasoning included. */
  output: number;
  /** Prompt tokens read from the cache and written into it. Absent when both are zero. */
  cache?: UsageCache;
  /** The part of `output` spent reasoning, where the harness counts it apart. */
  reasoning?: number;
}

/** The cached side of a request's prompt. A side left at zero stays out. */
export interface UsageCache {
  read?: number;
  write?: number;
}

/** A normalized message read from a native harness session. */
export interface Message {
  source: string;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  timestamp: number;
  /** Native message time or its fallback origin; absent when provenance is not reported. */
  timestampSource?: "message" | "session" | "file";
  /** Native session creation time when this message's clock is not that instant. */
  sessionCreatedAt?: number;
  /** Native session last activity when this message's clock is not that instant. */
  sessionUpdatedAt?: number;
  date: string;
  blocks: Block[];
  context?: Record<string, string>;
  author?: Participant;
  channel?: Channel;
  /** The agent the whole session belongs to, whoever wrote this message. */
  owner?: Participant;
  /** Absent when the harness recorded none. Never guessed. */
  model?: Model;
  /** What the request behind this reply cost, counted once per request. Absent like `model`. */
  usage?: Usage;
}

/** Optional native filter for adapters that can avoid scanning unrelated sessions. */
export interface SourceReadOptions {
  readonly sessionId?: string;
  /**
   * Epoch milliseconds a listing needs sessions to reach. An adapter may leave out a whole
   * session it can prove ended earlier, but never a single message of a session it reads.
   */
  readonly activeSince?: number;
  /** Absolute directory a listing keeps. Same deal: only whole sessions proven elsewhere go. */
  readonly cwd?: string;
  /** Gets every native record, skipped ones too. Databases, Grok and Vibe never call it. */
  readonly onRecord?: (record: SourceRecord) => void;
}

/** One decoded native record, raw, for whatever the normalized messages leave out. */
export interface SourceRecord {
  readonly source: string;
  readonly sessionId: string;
  /** The native file it came from. */
  readonly file: string;
  readonly raw: Readonly<Record<string, unknown>>;
  /** The message `read()` built from it, when it built one. */
  readonly message?: Message;
}

/** One session summary projected without retaining its message payloads. */
export interface SourceSessionSummary {
  readonly id: string;
  readonly source: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly messageCount: number;
  readonly snippetText?: string;
  /** Where the session ran, when the source records it. */
  readonly cwd?: string;
}

/** One native session file, listed without reading what it holds. */
export interface SourceFile {
  readonly path: string;
  /** The session `read()` gives its messages, so `read({ sessionId })` opens it. */
  readonly sessionId: string;
  readonly size: number;
  readonly mtime: number;
}

/** How {@link Source.resume} reads one session file. */
export interface SourceResumeOptions {
  /** A saved position takes precedence over `from`. */
  readonly position?: string;
  /** Skip history with `"end"`. The default is `"start"`. */
  readonly from?: "start" | "end";
  /** As {@link SourceReadOptions.onRecord}, for the records past the position. */
  readonly onRecord?: (record: SourceRecord) => void;
}

/** What a session file gained since a position. */
export interface SourceFileRead {
  /** All of it in one array. A cold file streams better through `read()`. */
  readonly messages: Message[];
  /** Reusing a pending position skips the first readable snapshot. */
  readonly position: string;
  /** The file no longer matched the position, so this read went back to the top. */
  readonly restarted: boolean;
  /** No readable end yet. Omit `position` to keep intervening replies. */
  readonly pendingEnd?: true;
}

/** Inclusive epoch millisecond bounds for session activity or message timestamps. */
export interface SessionTimeRange {
  readonly since?: number;
  readonly until?: number;
}

/** What a session read keeps. Fields AND together. */
export interface SessionReadFilter extends SessionTimeRange {
  readonly roles?: readonly Message["role"][];
  /** Block types such as `text` or `tool_result`. */
  readonly blockTypes?: readonly string[];
  /** Only results marked `isError: true`. No status isn't a failure. */
  readonly errorsOnly?: boolean;
  /** Calls to these tools, plus their results. */
  readonly toolNames?: readonly string[];
  /** Calls whose input holds this exact text, plus their results. */
  readonly toolInputContains?: string;
}

/** Which sessions a listing keeps: last activity bounds and, optionally, a working directory. */
export interface SessionListFilter extends SessionTimeRange {
  /** Absolute directory a session ran in or below. A session without one never matches. */
  readonly cwd?: string;
  /** Stable owner id, such as an OpenBot agent id. A session without an owner never matches. */
  readonly owner?: string;
}

/** A bounded native summary page plus the complete session count. */
export interface SourceSummaryWindow {
  readonly total: number;
  readonly sessions: readonly SourceSessionSummary[];
}

/** Where and when a directory last had a session. */
export interface LastSession {
  readonly source: string;
  readonly sessionId: string;
  /** Last activity or file write, in epoch milliseconds. */
  readonly updatedAt: number;
  readonly cwd: string;
}

/** Native parser contract used by streaming and bounded reads. */
export interface Source {
  readonly name: string;
  available(): boolean;
  read(options?: SourceReadOptions): AsyncGenerator<Message>;
  /** Only where one file holds one session, so shared databases, Grok and Vibe have none. */
  files?(): Promise<SourceFile[]>;
  /** Where a file from `files()` ran, read from its first records only. */
  directory?(path: string): Promise<string | undefined>;
  /** Newest match under cwd without reading the conversations. */
  lastSession?(cwd: string, exclude?: string): Promise<LastSession | undefined>;
  /** Picks a file from `files()` up where its last read stopped. A cut last line waits. */
  resume?(path: string, options?: SourceResumeOptions): Promise<SourceFileRead>;
  /** A native projection that applies every field of `filter` before `offset` and `limit`. */
  summaryWindow?(
    offset: number,
    limit: number,
    filter?: SessionListFilter,
  ): Promise<SourceSummaryWindow>;
}
