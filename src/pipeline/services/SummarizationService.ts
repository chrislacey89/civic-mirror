import { Context, Duration, Effect, Layer, Schedule, Schema } from "effect";
import type { DecisionLabel } from "#/lib/money-kind.ts";
import type { Judge } from "#/pipeline/checks/judge.ts";
import { prePublish } from "#/pipeline/checks/prePublish.ts";
import {
	type RowNote,
	withoutResidentNames,
} from "#/pipeline/checks/rowNames.ts";
import type {
	PrePublishOutcome,
	Revision,
	WrittenDraft,
} from "#/pipeline/checks/types.ts";
import { LlmError } from "#/pipeline/errors.ts";
import {
	type FigureSearch,
	figureIsIn,
	statesFigure,
} from "#/pipeline/figureMatch.ts";
import type { Official } from "#/pipeline/officials/types.ts";
import {
	hasSourceKind,
	type LabelledSource,
	type SourceDisagreement,
	sourceTextOfKind,
} from "#/pipeline/sources.ts";
import type { LabelFn } from "./KindLabeller.ts";

/**
 * The minimum shape a fiscal decision must have for amount verification.
 * This is the input contract for {@link verifyAmounts}.
 *
 * The generic constraint `<T extends FiscalDecisionCandidate>` in verifyAmounts
 * means callers can pass objects with additional fields (like `vendor`,
 * `budgetCategory`) and those fields will be preserved in the output — the
 * function only reads the fields it needs.
 */
type FiscalDecisionCandidate = {
	title: string;
	description: string;
	amount: number;
	/** The raw dollar string as extracted by the LLM (e.g. "$50,000"). */
	originalAmount: string;
	/** 0.0–1.0 confidence score, downgraded by verification if the amount can't be found. */
	confidence: number;
};

/**
 * Two-pass verification: checks that each extracted dollar amount actually
 * appears in the source text. If the `originalAmount` string (e.g. `"$50,000"`)
 * is not found in the source, the confidence is reduced by 60% — signaling
 * that the LLM may have hallucinated the amount.
 *
 * This catches the "temporal confusion" pitfall where the LLM confuses
 * historical spending references with new decisions. For example, if the
 * minutes say "last year the council spent $200,000 on roads" and the LLM
 * extracts that as a new fiscal decision, the verification step will flag it
 * because `"$200,000"` may appear but in a historical context. (Future
 * iterations may use sentence-level matching rather than document-level.)
 *
 * The function is generic — it accepts and returns objects with any additional
 * fields beyond FiscalDecisionCandidate, only modifying `confidence`.
 *
 * @param decisions - LLM-extracted fiscal decisions to verify.
 * @param sourceText - The text the amounts must appear in; see {@link verificationText}.
 * @returns The same array with confidence scores adjusted for unverified amounts.
 */
function verifyAmounts<T extends FiscalDecisionCandidate>(
	decisions: T[],
	sourceText: string,
	options: FigureSearch = {},
): T[] {
	return decisions.map((decision) => {
		if (figureIsIn(decision.originalAmount, sourceText, options)) {
			return decision;
		}
		return { ...decision, confidence: decision.confidence * 0.4 };
	});
}

/**
 * Schema for the structured output the LLM must produce.
 *
 * Effect teaching note: Keeping the schema colocated with the service keeps
 * the "what the LLM returns" contract in one place. The orchestrator never
 * deals with raw LLM responses — it only sees `SummarizationResult`, which is
 * the schema-validated, two-pass-verified shape produced by `summarize`.
 *
 * The fields mirror the `MeetingInput` shape that `StorageService.storeMeeting`
 * expects, so the orchestrator can pipe summarizer output directly into the
 * storage call without additional transformation.
 */
const fiscalDecisionSchema = Schema.Struct({
	title: Schema.String,
	description: Schema.String,
	amount: Schema.Finite,
	originalAmount: Schema.String,
	budgetCategory: Schema.optionalKey(Schema.String),
	status: Schema.Literals(["approved", "denied", "tabled"]),
	voteRecord: Schema.optionalKey(
		Schema.Struct({
			yea: Schema.Finite,
			nay: Schema.Finite,
			abstain: Schema.Finite,
		}),
	),
	vendor: Schema.optionalKey(Schema.String),
	fundingSource: Schema.optionalKey(Schema.String),
	ordinanceNumber: Schema.optionalKey(Schema.String),
	confidence: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
	isRecurring: Schema.Boolean,
});

const budgetDiscussionSchema = Schema.Struct({
	topic: Schema.String,
	estimatedAmount: Schema.optionalKey(Schema.Finite),
	notes: Schema.optionalKey(Schema.String),
});

// Each side is quoted as its source states it. `kind` is the model's reading
// of what the two sources differ on; `droppedDisagreementKinds` acts on it and
// it is not stored.
const sourceDisagreementSchema = Schema.Struct({
	topic: Schema.String,
	documentsSay: Schema.String,
	transcriptSays: Schema.String,
	kind: Schema.Literals(["amount", "vote", "date", "name", "other"]),
});

type ReportedDisagreement = typeof sourceDisagreementSchema.Type;

/**
 * Captions garble names, so a name the transcript spells differently says
 * nothing about the meeting. The documents govern how a name is spelled.
 */
const droppedDisagreementKinds: ReadonlySet<ReportedDisagreement["kind"]> =
	new Set(["name"]);

/**
 * The reported disagreements worth showing a reader, without their kind.
 * The model's label is soft, so each disagreement dropped on it is logged. The
 * log is public and the wording can name a resident, so it is left out.
 */
function keptDisagreements(
	reported: readonly ReportedDisagreement[],
): SourceDisagreement[] {
	return reported
		.filter((disagreement) => {
			if (!droppedDisagreementKinds.has(disagreement.kind)) return true;
			console.warn(
				`[summarize] dropped source disagreement labelled "${disagreement.kind}"`,
			);
			return false;
		})
		.map(({ topic, documentsSay, transcriptSays }) => ({
			topic,
			documentsSay,
			transcriptSays,
		}));
}

/** The arrays are mutable because storage and the checks take them so. */
const summarizationOutputSchema = Schema.Struct({
	highlights: Schema.mutable(Schema.Array(Schema.String)),
	prose: Schema.String,
	fiscalDecisions: Schema.mutable(Schema.Array(fiscalDecisionSchema)),
	budgetDiscussions: Schema.mutable(Schema.Array(budgetDiscussionSchema)),
	sourceDisagreements: Schema.mutable(Schema.Array(sourceDisagreementSchema)),
});

type SummarizationOutput = typeof summarizationOutputSchema.Type;

type SummarizationInput = {
	/** Every source to summarize together. Several may share a kind. */
	sources: LabelledSource[];
	/** Short context line for the prompt (e.g. "Town Council, March 23, 2026"). */
	meetingContext: string;
	/**
	 * Terms the body's meetings use that a resident may not know, one
	 * "TERM — gloss" line each. Read by the writing call only.
	 */
	glossary?: readonly string[];
	/**
	 * Fiscal decisions already taken from the documents among `sources`. The
	 * generator returns only decisions that are not among them. The service
	 * sets this; a caller of `summarize` does not.
	 */
	recordedDecisions?: SummarizationOutput["fiscalDecisions"];
	/**
	 * Decisions taken from the documents whose dollar figure is not in the
	 * documents. For each, the generator returns an entry under the same title
	 * carrying the figure the transcript states. The service sets this too.
	 */
	unreadFigures?: SummarizationOutput["fiscalDecisions"];
};

/**
 * The text extracted amounts are verified against. Documents are the official
 * record of a figure, so a transcript is consulted only when there are none:
 * captions that repeat a figure differently must not vouch for it.
 */
function verificationText(sources: readonly LabelledSource[]): string {
	return hasSourceKind(sources, "documents")
		? sourceTextOfKind(sources, "documents")
		: sourceTextOfKind(sources, "transcript");
}

function normalizedText(value: string): string {
	return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Whether two entries name one motion: the same resolution or ordinance
 * number, or the same title. Amounts are not compared, because many distinct
 * motions share "not stated" and one motion can be given two figures.
 */
function isSameMotion(
	a: SummarizationOutput["fiscalDecisions"][number],
	b: SummarizationOutput["fiscalDecisions"][number],
): boolean {
	const ordinance = normalizedText(a.ordinanceNumber ?? "");
	return (
		(ordinance !== "" &&
			ordinance === normalizedText(b.ordinanceNumber ?? "")) ||
		normalizedText(a.title) === normalizedText(b.title)
	);
}

/** What a disagreement entry says the documents hold for a figure that is not in them. */
const UNREADABLE_FIGURE =
	"No readable figure. The summary uses the video's figure.";

/** Words that open or fill many titles and so say nothing about which item it is. */
const GENERIC_TITLE_WORDS: ReadonlySet<string> = new Set([
	"approval",
	"approve",
	"resolution",
	"ordinance",
	"authorizing",
	"authorize",
	"contract",
	"agreement",
	"amount",
]);

/**
 * The words of a topic that name something: four or more letters or digits,
 * not a bare number (a year or an ordinance number recurs across items) and
 * not one of the generic title words.
 */
function topicWords(topic: string): Set<string> {
	return new Set(
		(normalizedText(topic).match(/[a-z0-9]{4,}/g) ?? []).filter(
			(word) => !/^\d+$/.test(word) && !GENERIC_TITLE_WORDS.has(word),
		),
	);
}

/**
 * Whether a reported disagreement is a second entry for an unread figure
 * already recorded: an amount whose transcript side quotes the same dollars and
 * cents and whose topic shares at least two naming words with the recorded
 * entry's topic, the decision's title. Generic title words and bare numbers do
 * not count as naming words, so two unrelated items titled alike are kept. Other kinds are never dropped, and each
 * drop is logged like those of `keptDisagreements`.
 */
function repeatsUnreadFigure(
	reported: ReportedDisagreement,
	unreadableFigures: readonly SourceDisagreement[],
): boolean {
	if (reported.kind !== "amount") return false;
	const reportedWords = topicWords(reported.topic);
	const repeats = unreadableFigures.some(
		(figure) =>
			figureIsIn(figure.transcriptSays, reported.transcriptSays) &&
			[...topicWords(figure.topic)].filter((word) => reportedWords.has(word))
				.length >= 2,
	);
	if (!repeats) return false;
	console.warn(
		"[summarize] dropped source disagreement repeating an unread figure",
	);
	return true;
}

const PROSE_WORD_CEILING = 400;
const PARAGRAPH_SENTENCE_CEILING = 5;
const HIGHLIGHT_CEILING = 6;

/** Record phrasing the writing prompt tells the model to translate. */
const BANNED_PHRASES = [
	"additional appropriation",
	"entertained a motion",
	"accounts payable",
	"privilege of the floor",
	"the transcript",
	"the minutes",
] as const;

/**
 * One-line warnings for what the writing prompt forbids and code can check
 * after the call: prose past the length ceiling, a paragraph past five
 * sentences, record phrasing the prompt says to translate, and too many
 * highlights. Advisory only; the caller logs them and keeps the text as the
 * model wrote it. Resident names are not checked: code cannot know who spoke
 * at public comment.
 */
function proseWarnings(prose: string, highlights: readonly string[]): string[] {
	const warnings: string[] = [];

	const words = prose.split(/\s+/).filter((word) => word !== "").length;
	if (words > PROSE_WORD_CEILING) {
		warnings.push(
			`prose is ${words} words, over the ${PROSE_WORD_CEILING}-word ceiling`,
		);
	}

	prose
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== "")
		.forEach((paragraph, index) => {
			const sentences = paragraph
				.split(/(?<=[.!?])\s+/)
				.filter((sentence) => sentence !== "").length;
			if (sentences > PARAGRAPH_SENTENCE_CEILING) {
				warnings.push(
					`paragraph ${index + 1} has ${sentences} sentences, over the ${PARAGRAPH_SENTENCE_CEILING}-sentence ceiling`,
				);
			}
		});

	const lowerProse = prose.toLowerCase();
	const lowerHighlights = highlights.join("\n").toLowerCase();
	for (const phrase of BANNED_PHRASES) {
		const where = [
			lowerProse.includes(phrase) ? "prose" : undefined,
			lowerHighlights.includes(phrase) ? "highlights" : undefined,
		].filter((place) => place !== undefined);
		if (where.length > 0) {
			warnings.push(`"${phrase}" appears in ${where.join(" and ")}`);
		}
	}

	if (highlights.length > HIGHLIGHT_CEILING) {
		warnings.push(
			`${highlights.length} highlights, over the ${HIGHLIGHT_CEILING}-highlight ceiling`,
		);
	}

	return warnings;
}

/**
 * A settled decision with its kind of money. `label` is null when the decision
 * is not yet sorted. It is kept off `fiscalDecisionSchema`, which is part of
 * the reply the ledger call is asked for.
 */
type LabelledDecision = SummarizationOutput["fiscalDecisions"][number] & {
	label: DecisionLabel | null;
};

/**
 * The full result returned by the service — schema output plus the model
 * identifier, which gets persisted alongside the summary for auditing.
 * `sourceDisagreements` is empty unless both kinds of source were passed, and
 * never holds a disagreement over how a name is spelled. `highlights` and
 * `prose` are the pre-publish check's best draft, which may be held. The rows
 * name no public commenter code could find; `rowNotes` says what was done to
 * them, and which ledger names are left for the operator to look at.
 */
type SummarizationResult = Omit<
	SummarizationOutput,
	"fiscalDecisions" | "sourceDisagreements"
> & {
	fiscalDecisions: LabelledDecision[];
	sourceDisagreements: SourceDisagreement[];
	model: string;
	prePublish: PrePublishOutcome;
	rowNotes: readonly RowNote[];
};

/** What the pre-publish check needs on top of what the model calls read. */
type SummarizeRequest = SummarizationInput & {
	/** The body's officials serving on the meeting's date. */
	officials: readonly Official[];
};

interface SummarizationServiceInterface {
	summarize(
		input: SummarizeRequest,
	): Effect.Effect<SummarizationResult, LlmError>;
	/**
	 * Write a meeting's text again from a ledger already stored, and put it
	 * through the pre-publish check. The ledger generator is never called.
	 */
	rewrite(
		input: SummarizeRequest,
		ledger: SummarizationOutput["fiscalDecisions"],
	): Effect.Effect<PrePublishOutcome, LlmError>;
}

class SummarizationService extends Context.Service<
	SummarizationService,
	SummarizationServiceInterface
>()("SummarizationService") {}

/**
 * Injectable generator function: one model call that extracts the ledger. In
 * production, `createLlmSummarizer` returns one of these. In tests, callers
 * pass a stub that returns a canned `SummarizationOutput`, skipping the real
 * HTTP call. The service keeps only its ledger; its highlights and prose are
 * discarded. The call is aborted when `signal` fires.
 */
type SummarizationGenerateFn = (
	input: SummarizationInput,
	signal?: AbortSignal,
) => Promise<SummarizationOutput>;

/** What the writing call works from. */
type WriteRequest = {
	readonly input: SummarizationInput;
	/** The ledger the service will return. */
	readonly ledger: SummarizationOutput["fiscalDecisions"];
	/** The last draft and what it got wrong, when the call is to revise it. */
	readonly revision?: Revision | undefined;
	/** Aborts the call when it fires. */
	readonly signal?: AbortSignal | undefined;
};

/**
 * Injectable writer: one model call that returns a meeting's highlights and
 * prose, with its finish reason and token usage. In production,
 * `createLlmWriter` returns one of these.
 */
type SummarizationWriteFn = (request: WriteRequest) => Promise<WrittenDraft>;

type SummarizationServiceConfig = {
	/** Model identifier recorded alongside each summary (e.g. "claude-opus-5-6"). */
	model: string;
	/** Async generator that extracts the ledger from source text. */
	generateFn: SummarizationGenerateFn;
	/**
	 * Writes the highlights and prose from the final ledger. Required: the
	 * generator's own text is written before the ledger is settled.
	 */
	writeFn: SummarizationWriteFn;
	/**
	 * Labels the final ledger's decisions with their kind of money. When it
	 * fails, the summary is returned with no labels.
	 */
	labelFn: LabelFn;
	/** How long one labelling call may take. Defaults to `LABEL_TIMEOUT`. */
	labelTimeout?: Duration.Duration;
	/**
	 * How many drafts the writing call may write for one meeting, the first
	 * included. 1, the default, never revises.
	 */
	roundCap?: number;
	/** How a failed model call is made again. Defaults to `CALL_RETRY`. */
	callRetry?: Schedule.Schedule<unknown>;
	/**
	 * The model judge for the checks code cannot decide. Without one, only
	 * code checks run.
	 */
	judge?: Judge;
	/** How long one judge call may take. */
	judgeTimeout?: Duration.Duration;
};

/** The longest an API's own "retry after" is waited out, so a run cannot stall. */
const LONGEST_RETRY_AFTER = Duration.minutes(1);

/**
 * When a failed model call is made again: after 2, 4 and 8 seconds, or after
 * the time the API asked for when that is longer.
 */
const CALL_RETRY: Schedule.Schedule<unknown, unknown> = Schedule.exponential(
	Duration.seconds(2),
).pipe(
	Schedule.upTo({ times: 3 }),
	Schedule.setInputType<unknown>(),
	Schedule.modifyDelay(({ input: error, duration }) =>
		Effect.succeed(
			error instanceof LlmError && error.retryAfter !== undefined
				? Duration.max(
						duration,
						Duration.min(error.retryAfter, LONGEST_RETRY_AFTER),
					)
				: duration,
		),
	),
);

/** A judge call reads the whole meeting, so it may take minutes, but not forever. */
const JUDGE_TIMEOUT = Duration.minutes(5);

/** A labelling call reads only a meeting's rows, and the summary waits on it. */
const LABEL_TIMEOUT = Duration.minutes(2);

/**
 * Makes one model call, and makes it again when it fails in a way another try
 * could fix. This is the only retry a ledger, writing, labelling or judge call has: the
 * client sends each request once and the orchestrator does not summarize a
 * meeting again. So one ask makes at most four model calls, the first and
 * three retries. A judge ask can therefore take four timeouts and the waits
 * between them, about 20 minutes.
 *
 * Firing `signal`, or running past `timeout`, aborts the call in flight.
 */
function called<A>(
	call: (signal: AbortSignal) => Promise<A>,
	options: {
		retry: Schedule.Schedule<unknown> | undefined;
		timeout?: Duration.Duration;
		signal: AbortSignal | undefined;
	},
): Promise<A> {
	const once = Effect.tryPromise({ try: call, catch: (error) => error });
	const timed =
		options.timeout === undefined
			? once
			: once.pipe(Effect.timeout(options.timeout));
	return Effect.runPromise(
		timed.pipe(
			Effect.retry({
				schedule: options.retry ?? CALL_RETRY,
				while: (error) =>
					!(error instanceof LlmError && error.retryable === false),
			}),
		),
		{ signal: options.signal },
	);
}

/** `config` with each of its model calls made through `called`. */
function withRetries(
	config: SummarizationServiceConfig,
): SummarizationServiceConfig {
	const { generateFn, writeFn, labelFn, judge, callRetry: retry } = config;
	return {
		...config,
		generateFn: (input, signal) =>
			called((each) => generateFn(input, each), { retry, signal }),
		writeFn: (request) =>
			called((each) => writeFn({ ...request, signal: each }), {
				retry,
				signal: request.signal,
			}),
		labelFn: (request) =>
			called((each) => labelFn({ ...request, signal: each }), {
				retry,
				timeout: config.labelTimeout ?? LABEL_TIMEOUT,
				signal: request.signal,
			}),
		judge: judge && {
			fingerprint: judge.fingerprint,
			run: (input, signal) =>
				called((each) => judge.run(input, each), {
					retry,
					timeout: config.judgeTimeout ?? JUDGE_TIMEOUT,
					signal,
				}),
		},
	};
}

/**
 * Effect teaching note: This service follows the same dependency-injection
 * pattern as the other scrapers — an async function (`generateFn`) is passed
 * in via config, and the Effect layer wraps it in `Effect.tryPromise` so
 * thrown exceptions become typed `LlmError` values. Interrupting that effect
 * fires the signal it hands to each call.
 *
 * After the LLM call returns, `verifyAmounts` runs as the second pass of the
 * two-pass extraction: any fiscal decision whose `originalAmount` string
 * doesn't appear in the verification text gets its confidence reduced, protecting
 * against the "temporal confusion" hallucination pitfall (confusing historical
 * spending references with new decisions).
 */
function SummarizationServiceLive(
	callsOnce: SummarizationServiceConfig,
): Layer.Layer<SummarizationService> {
	const config = withRetries(callsOnce);
	return Layer.succeed(SummarizationService, {
		summarize: (input) =>
			Effect.tryPromise({
				try: async (signal) => {
					const bothKinds =
						hasSourceKind(input.sources, "documents") &&
						hasSourceKind(input.sources, "transcript");
					// Documents govern fiscal decisions, so theirs are taken from the
					// documents alone and kept as extracted: a transcript can add a
					// decision but cannot remove or alter one.
					const documentDecisions = bothKinds
						? (
								await config.generateFn(
									{
										sources: input.sources.filter(
											(source) => source.kind === "documents",
										),
										meetingContext: input.meetingContext,
									},
									signal,
								)
							).fiscalDecisions
						: [];
					// The documents govern a figure only when it can be found in them.
					const documentsText = sourceTextOfKind(input.sources, "documents");
					const unread = documentDecisions.filter(
						(decision) =>
							statesFigure(decision.originalAmount) &&
							!figureIsIn(decision.originalAmount, documentsText, {
								asDollarAmount: true,
							}),
					);
					const read = documentDecisions.filter(
						(decision) => !unread.includes(decision),
					);
					const raw = await config.generateFn(
						bothKinds
							? { ...input, recordedDecisions: read, unreadFigures: unread }
							: input,
						signal,
					);

					// An unread figure gives way to the one the transcript states for
					// the same motion, when the transcript does state it. Otherwise the
					// decision keeps no amount.
					const transcriptText = sourceTextOfKind(input.sources, "transcript");
					const unreadableFigures: SourceDisagreement[] = [];
					const governed = documentDecisions.map((decision) => {
						if (!unread.includes(decision)) return decision;
						const restated = raw.fiscalDecisions.find(
							(candidate) =>
								isSameMotion(candidate, decision) &&
								statesFigure(candidate.originalAmount) &&
								figureIsIn(candidate.originalAmount, transcriptText),
						);
						if (restated === undefined) {
							return { ...decision, amount: 0, originalAmount: "not stated" };
						}
						unreadableFigures.push({
							topic: decision.title,
							documentsSay: UNREADABLE_FIGURE,
							transcriptSays: restated.originalAmount,
						});
						return {
							...decision,
							amount: restated.amount,
							originalAmount: restated.originalAmount,
						};
					});

					// An entry of the every-source call that names a motion the documents
					// already gave is dropped, whatever amount it carries, so the
					// documents' entry is the only one kept.
					const transcriptDecisions = raw.fiscalDecisions.filter(
						(candidate) =>
							!documentDecisions.some((decision) =>
								isSameMotion(candidate, decision),
							),
					);
					const verified = verifyAmounts(
						[...governed, ...transcriptDecisions],
						verificationText(input.sources),
						{ asDollarAmount: hasSourceKind(input.sources, "documents") },
					);
					// A disagreement needs two kinds of source to disagree; one
					// reported from a single kind is the model inventing the other. The
					// unread figures are already recorded above, so an amount
					// disagreement about the same motion whose transcript side quotes the
					// same dollars and cents as one of them is a second entry for it.
					const sourceDisagreements = bothKinds
						? [
								...keptDisagreements(
									raw.sourceDisagreements.filter(
										(reported) =>
											!repeatsUnreadFigure(reported, unreadableFigures),
									),
								),
								...unreadableFigures,
							]
						: [];
					const { rows, notes } = withoutResidentNames(
						{
							ledger: verified,
							budgetDiscussions: raw.budgetDiscussions,
							sourceDisagreements,
						},
						{ input, ledger: verified, officials: input.officials },
					);
					// The text is written from the ledger this summary returns, so the
					// prose cannot carry a figure, an entry or a name the ledger dropped.
					const checked = await writeAndCheck({
						config,
						input,
						ledger: rows.ledger,
						signal,
					});
					// Labelled from the cleaned rows, so no removed name is sent, and
					// last, so a meeting whose text fails costs no labelling call.
					const fiscalDecisions = await withLabels({
						labelFn: config.labelFn,
						meetingContext: input.meetingContext,
						ledger: rows.ledger,
						signal,
					});
					return {
						...raw,
						highlights: [...checked.best.highlights],
						prose: checked.best.prose,
						fiscalDecisions,
						budgetDiscussions: rows.budgetDiscussions,
						sourceDisagreements: rows.sourceDisagreements,
						model: config.model,
						prePublish: checked,
						rowNotes: notes,
					};
				},
				catch: (error) => asLlmError(config.model, error),
			}),
		rewrite: (input, ledger) =>
			Effect.tryPromise({
				try: (signal) => writeAndCheck({ config, input, ledger, signal }),
				catch: (error) => asLlmError(config.model, error),
			}),
	});
}

function asLlmError(model: string, error: unknown): LlmError {
	if (error instanceof LlmError) return error;
	return new LlmError({
		model,
		message: error instanceof Error ? error.message : String(error),
	});
}

/**
 * The ledger with each decision's kind of money. Never rejects: when the
 * labelling call fails, every label is null.
 */
async function withLabels({
	labelFn,
	meetingContext,
	ledger,
	signal,
}: {
	labelFn: LabelFn;
	meetingContext: string;
	ledger: SummarizationOutput["fiscalDecisions"];
	signal: AbortSignal;
}): Promise<LabelledDecision[]> {
	if (ledger.length === 0) return [];
	const labels = await labelFn({ meetingContext, rows: ledger, signal }).catch(
		(error: unknown) => {
			console.warn(
				`[summarize] no decision of "${meetingContext}" was labelled: ${error instanceof Error ? error.message : String(error)}`,
			);
			return [];
		},
	);
	return ledger.map((decision, index) => ({
		...decision,
		label: labels[index] ?? null,
	}));
}

/**
 * Write a meeting's text from `ledger` and put it through the pre-publish
 * check, revising up to the round cap. A revision rewrites only the text, so
 * nothing here calls the ledger generator.
 */
async function writeAndCheck({
	config,
	input,
	ledger,
	signal,
}: {
	config: SummarizationServiceConfig;
	input: SummarizeRequest;
	ledger: SummarizationOutput["fiscalDecisions"];
	signal: AbortSignal;
}): Promise<PrePublishOutcome> {
	const { judge } = config;
	const draft = await config.writeFn({ input, ledger, signal });
	const checked = await prePublish({
		draft,
		context: { input, ledger, officials: input.officials },
		revise: (revision) => config.writeFn({ input, ledger, revision, signal }),
		cap: config.roundCap ?? 1,
		judge: judge && {
			fingerprint: judge.fingerprint,
			run: (judged) => judge.run(judged, signal),
		},
	});
	// Warn-only: these rules are not yet checks, and a breach is a signal for
	// prompt iteration, never a reason to change or reject the text.
	for (const warning of proseWarnings(
		checked.best.prose,
		checked.best.highlights,
	)) {
		console.warn(
			`[summarize] writing rule breach in "${input.meetingContext}": ${warning}`,
		);
	}
	return checked;
}

export {
	CALL_RETRY,
	SummarizationService,
	SummarizationServiceLive,
	figureIsIn,
	verifyAmounts,
	proseWarnings,
	summarizationOutputSchema,
};
export type {
	FiscalDecisionCandidate,
	LabelledDecision,
	LabelledSource,
	SummarizationGenerateFn,
	SummarizationInput,
	SummarizeRequest,
	SummarizationOutput,
	SummarizationResult,
	SummarizationServiceConfig,
	SummarizationWriteFn,
	WriteRequest,
};
