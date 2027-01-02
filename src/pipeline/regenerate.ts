import { Effect } from "effect";
import { unsortedRowNumbers } from "#/lib/money-kind.ts";
import { newPublication } from "#/pipeline/checks/prePublish.ts";
import type { RowNote } from "#/pipeline/checks/rowNames.ts";
import type { GateId, PrePublishOutcome } from "#/pipeline/checks/types.ts";
import type { DatabaseError, LlmError } from "#/pipeline/errors.ts";
import { officialsFor } from "#/pipeline/officials/index.ts";
import type { Official } from "#/pipeline/officials/types.ts";
import {
	StorageService,
	type SummaryScope,
} from "#/pipeline/services/StorageService.ts";
import {
	type LabelledDecision,
	SummarizationService,
} from "#/pipeline/services/SummarizationService.ts";
import {
	fingerprintOfSources,
	kindsOfReadableSources,
	readableSources,
} from "#/pipeline/sources.ts";

/**
 * Rebuilds a meeting's summary from every source it holds, and replaces the
 * stored one. Regenerates only when the fingerprint of the meeting's current
 * sources differs from the stored one, so calling it again with the same
 * sources costs no summarize call.
 *
 * A summary stored with an empty fingerprint predates fingerprints, and
 * nothing is known about the sources it was built from. Having no fingerprint
 * does not make it due, so it is left alone: regenerating on that alone would
 * send every such meeting back through the summarizer. A caller that adds a
 * source to such a meeting must first stamp the summary with the fingerprint
 * of the sources it held and the one kind it read (`stampSummarySources`),
 * which makes its fingerprint differ from the sources now held.
 *
 * `force` regenerates a summary whose fingerprint is current, for when the
 * summarizer changed and the sources did not. It does not reach a summary
 * stored without a fingerprint; `evenUnfingerprinted` does, for a run meant
 * to rebuild every summary from the sources its meeting holds now.
 *
 * A rebuilt summary goes through the pre-publish check and may be stored
 * held; `newlyHeld` says the replace held a summary that was not held before.
 */
function regenerateMeetingSummary(input: {
	meetingId: number;
	meetingContext: string;
	glossary: readonly string[] | undefined;
	officials: readonly Official[];
	force?: boolean;
	evenUnfingerprinted?: boolean;
}): Effect.Effect<
	Regeneration,
	DatabaseError | LlmError,
	StorageService | SummarizationService
> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;
		const summarizer = yield* SummarizationService;

		const held = yield* storage.getMeetingSources(input.meetingId);

		const sourceFingerprint = fingerprintOfSources({
			documents: held.documents,
			transcriptUrl: held.transcript?.sourceUrl,
		});
		if (!input.evenUnfingerprinted && held.summary?.sourceFingerprint === "") {
			return { regenerated: false };
		}
		// A summary the judge could not check is due again whatever its sources.
		const unjudged = held.summary?.heldReason === "critic-unavailable";
		if (
			!input.force &&
			!unjudged &&
			held.summary?.sourceFingerprint === sourceFingerprint
		) {
			return { regenerated: false };
		}

		const sources = readableSources(held);
		if (sources.length === 0) return { regenerated: false };

		const summary = yield* summarizer.summarize({
			sources,
			meetingContext: input.meetingContext,
			glossary: input.glossary,
			officials: input.officials,
		});

		const { newlyHeld } = yield* storage.replaceMeetingSummary({
			meetingId: input.meetingId,
			summary: {
				highlights: summary.highlights,
				prose: summary.prose,
				model: summary.model,
				publication: newPublication(summary.prePublish),
			},
			fiscalDecisions: summary.fiscalDecisions,
			budgetDiscussions: summary.budgetDiscussions,
			sourceKinds: kindsOfReadableSources(sources),
			sourceFingerprint,
			sourceDisagreements: summary.sourceDisagreements,
		});

		return {
			regenerated: true,
			newlyHeld,
			prePublish: summary.prePublish,
			rowNotes: summary.rowNotes,
			fiscalDecisions: summary.fiscalDecisions,
		};
	});
}

/** Whether a meeting's summary was rebuilt, and what the check made of it. */
type Regeneration =
	| { regenerated: false }
	| {
			regenerated: true;
			newlyHeld: boolean;
			prePublish: PrePublishOutcome;
			/** The names found in the rebuilt rows. */
			rowNotes: readonly RowNote[];
			/** The rebuilt rows, in the order they were stored. */
			fiscalDecisions: readonly LabelledDecision[];
	  };

/** What became of one meeting in a `regenerateBodySummaries` run. */
type RegenerationOutcome = {
	meetingId: number;
	date: string;
	outcome: "regenerated" | "skipped" | "failed";
	/** Why the summarizer failed, when it did. */
	message?: string;
	/** The gates a rebuilt summary failed, when it was stored held. */
	heldGates?: readonly GateId[];
	/** The names found in the rebuilt rows, when there were any. */
	rowNotes?: readonly RowNote[];
	/** The numbers of the rebuilt decisions with no kind, when there were any. */
	unsortedRows?: readonly number[];
};

/**
 * Summarizes again a body's meetings, whether or not their sources changed.
 * The `combined` scope takes each summary built from both documents and a
 * transcript, for when the summarizer's handling of the two kinds together
 * changed. The `all` scope takes every summary, for when the summarizer
 * changed what it makes of any meeting. A summarizer failure on one meeting
 * leaves its summary in place and the run carries on.
 */
function regenerateBodySummaries(input: {
	body: { slug: string; name: string; glossary?: readonly string[] };
	/** Only the meeting on this date. */
	date?: string;
	scope: SummaryScope;
}): Effect.Effect<
	RegenerationOutcome[],
	DatabaseError,
	StorageService | SummarizationService
> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;
		const meetings = yield* storage.listSummaryMeetings({
			bodySlug: input.body.slug,
			date: input.date,
			scope: input.scope,
		});

		const outcomes: RegenerationOutcome[] = [];
		for (const meeting of meetings) {
			const outcome = yield* regenerateMeetingSummary({
				meetingId: meeting.meetingId,
				meetingContext: `${input.body.name}, ${meeting.date}`,
				glossary: input.body.glossary,
				officials: officialsFor(input.body.slug, meeting.date),
				force: true,
				evenUnfingerprinted: input.scope === "all",
			}).pipe(
				Effect.map((regeneration) => {
					if (!regeneration.regenerated) return { outcome: "skipped" as const };
					const unsortedRows = unsortedRowNumbers(regeneration.fiscalDecisions);
					return {
						outcome: "regenerated" as const,
						...(regeneration.prePublish.kind === "held"
							? { heldGates: regeneration.prePublish.gateFails }
							: {}),
						...(regeneration.rowNotes.length > 0
							? { rowNotes: regeneration.rowNotes }
							: {}),
						...(unsortedRows.length > 0 ? { unsortedRows } : {}),
					};
				}),
				Effect.catchTag("LlmError", (error) =>
					Effect.succeed({
						outcome: "failed" as const,
						message: error.message,
					}),
				),
			);
			outcomes.push({ ...meeting, ...outcome });
		}
		return outcomes;
	});
}

/**
 * Why a regeneration run cannot be called complete, or null when every
 * meeting it found was rebuilt. A run that found no meeting, one that failed
 * on a meeting, and one that skipped a meeting all leave a summary as it was,
 * so none of them may show as passed.
 */
function incompleteRegeneration(
	outcomes: readonly RegenerationOutcome[],
): string | null {
	if (outcomes.length === 0) {
		return "No meeting with a summary in scope matched, so nothing was rebuilt.";
	}
	const failed = outcomes.filter((o) => o.outcome === "failed").length;
	const skipped = outcomes.filter((o) => o.outcome === "skipped").length;
	if (failed === 0 && skipped === 0) return null;
	return `${failed} meeting(s) failed and ${skipped} were skipped; each kept its previous summary.`;
}

export {
	incompleteRegeneration,
	regenerateBodySummaries,
	regenerateMeetingSummary,
};
export type { Regeneration, RegenerationOutcome };
