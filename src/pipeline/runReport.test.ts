import { describe, expect, it } from "vitest";
import type { BodyReport, RunResult } from "#/pipeline/orchestrator.ts";
import {
	formatRunSummary,
	formatWarningAnnotation,
	runFailure,
} from "#/pipeline/runReport.ts";

const CURRENT: BodyReport = {
	slug: "plan-commission",
	name: "Plan Commission",
	outcome: "ran",
	processed: 2,
	errors: 0,
	content: { kind: "current", newestMeeting: "2026-12-03", daysAgo: 24 },
};
const STALE: BodyReport = {
	slug: "town-council",
	name: "Town Council",
	outcome: "ran",
	processed: 0,
	errors: 0,
	content: { kind: "stale", newestMeeting: "2026-10-05", daysAgo: 83 },
};
const NEVER: BodyReport = {
	slug: "commissioners",
	name: "County Commissioners",
	outcome: "ran",
	processed: 0,
	errors: 0,
	content: { kind: "never" },
};
const PAUSED: BodyReport = {
	slug: "school-board",
	name: "School Board",
	outcome: "paused",
	reason: "The site refuses automated requests.",
};
const FAILED: BodyReport = { ...CURRENT, processed: 0, errors: 1 };

function resultOf(...bodies: BodyReport[]): RunResult {
	const ran = bodies.flatMap((body) => (body.outcome === "ran" ? [body] : []));
	return {
		processed: ran.reduce((sum, body) => sum + body.processed, 0),
		errors: ran.reduce((sum, body) => sum + body.errors, 0),
		bodies,
	};
}

describe("runFailure", () => {
	it("passes a run whose bodies are current, never imported or paused", () => {
		const result = resultOf(CURRENT, NEVER, PAUSED);

		expect(runFailure({ result, dryRun: false })).toBeNull();
	});

	it("fails a run with an error and names the body", () => {
		const result = resultOf(CURRENT, FAILED);

		expect(runFailure({ result, dryRun: false })).toBe(
			"1 error (Plan Commission).",
		);
	});

	it("fails a run that leaves a body stale, with the date it stopped at", () => {
		const result = resultOf(CURRENT, STALE);

		expect(runFailure({ result, dryRun: false })).toBe(
			"No meeting from the last 30 days for Town Council (newest 2026-10-05, 83 days ago).",
		);
	});

	it("does not fail a dry run for a stale body, since it stores nothing", () => {
		expect(runFailure({ result: resultOf(STALE), dryRun: true })).toBeNull();
		expect(runFailure({ result: resultOf(FAILED), dryRun: true })).toBe(
			"1 error (Plan Commission).",
		);
	});
});

describe("formatRunSummary", () => {
	it("gives every body a row with what happened to it", () => {
		const summary = formatRunSummary({
			result: resultOf(CURRENT, STALE, NEVER, PAUSED, FAILED),
			failure: null,
			alertsEmailed: true,
		});

		expect(summary.split("\n").filter((line) => line.startsWith("|"))).toEqual([
			"| Body | Result | Processed | Errors | Newest meeting |",
			"| --- | --- | --- | --- | --- |",
			"| Plan Commission | Up to date | 2 | 0 | 2026-12-03 (24 days ago) |",
			"| Town Council | Nothing new | 0 | 0 | 2026-10-05 (83 days ago) |",
			"| County Commissioners | Never imported | 0 | 0 | none |",
			"| School Board | Paused: The site refuses automated requests. | – | – | – |",
			"| Plan Commission | Failed | 0 | 1 | 2026-12-03 (24 days ago) |",
		]);
	});

	it("leads with why the run failed", () => {
		const summary = formatRunSummary({
			result: resultOf(FAILED),
			failure: "1 error (Plan Commission).",
			alertsEmailed: true,
		});

		expect(summary).toContain("**Failed:** 1 error (Plan Commission).");
	});

	it("says when no alert is emailed, and only then", () => {
		const input = { result: resultOf(CURRENT), failure: null };

		expect(formatRunSummary({ ...input, alertsEmailed: false })).toContain(
			"Alerts are not emailed: `RESEND_API_KEY`, `RESEND_FROM` and `ALERT_EMAIL` are not all set.",
		);
		expect(formatRunSummary({ ...input, alertsEmailed: true })).not.toContain(
			"RESEND_API_KEY",
		);
	});
});

describe("formatWarningAnnotation", () => {
	it("keeps a multi-line alert in one workflow command", () => {
		expect(
			formatWarningAnnotation({
				subject: "[Civic Mirror] Summary held: A, B",
				body: "Line one\n::error::100% of line two",
			}),
		).toBe(
			"::warning title=[Civic Mirror] Summary held%3A A%2C B::Line one%0A::error::100%25 of line two",
		);
	});
});
