import {
	type BodyReport,
	type RunResult,
	ZERO_RESULTS_THRESHOLD_DAYS,
} from "#/pipeline/orchestrator.ts";

type RanBody = Extract<BodyReport, { outcome: "ran" }>;
type StaleBody = RanBody & { content: { kind: "current" | "stale" } };

/**
 * Why a run should be reported as failed, or null when it should not. A stale
 * body fails the run even though nothing broke: a source that quietly stops
 * growing is otherwise a success every week. A dry run stores nothing, so it
 * cannot be blamed for one.
 */
function runFailure(input: {
	result: RunResult;
	dryRun: boolean;
}): string | null {
	const ran = input.result.bodies.filter((body) => body.outcome === "ran");
	const reasons: string[] = [];

	const failed = ran.filter((body) => body.errors > 0);
	if (failed.length > 0) {
		const { errors } = input.result;
		reasons.push(
			`${errors} ${errors === 1 ? "error" : "errors"} (${failed.map((body) => body.name).join(", ")}).`,
		);
	}

	const stale = ran.filter(isStale);
	if (stale.length > 0 && !input.dryRun) {
		const names = stale.map(
			({ name, content }) =>
				`${name} (newest ${content.newestMeeting}, ${content.daysAgo} days ago)`,
		);
		reasons.push(
			`No meeting from the last ${ZERO_RESULTS_THRESHOLD_DAYS} days for ${names.join(", ")}.`,
		);
	}

	return reasons.length > 0 ? reasons.join(" ") : null;
}

function isStale(body: RanBody): body is StaleBody {
	return body.content.kind === "stale";
}

type RunSummaryInput = {
	result: RunResult;
	/** What `runFailure` said about the run. */
	failure: string | null;
	/** Whether alerts are emailed, or only printed. */
	alertsEmailed: boolean;
};

/** The run as Markdown, for the summary GitHub shows on the run's own page. */
function formatRunSummary(input: RunSummaryInput): string {
	const lines = [
		"## Weekly import",
		"",
		input.failure ? `**Failed:** ${input.failure}` : "**Passed.**",
		"",
		"| Body | Result | Processed | Errors | Newest meeting |",
		"| --- | --- | --- | --- | --- |",
		...input.result.bodies.map(summaryRow),
		"",
	];
	if (!input.alertsEmailed) {
		lines.push(
			"Alerts are not emailed: `RESEND_API_KEY`, `RESEND_FROM` and `ALERT_EMAIL` are not all set. This page and the run's status are the only notice.",
			"",
		);
	}
	return lines.join("\n");
}

function summaryRow(body: BodyReport): string {
	const cells =
		body.outcome === "paused"
			? [body.name, `Paused: ${body.reason}`, "–", "–", "–"]
			: [
					body.name,
					resultLabel(body),
					body.processed,
					body.errors,
					newestMeetingLabel(body.content),
				];
	return `| ${cells.join(" | ")} |`;
}

function resultLabel(body: RanBody): string {
	if (body.errors > 0) return "Failed";
	switch (body.content.kind) {
		case "current":
			return "Up to date";
		case "stale":
			return "Nothing new";
		case "never":
			return "Never imported";
		case "unknown":
			return "Unknown";
	}
}

function newestMeetingLabel(content: RanBody["content"]): string {
	switch (content.kind) {
		case "current":
		case "stale":
			return `${content.newestMeeting} (${content.daysAgo} days ago)`;
		case "never":
			return "none";
		case "unknown":
			return "could not be read";
	}
}

/**
 * An alert as a GitHub Actions warning, which GitHub shows on the run's page
 * as well as in its log. A newline would end the command and let the rest of
 * the text start another, so it is escaped, as GitHub's toolkit does.
 */
function formatWarningAnnotation(alert: {
	subject: string;
	body: string;
}): string {
	const title = escapeCommandData(alert.subject)
		.replaceAll(":", "%3A")
		.replaceAll(",", "%2C");
	return `::warning title=${title}::${escapeCommandData(alert.body)}`;
}

function escapeCommandData(text: string): string {
	return text
		.replaceAll("%", "%25")
		.replaceAll("\r", "%0D")
		.replaceAll("\n", "%0A");
}

export { formatRunSummary, formatWarningAnnotation, runFailure };
export type { RunSummaryInput };
