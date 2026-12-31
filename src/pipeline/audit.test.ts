import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import * as schema from "#/db/schema.ts";
import { auditSummaries, formatAuditLine } from "#/pipeline/audit.ts";
import type { RedactedEvidence } from "#/pipeline/checks/prePublish.ts";
import { PUBLISHED } from "#/pipeline/checks/test-outcomes.ts";
import {
	StorageService,
	StorageServiceLive,
} from "#/pipeline/services/StorageService.ts";
import type { SourceDisagreement } from "#/pipeline/sources.ts";
import { createMigratedTestDb } from "#/pipeline/test-db.ts";

const BODY = { slug: "town-council", name: "Town Council" };

async function setup() {
	const db = await createMigratedTestDb();
	await db
		.insert(schema.governingBodies)
		.values({ name: BODY.name, slug: BODY.slug, type: "town" })
		.run();
	const store = (date: string, prose: string) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.storeMeeting({
					bodySlug: BODY.slug,
					date,
					meetingType: "regular",
					documents: [
						{
							sourceUrl: `https://example.com/${date}.pdf`,
							rawText: `Minutes of ${date}.`,
							documentType: "minutes",
							extractionMethod: "text-layer",
						},
					],
					summary: {
						highlights: ["Council approves paving bid"],
						prose,
						model: "m",
						publication: PUBLISHED,
					},
					fiscalDecisions: [],
					budgetDiscussions: [],
				});
			}).pipe(Effect.provide(StorageServiceLive(db))),
		);
	await store("2025-05-27", "The council approved the paving bid for");
	await store("2025-06-09", "The council approved the paving bid.");
	const audit = (checkId?: "TRUNC" | "A1") =>
		Effect.runPromise(
			auditSummaries({ bodySlug: BODY.slug, checkId }).pipe(
				Effect.provide(StorageServiceLive(db)),
			),
		);
	return { db, audit };
}

describe("auditSummaries", () => {
	it("reports each failing verdict of the stored summaries, with its date and evidence", async () => {
		const { audit } = await setup();

		expect(await audit()).toEqual([
			{
				date: "2025-05-27",
				checkId: "TRUNC",
				evidence: "The council approved the paving bid for",
			},
		]);
	});

	it("reports only the check asked for", async () => {
		const { audit } = await setup();

		expect(await audit("A1")).toEqual([]);
		expect((await audit("TRUNC")).map((f) => f.date)).toEqual(["2025-05-27"]);
	});

	it("writes nothing", async () => {
		const { db, audit } = await setup();
		const snapshot = async () => ({
			meetings: await db.select().from(schema.meetings).all(),
			summaries: await db.select().from(schema.summaries).all(),
			rounds: await db.select().from(schema.summaryRounds).all(),
			fiscal: await db.select().from(schema.fiscalDecisions).all(),
			documents: await db.select().from(schema.documents).all(),
		});
		const before = await snapshot();

		await audit();

		expect(await snapshot()).toEqual(before);
	});
});

async function setupA5Failure() {
	const db = await createMigratedTestDb();
	await db
		.insert(schema.governingBodies)
		.values({ name: BODY.name, slug: BODY.slug, type: "town" })
		.run();
	const prose =
		"The council approved the paving bid. Ada Lovelace asked the council about flooding on";
	await Effect.runPromise(
		Effect.gen(function* () {
			const storage = yield* StorageService;
			return yield* storage.storeMeeting({
				bodySlug: BODY.slug,
				date: "2025-05-27",
				meetingType: "regular",
				documents: [
					{
						sourceUrl: "https://example.com/2025-05-27.pdf",
						rawText: [
							"Privilege of the Floor",
							"Ada Lovelace, 12 Elm Street, asked about flooding on Elm Street.",
							"Supervisor Comments",
						].join("\n"),
						documentType: "minutes",
						extractionMethod: "text-layer",
					},
				],
				summary: {
					highlights: ["Council approves paving bid"],
					prose,
					model: "m",
					publication: PUBLISHED,
				},
				fiscalDecisions: [],
				budgetDiscussions: [],
			});
		}).pipe(Effect.provide(StorageServiceLive(db))),
	);
	return db;
}

describe("auditSummaries when A5 fails", () => {
	it("prints no resident name: a code gate's quote is withheld", async () => {
		const db = await setupA5Failure();

		const findings = await Effect.runPromise(
			auditSummaries({ bodySlug: BODY.slug }).pipe(
				Effect.provide(StorageServiceLive(db)),
			),
		);
		const printed = findings.map(formatAuditLine).join("\n");

		expect(findings.map((f) => f.checkId)).toContain("A5");
		expect(findings.map((f) => f.checkId)).toContain("TRUNC");
		expect(printed).not.toContain("Lovelace");
	});

	it("prints no resident name when --check asks for another check", async () => {
		const db = await setupA5Failure();

		const findings = await Effect.runPromise(
			auditSummaries({ bodySlug: BODY.slug, checkId: "TRUNC" }).pipe(
				Effect.provide(StorageServiceLive(db)),
			),
		);
		const printed = findings.map(formatAuditLine).join("\n");

		expect(findings.map((f) => f.checkId)).toEqual(["TRUNC"]);
		expect(printed).not.toContain("Lovelace");
	});

	it("prints no resident name: an unchecked gate's reason is withheld", async () => {
		const db = await createMigratedTestDb();
		await db
			.insert(schema.governingBodies)
			.values({ name: BODY.name, slug: BODY.slug, type: "town" })
			.run();
		// A1 cannot count this tally from the record, so it goes unchecked with a
		// reason that quotes the whole sentence, resident's name included.
		const prose =
			"The council voted 5-0 to approve the paving bid after Ada Lovelace asked about flooding on Elm Street.";
		await Effect.runPromise(
			Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.storeMeeting({
					bodySlug: BODY.slug,
					date: "2025-05-27",
					meetingType: "regular",
					documents: [
						{
							sourceUrl: "https://example.com/2025-05-27.pdf",
							rawText: [
								"Privilege of the Floor",
								"Ada Lovelace, 12 Elm Street, asked about flooding on Elm Street.",
								"Supervisor Comments",
							].join("\n"),
							documentType: "minutes",
							extractionMethod: "text-layer",
						},
					],
					summary: {
						highlights: ["Council approves paving bid"],
						prose,
						model: "m",
						publication: PUBLISHED,
					},
					fiscalDecisions: [],
					budgetDiscussions: [],
				});
			}).pipe(Effect.provide(StorageServiceLive(db))),
		);

		const findings = await Effect.runPromise(
			auditSummaries({ bodySlug: BODY.slug }).pipe(
				Effect.provide(StorageServiceLive(db)),
			),
		);
		const printed = findings.map(formatAuditLine).join("\n");

		expect(findings.map((f) => f.checkId)).toContain("A5");
		expect(findings.find((f) => f.checkId === "A1")?.evidence).toBe(
			"unchecked",
		);
		expect(printed).not.toContain("Lovelace");
	});
});

describe("auditSummaries on names in the rows beside a summary", () => {
	const MINUTES = [
		"Old Business",
		"The council approved the paving bid.",
		"Privilege of the Floor",
		"Ada Lovelace, 12 Elm Street, asked about flooding.",
		"Supervisor Comments",
		"The supervisors had nothing to add.",
	].join("\n");
	const DECISION = {
		title: "Paving bid",
		description: "Approved the paving bid.",
		amount: 0,
		originalAmount: "not stated",
		status: "approved" as const,
		confidence: 0.9,
		isRecurring: false,
	};

	async function auditRows(
		rows: {
			fiscalDecisions?: (typeof DECISION)[];
			budgetDiscussions?: { topic: string; notes?: string }[];
			sourceDisagreements?: SourceDisagreement[];
		},
		options: { prose?: string; checkId?: "A5" | "TRUNC" } = {},
	) {
		const db = await createMigratedTestDb();
		await db
			.insert(schema.governingBodies)
			.values({ name: BODY.name, slug: BODY.slug, type: "town" })
			.run();
		const findings = await Effect.runPromise(
			Effect.gen(function* () {
				const storage = yield* StorageService;
				const summary = {
					highlights: ["Council approves paving bid"],
					prose: options.prose ?? "The council approved the paving bid.",
					model: "m",
					publication: PUBLISHED,
				};
				const { id } = yield* storage.storeMeeting({
					bodySlug: BODY.slug,
					date: "2025-05-27",
					meetingType: "regular",
					documents: [
						{
							sourceUrl: "https://example.com/minutes.pdf",
							rawText: MINUTES,
							documentType: "minutes",
							extractionMethod: "text-layer",
						},
					],
					summary,
				});
				yield* storage.replaceMeetingSummary({
					meetingId: id,
					summary,
					fiscalDecisions: rows.fiscalDecisions ?? [],
					budgetDiscussions: rows.budgetDiscussions ?? [],
					sourceDisagreements: rows.sourceDisagreements ?? [],
					sourceKinds: ["documents"],
					sourceFingerprint: "f",
				});
				return yield* auditSummaries({
					bodySlug: BODY.slug,
					checkId: options.checkId,
				});
			}).pipe(Effect.provide(StorageServiceLive(db))),
		);
		return findings.map(formatAuditLine);
	}

	it.each([
		[
			"ledger row 2, description",
			{
				fiscalDecisions: [
					DECISION,
					{ ...DECISION, description: "Ada Lovelace asked for it." },
				],
			},
		],
		[
			"budget discussion 2, notes",
			{
				budgetDiscussions: [
					{ topic: "Road salt" },
					{ topic: "Drains", notes: "Ada Lovelace asked for it." },
				],
			},
		],
		[
			"source disagreement 1, transcript's side",
			{
				sourceDisagreements: [
					{
						topic: "Drains",
						documentsSay: "$5",
						transcriptSays: "Ada Lovelace asked for it.",
					},
				],
			},
		],
	])("with --check A5, says a resident is named in %s, without the name", async (place, rows) => {
		expect(await auditRows(rows, { checkId: "A5" })).toEqual([
			`2025-05-27  A5     ${place}: a resident at public comment is named: "[name] asked for it."`,
		]);
	});

	it("reports nothing when the rows name no one", async () => {
		expect(
			await auditRows({
				fiscalDecisions: [DECISION],
				budgetDiscussions: [
					{ topic: "Drains", notes: "A resident asked for it." },
				],
				sourceDisagreements: [
					{ topic: "Drains", documentsSay: "$5", transcriptSays: "$6" },
				],
			}),
		).toEqual([]);
	});

	it("leaves the rows out when another check is asked for, and withholds that check's quote", async () => {
		expect(
			await auditRows(
				{ budgetDiscussions: [{ topic: "Ada Lovelace's drain" }] },
				{ prose: "The council heard about the Lovelace", checkId: "TRUNC" },
			),
		).toEqual(["2025-05-27  TRUNC  quote withheld, A5 also fails"]);
	});
});

describe("formatAuditLine", () => {
	it("gives the date, the check id and the evidence", () => {
		expect(
			formatAuditLine({
				date: "2025-05-27",
				checkId: "TRUNC",
				evidence: "approved the paving bid for" as RedactedEvidence,
			}),
		).toBe("2025-05-27  TRUNC  approved the paving bid for");
	});

	it("gives the reason for an unchecked verdict", () => {
		expect(
			formatAuditLine({
				date: "2025-05-27",
				checkId: "A1",
				evidence: "unchecked (no names list)" as RedactedEvidence,
			}),
		).toBe("2025-05-27  A1     unchecked (no names list)");
	});
});
