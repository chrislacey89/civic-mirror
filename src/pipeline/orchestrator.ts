import { Duration, Effect, Schedule } from "effect";
import {
	DRAMA_CATEGORIES,
	type ScoredDramaCategory,
} from "#/lib/drama-levels.ts";
import { unsortedRowNumbers } from "#/lib/money-kind.ts";
import { gateEvidence, newPublication } from "#/pipeline/checks/prePublish.ts";
import type { RowNote } from "#/pipeline/checks/rowNames.ts";
import type { PrePublishOutcome } from "#/pipeline/checks/types.ts";
import {
	extractLongFormDate,
	extractOpeningDate,
	readFinalsiteDate,
} from "#/pipeline/dates.ts";
import {
	type DatabaseError,
	type LlmError,
	type MeetingMatchError,
	type NetworkError,
	ParseError,
	TranscriptionError,
} from "#/pipeline/errors.ts";
import { officialsFor } from "#/pipeline/officials/index.ts";
import type { Official } from "#/pipeline/officials/types.ts";
import { regenerateMeetingSummary } from "#/pipeline/regenerate.ts";
import {
	type AlertScope,
	AlertService,
	formatHeldVideoAlert,
	formatPipelineErrorAlert,
	formatRowNamesAlert,
	formatSummaryHeldAlert,
	formatUnsortedDecisionsAlert,
	formatZeroResultsAlert,
} from "#/pipeline/services/AlertService.ts";
import { DramaDetectionService } from "#/pipeline/services/DramaDetectionService.ts";
import type { FinalsiteMeetingListing } from "#/pipeline/services/FinalsiteScraper.ts";
import { FinalsiteScraper } from "#/pipeline/services/FinalsiteScraper.ts";
import {
	type MatchableSummary,
	type MatchResult,
	type MeetingMatchInput,
	MeetingMatchService,
} from "#/pipeline/services/MeetingMatchService.ts";
import type { ExtractResult } from "#/pipeline/services/PdfExtractor.ts";
import type { EgovDocumentListing } from "#/pipeline/services/ScraperService.ts";
import { EgovScraper } from "#/pipeline/services/ScraperService.ts";
import type {
	DramaCategoryScoreInput,
	HeldVideoInput,
	MeetingInput,
	MeetingSourceState,
} from "#/pipeline/services/StorageService.ts";
import { StorageService } from "#/pipeline/services/StorageService.ts";
import type {
	LabelledDecision,
	LabelledSource,
	SummarizationResult,
} from "#/pipeline/services/SummarizationService.ts";
import { SummarizationService } from "#/pipeline/services/SummarizationService.ts";
import type { TranscriptResult } from "#/pipeline/services/TranscriptionService.ts";
import { TranscriptionService } from "#/pipeline/services/TranscriptionService.ts";
import { formatTranscriptWithTimestamps } from "#/pipeline/services/transcriptFormatting.ts";
import type { YouTubeVideo } from "#/pipeline/services/YouTubeScraper.ts";
import { YouTubeScraper } from "#/pipeline/services/YouTubeScraper.ts";
import { fingerprintOfSources, sessionSlug } from "#/pipeline/sources.ts";
import { readVideoTitle } from "#/pipeline/video-title.ts";

/** Threshold (in days) beyond which the zero-results anomaly alert fires. */
const ZERO_RESULTS_THRESHOLD_DAYS = 30;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

/**
 * Days a video must have been published before missing caption tracks count
 * as disabled captions. YouTube generates automatic captions some time after
 * upload, so a fresh video without tracks looks the same as one that will
 * never have them, and a hold is permanent.
 */
const CAPTIONS_GRACE_DAYS = 7;

/**
 * How far from a video's title date a documents-only meeting still counts as
 * possibly the same meeting. The town dates a document by the meeting and
 * the playlist titles a video by hand, and the two can differ by a day.
 */
const NEAR_DATE_WINDOW_DAYS = 2;

/** How recent a body's newest stored meeting is. */
type ContentAge =
	| { kind: "current" | "stale"; newestMeeting: string; daysAgo: number }
	/** The body has no meeting on the site. */
	| { kind: "never" }
	/** Storage could not say, or gave a date that cannot be read. */
	| { kind: "unknown" };

function contentAge(newestMeeting: string | null, now: Date): ContentAge {
	if (newestMeeting === null) return { kind: "never" };
	const daysAgo = Math.floor(
		(now.getTime() - new Date(newestMeeting).getTime()) / MS_PER_DAY,
	);
	if (Number.isNaN(daysAgo)) return { kind: "unknown" };
	return {
		kind: daysAgo > ZERO_RESULTS_THRESHOLD_DAYS ? "stale" : "current",
		newestMeeting,
		daysAgo,
	};
}

/**
 * Reads how old a body's newest meeting is, and alerts when it is stale. A
 * read that fails, or that returns a date that cannot be read, is alerted too
 * and comes back as `unknown`, since it hides whether the body is stale.
 */
function checkContentAge(
	body: BodyConfig,
	now: Date,
): Effect.Effect<ContentAge, never, StorageService | AlertService> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;
		const newestMeeting = yield* storage.getMostRecentMeetingDate(body.slug);
		const age = contentAge(newestMeeting, now);
		if (age.kind === "unknown") {
			return yield* new ParseError({
				source: body.slug,
				message: `The newest meeting's date, "${newestMeeting}", cannot be read.`,
			});
		}
		if (age.kind === "stale") {
			const alert = yield* AlertService;
			yield* alert
				.sendAlert(
					formatZeroResultsAlert({
						bodyName: body.name,
						newestMeeting: age.newestMeeting,
						daysAgo: age.daysAgo,
					}),
				)
				.pipe(Effect.catch(() => Effect.void));
		}
		return age;
	}).pipe(
		Effect.catch((error) =>
			alertAndRecover(body, "staleness check", error, "item").pipe(
				Effect.as({ kind: "unknown" as const }),
			),
		),
	);
}

/**
 * Alerts the operator about what was stored for a meeting: that its summary
 * is newly held, the names found in its rows, and the decisions that got no
 * kind of money. Every path that stores a summary calls this, so none can
 * report one without the others.
 */
function alertOnStoredSummary(input: {
	bodyName: string;
	meetingDate: string;
	newlyHeld: boolean;
	prePublish: PrePublishOutcome;
	rowNotes: readonly RowNote[];
	fiscalDecisions: readonly LabelledDecision[];
}): Effect.Effect<void, never, AlertService> {
	const { bodyName, meetingDate, rowNotes, fiscalDecisions } = input;
	return Effect.gen(function* () {
		yield* alertIfNewlyHeld(input);
		const alert = yield* AlertService;
		if (rowNotes.length > 0) {
			yield* alert
				.sendAlert(
					formatRowNamesAlert({ bodyName, meetingDate, notes: rowNotes }),
				)
				.pipe(Effect.catch(() => Effect.void));
		}
		const rowNumbers = unsortedRowNumbers(fiscalDecisions);
		if (rowNumbers.length > 0) {
			yield* alert
				.sendAlert(
					formatUnsortedDecisionsAlert({
						bodyName,
						meetingDate,
						rowNumbers,
						total: fiscalDecisions.length,
					}),
				)
				.pipe(Effect.catch(() => Effect.void));
		}
	});
}

/**
 * Alerts the operator that a meeting's summary was held. `newlyHeld` comes
 * from the store that wrote the summary, so a summary a later run holds
 * again sends nothing.
 */
function alertIfNewlyHeld(input: {
	bodyName: string;
	meetingDate: string;
	newlyHeld: boolean;
	prePublish: PrePublishOutcome;
}): Effect.Effect<void, never, AlertService> {
	const { prePublish } = input;
	if (!input.newlyHeld || prePublish.kind !== "held") return Effect.void;
	return Effect.gen(function* () {
		yield* Effect.log("summary.held").pipe(
			Effect.annotateLogs({
				meetingDate: input.meetingDate,
				gateFails: prePublish.gateFails.join(","),
			}),
		);
		const alert = yield* AlertService;
		yield* alert
			.sendAlert(
				formatSummaryHeldAlert({
					bodyName: input.bodyName,
					meetingDate: input.meetingDate,
					reason: prePublish.reason,
					gateFails: prePublish.gateFails,
					evidence: gateEvidence(prePublish),
				}),
			)
			.pipe(Effect.catch(() => Effect.void));
	});
}

/**
 * Effect teaching note: The orchestrator is deliberately a plain function
 * that returns an Effect — not its own Context.Service. There's only one
 * implementation, and it composes other services via their Tags, so the
 * orchestrator's "requirements" are exactly the union of all its callees'
 * Tags. You can see this in the return type: the `R` (requirements)
 * parameter of `Effect.Effect<A, E, R>` is the union of every service it
 * pulls from context.
 *
 * Per-listing errors are handled inline with `Effect.catch` → alert →
 * continue, rather than bubbling up. That's a deliberate choice: a broken
 * listing for one body should not stop the whole pipeline. Fatal failures
 * (e.g. scraping the initial listing page) still fail the body loop so the
 * operator sees a stack-level error in the CLI output.
 */

/**
 * Effect teaching note: Schedule is Effect's policy type for deciding when to
 * retry. Schedule.exponential starts at the given base delay and doubles on
 * each retry; Schedule.max([exponential, Schedule.recurs(n)]) recurs only while
 * every schedule still recurs (so recurs(n) bounds the total number of
 * retries) and waits the longest delay, which is the exponential one because
 * recurs has no delay. Effect.retry(effect, schedule) wraps transient-failure-prone
 * operations (network fetches, LLM calls) so that flaky upstreams don't kill
 * the whole pipeline on the first hiccup.
 *
 * Retry policy values come from RunPipelineInput so tests can disable retries
 * (attempts: 0) and production can tune them without touching this file.
 *
 * Retries only help for *transient* failures. A 401 from Gemini won't get
 * better on retry — it'll just cost more money. The right answer is to tune
 * these policies based on observed failure modes rather than max them out.
 */
type RetryPolicy = {
	/** Number of additional attempts beyond the first. 0 disables retry. */
	attempts: number;
	/** Base delay for the exponential backoff, in milliseconds. */
	baseDelayMs: number;
};

const DEFAULT_NETWORK_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 500 };
const DEFAULT_LLM_RETRY: RetryPolicy = { attempts: 2, baseDelayMs: 1000 };

function scheduleFromPolicy(
	policy: RetryPolicy,
): Schedule.Schedule<Duration.Duration> {
	return Schedule.max([
		Schedule.exponential(Duration.millis(policy.baseDelayMs)),
		Schedule.recurs(policy.attempts),
	]);
}

type BodyConfig = {
	slug: string;
	name: string;
	/** eGov document-center search type id (e.g. "12" for minutes). */
	egovSearchType?: string;
	/**
	 * Required when `egovSearchType` is shared across multiple bodies — the
	 * portal's searchType=12 returns every "minutes" row regardless of body, so
	 * listings whose title doesn't match this pattern belong to a sibling and
	 * must be skipped before storage. See #35.
	 */
	egovTitlePattern?: RegExp;
	/** Full Finalsite page URL (e.g. https://www.rbbschools.net/school-board). */
	finalsiteUrl?: string;
	/** YouTube playlist ID for the body's meeting recordings. */
	youtubePlaylistId?: string;
	/**
	 * What a playlist title must start with to be this body's recording, e.g.
	 * "Ellettsville Town Council". Defaults to `name`.
	 */
	youtubeTitlePrefix?: string;
	/** ISO date; playlist videos dated earlier are ignored. */
	youtubeSince?: string;
	/**
	 * Terms this body's meetings use that a resident may not know, one
	 * "TERM — gloss" line each. Passed to the summarizer's writing call, so a
	 * term local to one body is not glossed in another's report.
	 */
	glossary?: readonly string[];
	/**
	 * Why the body is left out of runs on purpose. A paused body is not
	 * requested or checked for staleness, and every run reports this reason.
	 */
	paused?: string;
};

/** The source paths a run can be limited to. */
const PIPELINE_SOURCES = ["egov", "finalsite", "youtube"] as const;
type PipelineSource = (typeof PIPELINE_SOURCES)[number];

type RunPipelineInput = {
	bodies: BodyConfig[];
	/** Milliseconds to sleep between eGov document downloads. Production: 300_000. */
	crawlDelayMs: number;
	/** Milliseconds to sleep between YouTube transcription calls. Production: 2000-5000. */
	youtubeDelayMs?: number;
	/**
	 * Converts a downloaded PDF (ArrayBuffer) into a tri-state extraction
	 * result. The `method` field tells the orchestrator whether the text came
	 * from the PDF's native text layer, an OCR fallback, or — when both paths
	 * yield nothing — that the PDF is `unreadable`. The orchestrator persists
	 * the `unreadable` case as a document row with empty text and skips
	 * summarization + fiscal extraction for that meeting instead of treating
	 * it as a pipeline failure. The exception is a meeting that has a video
	 * and no documents: its unreadable PDFs are skipped and logged, not
	 * persisted, so a later readable one is still checked against the video.
	 */
	extractPdfText: (bytes: ArrayBuffer) => Promise<ExtractResult>;
	/** When true, run all stages except storage and alerts — for smoke-testing. */
	dryRun: boolean;
	/** Retry policy for network operations (scrape, download). Defaults to {3, 500ms}. */
	networkRetry?: RetryPolicy;
	/**
	 * Retry policy for the same-meeting check. Defaults to {2, 1000ms}.
	 * SummarizationService retries its own model calls, so a failed summary is
	 * not asked for again here.
	 */
	llmRetry?: RetryPolicy;
	/** Current time used for zero-results anomaly detection. Defaults to new Date(). */
	now?: Date;
	/** Source paths to run. Defaults to all of them. */
	sources?: readonly PipelineSource[];
};

/**
 * Resolved form of the pipeline input — built once in runPipeline and passed
 * through to every child so each call site can read the pre-computed schedules
 * without recomputing them per listing.
 */
type ResolvedConfig = RunPipelineInput & {
	networkSchedule: ReturnType<typeof scheduleFromPolicy>;
	llmSchedule: ReturnType<typeof scheduleFromPolicy>;
	youtubeDelayMs: number;
	now: Date;
	enabledSources: ReadonlySet<PipelineSource>;
};

type PipelineResult = {
	processed: number;
	errors: number;
};

/** What a run did for one body. */
type BodyReport = { slug: string; name: string } & (
	| (PipelineResult & {
			outcome: "ran";
			/** Measured after the import, so it counts what this run stored. */
			content: ContentAge;
	  })
	| { outcome: "paused"; reason: string }
);

/** A whole run: the totals, and one report per body in the order they ran. */
type RunResult = PipelineResult & { bodies: BodyReport[] };

/**
 * One item's result. `requested: false` marks an item settled without a
 * request to its source, which the per-item delay has no reason to pace.
 */
type ItemResult = PipelineResult & { requested?: false };

/**
 * Whether the item in flight has asked its source for anything yet, which is
 * what the delay paces when the item fails. It starts out true; a processor
 * that does work before its first request sets it false until the request.
 */
type RequestMark = { requested: boolean };

const SETTLED_WITHOUT_REQUEST: ItemResult = {
	processed: 0,
	errors: 0,
	requested: false,
};

/**
 * Runs the full 5-stage pipeline (scrape → extract → transcribe → summarize
 * → store) for each configured body, in sequence.
 */
function runPipeline(
	input: RunPipelineInput,
): Effect.Effect<
	RunResult,
	never,
	| EgovScraper
	| FinalsiteScraper
	| YouTubeScraper
	| TranscriptionService
	| SummarizationService
	| StorageService
	| AlertService
	| DramaDetectionService
	| MeetingMatchService
> {
	const config: ResolvedConfig = {
		...input,
		networkSchedule: scheduleFromPolicy(
			input.networkRetry ?? DEFAULT_NETWORK_RETRY,
		),
		llmSchedule: scheduleFromPolicy(input.llmRetry ?? DEFAULT_LLM_RETRY),
		youtubeDelayMs: input.youtubeDelayMs ?? 2000,
		now: input.now ?? new Date(),
		enabledSources: new Set(input.sources ?? PIPELINE_SOURCES),
	};

	return Effect.gen(function* () {
		let processed = 0;
		let errors = 0;
		const bodies: BodyReport[] = [];

		for (const body of input.bodies) {
			const { slug, name, paused } = body;
			if (paused !== undefined) {
				bodies.push({ slug, name, outcome: "paused", reason: paused });
				continue;
			}
			const { content, ...counts } = yield* runPipelineForBody(body, config);
			processed += counts.processed;
			errors += counts.errors;
			bodies.push({ slug, name, outcome: "ran", ...counts, content });
		}

		return { processed, errors, bodies };
	});
}

function runPipelineForBody(
	body: BodyConfig,
	config: ResolvedConfig,
): Effect.Effect<
	PipelineResult & { content: ContentAge },
	never,
	| EgovScraper
	| FinalsiteScraper
	| YouTubeScraper
	| TranscriptionService
	| SummarizationService
	| StorageService
	| AlertService
	| DramaDetectionService
	| MeetingMatchService
> {
	return Effect.gen(function* () {
		let processed = 0;
		let errors = 0;

		if (body.egovSearchType && config.enabledSources.has("egov")) {
			const egovResult = yield* runEgovForBody(body, config);
			processed += egovResult.processed;
			errors += egovResult.errors;
		}

		if (body.finalsiteUrl && config.enabledSources.has("finalsite")) {
			const finalsiteResult = yield* runFinalsiteForBody(body, config);
			processed += finalsiteResult.processed;
			errors += finalsiteResult.errors;
		}

		if (body.youtubePlaylistId && config.enabledSources.has("youtube")) {
			const youtubeResult = yield* runYouTubeForBody(body, config);
			processed += youtubeResult.processed;
			errors += youtubeResult.errors;
		}

		const content = yield* checkContentAge(body, config.now);
		if (content.kind === "unknown") errors += 1;

		return { processed, errors, content };
	});
}

// ---------------------------------------------------------------------------
// Shared per-source helpers
// ---------------------------------------------------------------------------

/**
 * Effect teaching note: All three source paths share the same "fetch the
 * listings or fall through to an alert" pattern. Rather than inline the
 * Effect.map + Effect.catch in every runXForBody function, this helper
 * takes a pre-composed fetch effect (the caller is responsible for applying
 * retry, because the retry schedule is scoped to the caller's config) and
 * returns a discriminated union the caller can switch on.
 *
 * The generic `E extends TaggedPipelineError` constraint lets callers pass
 * scraper-specific error unions (e.g. NetworkError | ParseError) without
 * casting — the structural overlap with TaggedPipelineError is what matters
 * for the alertAndRecover call.
 *
 * A listing with no rows at all is a failure too. Every configured source
 * keeps its past meetings listed, so an empty one means the scraper is
 * reading the wrong page or can no longer read the right one.
 */
function fetchListingsOrAlert<T, E extends TaggedPipelineError>(
	body: BodyConfig,
	fetchEffect: Effect.Effect<T[], E>,
): Effect.Effect<
	{ ok: true; listings: T[] } | { ok: false },
	never,
	AlertService
> {
	return fetchEffect.pipe(
		Effect.filterOrFail(
			(listings) => listings.length > 0,
			() =>
				new ParseError({
					source: body.slug,
					message:
						"The listing page answered but has no rows this scraper can read. The page may have moved or changed.",
				}),
		),
		Effect.map((listings) => ({ ok: true as const, listings })),
		Effect.catch((error) =>
			alertAndRecover(body, "scrape", error, "body").pipe(
				Effect.as({ ok: false as const }),
			),
		),
	);
}

/**
 * Effect teaching note: The second shared shape across every source path is
 * the per-item loop — iterate items, run processItem with its own catch
 * to alertAndRecover so one broken item doesn't stop the body, accumulate a
 * PipelineResult, and optionally sleep between items for rate-limit
 * compliance. Pulling this into one place means a change to the per-item
 * error path (or the delay strategy, or the filter semantics) edits one
 * function instead of three.
 *
 * The `R` type parameter carries the requirements of `processItem` straight
 * through to the caller, so each source keeps its own precise
 * `Effect.Effect<..., ..., EgovScraper | ...>` requirements in the return
 * type without any cast.
 */
function iterateWithAlertRecovery<TItem, R>(
	body: BodyConfig,
	items: readonly TItem[],
	options: {
		processItem: (
			item: TItem,
			mark: RequestMark,
		) => Effect.Effect<ItemResult, TaggedPipelineError, R>;
		delayBetweenItemsMs: number;
		shouldProcess?: (item: TItem) => boolean;
	},
): Effect.Effect<PipelineResult, never, R | AlertService> {
	return Effect.gen(function* () {
		let processed = 0;
		let errors = 0;

		for (const item of items) {
			if (options.shouldProcess && !options.shouldProcess(item)) continue;

			const mark: RequestMark = { requested: true };
			const outcome = yield* options.processItem(item, mark).pipe(
				Effect.map((result) => ({
					result,
					requested: result.requested !== false,
				})),
				Effect.catch((error) =>
					alertAndRecover(body, listingFailureStage(error), error, "item").pipe(
						Effect.as({
							result: { processed: 0, errors: 1 },
							requested: mark.requested && error._tag !== "UndatedListingError",
						}),
					),
				),
			);

			processed += outcome.result.processed;
			errors += outcome.result.errors;

			// The delay paces requests to the source. A listing held for its
			// date, or settled from what storage already holds, made no request
			// and has nothing to pace.
			if (options.delayBetweenItemsMs > 0 && outcome.requested) {
				yield* Effect.sleep(Duration.millis(options.delayBetweenItemsMs));
			}
		}

		return { processed, errors };
	});
}

/**
 * Asks the same-meeting check whether a transcript summary and a documents
 * summary describe one meeting. The check runs under the LLM retry schedule
 * and is bracketed by `<source>.match.start` and `<source>.match.finish` logs;
 * the finish log carries the outcome, probability and shared identifiers.
 * Retries that run out surface as the check's error.
 */
function runSameMeetingCheck(
	source: "egov" | "finalsite" | "youtube",
	meetingId: MeetingSourceState["meetingId"],
	summaries: MeetingMatchInput,
	config: ResolvedConfig,
): Effect.Effect<MatchResult, MeetingMatchError, MeetingMatchService> {
	return Effect.gen(function* () {
		const matcher = yield* MeetingMatchService;
		yield* Effect.log(`${source}.match.start`).pipe(
			Effect.annotateLogs({ meetingId }),
		);
		const match = yield* matcher
			.check(summaries)
			.pipe(Effect.retry(config.llmSchedule));
		yield* Effect.log(`${source}.match.finish`).pipe(
			Effect.annotateLogs({
				meetingId,
				outcome: match.outcome,
				probability: match.probability,
				sharedIdentifiers: match.sharedIdentifiers,
			}),
		);
		return match;
	});
}

/**
 * Settles a listing's documents against a meeting that already has documents:
 * attaches the ones the meeting lacks, then rebuilds the summary from every
 * source the meeting now holds. No same-meeting check is needed, since the
 * source dated both sets of documents itself.
 *
 * A listing is re-read on every run, so most calls bring nothing new. Those
 * cost no summarize call: `regenerateMeetingSummary` compares fingerprints
 * and leaves a summary stored without one alone.
 */
function attachDocumentsAndRegenerate(input: {
	meetingId: number;
	bodyName: string;
	meeting: Omit<
		MeetingInput,
		"summary" | "fiscalDecisions" | "budgetDiscussions"
	>;
	meetingContext: string;
	glossary: readonly string[] | undefined;
	officials: readonly Official[];
	config: ResolvedConfig;
}): Effect.Effect<
	void,
	DatabaseError | LlmError,
	StorageService | SummarizationService | AlertService
> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;

		const held = yield* storage.getMeetingSources(input.meetingId);
		const heldUrls = new Set(held.documents.map((d) => d.sourceUrl));
		const bringsNewDocument = input.meeting.documents.some(
			(d) => !heldUrls.has(d.sourceUrl),
		);

		if (bringsNewDocument) {
			// `regenerateMeetingSummary` leaves a summary stored without a
			// fingerprint alone, and it would look current after the attach, so a
			// failed regeneration would never be retried. Stamping it with the
			// fingerprint of the sources it was built from first makes the attach
			// leave it visibly behind and due. The one kind it read goes in the
			// same stamp: after the attach, the meeting's rows no longer say.
			yield* storage.stampSummarySources({
				meetingId: input.meetingId,
				builtFrom: held,
			});
			yield* storage.storeMeeting(input.meeting);
		}

		yield* regenerateAndAlert({
			meetingId: input.meetingId,
			bodyName: input.bodyName,
			meetingDate: input.meeting.date,
			meetingContext: input.meetingContext,
			glossary: input.glossary,
			officials: input.officials,
			config: input.config,
		}).pipe(Effect.annotateLogs({ bringsNewDocument }));
	});
}

/**
 * Rebuilds a meeting's summary if its sources changed, and alerts when the
 * rebuilt summary is newly held.
 */
function regenerateAndAlert(input: {
	meetingId: number;
	bodyName: string;
	meetingDate: string;
	meetingContext: string;
	glossary: readonly string[] | undefined;
	officials: readonly Official[];
	config: ResolvedConfig;
}): Effect.Effect<
	void,
	DatabaseError | LlmError,
	StorageService | SummarizationService | AlertService
> {
	return Effect.gen(function* () {
		yield* Effect.log("regenerate.start").pipe(
			Effect.annotateLogs({ meetingId: input.meetingId }),
		);
		const regeneration = yield* regenerateMeetingSummary({
			meetingId: input.meetingId,
			meetingContext: input.meetingContext,
			glossary: input.glossary,
			officials: input.officials,
		});
		yield* Effect.log("regenerate.finish").pipe(
			Effect.annotateLogs({
				meetingId: input.meetingId,
				regenerated: regeneration.regenerated,
			}),
		);
		if (regeneration.regenerated) {
			yield* alertOnStoredSummary({
				bodyName: input.bodyName,
				meetingDate: input.meetingDate,
				newlyHeld: regeneration.newlyHeld,
				prePublish: regeneration.prePublish,
				rowNotes: regeneration.rowNotes,
				fiscalDecisions: regeneration.fiscalDecisions,
			});
		}
	});
}

/**
 * Settles a listing's documents against a meeting that has a transcript and
 * no documents. The documents were summarized alone, and that summary is
 * checked against the meeting's stored transcript summary. A match attaches
 * the documents and rebuilds the summary from every source. On any other
 * outcome the documents win, being the official record: the video is held,
 * its transcript and drama assessment are detached, and the meeting takes the
 * documents and their summary. A check that fails is an error that leaves the
 * meeting as it was, so the next run asks again.
 *
 * `settled` is false for a meeting with no stored summary, which leaves the
 * check nothing to read.
 */
function matchDocumentsToMeeting(input: {
	source: "egov" | "finalsite";
	body: BodyConfig;
	meeting: MeetingSourceState;
	documents: Omit<
		MeetingInput,
		"summary" | "fiscalDecisions" | "budgetDiscussions"
	>;
	documentsSummary: SummarizationResult;
	meetingContext: string;
	config: ResolvedConfig;
}): Effect.Effect<
	{ settled: boolean },
	DatabaseError | LlmError | MeetingMatchError,
	StorageService | SummarizationService | MeetingMatchService | AlertService
> {
	const { source, body, meeting, config } = input;
	const summary = input.documentsSummary;
	return Effect.gen(function* () {
		const storage = yield* StorageService;

		const transcriptSummary = yield* storage.getMatchableSummary(
			meeting.meetingId,
		);
		if (transcriptSummary === null) return { settled: false };

		const match = yield* runSameMeetingCheck(
			source,
			meeting.meetingId,
			{ transcriptSummary, documentsSummary: summary },
			config,
		);

		if (match.outcome === "match") {
			yield* attachDocumentsAndRegenerate({
				meetingId: meeting.meetingId,
				bodyName: body.name,
				meeting: input.documents,
				meetingContext: input.meetingContext,
				glossary: body.glossary,
				officials: officialsFor(body.slug, meeting.date),
				config,
			});
			return { settled: true };
		}

		// The hold is written before the transcript goes, so no video run can
		// find the video neither attached nor held and transcribe it again.
		// The stored transcript carries no title, so the URL stands in for it.
		const transcriptUrl = meeting.transcriptSourceUrl;
		const videoId = transcriptUrl && videoIdFromUrl(transcriptUrl);
		if (transcriptUrl && videoId) {
			yield* holdVideoAndAlert(
				body,
				{ videoId, title: transcriptUrl },
				{
					// A hold always carries a reason; this names the weaker one
					// should a check ever return a hold without it.
					reason: match.reason ?? "signals-disagree",
					meetingDate: meeting.date,
					probability: match.probability,
					sharedIdentifiers: match.sharedIdentifiers,
					candidateMeetingId: meeting.meetingId,
				},
				config,
			);
		}

		// A summary stored without a fingerprint would look current once the
		// documents are attached, so it is stamped as the transcript's first,
		// kind included: it stays the stored summary until the replace below.
		yield* storage.stampSummarySources({
			meetingId: meeting.meetingId,
			builtFrom: { transcriptAlone: { sourceUrl: transcriptUrl } },
		});
		yield* storage.detachTranscript(meeting.meetingId);
		yield* Effect.log(`${source}.transcript.detached`).pipe(
			Effect.annotateLogs({ meetingId: meeting.meetingId, transcriptUrl }),
		);

		yield* storage.storeMeeting(input.documents);
		const { newlyHeld } = yield* storage.replaceMeetingSummary({
			meetingId: meeting.meetingId,
			summary: {
				highlights: summary.highlights,
				prose: summary.prose,
				model: summary.model,
				publication: newPublication(summary.prePublish),
			},
			fiscalDecisions: summary.fiscalDecisions,
			budgetDiscussions: summary.budgetDiscussions,
			sourceKinds: ["documents"],
			sourceFingerprint: fingerprintOfSources({
				documents: input.documents.documents,
			}),
			sourceDisagreements: summary.sourceDisagreements,
		});
		yield* alertOnStoredSummary({
			bodyName: body.name,
			meetingDate: meeting.date,
			newlyHeld,
			prePublish: summary.prePublish,
			rowNotes: summary.rowNotes,
			fiscalDecisions: summary.fiscalDecisions,
		});
		return { settled: true };
	});
}

// ---------------------------------------------------------------------------
// eGov path
// ---------------------------------------------------------------------------

function runEgovForBody(
	body: BodyConfig & { egovSearchType?: string },
	config: ResolvedConfig,
): Effect.Effect<
	PipelineResult,
	never,
	| EgovScraper
	| SummarizationService
	| StorageService
	| MeetingMatchService
	| AlertService
> {
	return Effect.gen(function* () {
		const searchType = body.egovSearchType;
		if (!searchType) return { processed: 0, errors: 0 };

		const scraper = yield* EgovScraper;

		const listingsResult = yield* fetchListingsOrAlert(
			body,
			scraper
				.scrapeListings({ searchType, page: 1 })
				.pipe(Effect.retry(config.networkSchedule)),
		);

		if (!listingsResult.ok) return { processed: 0, errors: 1 };

		const titlePattern = body.egovTitlePattern;

		return yield* iterateWithAlertRecovery(body, listingsResult.listings, {
			processItem: (listing, mark) =>
				processEgovListing(body, listing, config, mark),
			delayBetweenItemsMs: config.crawlDelayMs,
			shouldProcess: titlePattern
				? (listing) => titlePattern.test(listing.title)
				: undefined,
		});
	});
}

function processEgovListing(
	body: BodyConfig,
	listing: EgovDocumentListing,
	config: ResolvedConfig,
	mark: RequestMark,
): Effect.Effect<
	PipelineResult,
	TaggedPipelineError,
	| EgovScraper
	| SummarizationService
	| StorageService
	| MeetingMatchService
	| AlertService
> {
	return Effect.gen(function* () {
		const scraper = yield* EgovScraper;
		const summarizer = yield* SummarizationService;
		const storage = yield* StorageService;

		// Nothing has been asked of the portal until the download below, so a
		// failure before it has no request to pace.
		mark.requested = false;

		// The listing cell is the upload date, which collapses to the day staff
		// posted a batch. Filing a meeting under it merges distinct meetings
		// onto a date none of them took place, so a title with no readable
		// date is held for the operator rather than guessed at.
		const meetingDate = listing.meetingDate;
		if (meetingDate === null) {
			return yield* Effect.fail(
				new UndatedListingError({
					title: listing.title,
					uploadDate: listing.date,
				}),
			);
		}

		const existing = config.dryRun
			? null
			: yield* storage.getMeetingSourceState({
					bodySlug: body.slug,
					date: meetingDate,
					session: "",
				});

		// The summary's fingerprint is built from source URLs, so a document the
		// meeting already holds under this URL cannot change it, and downloading
		// it again would spend a request and the crawl delay to store nothing.
		// Regeneration still runs: it is how a summary left behind by a failed
		// run catches up, and it asks nothing of the portal.
		if (existing?.hasDocuments) {
			const held = yield* storage.getMeetingSources(existing.meetingId);
			if (held.documents.some((d) => d.sourceUrl === listing.downloadUrl)) {
				yield* Effect.log("egov.listing.skipped").pipe(
					Effect.annotateLogs({
						meetingId: existing.meetingId,
						date: meetingDate,
						reason: "already-stored",
					}),
				);
				yield* regenerateAndAlert({
					meetingId: existing.meetingId,
					bodyName: body.name,
					meetingDate,
					meetingContext: `${body.name}, ${meetingDate}`,
					glossary: body.glossary,
					officials: officialsFor(body.slug, meetingDate),
					config,
				});
				return SETTLED_WITHOUT_REQUEST;
			}
		}

		mark.requested = true;
		yield* Effect.log("egov.download.start");
		const bytes = yield* scraper
			.downloadDocument(listing.downloadUrl)
			.pipe(Effect.retry(config.networkSchedule));
		yield* Effect.log("egov.download.finish").pipe(
			Effect.annotateLogs({ bytes: bytes.byteLength }),
		);

		yield* Effect.log("egov.extract.start");
		const extraction = yield* Effect.tryPromise({
			try: () => config.extractPdfText(bytes),
			catch: (error) =>
				new PipelineExtractError({
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		yield* Effect.log("egov.extract.finish").pipe(
			Effect.annotateLogs({ method: extraction.method }),
		);

		// The title is the portal's label for the upload, and the upload can be
		// another meeting's document. A document that states a different date
		// than its title is held for the operator, since either could be wrong.
		const openingDate = extractOpeningDate(extraction.text);
		if (openingDate !== null && openingDate !== meetingDate) {
			return yield* Effect.fail(
				new MisdatedListingError({
					title: listing.title,
					titleDate: meetingDate,
					openingDate,
				}),
			);
		}

		// A meeting that already has documents takes this one as a further
		// source of the same summary. One that has only a transcript is
		// settled below, once this document has a summary of its own.
		if (existing?.hasDocuments) {
			yield* attachDocumentsAndRegenerate({
				meetingId: existing.meetingId,
				bodyName: body.name,
				meeting: {
					bodySlug: body.slug,
					date: meetingDate,
					meetingType: "regular",
					documents: [
						{
							sourceUrl: listing.downloadUrl,
							rawText: extraction.text,
							documentType: listing.documentType,
							extractionMethod: extraction.method,
						},
					],
				},
				meetingContext: `${body.name}, ${meetingDate}`,
				glossary: body.glossary,
				officials: officialsFor(body.slug, meetingDate),
				config,
			});
			return { processed: 1, errors: 0 };
		}

		// Unreadable branch: persist the document row so the meeting appears in
		// listings with a link to the PDF, but skip summarization + fiscal
		// extraction entirely. Dropping the row would make a meeting whose only
		// source is a scanned PDF invisible on the public site. The exception
		// is a meeting that already has a video and no documents, which stores
		// nothing.
		if (extraction.method === "unreadable") {
			if (config.dryRun) return { processed: 1, errors: 0 };

			// A document with no text cannot be checked against the meeting's
			// video, and a meeting that held it would take every later document
			// without a check. The listing is read again on every run, so it is
			// settled once a readable document arrives.
			if (existing && existing.transcriptSourceUrl !== null) {
				yield* Effect.log("egov.listing.skipped").pipe(
					Effect.annotateLogs({
						meetingId: existing.meetingId,
						date: meetingDate,
						reason: "unreadable-for-video-only-meeting",
					}),
				);
				return { processed: 1, errors: 0 };
			}

			yield* storage.storeMeeting({
				bodySlug: body.slug,
				date: meetingDate,
				meetingType: "regular",
				documents: [
					{
						sourceUrl: listing.downloadUrl,
						rawText: "",
						documentType: listing.documentType,
						extractionMethod: "unreadable",
					},
				],
			});

			return { processed: 1, errors: 0 };
		}

		yield* Effect.log("egov.summarize.start");
		const summary = yield* summarizer.summarize({
			sources: [{ kind: "documents", text: extraction.text }],
			meetingContext: `${body.name}, ${meetingDate}`,
			glossary: body.glossary,
			officials: officialsFor(body.slug, meetingDate),
		});
		yield* Effect.log("egov.summarize.finish");

		if (config.dryRun) return { processed: 1, errors: 0 };

		const documents = {
			bodySlug: body.slug,
			date: meetingDate,
			meetingType: "regular",
			documents: [
				{
					sourceUrl: listing.downloadUrl,
					rawText: extraction.text,
					documentType: listing.documentType,
					extractionMethod: extraction.method,
				},
			],
		} satisfies MeetingInput;

		if (existing && existing.transcriptSourceUrl !== null) {
			const { settled } = yield* matchDocumentsToMeeting({
				source: "egov",
				body,
				meeting: existing,
				documents,
				documentsSummary: summary,
				meetingContext: `${body.name}, ${meetingDate}`,
				config,
			});
			if (settled) return { processed: 1, errors: 0 };
		}

		const meetingInput: MeetingInput = {
			...documents,
			summary: {
				highlights: summary.highlights,
				prose: summary.prose,
				model: summary.model,
				sourceKinds: ["documents"],
				sourceFingerprint: fingerprintOfSources({
					documents: [{ sourceUrl: listing.downloadUrl }],
				}),
				publication: newPublication(summary.prePublish),
			},
			fiscalDecisions: summary.fiscalDecisions,
			budgetDiscussions: summary.budgetDiscussions,
		};

		const stored = yield* storage.storeMeeting(meetingInput);
		yield* alertOnStoredSummary({
			bodyName: body.name,
			meetingDate,
			newlyHeld: stored.newlyHeld,
			prePublish: summary.prePublish,
			rowNotes: summary.rowNotes,
			fiscalDecisions: summary.fiscalDecisions,
		});

		return { processed: 1, errors: 0 };
	}).pipe(
		Effect.annotateLogs({
			body: body.slug,
			source: "egov",
			url: listing.downloadUrl,
		}),
	);
}

// ---------------------------------------------------------------------------
// Finalsite path
// ---------------------------------------------------------------------------

function runFinalsiteForBody(
	body: BodyConfig,
	config: ResolvedConfig,
): Effect.Effect<
	PipelineResult,
	never,
	| FinalsiteScraper
	| SummarizationService
	| StorageService
	| MeetingMatchService
	| AlertService
> {
	return Effect.gen(function* () {
		const pageUrl = body.finalsiteUrl;
		if (!pageUrl) return { processed: 0, errors: 0 };

		const scraper = yield* FinalsiteScraper;

		const listingsResult = yield* fetchListingsOrAlert(
			body,
			scraper
				.scrapeListings({ pageUrl })
				.pipe(Effect.retry(config.networkSchedule)),
		);

		if (!listingsResult.ok) return { processed: 0, errors: 1 };

		return yield* iterateWithAlertRecovery(body, listingsResult.listings, {
			processItem: (listing) => processFinalsiteListing(body, listing, config),
			delayBetweenItemsMs: 0,
			shouldProcess: (listing) => listing.documents.length > 0,
		});
	});
}

function processFinalsiteListing(
	body: BodyConfig,
	listing: FinalsiteMeetingListing,
	config: ResolvedConfig,
): Effect.Effect<
	PipelineResult,
	TaggedPipelineError,
	| FinalsiteScraper
	| SummarizationService
	| StorageService
	| MeetingMatchService
	| AlertService
> {
	return Effect.gen(function* () {
		const scraper = yield* FinalsiteScraper;
		const summarizer = yield* SummarizationService;
		const storage = yield* StorageService;

		const reading = readFinalsiteDate(listing.date, listing.year);

		// A month-and-year cell with no day is not a dated meeting; skip it
		// without storing, downloading, or alerting.
		if (reading.kind === "month-only") {
			yield* Effect.log("finalsite.listing.skipped").pipe(
				Effect.annotateLogs({
					reason: "month-only date",
					date: listing.date,
					meetingType: listing.meetingType,
				}),
			);
			return { processed: 0, errors: 0 };
		}

		// A date cell the parser cannot read is held for the operator rather
		// than filed under a guessed date, which would merge distinct meetings.
		if (reading.kind === "unreadable") {
			return yield* Effect.fail(
				new UndatedListingError({
					title: `${listing.meetingType} (${listing.date})`,
					uploadDate: null,
				}),
			);
		}
		const meetingDate = reading.date;

		// The session slug is part of the meeting's key, and an empty one is the
		// value that merges every meeting on a date. A type cell that slugs to
		// nothing is held for the operator for the same reason.
		const session = sessionSlug(listing.meetingType);
		if (session === "") {
			return yield* Effect.fail(
				new UnsessionedListingError({
					title: `${listing.meetingType} (${listing.date})`,
				}),
			);
		}

		const documents: MeetingInput["documents"] = [];
		const readableSources: LabelledSource[] = [];

		for (const doc of listing.documents) {
			yield* Effect.gen(function* () {
				yield* Effect.log("finalsite.download.start");
				const bytes = yield* scraper
					.downloadDocument(doc.uuid)
					.pipe(Effect.retry(config.networkSchedule));
				yield* Effect.log("finalsite.download.finish").pipe(
					Effect.annotateLogs({ bytes: bytes.byteLength }),
				);

				yield* Effect.log("finalsite.extract.start");
				const extraction = yield* Effect.tryPromise({
					try: () => config.extractPdfText(bytes),
					catch: (error) =>
						new PipelineExtractError({
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				yield* Effect.log("finalsite.extract.finish").pipe(
					Effect.annotateLogs({ method: extraction.method }),
				);

				documents.push({
					sourceUrl: doc.downloadUrl,
					rawText: extraction.text,
					documentType:
						doc.documentType === "notice" ? "agenda" : doc.documentType,
					extractionMethod: extraction.method,
				});
				if (extraction.method !== "unreadable") {
					readableSources.push({ kind: "documents", text: extraction.text });
				}
			}).pipe(Effect.annotateLogs({ uuid: doc.uuid, url: doc.downloadUrl }));
		}

		const meetingType = meetingTypeFromFinalsiteLabel(listing.meetingType);

		// A meeting that already has documents takes these as further sources
		// of the same summary. One that has only a transcript is settled below,
		// once these documents have a summary of their own.
		const existing = config.dryRun
			? null
			: yield* storage.getMeetingSourceState({
					bodySlug: body.slug,
					date: meetingDate,
					session,
				});
		if (existing?.hasDocuments) {
			yield* attachDocumentsAndRegenerate({
				meetingId: existing.meetingId,
				bodyName: body.name,
				meeting: {
					bodySlug: body.slug,
					date: meetingDate,
					session,
					meetingType,
					documents,
				},
				meetingContext: `${body.name}, ${listing.date}`,
				glossary: body.glossary,
				officials: officialsFor(body.slug, meetingDate),
				config,
			});
			return { processed: 1, errors: 0 };
		}

		// If every document for the meeting came back unreadable, skip
		// summarization and persist the meeting + document rows so the meeting
		// still appears in listings with a PDF link, unless the meeting already
		// has a video and no documents, which stores nothing. Otherwise
		// summarize the readable documents together and persist normally.
		const allUnreadable = documents.every(
			(d) => d.extractionMethod === "unreadable",
		);

		if (allUnreadable) {
			if (config.dryRun) return { processed: 1, errors: 0 };

			// Documents with no text cannot be checked against the meeting's
			// video, and a meeting that held them would take every later document
			// without a check. The listing is read again on every run, so it is
			// settled once a readable document arrives.
			if (existing && existing.transcriptSourceUrl !== null) {
				yield* Effect.log("finalsite.listing.skipped").pipe(
					Effect.annotateLogs({
						meetingId: existing.meetingId,
						date: meetingDate,
						session,
						reason: "unreadable-for-video-only-meeting",
					}),
				);
				return { processed: 1, errors: 0 };
			}

			yield* storage.storeMeeting({
				bodySlug: body.slug,
				date: meetingDate,
				session,
				meetingType,
				documents,
			});

			return { processed: 1, errors: 0 };
		}

		yield* Effect.log("finalsite.summarize.start");
		const summary = yield* summarizer.summarize({
			sources: readableSources,
			meetingContext: `${body.name}, ${listing.date}`,
			glossary: body.glossary,
			officials: officialsFor(body.slug, meetingDate),
		});
		yield* Effect.log("finalsite.summarize.finish");

		if (config.dryRun) return { processed: 1, errors: 0 };

		const meeting = {
			bodySlug: body.slug,
			date: meetingDate,
			session,
			meetingType,
			documents,
		} satisfies MeetingInput;

		if (existing && existing.transcriptSourceUrl !== null) {
			const { settled } = yield* matchDocumentsToMeeting({
				source: "finalsite",
				body,
				meeting: existing,
				documents: meeting,
				documentsSummary: summary,
				meetingContext: `${body.name}, ${listing.date}`,
				config,
			});
			if (settled) return { processed: 1, errors: 0 };
		}

		const stored = yield* storage.storeMeeting({
			...meeting,
			summary: {
				highlights: summary.highlights,
				prose: summary.prose,
				model: summary.model,
				sourceKinds: ["documents"],
				sourceFingerprint: fingerprintOfSources({ documents }),
				publication: newPublication(summary.prePublish),
			},
			fiscalDecisions: summary.fiscalDecisions,
			budgetDiscussions: summary.budgetDiscussions,
		});
		yield* alertOnStoredSummary({
			bodyName: body.name,
			meetingDate,
			newlyHeld: stored.newlyHeld,
			prePublish: summary.prePublish,
			rowNotes: summary.rowNotes,
			fiscalDecisions: summary.fiscalDecisions,
		});

		return { processed: 1, errors: 0 };
	}).pipe(Effect.annotateLogs({ body: body.slug, source: "finalsite" }));
}

// ---------------------------------------------------------------------------
// YouTube path
// ---------------------------------------------------------------------------

function runYouTubeForBody(
	body: BodyConfig,
	config: ResolvedConfig,
): Effect.Effect<
	PipelineResult,
	never,
	| YouTubeScraper
	| TranscriptionService
	| SummarizationService
	| StorageService
	| AlertService
	| DramaDetectionService
	| MeetingMatchService
> {
	return Effect.gen(function* () {
		const playlistId = body.youtubePlaylistId;
		if (!playlistId) return { processed: 0, errors: 0 };

		const scraper = yield* YouTubeScraper;

		const videosResult = yield* fetchListingsOrAlert(
			body,
			scraper
				.listPlaylistVideos(playlistId)
				.pipe(Effect.retry(config.networkSchedule)),
		);

		if (!videosResult.ok) return { processed: 0, errors: 1 };

		return yield* iterateWithAlertRecovery(body, videosResult.listings, {
			processItem: (video) => processPlaylistVideo(body, video, config),
			delayBetweenItemsMs: config.youtubeDelayMs,
		});
	});
}

function videoUrl(videoId: string): string {
	return `https://www.youtube.com/watch?v=${videoId}`;
}

/** The inverse of `videoUrl`: the video id in a stored video URL, if any. */
function videoIdFromUrl(url: string): string | undefined {
	return url.match(/[?&]v=([^&]+)/)?.[1];
}

/**
 * Decides what one playlist entry is before anything is fetched for it. The
 * playlist is listed in full on every run, so every outcome short of
 * transcription has to be reached from the title and storage alone.
 */
function processPlaylistVideo(
	body: BodyConfig,
	video: YouTubeVideo,
	config: ResolvedConfig,
): Effect.Effect<
	ItemResult,
	TaggedPipelineError,
	| TranscriptionService
	| SummarizationService
	| StorageService
	| DramaDetectionService
	| MeetingMatchService
	| AlertService
> {
	return Effect.gen(function* () {
		const hold = (videoHold: VideoHold) =>
			holdVideoAndAlert(body, video, videoHold, config);

		// The publish date is the day the recording reached the playlist, which
		// trails the meeting and is shared by videos posted together, and a
		// playlist can carry another body's recording. A title that is not this
		// body's dated meeting is held for the operator rather than filed.
		const titlePrefix = body.youtubeTitlePrefix ?? body.name;
		const reading = readVideoTitle(video.title, titlePrefix);
		if (reading.kind === "unrecognized") {
			// The date is recorded for the operator reading the held list; it
			// keys nothing, so any long-form date in the title will do.
			yield* hold({
				reason: "unrecognized-title",
				meetingDate: extractLongFormDate(video.title),
			});
			return SETTLED_WITHOUT_REQUEST;
		}

		if (body.youtubeSince && reading.date < body.youtubeSince) {
			return SETTLED_WITHOUT_REQUEST;
		}

		const storage = yield* StorageService;
		const sourceUrl = videoUrl(video.videoId);
		const existing = yield* storage.getMeetingSourceState({
			bodySlug: body.slug,
			date: reading.date,
			session: reading.session,
		});

		// A stored transcript whose meeting has no assessment is what a failed
		// assessment leaves. Only the scoring is owed, and it reads the stored
		// transcript, so the outcomes below that settle a stored video still
		// apply after it.
		// A dry run reports the scoring it would do and makes no detector call.
		const unassessed = yield* storage.getUnassessedTranscript(sourceUrl);
		if (unassessed && config.dryRun) {
			yield* Effect.log("youtube.video.would-score").pipe(
				Effect.annotateLogs({ videoId: video.videoId }),
			);
		}
		const settled: ItemResult =
			unassessed && !config.dryRun
				? {
						...(yield* assessOrAlert(
							{
								body,
								video,
								meetingId: unassessed.meetingId,
								transcript: unassessed.transcript,
							},
							"item",
						)),
						requested: false,
					}
				: SETTLED_WITHOUT_REQUEST;

		// This video's transcript was attached through a match and the summary
		// was not rebuilt with it, which is what a failed regeneration leaves.
		// The transcript is stored, so only the regeneration is owed.
		if (
			existing?.transcriptSourceUrl === sourceUrl &&
			existing.hasDocuments &&
			!existing.summarySourceKinds.includes("transcript")
		) {
			if (!config.dryRun) {
				yield* regenerateAndAlert({
					meetingId: existing.meetingId,
					bodyName: body.name,
					meetingDate: existing.date,
					meetingContext: `${body.name}, ${video.title}`,
					glossary: body.glossary,
					officials: officialsFor(body.slug, existing.date),
					config,
				});
			}
			return settled;
		}

		if (
			(yield* storage.hasTranscriptForVideo(sourceUrl)) ||
			(yield* storage.isVideoHeld(video.videoId))
		) {
			return settled;
		}

		if (existing === null) {
			// A document dated a day or two off may be this meeting under the
			// town's date. Filing the video on its title date would show one
			// meeting twice, so the operator decides.
			const nearby = yield* storage.findNearbyDocumentOnlyMeetings({
				bodySlug: body.slug,
				date: reading.date,
				session: reading.session,
				windowDays: NEAR_DATE_WINDOW_DAYS,
			});
			if (nearby.length > 0) {
				yield* hold({
					reason: "near-date",
					meetingDate: reading.date,
					// More than one nearby meeting names no single candidate.
					...(nearby.length === 1
						? { candidateMeetingId: nearby[0].meetingId }
						: {}),
				});
				return SETTLED_WITHOUT_REQUEST;
			}
		}

		// A meeting that holds another video's transcript has a summary this
		// video was not part of, and one with documents and no summary has
		// nothing for the same-meeting check to read. Neither can take this
		// video, and neither is a reason to hold it for good: the second
		// changes when the meeting gains a readable document.
		const documentsSummary =
			existing?.hasDocuments && existing.transcriptSourceUrl === null
				? yield* storage.getMatchableSummary(existing.meetingId)
				: null;
		if (
			existing &&
			(existing.transcriptSourceUrl !== null ||
				(existing.hasDocuments && documentsSummary === null))
		) {
			yield* Effect.log("youtube.video.skipped").pipe(
				Effect.annotateLogs({
					meetingId: existing.meetingId,
					date: reading.date,
					session: reading.session,
					reason:
						existing.transcriptSourceUrl !== null
							? "meeting-has-transcript"
							: "meeting-has-no-summary",
				}),
			);
			return SETTLED_WITHOUT_REQUEST;
		}

		const settle =
			existing && documentsSummary
				? matchVideoToMeeting({
						body,
						video,
						meeting: existing,
						documentsSummary,
						hold,
						config,
					})
				: processYouTubeVideo(
						body,
						video,
						{
							date: reading.date,
							session: reading.session,
							meetingType: meetingTypeFromFinalsiteLabel(
								reading.qualifier ?? "",
							),
						},
						config,
					);

		return yield* settle.pipe(
			// Only confirmed-disabled captions on a video past the grace period
			// are a hold. Every other transcription failure stays an error, so
			// the next run retries it. An unreadable publish date never holds.
			Effect.catchTag("TranscriptionError", (error) =>
				Effect.gen(function* () {
					if (error.captionsDisabled !== true) return yield* Effect.fail(error);
					const graceElapsed =
						config.now.getTime() - Date.parse(video.publishedAt) >=
						CAPTIONS_GRACE_DAYS * MS_PER_DAY;
					if (!graceElapsed) {
						// A disabled-captions reading that was not held is not yet
						// trusted, so the operator's alert must not state it as fact.
						return yield* new TranscriptionError({
							videoId: video.videoId,
							message: `No captions found yet for "${video.title}"; the video is retried on a later run`,
						});
					}
					yield* hold({ reason: "no-captions", meetingDate: reading.date });
					return { processed: 0, errors: 0 };
				}),
			),
		);
	}).pipe(Effect.annotateLogs({ body: body.slug, videoId: video.videoId }));
}

/** Why a video is held, and what the same-meeting check found when it ran. */
type VideoHold = Pick<
	HeldVideoInput,
	| "reason"
	| "meetingDate"
	| "probability"
	| "sharedIdentifiers"
	| "candidateMeetingId"
>;

/**
 * Records `video` as held and alerts the operator the first time only. The
 * playlist is re-read on every run, so the alert follows the write, not the
 * decision to hold. A dry run writes and alerts nothing, so it only reports
 * what it would hold.
 */
function holdVideoAndAlert(
	body: BodyConfig,
	video: VideoRef,
	hold: VideoHold,
	options: { readonly dryRun: boolean },
): Effect.Effect<void, DatabaseError, StorageService | AlertService> {
	return Effect.gen(function* () {
		if (options.dryRun) {
			yield* Effect.log("youtube.video.would-hold").pipe(
				Effect.annotateLogs({ reason: hold.reason }),
			);
			return;
		}
		const storage = yield* StorageService;
		const { created } = yield* storage.holdVideo({
			bodySlug: body.slug,
			videoId: video.videoId,
			title: video.title,
			...hold,
		});
		if (!created) return;

		yield* Effect.log("youtube.video.held").pipe(
			Effect.annotateLogs({ reason: hold.reason }),
		);
		const alert = yield* AlertService;
		yield* alert
			.sendAlert(
				formatHeldVideoAlert({
					bodyName: body.name,
					videoTitle: video.title,
					videoUrl: videoUrl(video.videoId),
					reason: hold.reason,
					meetingDate: hold.meetingDate,
				}),
			)
			.pipe(Effect.catch(() => Effect.void));
	}).pipe(Effect.annotateLogs({ body: body.slug, videoId: video.videoId }));
}

/** What processing one video needs, whether it came from a playlist or the operator. */
type VideoRef = Pick<YouTubeVideo, "videoId" | "title">;

/** The meeting a video is filed under. */
type VideoMeeting = Pick<MeetingInput, "date" | "session" | "meetingType">;

function processYouTubeVideo(
	body: BodyConfig,
	video: VideoRef,
	videoMeeting: VideoMeeting,
	config: ResolvedConfig,
	dramaAlertScope: "item" | "sole-item" = "item",
): Effect.Effect<
	PipelineResult,
	TaggedPipelineError,
	| TranscriptionService
	| SummarizationService
	| StorageService
	| DramaDetectionService
	| AlertService
> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;

		const { transcript, summary } = yield* transcribeAndSummarize(
			body,
			video,
			videoMeeting.date,
			config,
		);

		if (config.dryRun) return { processed: 1, errors: 0 };

		const sourceUrl = videoUrl(video.videoId);

		const meeting = yield* storage.storeMeeting({
			bodySlug: body.slug,
			date: videoMeeting.date,
			session: videoMeeting.session,
			meetingType: videoMeeting.meetingType,
			documents: [],
			summary: {
				highlights: summary.highlights,
				prose: summary.prose,
				model: summary.model,
				sourceKinds: ["transcript"],
				sourceFingerprint: fingerprintOfSources({
					documents: [],
					transcriptUrl: sourceUrl,
				}),
				publication: newPublication(summary.prePublish),
			},
			fiscalDecisions: summary.fiscalDecisions,
			budgetDiscussions: summary.budgetDiscussions,
		});
		yield* alertOnStoredSummary({
			bodyName: body.name,
			meetingDate: videoMeeting.date,
			newlyHeld: meeting.newlyHeld,
			prePublish: summary.prePublish,
			rowNotes: summary.rowNotes,
			fiscalDecisions: summary.fiscalDecisions,
		});

		yield* storage.storeTranscript({
			meetingId: meeting.id,
			source: transcript.source,
			rawText: transcript.rawText,
			segments: transcript.segments,
			sourceUrl,
		});

		// Drama detection runs AFTER transcript storage. Failure must not
		// regress transcript or summary persistence — those are first-class
		// transparency artifacts — so it is counted here and never raised.
		const assessed = yield* assessOrAlert(
			{ body, video, meetingId: meeting.id, transcript },
			dramaAlertScope,
		);

		return { processed: 1, errors: assessed.errors };
	}).pipe(Effect.annotateLogs({ body: body.slug, videoId: video.videoId }));
}

/** Fetches a video's transcript and summarizes it on its own. */
function transcribeAndSummarize(
	body: BodyConfig,
	video: VideoRef,
	meetingDate: string,
	config: ResolvedConfig,
): Effect.Effect<
	{ transcript: TranscriptResult; summary: SummarizationResult },
	TranscriptionError | LlmError,
	TranscriptionService | SummarizationService
> {
	return Effect.gen(function* () {
		const transcription = yield* TranscriptionService;
		const summarizer = yield* SummarizationService;

		yield* Effect.log("youtube.transcribe.start");
		// Disabled captions are a property of the video, so asking again
		// cannot succeed.
		const transcript = yield* transcription.transcribe(video.videoId).pipe(
			Effect.retry({
				schedule: config.networkSchedule,
				while: (error) => error.captionsDisabled !== true,
			}),
		);
		yield* Effect.log("youtube.transcribe.finish").pipe(
			Effect.annotateLogs({ source: transcript.source }),
		);

		yield* Effect.log("youtube.summarize.start");
		const summary = yield* summarizer.summarize({
			sources: [{ kind: "transcript", text: transcript.rawText }],
			meetingContext: `${body.name}, ${video.title}`,
			glossary: body.glossary,
			officials: officialsFor(body.slug, meetingDate),
		});
		yield* Effect.log("youtube.summarize.finish");

		return { transcript, summary };
	});
}

/**
 * Settles a video whose meeting already has documents. The transcript is
 * summarized alone and that summary is checked against the meeting's
 * documents summary. Only a match attaches the transcript, after which the
 * summary is rebuilt from every source; the transcript-only summary is never
 * stored. Any other outcome holds the video and leaves the meeting as it
 * was. A check that fails is an error, so the next run asks again.
 */
function matchVideoToMeeting(input: {
	body: BodyConfig;
	video: VideoRef;
	meeting: MeetingSourceState;
	documentsSummary: MatchableSummary;
	hold: (
		videoHold: VideoHold,
	) => Effect.Effect<void, DatabaseError, StorageService | AlertService>;
	config: ResolvedConfig;
}): Effect.Effect<
	PipelineResult,
	TaggedPipelineError,
	| TranscriptionService
	| SummarizationService
	| StorageService
	| DramaDetectionService
	| MeetingMatchService
	| AlertService
> {
	const { body, video, meeting, config } = input;
	return Effect.gen(function* () {
		const storage = yield* StorageService;

		const { transcript, summary } = yield* transcribeAndSummarize(
			body,
			video,
			meeting.date,
			config,
		);

		const match = yield* runSameMeetingCheck(
			"youtube",
			meeting.meetingId,
			{
				transcriptSummary: summary,
				documentsSummary: input.documentsSummary,
			},
			config,
		);

		if (match.outcome !== "match") {
			yield* input.hold({
				// A hold always carries a reason; this names the weaker one
				// should a check ever return a hold without it.
				reason: match.reason ?? "signals-disagree",
				meetingDate: meeting.date,
				probability: match.probability,
				sharedIdentifiers: match.sharedIdentifiers,
				candidateMeetingId: meeting.meetingId,
			});
			return { processed: 0, errors: 0 };
		}

		if (config.dryRun) return { processed: 1, errors: 0 };

		// `regenerateMeetingSummary` leaves a summary stored without a
		// fingerprint alone. Stamping it with the fingerprint of the sources it
		// was built from makes the attach below leave it visibly behind, and
		// stamping the one kind it read keeps the transcript from being
		// credited to it.
		yield* storage.stampSummarySources({
			meetingId: meeting.meetingId,
			builtFrom: yield* storage.getMeetingSources(meeting.meetingId),
		});

		yield* storage.storeTranscript({
			meetingId: meeting.meetingId,
			source: transcript.source,
			rawText: transcript.rawText,
			segments: transcript.segments,
			sourceUrl: videoUrl(video.videoId),
		});

		// Drama detection reads only the transcript, so it does not wait for
		// the new summary. It runs first because a failed regeneration ends
		// this video's turn, and the run that retries the regeneration does
		// not come back through here.
		const assessed = yield* assessOrAlert(
			{ body, video, meetingId: meeting.meetingId, transcript },
			"item",
		);

		yield* regenerateAndAlert({
			meetingId: meeting.meetingId,
			bodyName: body.name,
			meetingDate: meeting.date,
			meetingContext: `${body.name}, ${video.title}`,
			glossary: body.glossary,
			officials: officialsFor(body.slug, meeting.date),
			config,
		});

		return { processed: 1, errors: assessed.errors };
	});
}

function runDramaDetection(input: {
	body: BodyConfig;
	video: VideoRef;
	meetingId: number;
	transcript: TranscriptResult;
}) {
	return Effect.gen(function* () {
		const detector = yield* DramaDetectionService;
		const storage = yield* StorageService;

		const formatted = formatTranscriptWithTimestamps(input.transcript);

		const assessment = yield* detector.detect({
			sourceText: formatted,
			meetingContext: `${input.body.name}, ${input.video.title}`,
		});

		const categoryScores: Record<ScoredDramaCategory, DramaCategoryScoreInput> =
			{
				procedural_breakdown: { score: 0, evidenceQuotes: [] },
				question_looping: { score: 0, evidenceQuotes: [] },
				unanswered_questions: { score: 0, evidenceQuotes: [] },
				undecided_time: { score: 0, evidenceQuotes: [] },
				repeat_deferrals: { score: 0, evidenceQuotes: [] },
				improvised_workarounds: { score: 0, evidenceQuotes: [] },
				post_hoc_corrections: { score: 0, evidenceQuotes: [] },
			};
		for (const cat of DRAMA_CATEGORIES) {
			categoryScores[cat] = {
				score: assessment.category_scores[cat].score,
				evidenceQuotes: assessment.category_scores[cat].evidence_quotes,
			};
		}

		yield* storage.storeDramaAssessment({
			meetingId: input.meetingId,
			level: assessment.level,
			confidence: assessment.confidence,
			promptVersion: assessment.promptVersion,
			model: assessment.model,
			headline: assessment.headline,
			narrative: assessment.narrative,
			categoryScores,
		});
	});
}

/**
 * Scores a transcript and stores the assessment, and reports how it went as
 * a result. A failure alerts the operator and is counted, never raised: the
 * transcript is stored either way, and `processPlaylistVideo` scores it on
 * the next run.
 */
function assessOrAlert(
	input: Parameters<typeof runDramaDetection>[0],
	scope: AlertScope,
): Effect.Effect<
	PipelineResult,
	never,
	DramaDetectionService | StorageService | AlertService
> {
	return Effect.gen(function* () {
		yield* Effect.log("youtube.drama.start");
		const result = yield* runDramaDetection(input).pipe(
			Effect.as({ processed: 1, errors: 0 }),
			Effect.catch((error) =>
				alertDramaFailure(input.body, error, scope).pipe(
					Effect.as({ processed: 0, errors: 1 }),
				),
			),
		);
		yield* Effect.log("youtube.drama.finish");
		return result;
	});
}

function alertDramaFailure(
	body: BodyConfig,
	error: LlmError | DatabaseError,
	scope: AlertScope,
) {
	return Effect.gen(function* () {
		const alert = yield* AlertService;
		yield* alert
			.sendAlert(
				formatPipelineErrorAlert({
					stage: "drama-detection",
					bodyName: body.name,
					errorTag: error._tag,
					errorMessage: error.message,
					scope,
				}),
			)
			.pipe(Effect.catch(() => Effect.void));
	});
}

// ---------------------------------------------------------------------------
// Error + alert plumbing
// ---------------------------------------------------------------------------

/**
 * Marker for the "PDF extraction" stage — this is the one stage whose
 * failure can't come from the services themselves (they return NetworkError,
 * LlmError, etc). Having a dedicated tag lets `alertAndRecover` pattern-match
 * on it the same way it handles the service errors.
 */
class PipelineExtractError {
	readonly _tag = "PipelineExtractError";
	readonly message: string;
	constructor(input: { message: string }) {
		this.message = input.message;
	}
}

/** A listing whose title or date cell carries no date the parser can read. */
class UndatedListingError {
	readonly _tag = "UndatedListingError";
	readonly message: string;
	constructor(input: {
		title: string;
		uploadDate: string | null;
	}) {
		const uploaded = input.uploadDate ? ` (uploaded ${input.uploadDate})` : "";
		this.message = `No meeting date could be read from "${input.title}"${uploaded}. The listing was not ingested.`;
	}
}

/** A listing whose document opens with a different date than its title carries. */
class MisdatedListingError {
	readonly _tag = "MisdatedListingError";
	readonly message: string;
	constructor(input: {
		title: string;
		titleDate: string;
		openingDate: string;
	}) {
		this.message = `"${input.title}" is titled for ${input.titleDate}, but its document opens with ${input.openingDate}. The listing was not ingested.`;
	}
}

/** A listing whose type cell has no letters or digits to name its session. */
class UnsessionedListingError {
	readonly _tag = "UnsessionedListingError";
	readonly message: string;
	constructor(input: { title: string }) {
		this.message = `No session could be read from the type cell of "${input.title}". The listing was not ingested.`;
	}
}

type TaggedPipelineError =
	| NetworkError
	| ParseError
	| TranscriptionError
	| LlmError
	| MeetingMatchError
	| DatabaseError
	| PipelineExtractError
	| UndatedListingError
	| MisdatedListingError
	| UnsessionedListingError;

function listingFailureStage(error: TaggedPipelineError): string {
	switch (error._tag) {
		case "NetworkError":
			return "download";
		case "ParseError":
			return "extract";
		case "PipelineExtractError":
			return "extract";
		case "UndatedListingError":
			return "date";
		case "MisdatedListingError":
			return "date";
		case "UnsessionedListingError":
			return "session";
		case "TranscriptionError":
			return "transcribe";
		case "LlmError":
			return "summarize";
		case "MeetingMatchError":
			return "match";
		case "DatabaseError":
			return "store";
		default:
			return "unknown";
	}
}

function alertAndRecover(
	body: BodyConfig,
	stage: string,
	error: TaggedPipelineError,
	scope: AlertScope,
): Effect.Effect<void, never, AlertService> {
	return Effect.gen(function* () {
		const alert = yield* AlertService;
		const formatted = formatPipelineErrorAlert({
			stage,
			bodyName: body.name,
			errorTag: error._tag,
			errorMessage: error.message,
			scope,
		});
		yield* alert.sendAlert(formatted).pipe(Effect.catch(() => Effect.void));
	});
}

// ---------------------------------------------------------------------------
// Per-source helpers
// ---------------------------------------------------------------------------

function meetingTypeFromFinalsiteLabel(
	label: string,
): MeetingInput["meetingType"] {
	const lower = label.toLowerCase();
	if (lower.includes("special")) return "special";
	if (lower.includes("workshop")) return "workshop";
	return "regular";
}

/**
 * One-shot entry point: run the YouTube branch on a single video. Used by
 * the `drama:detect` CLI subcommand for first-run inspection of a known
 * meeting before configuring the full playlist on a body. Bypasses
 * YouTubeScraper.listPlaylistVideos entirely — the operator supplies the
 * video metadata directly.
 */
function runDramaDetectForVideo(input: {
	body: BodyConfig;
	video: VideoRef;
	meetingDate: string;
	networkRetry?: RetryPolicy;
}): Effect.Effect<
	PipelineResult,
	never,
	| TranscriptionService
	| SummarizationService
	| StorageService
	| AlertService
	| DramaDetectionService
> {
	const config: ResolvedConfig = {
		bodies: [input.body],
		crawlDelayMs: 0,
		youtubeDelayMs: 0,
		extractPdfText: async () => ({ text: "", method: "unreadable" }),
		dryRun: false,
		networkSchedule: scheduleFromPolicy(
			input.networkRetry ?? DEFAULT_NETWORK_RETRY,
		),
		llmSchedule: scheduleFromPolicy(DEFAULT_LLM_RETRY),
		now: new Date(),
		enabledSources: new Set(PIPELINE_SOURCES),
	};

	return processYouTubeVideo(
		input.body,
		input.video,
		{ date: input.meetingDate, session: "", meetingType: "regular" },
		config,
		"sole-item",
	).pipe(
		Effect.catch((error) =>
			Effect.gen(function* () {
				const alert = yield* AlertService;
				yield* alert
					.sendAlert(
						formatPipelineErrorAlert({
							stage: error._tag,
							bodyName: input.body.name,
							errorTag: error._tag,
							errorMessage: error.message,
							scope: "sole-item",
						}),
					)
					.pipe(Effect.catch(() => Effect.void));
				return { processed: 0, errors: 1 };
			}),
		),
	);
}

export {
	ZERO_RESULTS_THRESHOLD_DAYS,
	holdVideoAndAlert,
	PIPELINE_SOURCES,
	runDramaDetectForVideo,
	runPipeline,
	videoIdFromUrl,
	videoUrl,
};
export type {
	BodyReport,
	RunResult,
	BodyConfig,
	PipelineSource,
	RunPipelineInput,
	PipelineResult,
	RetryPolicy,
};
