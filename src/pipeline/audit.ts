import { Effect } from "effect";
import { runCodeChecks } from "#/pipeline/checks/index.ts";
import {
	type GateFailEvidence,
	type RedactedEvidence,
	redactedEvidence,
} from "#/pipeline/checks/prePublish.ts";
import { describeRowFinding, namesInRows } from "#/pipeline/checks/rowNames.ts";
import type {
	CheckContext,
	CheckId,
	Verdict,
} from "#/pipeline/checks/types.ts";
import type { DatabaseError } from "#/pipeline/errors.ts";
import { officialsFor } from "#/pipeline/officials/index.ts";
import { StorageService } from "#/pipeline/services/StorageService.ts";
import { readableSources } from "#/pipeline/sources.ts";

/**
 * One verdict short of a pass on one stored summary, or a name in one of the
 * rows beside it, which is an A5 finding that says which row. `evidence` is
 * what may be printed: it went through `redactedEvidence` with the rest of
 * that meeting's non-passes, so a quote is withheld when A5 fails there.
 */
type AuditFinding = {
	date: string;
	checkId: CheckId;
	evidence: RedactedEvidence;
};

/**
 * Runs the registered code checks over every summary a body has stored, held
 * or published, and reads its ledger rows, budget discussions and source
 * disagreements for names. Returns each finding, oldest meeting first. Reads
 * only: nothing is written, so a check can be measured against the published
 * summaries before it is enforced.
 */
function auditSummaries(input: {
	bodySlug: string;
	/** Only this check's verdicts. */
	checkId?: CheckId;
}): Effect.Effect<AuditFinding[], DatabaseError, StorageService> {
	return Effect.gen(function* () {
		const storage = yield* StorageService;
		const meetings = yield* storage.listSummaryMeetings({
			bodySlug: input.bodySlug,
			scope: "all",
		});

		const findings: AuditFinding[] = [];
		for (const meeting of meetings) {
			const stored = yield* storage.getStoredWriteUp(meeting.meetingId);
			if (stored === null) continue;
			const sources = yield* storage.getMeetingSources(meeting.meetingId);
			const context: CheckContext = {
				input: {
					sources: readableSources(sources),
					meetingContext: `${input.bodySlug}, ${meeting.date}`,
				},
				ledger: stored.ledger,
				officials: officialsFor(input.bodySlug, meeting.date),
			};
			const report = runCodeChecks(stored.writeUp, context);
			const rowFindings = namesInRows(stored, context);
			const nonPasses = (
				Object.entries(report.verdicts) as [CheckId, Verdict][]
			).flatMap(([checkId, verdict]) =>
				verdict.outcome === "pass" ? [] : [{ checkId, verdict }],
			);
			// A row that names a resident is among the A5 failures: a word of the
			// name can stand in the summary where the checks do not read it as one.
			const residentsInRows = rowFindings
				.filter(({ names }) => names === "resident")
				.map(
					(finding): GateFailEvidence<CheckId> => ({
						id: "A5",
						outcome: "fail",
						evidence: describeRowFinding(finding),
						judged: false,
					}),
				);
			const evidence = redactedEvidence([
				...nonPasses.map(
					({ checkId, verdict }): GateFailEvidence<CheckId> =>
						verdict.outcome === "fail"
							? {
									id: checkId,
									outcome: "fail",
									evidence: verdict.evidence,
									judged: false,
								}
							: {
									id: checkId,
									outcome: "unchecked",
									reason: verdict.reason,
									judged: false,
								},
				),
				...residentsInRows,
			]);
			nonPasses.forEach(({ checkId }, i) => {
				if (input.checkId !== undefined && checkId !== input.checkId) return;
				findings.push({
					date: meeting.date,
					checkId,
					evidence: evidence[i] as RedactedEvidence,
				});
			});
			if (input.checkId !== undefined && input.checkId !== "A5") continue;
			for (const finding of rowFindings) {
				findings.push({
					date: meeting.date,
					checkId: "A5",
					evidence: describeRowFinding(finding),
				});
			}
		}
		return findings;
	});
}

/** One line of `summaries:audit`: the date, the check id, and the evidence. */
function formatAuditLine(finding: AuditFinding): string {
	return [finding.date, finding.checkId.padEnd(5), finding.evidence].join("  ");
}

export { auditSummaries, formatAuditLine };
export type { AuditFinding };
