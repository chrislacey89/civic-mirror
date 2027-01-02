import { Context, Effect, Layer } from "effect";
import type { RedactedEvidence } from "#/pipeline/checks/prePublish.ts";
import { describeRowNote, type RowNote } from "#/pipeline/checks/rowNames.ts";
import type { GateId, SummaryHeldReason } from "#/pipeline/checks/types.ts";
import { NetworkError } from "#/pipeline/errors.ts";
import type { HeldReason } from "#/pipeline/held.ts";

/**
 * Effect teaching note: AlertService is deliberately kept thin. It knows how
 * to *send* an alert — nothing more. The orchestrator decides *when* to send
 * one (error propagation, zero-results detection) and builds the subject and
 * body using the format helpers exported below.
 *
 * This keeps the service single-responsibility and mockable: tests swap in a
 * `sendFn` that pushes to an array, production wires up Resend. No Resend-
 * specific knowledge leaks into the orchestrator.
 */

type AlertInput = {
	subject: string;
	body: string;
};

interface AlertServiceInterface {
	sendAlert(input: AlertInput): Effect.Effect<void, NetworkError>;
}

class AlertService extends Context.Service<
	AlertService,
	AlertServiceInterface
>()("AlertService") {}

type AlertSendFn = (input: {
	to: string;
	from: string;
	subject: string;
	body: string;
}) => Promise<void>;

type AlertServiceConfig = {
	/** Recipient address — typically the developer's operational inbox. */
	to: string;
	/** From address — must be a verified sender on Resend. */
	from: string;
	/** Async send function; defaults to undefined so tests force injection. */
	sendFn: AlertSendFn;
};

/**
 * Layer that wraps the injected send function in Effect.tryPromise so any
 * thrown exception becomes a typed NetworkError. Callers never see raw
 * Resend errors — they see the same NetworkError shape the scrapers produce,
 * which lets Effect.catchTag handlers treat all network failures uniformly.
 */
function AlertServiceLive(
	config: AlertServiceConfig,
): Layer.Layer<AlertService> {
	return Layer.succeed(AlertService, {
		sendAlert: (input) =>
			Effect.tryPromise({
				try: () =>
					config.sendFn({
						to: config.to,
						from: config.from,
						subject: input.subject,
						body: input.body,
					}),
				catch: (error) =>
					new NetworkError({
						url: "resend:send",
						message: error instanceof Error ? error.message : String(error),
					}),
			}),
	});
}

/**
 * Builds a subject + body pair for the 30-day zero-results anomaly. The
 * orchestrator detects the anomaly from the date of the body's newest stored
 * meeting; this helper turns that into an operator email.
 */
function formatZeroResultsAlert(input: {
	bodyName: string;
	/** ISO date of the body's newest meeting on the site. */
	newestMeeting: string;
	daysAgo: number;
}): AlertInput {
	return {
		subject: `[Civic Mirror] No new content for ${input.bodyName}`,
		body: [
			`The newest ${input.bodyName} meeting on the site is from ${input.newestMeeting}, ${input.daysAgo} days ago.`,
			"",
			"This may indicate a scraper regression, a source site change, or a genuine gap in public meetings.",
			"",
			"Check the pipeline logs and verify the upstream source.",
		].join("\n"),
	};
}

/**
 * How far a pipeline-stage failure reaches: `body` when it skips the whole
 * body, `item` when it affects one listing, video, or meeting among others,
 * `sole-item` when the run was started for that one item and nothing follows.
 */
type AlertScope = "body" | "item" | "sole-item";

/**
 * Builds a subject + body pair for a pipeline-stage failure. Used by the
 * orchestrator's error boundary when a stage fails for a specific body.
 */
function formatPipelineErrorAlert(input: {
	stage: string;
	bodyName: string;
	errorTag: string;
	errorMessage: string;
	scope: AlertScope;
}): AlertInput {
	const closing: Record<AlertScope, string> = {
		body: "The pipeline will continue with other bodies; this body was skipped.",
		item: `The pipeline will continue with the rest of ${input.bodyName}; only the failing item was affected.`,
		"sole-item": "The failing item was the only item in this run.",
	};
	return {
		subject: `[Civic Mirror] ${input.stage} failed for ${input.bodyName}`,
		body: [
			`Pipeline stage "${input.stage}" failed while processing ${input.bodyName}.`,
			"",
			`Error: ${input.errorTag}`,
			`Message: ${input.errorMessage}`,
			"",
			closing[input.scope],
		].join("\n"),
	};
}

/** What each hold reason means, in the words the alert uses. */
const HELD_REASON_TEXT: Record<HeldReason, string> = {
	"check-failed":
		"the same-meeting check found it is not the meeting the documents record",
	"signals-disagree":
		"the two signals of the same-meeting check disagree with each other",
	"near-date":
		"no meeting exists on its date, but one built from documents is within two days",
	"unrecognized-title":
		"its title is not this body's meeting title with a long-form date",
	"no-captions": "captions are disabled on it",
};

/**
 * Builds a subject + body pair for a video held for the first time. A held
 * video is skipped by every later run, so this is the only alert it gets.
 */
function formatHeldVideoAlert(input: {
	bodyName: string;
	videoTitle: string;
	videoUrl: string;
	reason: HeldReason;
	/** Null when the title has no readable date. */
	meetingDate: string | null;
}): AlertInput {
	return {
		subject: `[Civic Mirror] Video held for ${input.bodyName}: ${input.reason}`,
		body: [
			`A video in the ${input.bodyName} playlist was held: ${HELD_REASON_TEXT[input.reason]}.`,
			"",
			`Title: ${input.videoTitle}`,
			`Reason: ${input.reason}`,
			`Meeting date: ${input.meetingDate ?? "not readable from the title"}`,
			`Video: ${input.videoUrl}`,
			"",
			"It will not be transcribed or attached to a meeting, and later runs skip it without alerting again. Run `pnpm pipeline held:list` to see every held video.",
		].join("\n"),
	};
}

/** What each summary hold reason means, in the words the alert uses. */
const SUMMARY_HELD_REASON_TEXT: Record<SummaryHeldReason, string> = {
	"gate-failed": "its best draft failed a fidelity gate",
	"critic-unavailable": "the judge was unavailable, so its draft is unchecked",
};

/**
 * Builds a subject + body pair for a meeting whose summary was just held. A
 * later run that holds it again sends nothing, so this is the only alert per
 * hold.
 */
function formatSummaryHeldAlert(input: {
	bodyName: string;
	meetingDate: string;
	reason: SummaryHeldReason;
	gateFails: readonly GateId[];
	/** One line per failed gate: its id and the quoted text. */
	evidence: readonly RedactedEvidence[];
}): AlertInput {
	return {
		subject: `[Civic Mirror] Summary held for ${input.bodyName} ${input.meetingDate}: ${input.gateFails.join(", ") || input.reason}`,
		body: [
			`The summary of the ${input.meetingDate} ${input.bodyName} meeting was held: ${SUMMARY_HELD_REASON_TEXT[input.reason]}.`,
			"",
			`Failed gates: ${input.gateFails.join(", ") || "none"}`,
			...input.evidence.map((line) => `- ${line}`),
			"",
			'The meeting is hidden from the home page and lists. Its page shows the fiscal ledger, the source links and "The summary for this meeting is being checked against the record". Run `pnpm pipeline summaries:audit` to see every failing check.',
		].join("\n"),
	};
}

/**
 * Builds a subject + body pair for the names found in a stored meeting's
 * rows: what was replaced or left out, and what was kept for the operator to
 * look at.
 */
function formatRowNamesAlert(input: {
	bodyName: string;
	meetingDate: string;
	notes: readonly RowNote[];
}): AlertInput {
	return {
		subject: `[Civic Mirror] Names in the rows of ${input.bodyName} ${input.meetingDate}`,
		body: [
			`The ledger rows, budget discussions or source disagreements of the ${input.meetingDate} ${input.bodyName} meeting named someone who spoke at public comment, or someone code cannot identify. Rows are numbered as the summarizer returned them.`,
			"",
			...input.notes.map((note) => `- ${describeRowNote(note)}`),
			"",
			"Nothing was held for this, and no ledger row or amount was removed. Look at each name that was kept. Run `pnpm pipeline summaries:audit --check A5` to see the names still in the stored rows.",
		].join("\n"),
	};
}

/**
 * Builds a subject + body pair for the decisions of a stored meeting that got
 * no kind of money. Rows are named by number only: a run that sends no email
 * prints this to its public log.
 */
function formatUnsortedDecisionsAlert(input: {
	bodyName: string;
	meetingDate: string;
	/** Counting from 1, in the order the decisions were stored. */
	rowNumbers: readonly number[];
	total: number;
}): AlertInput {
	return {
		subject: `[Civic Mirror] Decisions not yet sorted for ${input.bodyName} ${input.meetingDate}`,
		body: [
			`${input.rowNumbers.length} of the ${input.total} fiscal decisions of the ${input.meetingDate} ${input.bodyName} meeting have no kind of money.`,
			"",
			`Rows not yet sorted: ${input.rowNumbers.join(", ")}`,
			"",
			"Rows are numbered in the order they were stored, which is the order the meeting page lists them in. Either the labelling call failed, which the run's log records, or the model could not tell what kind these are. Nothing was held for this, and no row or amount was changed.",
		].join("\n"),
	};
}

export {
	AlertService,
	AlertServiceLive,
	formatHeldVideoAlert,
	formatZeroResultsAlert,
	formatPipelineErrorAlert,
	formatRowNamesAlert,
	formatSummaryHeldAlert,
	formatUnsortedDecisionsAlert,
};
export type { AlertInput, AlertScope, AlertSendFn, AlertServiceConfig };
