import type { LabelFn } from "#/pipeline/services/KindLabeller.ts";
import type {
	LabelledDecision,
	SummarizationResult,
} from "#/pipeline/services/SummarizationService.ts";
import type { LabelledSource } from "#/pipeline/sources.ts";
import { checkDraft, toPublication } from "./prePublish.ts";
import type { SummaryPublication, WriteUp } from "./types.ts";

/**
 * A summarizer result as the service would return it: its text put through
 * the pre-publish check. For tests that stub the summarizer. A decision given
 * without a label is labelled, so only a test about labels sees one missing.
 */
export function summarized(
	result: Omit<
		SummarizationResult,
		"fiscalDecisions" | "prePublish" | "rowNotes"
	> &
		Partial<Pick<SummarizationResult, "rowNotes">> & {
			fiscalDecisions: (Omit<LabelledDecision, "label"> &
				Partial<Pick<LabelledDecision, "label">>)[];
		},
): SummarizationResult {
	return {
		rowNotes: [],
		...result,
		fiscalDecisions: result.fiscalDecisions.map((decision) => ({
			label: { moneyKind: "spending", amountIsRate: false },
			...decision,
		})),
		prePublish: checkDraft({
			draft: {
				highlights: result.highlights,
				prose: result.prose,
				finishReason: "stop",
				usage: null,
			},
			context: {
				input: { sources: [], meetingContext: "" },
				ledger: result.fiscalDecisions,
				officials: [],
			},
		}),
	};
}

/**
 * What storage records of `text` put through the pre-publish check, against
 * `sources`.
 */
export function publicationOf(
	text: WriteUp,
	runId: string = crypto.randomUUID(),
	sources: LabelledSource[] = [],
): SummaryPublication {
	return toPublication(
		checkDraft({
			draft: { ...text, finishReason: "stop", usage: null },
			context: {
				input: { sources, meetingContext: "" },
				ledger: [],
				officials: [],
			},
		}),
		runId,
	);
}

/** A publication for a summary whose check is beside the point of a test. */
export const PUBLISHED: SummaryPublication = {
	status: "published",
	heldReason: null,
	runId: "test-run",
	rounds: [],
};

/** A labeller for tests of something else: no decision gets a label. */
export const LABELS_NOTHING: LabelFn = async ({ rows }) => rows.map(() => null);
