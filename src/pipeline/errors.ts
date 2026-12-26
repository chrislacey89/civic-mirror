import { Data, type Duration } from "effect";

/**
 * Effect-style tagged errors for the pipeline.
 * Each error carries a _tag for pattern matching and a message for diagnostics.
 *
 * Effect teaching note: Data.TaggedError creates a class that extends Data.Error
 * with a discriminant `_tag` field. This lets Effect's type system track which
 * errors each Effect can produce, and lets you pattern match on `_tag` in
 * Effect.catchTag() handlers.
 */

/** Failure to fetch a remote resource (eGov page, PDF download, YouTube API). */
export class NetworkError extends Data.TaggedError("NetworkError")<{
	readonly url: string;
	readonly statusCode?: number;
	readonly message: string;
}> {}

/** HTML/PDF/text could not be parsed into the expected structure. */
export class ParseError extends Data.TaggedError("ParseError")<{
	readonly source: string;
	readonly message: string;
}> {}

/**
 * YouTube caption fetch or Whisper speech-to-text failed. Failures are
 * retryable unless `captionsDisabled` is set.
 */
export class TranscriptionError extends Data.TaggedError("TranscriptionError")<{
	readonly videoId?: string;
	/**
	 * True only when the video was confirmed playable with no caption tracks.
	 * Absent for every other failure, which is retryable.
	 */
	readonly captionsDisabled?: boolean;
	readonly message: string;
}> {}

/**
 * LLM API call failed or returned unparseable output. Failures are retryable
 * unless `retryable` is false.
 */
export class LlmError extends Data.TaggedError("LlmError")<{
	readonly model: string;
	/** False when asking again cannot help, as when the API refuses the key. */
	readonly retryable?: boolean;
	/** How long the API asked to wait before the next call. */
	readonly retryAfter?: Duration.Duration | undefined;
	readonly message: string;
}> {}

/** The same-meeting decision call failed or returned an unusable probability. */
export class MeetingMatchError extends Data.TaggedError("MeetingMatchError")<{
	readonly message: string;
}> {}

/** Database read/write failure — wraps Drizzle/SQLite exceptions. */
export class DatabaseError extends Data.TaggedError("DatabaseError")<{
	readonly operation: string;
	readonly message: string;
}> {}
