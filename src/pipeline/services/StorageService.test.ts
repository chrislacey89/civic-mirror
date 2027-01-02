import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import * as schema from "#/db/schema.ts";
import type { ScoredDramaCategory } from "#/lib/drama-levels.ts";
import { checkDraft, toPublication } from "#/pipeline/checks/prePublish.ts";
import { PUBLISHED, publicationOf } from "#/pipeline/checks/test-outcomes.ts";
import { DatabaseError } from "#/pipeline/errors.ts";
import { computeSourceFingerprint } from "#/pipeline/sources.ts";
import {
	type DramaCategoryScoreInput,
	OCR_CONFIDENCE_MULTIPLIER,
	StorageService,
	StorageServiceLive,
} from "./StorageService.ts";

const ZERO_SCORES = {
	procedural_breakdown: { score: 0, evidenceQuotes: [] },
	question_looping: { score: 0, evidenceQuotes: [] },
	unanswered_questions: { score: 0, evidenceQuotes: [] },
	undecided_time: { score: 0, evidenceQuotes: [] },
	improvised_workarounds: { score: 0, evidenceQuotes: [] },
	repeat_deferrals: { score: 0, evidenceQuotes: [] },
	post_hoc_corrections: { score: 0, evidenceQuotes: [] },
} satisfies Record<ScoredDramaCategory, DramaCategoryScoreInput>;

const tmpFiles: string[] = [];

afterAll(() => {
	for (const f of tmpFiles) {
		try {
			fs.unlinkSync(f);
		} catch {}
	}
});

let dbCounter = 0;

async function createTestDb() {
	const tmpFile = path.join(
		os.tmpdir(),
		`civic-mirror-test-${process.pid}-${dbCounter++}.db`,
	);
	tmpFiles.push(tmpFile);
	const client = createClient({ url: `file:${tmpFile}` });
	const db = drizzle(client, { schema });
	await migrate(db, { migrationsFolder: "./drizzle" });

	// Seed one governing body for tests
	await db
		.insert(schema.governingBodies)
		.values({
			name: "Ellettsville Town Council",
			slug: "ellettsville-town-council",
			type: "town",
		})
		.run();

	return db;
}

const testMeetingInput = {
	bodySlug: "ellettsville-town-council",
	date: "2026-03-23",
	meetingType: "regular" as const,
	documents: [
		{
			sourceUrl: "https://ellettsville.in.us/egov/docs/123.pdf",
			rawText:
				"Meeting called to order. Motion to approve $50,000 for road repairs.",
			documentType: "minutes" as const,
			extractionMethod: "text-layer" as const,
		},
	],
	summary: {
		highlights: [
			"Approved $50,000 for Sale Street road repairs",
			"Tabled discussion on park renovations",
		],
		prose:
			"The Town Council met on March 23, 2026. The primary action was approval of $50,000 for road repairs on Sale Street.",
		model: "gemini-2.5-flash",
		// A getter, so each use gets its own run id: two meetings may not share one.
		get publication() {
			return publicationOf(
				{
					highlights: ["Approved $50,000 for Sale Street road repairs"],
					prose: "The primary action was approval of $50,000 for road repairs.",
				},
				undefined,
				[
					{
						kind: "documents",
						text: "Motion to approve $50,000 for road repairs.",
					},
				],
			);
		},
	},
	fiscalDecisions: [
		{
			title: "Sale Street Road Repairs",
			description: "Approved funding for road repairs on Sale Street",
			amount: 50000,
			originalAmount: "$50,000",
			budgetCategory: "infrastructure",
			status: "approved" as const,
			voteRecord: { yea: 4, nay: 1, abstain: 0 },
			confidence: 0.95,
			isRecurring: false,
		},
	],
	budgetDiscussions: [
		{
			topic: "Park pavilion renovation",
			estimatedAmount: 120000,
			notes: "Discussed but no vote taken. Expected vote at April meeting.",
		},
	],
};

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

function run<A>(
	db: TestDb,
	use: (
		storage: Effect.Success<typeof StorageService>,
	) => Effect.Effect<A, unknown>,
) {
	return Effect.runPromise(
		Effect.gen(function* () {
			return yield* use(yield* StorageService);
		}).pipe(Effect.provide(StorageServiceLive(db))),
	);
}

describe("StorageService", () => {
	describe("storeMeeting", () => {
		it("rolls back all records when any part of the transaction fails", async () => {
			const db = await createTestDb();
			const badInput = {
				...testMeetingInput,
				bodySlug: "nonexistent-body", // will fail lookup
			};

			const program = Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.storeMeeting(badInput);
			}).pipe(Effect.provide(StorageServiceLive(db)));

			await expect(Effect.runPromise(program)).rejects.toThrow();

			// Nothing should have been written
			const meetings = await db.select().from(schema.meetings).all();
			expect(meetings).toHaveLength(0);
			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(0);
			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries).toHaveLength(0);
		});

		it("writes meeting, document, summary, fiscal decisions, and budget discussions atomically", async () => {
			const db = await createTestDb();
			const program = Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.storeMeeting(testMeetingInput);
			}).pipe(Effect.provide(StorageServiceLive(db)));

			const meeting = await Effect.runPromise(program);

			// Verify meeting was created
			expect(meeting.id).toBeDefined();
			expect(meeting.date).toBe("2026-03-23");

			// Verify document was stored
			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(1);
			expect(docs[0].rawText).toContain("$50,000");

			// Verify summary was stored
			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries).toHaveLength(1);
			expect(summaries[0].prose).toContain("Sale Street");

			// Verify fiscal decision was stored
			const fiscals = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscals).toHaveLength(1);
			expect(fiscals[0].amount).toBe(50000);
			expect(fiscals[0].title).toBe("Sale Street Road Repairs");

			// Verify budget discussion was stored
			const discussions = await db
				.select()
				.from(schema.budgetDiscussions)
				.all();
			expect(discussions).toHaveLength(1);
			expect(discussions[0].topic).toBe("Park pavilion renovation");

			// Default extraction method is preserved on the document row
			expect(docs[0].extractionMethod).toBe("text-layer");
		});

		it("persists an unreadable meeting with the document row but no summary or fiscal data", async () => {
			const db = await createTestDb();
			const unreadableInput = {
				bodySlug: "ellettsville-town-council",
				date: "2024-05-13",
				meetingType: "regular" as const,
				documents: [
					{
						sourceUrl:
							"https://ellettsville.in.us/egov/docs/scanned-2024-05-13.pdf",
						rawText: "",
						documentType: "minutes" as const,
						extractionMethod: "unreadable" as const,
					},
				],
				// No summary, fiscalDecisions, or budgetDiscussions — the meeting
				// is reachable via its PDF link but the upstream pipeline did not
				// produce any LLM output.
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(unreadableInput);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			const meetings = await db.select().from(schema.meetings).all();
			expect(meetings).toHaveLength(1);

			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(1);
			expect(docs[0].extractionMethod).toBe("unreadable");
			expect(docs[0].rawText).toBe("");

			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries).toHaveLength(0);
			const fiscals = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscals).toHaveLength(0);
			const discussions = await db
				.select()
				.from(schema.budgetDiscussions)
				.all();
			expect(discussions).toHaveLength(0);
		});

		it("rejects a document that claims 'text-layer' or 'ocr' but has empty rawText", async () => {
			const db = await createTestDb();
			const brokenInput = {
				...testMeetingInput,
				documents: [
					{
						...testMeetingInput.documents[0],
						rawText: "",
						extractionMethod: "text-layer" as const,
					},
				],
			};

			const program = Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.storeMeeting(brokenInput);
			}).pipe(Effect.provide(StorageServiceLive(db)));

			await expect(Effect.runPromise(program)).rejects.toThrow(
				/invariant|unreadable/i,
			);

			// And nothing was written — the assertion fires before the transaction.
			const meetings = await db.select().from(schema.meetings).all();
			expect(meetings).toHaveLength(0);
		});

		it("applies the OCR confidence multiplier to fiscal decisions when any source doc is OCR", async () => {
			const db = await createTestDb();
			const ocrInput = {
				...testMeetingInput,
				date: "2025-09-09",
				documents: [
					{
						...testMeetingInput.documents[0],
						extractionMethod: "ocr" as const,
					},
				],
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(ocrInput);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			const fiscals = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscals).toHaveLength(1);
			// testMeetingInput.fiscalDecisions[0].confidence === 0.95
			expect(fiscals[0].confidence).toBeCloseTo(
				0.95 * OCR_CONFIDENCE_MULTIPLIER,
				5,
			);
		});

		it("attaches new documents to an existing meeting when a later call brings siblings (agenda + ordinance)", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			// First call: a meeting with its minutes document.
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeMeeting({
						bodySlug: "ellettsville-town-council",
						date: "2025-12-22",
						meetingType: "regular",
						documents: [
							{
								sourceUrl: "https://ellettsville.in.us/egov/docs/1628.pdf",
								rawText: "Minutes for the Dec 22 meeting.",
								documentType: "minutes",
								extractionMethod: "text-layer",
							},
						],
					});
				}).pipe(Effect.provide(layer)),
			);

			// Second call for the *same* meeting, different document (agenda).
			// The storage layer must attach it to the existing meeting instead
			// of dropping it via the idempotency short-circuit. See issue #27.
			const secondHandle = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting({
						bodySlug: "ellettsville-town-council",
						date: "2025-12-22",
						meetingType: "regular",
						documents: [
							{
								sourceUrl: "https://ellettsville.in.us/egov/docs/1700.pdf",
								rawText: "Agenda for the Dec 22 meeting.",
								documentType: "agenda",
								extractionMethod: "text-layer",
							},
						],
					});
				}).pipe(Effect.provide(layer)),
			);

			const meetings = await db.select().from(schema.meetings).all();
			expect(meetings).toHaveLength(1);
			expect(secondHandle.id).toBe(meetings[0].id);

			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(2);
			expect(docs.map((d) => d.documentType).sort()).toEqual([
				"agenda",
				"minutes",
			]);
		});

		it("does not duplicate a document when the same (meetingId, sourceUrl) is re-submitted", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const firstInput = {
				bodySlug: "ellettsville-town-council",
				date: "2025-12-22",
				meetingType: "regular" as const,
				documents: [
					{
						sourceUrl: "https://ellettsville.in.us/egov/docs/1628.pdf",
						rawText: "Minutes text v1.",
						documentType: "minutes" as const,
						extractionMethod: "text-layer" as const,
					},
				],
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeMeeting(firstInput);
					yield* storage.storeMeeting(firstInput);
				}).pipe(Effect.provide(layer)),
			);

			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(1);
		});

		it("is idempotent on re-run — second call with same (bodySlug, date) produces no duplicates", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const first = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			const second = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			// Second call returns the same meeting handle as the first
			expect(second.id).toBe(first.id);

			// Exactly one meeting row survives — not two
			const meetings = await db.select().from(schema.meetings).all();
			expect(meetings).toHaveLength(1);

			// Child rows are not duplicated either
			const docs = await db.select().from(schema.documents).all();
			expect(docs).toHaveLength(testMeetingInput.documents.length);
			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries).toHaveLength(1);
			const fiscals = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscals).toHaveLength(testMeetingInput.fiscalDecisions.length);
			const discussions = await db
				.select()
				.from(schema.budgetDiscussions)
				.all();
			expect(discussions).toHaveLength(
				testMeetingInput.budgetDiscussions.length,
			);
		});

		it("stores two sessions on one date as two meetings, each with its own summary", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const session = (name: string, docId: string) => ({
				bodySlug: "ellettsville-town-council",
				date: "2026-01-20",
				session: name,
				meetingType: "regular" as const,
				documents: [
					{
						sourceUrl: `/fs/resource-manager/view/${docId}`,
						rawText: `Minutes of the ${name}.`,
						documentType: "minutes" as const,
						extractionMethod: "text-layer" as const,
					},
				],
				summary: {
					highlights: [`${name} highlight`],
					prose: `${name} prose`,
					model: "gemini-2.5-flash",
					publication: PUBLISHED,
				},
			});

			const [finance, regular] = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return [
						yield* storage.storeMeeting(session("board-of-finance", "uuid-a")),
						yield* storage.storeMeeting(session("regular-meeting", "uuid-b")),
					];
				}).pipe(Effect.provide(layer)),
			);

			expect(regular.id).not.toBe(finance.id);
			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries.map((s) => s.prose).sort()).toEqual([
				"board-of-finance prose",
				"regular-meeting prose",
			]);
		});

		it("reuses a same-day meeting that already holds one of the documents, whatever its session", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const doc = (id: string) => ({
				sourceUrl: `/fs/resource-manager/view/${id}`,
				rawText: `Text of ${id}.`,
				documentType: "minutes" as const,
				extractionMethod: "text-layer" as const,
			});
			const base = {
				bodySlug: "ellettsville-town-council",
				date: "2026-04-21",
				meetingType: "regular" as const,
			};

			const [first, relabelled] = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return [
						yield* storage.storeMeeting({
							...base,
							session: "regular-meeting-6-00-pm",
							documents: [doc("uuid-agenda")],
						}),
						yield* storage.storeMeeting({
							...base,
							session: "regular-meeting-6-30-pm",
							documents: [doc("uuid-agenda"), doc("uuid-minutes")],
						}),
					];
				}).pipe(Effect.provide(layer)),
			);

			expect(relabelled.id).toBe(first.id);
			expect(await db.select().from(schema.meetings).all()).toHaveLength(1);
			expect(await db.select().from(schema.documents).all()).toHaveLength(2);
		});
	});

	describe("getMeetingByBodyAndDate", () => {
		it("retrieves a full meeting with documents, summary, fiscal decisions, and discussions", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			// First store a meeting
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			// Then retrieve it
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMeetingByBodyAndDate(
						"ellettsville-town-council",
						"2026-03-23",
					);
				}).pipe(Effect.provide(layer)),
			);

			expect(result).not.toBeNull();
			expect(result?.date).toBe("2026-03-23");
			expect(result?.bodyName).toBe("Ellettsville Town Council");
			expect(result?.documents).toHaveLength(1);
			expect(result?.summary?.prose).toContain("Sale Street");
			expect(result?.summary?.highlights).toHaveLength(2);
			expect(result?.fiscalDecisions).toHaveLength(1);
			expect(result?.fiscalDecisions[0].amount).toBe(50000);
			expect(result?.budgetDiscussions).toHaveLength(1);
		});

		it("returns null when no meeting exists", async () => {
			const db = await createTestDb();
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMeetingByBodyAndDate(
						"ellettsville-town-council",
						"2099-01-01",
					);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(result).toBeNull();
		});
	});

	describe("getMostRecentMeetingDate", () => {
		it("returns the ISO date of the most recent meeting for a body", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			// Store two meetings for the same body, different dates
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeMeeting({
						...testMeetingInput,
						date: "2026-01-15",
					});
					yield* storage.storeMeeting({
						...testMeetingInput,
						date: "2026-03-23",
					});
				}).pipe(Effect.provide(layer)),
			);

			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMostRecentMeetingDate(
						"ellettsville-town-council",
					);
				}).pipe(Effect.provide(layer)),
			);

			expect(result).toBe("2026-03-23");
		});

		it("returns null when the body has no meetings yet", async () => {
			const db = await createTestDb();
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMostRecentMeetingDate(
						"ellettsville-town-council",
					);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(result).toBeNull();
		});

		it("returns null when the body slug does not exist", async () => {
			const db = await createTestDb();
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMostRecentMeetingDate("nonexistent-body");
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(result).toBeNull();
		});
	});

	describe("storeTranscript", () => {
		it("stores a transcript linked to a meeting", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			// First store a meeting
			const meeting = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			// Store a transcript for that meeting
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "captions",
						rawText: "Meeting called to order. Motion to approve.",
						segments: [
							{
								text: "Meeting called to order.",
								startMs: 0,
								durationMs: 3000,
							},
							{ text: "Motion to approve.", startMs: 3000, durationMs: 2000 },
						],
						sourceUrl: "https://youtube.com/watch?v=test123",
					});
				}).pipe(Effect.provide(layer)),
			);

			// Verify transcript was stored
			const transcripts = await db.select().from(schema.transcripts).all();
			expect(transcripts).toHaveLength(1);
			expect(transcripts[0].source).toBe("captions");
			expect(transcripts[0].rawText).toContain("Motion to approve");
			expect(transcripts[0].meetingId).toBe(meeting.id);
			expect(transcripts[0].sourceUrl).toBe(
				"https://youtube.com/watch?v=test123",
			);
		});

		it("stores a whisper transcript with segments", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const meeting = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "whisper",
						rawText: "The council discussed budget.",
						segments: [
							{
								text: "The council discussed budget.",
								startMs: 0,
								durationMs: 5000,
							},
						],
					});
				}).pipe(Effect.provide(layer)),
			);

			const transcripts = await db.select().from(schema.transcripts).all();
			expect(transcripts).toHaveLength(1);
			expect(transcripts[0].source).toBe("whisper");
			expect(transcripts[0].segments).toEqual([
				{
					text: "The council discussed budget.",
					startMs: 0,
					durationMs: 5000,
				},
			]);
		});

		it("is idempotent on re-run — second call with same (meetingId, source) produces no duplicate", async () => {
			const db = await createTestDb();
			const layer = StorageServiceLive(db);

			const meeting = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);

			const transcriptInput = {
				meetingId: meeting.id,
				source: "captions" as const,
				rawText: "Meeting called to order.",
				sourceUrl: "https://youtube.com/watch?v=test123",
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeTranscript(transcriptInput);
					yield* storage.storeTranscript(transcriptInput);
				}).pipe(Effect.provide(layer)),
			);

			const transcripts = await db.select().from(schema.transcripts).all();
			expect(transcripts).toHaveLength(1);
		});
	});

	describe("storeDramaAssessment", () => {
		async function seedMeeting(db: Awaited<ReturnType<typeof createTestDb>>) {
			const layer = StorageServiceLive(db);
			return await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(testMeetingInput);
				}).pipe(Effect.provide(layer)),
			);
		}

		it("inserts an assessment row plus all 7 category-score rows for a routine meeting", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db);
			const layer = StorageServiceLive(db);

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeDramaAssessment({
						meetingId: meeting.id,
						level: "routine",
						confidence: 0.85,
						promptVersion: "v1",
						model: "gemini-2.5-flash",
						headline: "Council adopts agenda; meeting concludes in 32 minutes",
						narrative: "All items moved without objection.",
						categoryScores: ZERO_SCORES,
					});
				}).pipe(Effect.provide(layer)),
			);

			const assessments = await db.select().from(schema.dramaAssessments).all();
			expect(assessments).toHaveLength(1);
			expect(assessments[0].level).toBe("routine");
			expect(assessments[0].promptVersion).toBe("v1");

			const scores = await db.select().from(schema.dramaCategoryScores).all();
			expect(scores).toHaveLength(7);
			expect(scores.every((s) => s.score === 0)).toBe(true);
		});

		it("is idempotent on (meetingId, promptVersion, model)", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db);
			const layer = StorageServiceLive(db);

			const input = {
				meetingId: meeting.id,
				level: "routine" as const,
				confidence: 0.85,
				promptVersion: "v1",
				model: "gemini-2.5-flash",
				headline: "h",
				narrative: "n",
				categoryScores: ZERO_SCORES,
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeDramaAssessment(input);
					yield* storage.storeDramaAssessment(input);
				}).pipe(Effect.provide(layer)),
			);

			const assessments = await db.select().from(schema.dramaAssessments).all();
			expect(assessments).toHaveLength(1);
			const scores = await db.select().from(schema.dramaCategoryScores).all();
			expect(scores).toHaveLength(7);
		});

		it("auto-publishes routine, bumpy, and heated; queues off-the-rails", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db);
			const layer = StorageServiceLive(db);

			// Heated assessment — sum of 12 → heated
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeDramaAssessment({
						meetingId: meeting.id,
						level: "heated",
						confidence: 0.8,
						promptVersion: "v1",
						model: "model-a",
						headline: "h",
						narrative: "n",
						categoryScores: {
							...ZERO_SCORES,
							procedural_breakdown: { score: 3, evidenceQuotes: ["q"] },
							question_looping: { score: 3, evidenceQuotes: ["q"] },
							repeat_deferrals: { score: 3, evidenceQuotes: ["q"] },
							post_hoc_corrections: { score: 3, evidenceQuotes: ["q"] },
						},
					});
					// Off-the-rails — sum of 21
					yield* storage.storeDramaAssessment({
						meetingId: meeting.id,
						level: "off-the-rails",
						confidence: 0.95,
						promptVersion: "v1",
						model: "model-b",
						headline: "h",
						narrative: "n",
						categoryScores: {
							procedural_breakdown: { score: 3, evidenceQuotes: ["q"] },
							question_looping: { score: 3, evidenceQuotes: ["q"] },
							unanswered_questions: { score: 3, evidenceQuotes: ["q"] },
							undecided_time: { score: 3, evidenceQuotes: ["q"] },
							improvised_workarounds: { score: 3, evidenceQuotes: ["q"] },
							repeat_deferrals: { score: 3, evidenceQuotes: ["q"] },
							post_hoc_corrections: { score: 3, evidenceQuotes: ["q"] },
						},
					});
				}).pipe(Effect.provide(layer)),
			);

			const rows = await db.select().from(schema.dramaAssessments).all();
			const heated = rows.find((r) => r.level === "heated");
			const offRails = rows.find((r) => r.level === "off-the-rails");
			expect(heated?.publishedAt).toBeInstanceOf(Date);
			expect(offRails?.publishedAt).toBeNull();
		});

		it("overrides level on insert when input disagrees with the sum", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db);
			const layer = StorageServiceLive(db);

			// LLM-emitted "off-the-rails" but actual sum is 3 → routine
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeDramaAssessment({
						meetingId: meeting.id,
						level: "off-the-rails",
						confidence: 0.4,
						promptVersion: "v1",
						model: "model-x",
						headline: "h",
						narrative: "n",
						categoryScores: {
							...ZERO_SCORES,
							repeat_deferrals: { score: 3, evidenceQuotes: ["q"] },
						},
					});
				}).pipe(Effect.provide(layer)),
			);

			const rows = await db.select().from(schema.dramaAssessments).all();
			expect(rows).toHaveLength(1);
			expect(rows[0].level).toBe("routine");
			// Routine auto-publishes
			expect(rows[0].publishedAt).toBeInstanceOf(Date);
		});
	});

	describe("summary sources", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";
		const videoOnlyInput = {
			bodySlug: "ellettsville-town-council",
			date: "2025-08-25",
			meetingType: "regular" as const,
			documents: [],
			summary: {
				highlights: ["Discussed the wheel tax"],
				prose: "The council discussed a wheel tax.",
				model: "gemini-2.5-flash",
				sourceKinds: ["transcript" as const],
				sourceFingerprint: computeSourceFingerprint([VIDEO_URL]),
				publication: PUBLISHED,
			},
		};

		it("stores the source kinds and fingerprint a summary was built from", async () => {
			const db = await createTestDb();

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeMeeting(videoOnlyInput);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			const rows = await db.select().from(schema.summaries).all();
			expect(rows).toHaveLength(1);
			expect(rows[0].sourceKinds).toEqual(["transcript"]);
			expect(rows[0].sourceFingerprint).toBe(
				computeSourceFingerprint([VIDEO_URL]),
			);
			expect(rows[0].sourceDisagreements).toEqual([]);
		});

		it("reads a summary written before the source columns existed as having no recorded sources", async () => {
			// Migrate to the schema as it stood before 0007, write a summary
			// there, then apply 0007 over it.
			const before = fs.mkdtempSync(path.join(os.tmpdir(), "cm-migrations-"));
			fs.cpSync("./drizzle", before, { recursive: true });
			const journalPath = path.join(before, "meta", "_journal.json");
			const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
			journal.entries = journal.entries.filter(
				(e: { idx: number }) => e.idx < 7,
			);
			fs.writeFileSync(journalPath, JSON.stringify(journal));

			const tmpFile = path.join(
				os.tmpdir(),
				`civic-mirror-test-${process.pid}-${dbCounter++}.db`,
			);
			tmpFiles.push(tmpFile);
			const client = createClient({ url: `file:${tmpFile}` });
			const db = drizzle(client, { schema });
			await migrate(db, { migrationsFolder: before });
			fs.rmSync(before, { recursive: true });

			await client.executeMultiple(`
				insert into governing_bodies (name, slug, type) values ('Town Council', 'tc', 'town');
				insert into meetings (body_id, date) values (1, '2025-06-09');
				insert into summaries (meeting_id, highlights, prose, model) values (1, '["h"]', 'p', 'm');
			`);

			await migrate(db, { migrationsFolder: "./drizzle" });

			const rows = await db.select().from(schema.summaries).all();
			expect(rows).toHaveLength(1);
			expect(rows[0].sourceKinds).toEqual([]);
			expect(rows[0].sourceFingerprint).toBe("");
			expect(rows[0].sourceDisagreements).toEqual([]);
		});

		it("refuses a second summary for a meeting", async () => {
			const db = await createTestDb();
			const meeting = await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(videoOnlyInput);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			await expect(
				db
					.insert(schema.summaries)
					.values({
						meetingId: meeting.id,
						highlights: [],
						prose: "a second summary",
						model: "m",
					})
					.run(),
			).rejects.toMatchObject({
				// DrizzleQueryError wraps the driver error; the constraint detail is on `cause`.
				cause: {
					extendedCode: "SQLITE_CONSTRAINT_UNIQUE",
					message: expect.stringContaining("summaries.meeting_id"),
				},
			});
		});
	});

	describe("getMeetingSourceState", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";
		const key = {
			bodySlug: "ellettsville-town-council",
			date: "2026-03-23",
			session: "",
		};

		function read(
			db: Awaited<ReturnType<typeof createTestDb>>,
			input: { bodySlug: string; date: string; session: string },
		) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMeetingSourceState(input);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		function store(
			db: Awaited<ReturnType<typeof createTestDb>>,
			input: Parameters<
				Effect.Success<typeof StorageService>["storeMeeting"]
			>[0],
		) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(input);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		it("returns null when the body has no meeting on that date and session", async () => {
			const db = await createTestDb();
			expect(await read(db, key)).toBeNull();
		});

		it("reports a meeting built from documents, with a summary that predates source kinds", async () => {
			const db = await createTestDb();
			const meeting = await store(db, testMeetingInput);

			expect(await read(db, key)).toEqual({
				meetingId: meeting.id,
				date: "2026-03-23",
				session: "",
				hasDocuments: true,
				transcriptSourceUrl: null,
				summarySourceKinds: [],
			});
		});

		it("reports a video-only meeting with its transcript URL and summary source kinds", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				...testMeetingInput,
				documents: [],
				summary: {
					...testMeetingInput.summary,
					sourceKinds: ["transcript"],
					sourceFingerprint: computeSourceFingerprint([VIDEO_URL]),
				},
			});
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "captions",
						rawText: "transcript",
						sourceUrl: VIDEO_URL,
					});
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(await read(db, key)).toEqual({
				meetingId: meeting.id,
				date: "2026-03-23",
				session: "",
				hasDocuments: false,
				transcriptSourceUrl: VIDEO_URL,
				summarySourceKinds: ["transcript"],
			});
		});

		it("does not report the regular meeting for another session on its date", async () => {
			const db = await createTestDb();
			await store(db, testMeetingInput);

			expect(
				await read(db, { ...key, session: "budget-work-session" }),
			).toBeNull();
		});

		it("does not report another body's meeting on the same date", async () => {
			const db = await createTestDb();
			await db
				.insert(schema.governingBodies)
				.values({ name: "Plan Commission", slug: "plan", type: "town" })
				.run();
			await store(db, testMeetingInput);

			expect(await read(db, { ...key, bodySlug: "plan" })).toBeNull();
		});
	});

	describe("findNearbyDocumentOnlyMeetings", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";
		const query = {
			bodySlug: "ellettsville-town-council",
			date: "2026-07-14",
			session: "",
			windowDays: 2,
		};

		type TestDb = Awaited<ReturnType<typeof createTestDb>>;

		function find(db: TestDb, input: typeof query) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.findNearbyDocumentOnlyMeetings(input);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		function store(
			db: TestDb,
			input: Parameters<
				Effect.Success<typeof StorageService>["storeMeeting"]
			>[0],
		) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(input);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		it("returns the documents-only meeting dated one day earlier", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				...testMeetingInput,
				date: "2026-07-13",
			});

			expect(await find(db, query)).toEqual([
				{
					meetingId: meeting.id,
					date: "2026-07-13",
					session: "",
					hasDocuments: true,
					transcriptSourceUrl: null,
					summarySourceKinds: [],
				},
			]);
		});

		it("returns nothing when the only documents-only meeting is on the date itself", async () => {
			const db = await createTestDb();
			await store(db, { ...testMeetingInput, date: "2026-07-14" });

			expect(await find(db, query)).toEqual([]);
		});

		it("includes meetings exactly the window away, excludes those beyond it, and lists the nearest first", async () => {
			const db = await createTestDb();
			for (const date of [
				"2026-07-11",
				"2026-07-12",
				"2026-07-13",
				"2026-07-16",
				"2026-07-17",
			]) {
				await store(db, { ...testMeetingInput, date });
			}

			const found = await find(db, query);
			expect(found.map((meeting) => meeting.date)).toEqual([
				"2026-07-13",
				"2026-07-12",
				"2026-07-16",
			]);
		});

		it("excludes a nearby meeting that already has a transcript", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				...testMeetingInput,
				date: "2026-07-13",
			});
			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "captions",
						rawText: "transcript",
						sourceUrl: VIDEO_URL,
					});
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(await find(db, query)).toEqual([]);
		});

		it("excludes a nearby video-only meeting", async () => {
			const db = await createTestDb();
			await store(db, {
				...testMeetingInput,
				date: "2026-07-13",
				documents: [],
			});

			expect(await find(db, query)).toEqual([]);
		});

		it("excludes a nearby meeting under another session, and the reverse", async () => {
			const db = await createTestDb();
			await store(db, {
				...testMeetingInput,
				date: "2026-07-13",
				session: "budget-work-session",
			});
			expect(await find(db, query)).toEqual([]);

			const other = await createTestDb();
			await store(other, { ...testMeetingInput, date: "2026-07-13" });
			expect(
				await find(other, { ...query, session: "budget-work-session" }),
			).toEqual([]);
		});

		it("excludes another body's nearby meeting", async () => {
			const db = await createTestDb();
			await db
				.insert(schema.governingBodies)
				.values({ name: "Plan Commission", slug: "plan", type: "town" })
				.run();
			await store(db, {
				...testMeetingInput,
				bodySlug: "plan",
				date: "2026-07-13",
			});

			expect(await find(db, query)).toEqual([]);
		});

		it("crosses a month boundary", async () => {
			const db = await createTestDb();
			await store(db, { ...testMeetingInput, date: "2026-07-31" });

			const found = await find(db, { ...query, date: "2026-08-01" });
			expect(found.map((meeting) => meeting.date)).toEqual(["2026-07-31"]);
		});
	});

	describe("getMatchableSummary", () => {
		type TestDb = Awaited<ReturnType<typeof createTestDb>>;

		function store(
			db: TestDb,
			input: Parameters<
				Effect.Success<typeof StorageService>["storeMeeting"]
			>[0],
		) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.storeMeeting(input);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		function read(db: TestDb, meetingId: number) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.getMatchableSummary(meetingId);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		it("returns the highlights, prose and fiscal decision identifiers of a stored meeting", async () => {
			const db = await createTestDb();
			const [first] = testMeetingInput.fiscalDecisions;
			const meeting = await store(db, {
				...testMeetingInput,
				fiscalDecisions: [
					{ ...first, ordinanceNumber: "2026-04" },
					{ ...first, title: "Park Pavilion", originalAmount: "$120,000" },
				],
			});

			expect(await read(db, meeting.id)).toEqual({
				highlights: testMeetingInput.summary.highlights,
				prose: testMeetingInput.summary.prose,
				fiscalDecisions: [
					{
						title: "Sale Street Road Repairs",
						originalAmount: "$50,000",
						ordinanceNumber: "2026-04",
					},
					{ title: "Park Pavilion", originalAmount: "$120,000" },
				],
			});
		});

		it("returns null for a meeting with no summary and for an unknown meeting", async () => {
			const db = await createTestDb();
			const {
				summary: _summary,
				fiscalDecisions: _fiscalDecisions,
				budgetDiscussions: _budgetDiscussions,
				...withoutSummary
			} = testMeetingInput;
			const meeting = await store(db, withoutSummary);

			expect(await read(db, meeting.id)).toBeNull();
			expect(await read(db, meeting.id + 999)).toBeNull();
		});
	});

	describe("hasTranscriptForVideo", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";

		function has(db: Awaited<ReturnType<typeof createTestDb>>, url: string) {
			return Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.hasTranscriptForVideo(url);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		it("is true once a transcript with that source URL is stored, and false for any other URL", async () => {
			const db = await createTestDb();
			expect(await has(db, VIDEO_URL)).toBe(false);

			await Effect.runPromise(
				Effect.gen(function* () {
					const storage = yield* StorageService;
					const meeting = yield* storage.storeMeeting({
						...testMeetingInput,
						documents: [],
					});
					yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "captions",
						rawText: "transcript",
						sourceUrl: VIDEO_URL,
					});
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);

			expect(await has(db, VIDEO_URL)).toBe(true);
			expect(await has(db, "https://www.youtube.com/watch?v=other")).toBe(
				false,
			);
		});
	});

	describe("getUnassessedTranscript", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";
		const SEGMENTS = [{ text: "Call to order.", startMs: 0, durationMs: 2000 }];

		function storeVideoMeeting(storage: Effect.Success<typeof StorageService>) {
			return Effect.gen(function* () {
				const meeting = yield* storage.storeMeeting({
					...testMeetingInput,
					documents: [],
				});
				yield* storage.storeTranscript({
					meetingId: meeting.id,
					source: "captions",
					rawText: "Call to order.",
					segments: SEGMENTS,
					sourceUrl: VIDEO_URL,
				});
				return meeting;
			});
		}

		it("returns the stored transcript and its meeting when the meeting has no assessment", async () => {
			const db = await createTestDb();
			const { meeting, unassessed } = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storeVideoMeeting(storage);
					return {
						meeting,
						unassessed: yield* storage.getUnassessedTranscript(VIDEO_URL),
					};
				}),
			);

			expect(unassessed).toEqual({
				meetingId: meeting.id,
				transcript: {
					source: "captions",
					rawText: "Call to order.",
					segments: SEGMENTS,
				},
			});
		});

		it("is null once the meeting has an assessment, and for a video with no stored transcript", async () => {
			const db = await createTestDb();
			const found = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storeVideoMeeting(storage);
					yield* storage.storeDramaAssessment({
						meetingId: meeting.id,
						level: "routine",
						confidence: 0.85,
						promptVersion: "v1",
						model: "gemini-2.5-flash",
						headline: "h",
						narrative: "n",
						categoryScores: ZERO_SCORES,
					});
					return {
						assessed: yield* storage.getUnassessedTranscript(VIDEO_URL),
						unknown: yield* storage.getUnassessedTranscript(
							"https://www.youtube.com/watch?v=other",
						),
					};
				}),
			);

			expect(found).toEqual({ assessed: null, unknown: null });
		});
	});

	describe("getMeetingSources", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";

		it("returns a meeting's documents, transcript, and the source kinds and fingerprint of its summary", async () => {
			const db = await createTestDb();
			const sources = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storage.storeMeeting({
						...testMeetingInput,
						summary: {
							...testMeetingInput.summary,
							sourceKinds: ["documents", "transcript"],
							sourceFingerprint: "fingerprint-1",
						},
					});
					yield* storage.storeTranscript({
						meetingId: meeting.id,
						source: "captions",
						rawText: "transcript text",
						sourceUrl: VIDEO_URL,
					});
					return yield* storage.getMeetingSources(meeting.id);
				}),
			);

			expect(sources).toEqual({
				documents: [
					{
						sourceUrl: testMeetingInput.documents[0].sourceUrl,
						rawText: testMeetingInput.documents[0].rawText,
						documentType: "minutes",
						extractionMethod: "text-layer",
					},
				],
				transcript: { sourceUrl: VIDEO_URL, rawText: "transcript text" },
				summary: {
					sourceKinds: ["documents", "transcript"],
					sourceFingerprint: "fingerprint-1",
					heldReason: null,
				},
			});
		});

		it("reports a documents-only legacy summary as having no recorded sources and no transcript", async () => {
			const db = await createTestDb();
			const sources = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storage.storeMeeting(testMeetingInput);
					return yield* storage.getMeetingSources(meeting.id);
				}),
			);

			expect(sources.transcript).toBeNull();
			expect(sources.summary).toEqual({
				sourceKinds: [],
				sourceFingerprint: "",
				heldReason: null,
			});
		});

		it("reports no summary for a meeting stored with only an unreadable document", async () => {
			const db = await createTestDb();
			const sources = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storage.storeMeeting({
						bodySlug: "ellettsville-town-council",
						date: "2026-03-23",
						meetingType: "regular",
						documents: [
							{
								sourceUrl: "https://ellettsville.in.us/egov/docs/scan.pdf",
								rawText: "",
								documentType: "minutes",
								extractionMethod: "unreadable",
							},
						],
					});
					return yield* storage.getMeetingSources(meeting.id);
				}),
			);

			expect(sources.summary).toBeNull();
			expect(sources.documents).toHaveLength(1);
		});

		it("returns empty sources for a meeting id with no rows", async () => {
			const db = await createTestDb();
			expect(
				await run(db, (storage) => storage.getMeetingSources(999)),
			).toEqual({
				documents: [],
				transcript: null,
				summary: null,
			});
		});
	});

	describe("stampSummarySources", () => {
		const STAMP_VIDEO_URL = "https://www.youtube.com/watch?v=stamped";

		it("sets the fingerprint and the source kinds on a summary stored without them and changes nothing else", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) => s.storeMeeting(testMeetingInput));
			const before = await db.select().from(schema.summaries).all();
			expect(before[0].sourceFingerprint).toBe("");
			expect(before[0].sourceKinds).toEqual([]);

			await run(db, (s) =>
				s.stampSummarySources({
					meetingId: meeting.id,
					builtFrom: { transcriptAlone: { sourceUrl: STAMP_VIDEO_URL } },
				}),
			);

			expect(await db.select().from(schema.summaries).all()).toEqual([
				{
					...before[0],
					sourceFingerprint: computeSourceFingerprint([STAMP_VIDEO_URL]),
					sourceKinds: ["transcript"],
				},
			]);
		});

		it("leaves a summary that already has a fingerprint alone", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: {
						...testMeetingInput.summary,
						sourceFingerprint: "existing",
					},
				}),
			);

			const before = await db.select().from(schema.summaries).all();

			await run(db, (s) =>
				s.stampSummarySources({
					meetingId: meeting.id,
					builtFrom: { transcriptAlone: { sourceUrl: STAMP_VIDEO_URL } },
				}),
			);

			expect(before[0].sourceFingerprint).toBe("existing");
			expect(await db.select().from(schema.summaries).all()).toEqual(before);
		});
	});

	describe("replaceMeetingSummary", () => {
		const replacement = {
			summary: {
				highlights: ["New highlight"],
				prose: "A rewritten summary.",
				model: "gemini-new",
				publication: publicationOf({
					highlights: ["New highlight"],
					prose: "A rewritten summary.",
				}),
			},
			fiscalDecisions: [
				{
					title: "New fiscal decision",
					description: "Approved a new thing",
					amount: 1000,
					originalAmount: "$1,000",
					status: "approved" as const,
					confidence: 0.8,
					isRecurring: false,
				},
			],
			budgetDiscussions: [{ topic: "New budget topic" }],
			sourceKinds: ["documents", "transcript"] as (
				| "documents"
				| "transcript"
			)[],
			sourceFingerprint: "fingerprint-new",
			sourceDisagreements: [
				{ topic: "Vote count", documentsSay: "4-1", transcriptSays: "5-0" },
			],
		};

		function store(
			db: Awaited<ReturnType<typeof createTestDb>>,
			input: Parameters<
				Effect.Success<typeof StorageService>["storeMeeting"]
			>[0],
		) {
			return run(db, (storage) => storage.storeMeeting(input));
		}

		const labelled = {
			...testMeetingInput.fiscalDecisions[0],
			label: { moneyKind: "moved" as const, amountIsRate: false },
		};
		const unlabelled = { ...testMeetingInput.fiscalDecisions[0], label: null };
		const kindsIn = (db: TestDb) =>
			db
				.select({
					moneyKind: schema.fiscalDecisions.moneyKind,
					amountIsRate: schema.fiscalDecisions.amountIsRate,
					kindSetBy: schema.fiscalDecisions.kindSetBy,
				})
				.from(schema.fiscalDecisions)
				.orderBy(schema.fiscalDecisions.id)
				.all();
		const MOVED = {
			moneyKind: "moved",
			amountIsRate: false,
			kindSetBy: "model",
		};
		const NOT_SORTED = {
			moneyKind: null,
			amountIsRate: null,
			kindSetBy: null,
		};

		it("stores each decision's label as set by the model, and nothing for one without", async () => {
			const db = await createTestDb();
			await store(db, {
				...testMeetingInput,
				fiscalDecisions: [
					labelled,
					unlabelled,
					testMeetingInput.fiscalDecisions[0],
				],
			});
			expect(await kindsIn(db)).toEqual([MOVED, NOT_SORTED, NOT_SORTED]);
		});

		it("stores the labels of the decisions a replacement brings", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				...testMeetingInput,
				fiscalDecisions: [unlabelled],
			});
			await run(db, (storage) =>
				storage.replaceMeetingSummary({
					meetingId: meeting.id,
					...replacement,
					fiscalDecisions: [labelled, unlabelled],
				}),
			);
			expect(await kindsIn(db)).toEqual([MOVED, NOT_SORTED]);
		});

		it.each([
			["a kind and no rate mark", { moneyKind: "spending" }],
			["a rate mark and no kind", { amountIsRate: true }],
			["an unknown kind", { moneyKind: "gift", amountIsRate: false }],
		])("rejects a decision labelled with %s, and stores nothing of its meeting", async (_, label) => {
			const db = await createTestDb();
			await expect(
				store(db, {
					...testMeetingInput,
					fiscalDecisions: [
						labelled,
						{ ...labelled, label: label as typeof labelled.label },
					],
				}),
			).rejects.toThrow(/label/);
			expect(await db.select().from(schema.meetings).all()).toEqual([]);
			expect(await kindsIn(db)).toEqual([]);
		});

		it("replaces the meeting's summary, fiscal decisions, and budget discussions and leaves other meetings alone", async () => {
			const db = await createTestDb();
			const meeting = await store(db, testMeetingInput);
			const other = await store(db, {
				...testMeetingInput,
				date: "2026-04-13",
			});

			await run(db, (storage) =>
				storage.replaceMeetingSummary({
					meetingId: meeting.id,
					...replacement,
				}),
			);

			const summaries = await db
				.select()
				.from(schema.summaries)
				.where(eq(schema.summaries.meetingId, meeting.id))
				.all();
			expect(summaries).toHaveLength(1);
			expect(summaries[0]).toMatchObject({
				highlights: ["New highlight"],
				prose: "A rewritten summary.",
				model: "gemini-new",
				sourceKinds: ["documents", "transcript"],
				sourceFingerprint: "fingerprint-new",
				sourceDisagreements: replacement.sourceDisagreements,
			});
			const fiscal = await db
				.select()
				.from(schema.fiscalDecisions)
				.where(eq(schema.fiscalDecisions.meetingId, meeting.id))
				.all();
			expect(fiscal.map((f) => f.title)).toEqual(["New fiscal decision"]);
			const budget = await db
				.select()
				.from(schema.budgetDiscussions)
				.where(eq(schema.budgetDiscussions.meetingId, meeting.id))
				.all();
			expect(budget.map((b) => b.topic)).toEqual(["New budget topic"]);

			const otherSummary = await db
				.select()
				.from(schema.summaries)
				.where(eq(schema.summaries.meetingId, other.id))
				.all();
			expect(otherSummary).toHaveLength(1);
			expect(otherSummary[0].model).toBe("gemini-2.5-flash");
			const otherFiscal = await db
				.select()
				.from(schema.fiscalDecisions)
				.where(eq(schema.fiscalDecisions.meetingId, other.id))
				.all();
			expect(otherFiscal.map((f) => f.title)).toEqual([
				"Sale Street Road Repairs",
			]);
			const otherBudget = await db
				.select()
				.from(schema.budgetDiscussions)
				.where(eq(schema.budgetDiscussions.meetingId, other.id))
				.all();
			expect(otherBudget.map((b) => b.topic)).toEqual([
				"Park pavilion renovation",
			]);
		});

		it("keeps the previous summary, fiscal decisions, and budget discussions when a late insert fails", async () => {
			const db = await createTestDb();
			const meeting = await store(db, testMeetingInput);
			const snapshot = async () => ({
				summaries: await db.select().from(schema.summaries).all(),
				fiscal: await db.select().from(schema.fiscalDecisions).all(),
				budget: await db.select().from(schema.budgetDiscussions).all(),
			});
			const before = await snapshot();

			const error = await run(db, (storage) =>
				Effect.flip(
					storage.replaceMeetingSummary({
						meetingId: meeting.id,
						...replacement,
						// Rejected by NOT NULL after the deletes and earlier inserts have run.
						budgetDiscussions: [{ topic: null as unknown as string }],
					}),
				),
			);

			expect(error).toBeInstanceOf(DatabaseError);
			expect(error).toMatchObject({ operation: "replaceMeetingSummary" });
			expect(await snapshot()).toEqual(before);
		});

		it("lowers fiscal confidence when any attached document is OCR", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				...testMeetingInput,
				documents: [
					{ ...testMeetingInput.documents[0], extractionMethod: "ocr" },
				],
			});

			await run(db, (storage) =>
				storage.replaceMeetingSummary({
					meetingId: meeting.id,
					...replacement,
				}),
			);

			const fiscal = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscal).toHaveLength(1);
			expect(fiscal[0].confidence).toBeCloseTo(0.8 * OCR_CONFIDENCE_MULTIPLIER);
		});

		it("keeps fiscal confidence as given when no attached document is OCR", async () => {
			const db = await createTestDb();
			const meeting = await store(db, testMeetingInput);

			await run(db, (storage) =>
				storage.replaceMeetingSummary({
					meetingId: meeting.id,
					...replacement,
				}),
			);

			const fiscal = await db.select().from(schema.fiscalDecisions).all();
			expect(fiscal[0].confidence).toBe(0.8);
		});

		it("inserts a summary for a meeting that has none yet", async () => {
			const db = await createTestDb();
			const meeting = await store(db, {
				bodySlug: "ellettsville-town-council",
				date: "2026-03-23",
				meetingType: "regular",
				documents: [
					{
						sourceUrl: "https://ellettsville.in.us/egov/docs/scan.pdf",
						rawText: "",
						documentType: "minutes",
						extractionMethod: "unreadable",
					},
				],
			});
			expect(await db.select().from(schema.summaries).all()).toHaveLength(0);

			await run(db, (storage) =>
				storage.replaceMeetingSummary({
					meetingId: meeting.id,
					...replacement,
				}),
			);

			const summaries = await db.select().from(schema.summaries).all();
			expect(summaries).toHaveLength(1);
			expect(summaries[0].meetingId).toBe(meeting.id);
			expect(summaries[0].prose).toBe("A rewritten summary.");
		});
	});

	describe("detachTranscript", () => {
		const VIDEO_URL = "https://www.youtube.com/watch?v=abc123";
		function seedMeeting(
			db: Awaited<ReturnType<typeof createTestDb>>,
			date: string,
			withTranscript: boolean,
		) {
			return run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storage.storeMeeting({
						...testMeetingInput,
						date,
						summary: {
							...testMeetingInput.summary,
							sourceKinds: ["documents", "transcript"],
							sourceFingerprint: "fingerprint-1",
						},
					});
					if (withTranscript) {
						yield* storage.storeTranscript({
							meetingId: meeting.id,
							source: "captions",
							rawText: "transcript text",
							sourceUrl: `${VIDEO_URL}-${date}`,
						});
						yield* storage.storeDramaAssessment({
							meetingId: meeting.id,
							level: "routine",
							confidence: 0.85,
							promptVersion: "v1",
							model: "gemini-2.5-flash",
							headline: "h",
							narrative: "n",
							categoryScores: ZERO_SCORES,
						});
					}
					return meeting;
				}),
			);
		}

		async function counts(
			db: Awaited<ReturnType<typeof createTestDb>>,
			meetingId: number,
		) {
			const assessments = await db
				.select()
				.from(schema.dramaAssessments)
				.where(eq(schema.dramaAssessments.meetingId, meetingId))
				.all();
			const scores = await db.select().from(schema.dramaCategoryScores).all();
			const transcripts = await db
				.select()
				.from(schema.transcripts)
				.where(eq(schema.transcripts.meetingId, meetingId))
				.all();
			return {
				transcripts: transcripts.length,
				assessments: assessments.length,
				scores: scores.filter((s) =>
					assessments.some((a) => a.id === s.assessmentId),
				).length,
			};
		}

		it("removes the transcript, drama assessment, and category scores, returns the video URL, and keeps documents and summary", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db, "2026-03-23", true);
			expect(await counts(db, meeting.id)).toEqual({
				transcripts: 1,
				assessments: 1,
				scores: 7,
			});

			const result = await run(db, (storage) =>
				storage.detachTranscript(meeting.id),
			);

			expect(result).toEqual({ sourceUrl: `${VIDEO_URL}-2026-03-23` });
			expect(await counts(db, meeting.id)).toEqual({
				transcripts: 0,
				assessments: 0,
				scores: 0,
			});
			const sources = await run(db, (storage) =>
				storage.getMeetingSources(meeting.id),
			);
			expect(sources.transcript).toBeNull();
			expect(sources.documents).toHaveLength(1);
			expect(sources.summary).toEqual({
				sourceKinds: ["documents", "transcript"],
				sourceFingerprint: "fingerprint-1",
				heldReason: null,
			});
		});

		it("leaves another meeting's transcript and drama assessment alone", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db, "2026-03-23", true);
			const other = await seedMeeting(db, "2026-04-13", true);

			await run(db, (storage) => storage.detachTranscript(meeting.id));

			expect(await counts(db, other.id)).toEqual({
				transcripts: 1,
				assessments: 1,
				scores: 7,
			});
			const otherSources = await run(db, (storage) =>
				storage.getMeetingSources(other.id),
			);
			expect(otherSources.transcript?.sourceUrl).toBe(
				`${VIDEO_URL}-2026-04-13`,
			);
		});

		it("returns null and deletes nothing for a meeting with no transcript", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db, "2026-03-23", false);
			await run(db, (storage) =>
				storage.storeDramaAssessment({
					meetingId: meeting.id,
					level: "routine",
					confidence: 0.85,
					promptVersion: "v1",
					model: "gemini-2.5-flash",
					headline: "h",
					narrative: "n",
					categoryScores: ZERO_SCORES,
				}),
			);

			const result = await run(db, (storage) =>
				storage.detachTranscript(meeting.id),
			);

			expect(result).toBeNull();
			expect(await counts(db, meeting.id)).toEqual({
				transcripts: 0,
				assessments: 1,
				scores: 7,
			});
		});

		it("keeps the transcript, assessment, and category scores when a later delete fails", async () => {
			const db = await createTestDb();
			const meeting = await seedMeeting(db, "2026-03-23", true);
			// Deleting transcripts is the last step, after the score and
			// assessment deletes have already run in the transaction.
			await db.run(
				sql`CREATE TRIGGER fail_transcript_delete BEFORE DELETE ON transcripts BEGIN SELECT RAISE(ABORT, 'transcript delete blocked'); END`,
			);

			const error = await run(db, (storage) =>
				Effect.flip(storage.detachTranscript(meeting.id)),
			);

			expect(error).toBeInstanceOf(DatabaseError);
			expect(error).toMatchObject({ operation: "detachTranscript" });
			expect(await counts(db, meeting.id)).toEqual({
				transcripts: 1,
				assessments: 1,
				scores: 7,
			});
		});
	});

	describe("detachDocument", () => {
		const SHARED_URL = testMeetingInput.documents[0].sourceUrl;

		it("deletes the document from the named meeting and leaves the same URL on another meeting", async () => {
			const db = await createTestDb();
			const { meeting, other } = await run(db, (storage) =>
				Effect.gen(function* () {
					const meeting = yield* storage.storeMeeting(testMeetingInput);
					const other = yield* storage.storeMeeting({
						...testMeetingInput,
						date: "2026-04-13",
					});
					return { meeting, other };
				}),
			);

			const deleted = await run(db, (storage) =>
				storage.detachDocument({
					meetingId: meeting.id,
					sourceUrl: SHARED_URL,
				}),
			);

			expect(deleted).toBe(true);
			const documents = await db.select().from(schema.documents).all();
			expect(
				documents.map((d) => ({ meetingId: d.meetingId, url: d.sourceUrl })),
			).toEqual([{ meetingId: other.id, url: SHARED_URL }]);
		});

		it("returns false and deletes nothing for a URL the meeting does not hold", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (storage) =>
				storage.storeMeeting(testMeetingInput),
			);

			const deleted = await run(db, (storage) =>
				storage.detachDocument({
					meetingId: meeting.id,
					sourceUrl: "https://ellettsville.in.us/egov/docs/other.pdf",
				}),
			);

			expect(deleted).toBe(false);
			expect(await db.select().from(schema.documents).all()).toHaveLength(1);
		});
	});

	describe("held videos", () => {
		const held = {
			bodySlug: "ellettsville-town-council",
			videoId: "vid-held-1",
			title: "Ellettsville Town Council, March 23, 2026",
			meetingDate: "2026-03-23",
			reason: "no-captions" as const,
		};

		function run<A>(
			db: Awaited<ReturnType<typeof createTestDb>>,
			use: (
				storage: Effect.Success<typeof StorageService>,
			) => Effect.Effect<A, DatabaseError>,
		) {
			return Effect.runPromise(
				Effect.gen(function* () {
					return yield* use(yield* StorageService);
				}).pipe(Effect.provide(StorageServiceLive(db))),
			);
		}

		it("holdVideo called twice for one videoId leaves one row and returns created: false the second time", async () => {
			const db = await createTestDb();

			const first = await run(db, (s) => s.holdVideo(held));
			const second = await run(db, (s) =>
				s.holdVideo({ ...held, reason: "unrecognized-title" }),
			);

			expect(first).toEqual({ created: true });
			expect(second).toEqual({ created: false });
			const rows = await db.select().from(schema.heldVideos).all();
			expect(rows).toHaveLength(1);
			expect(rows[0].reason).toBe("no-captions");
		});

		it("isVideoHeld is true for a held video and false for any other", async () => {
			const db = await createTestDb();
			expect(await run(db, (s) => s.isVideoHeld(held.videoId))).toBe(false);

			await run(db, (s) => s.holdVideo(held));

			expect(await run(db, (s) => s.isVideoHeld(held.videoId))).toBe(true);
			expect(await run(db, (s) => s.isVideoHeld("vid-other"))).toBe(false);
		});

		it("listHeldVideos returns every held video with what it was held with, and only one body's when given a slug", async () => {
			const db = await createTestDb();
			await db
				.insert(schema.governingBodies)
				.values({ name: "Plan Commission", slug: "plan", type: "town" })
				.run();
			const meeting = await run(db, (s) =>
				s.storeMeeting({ ...testMeetingInput, documents: [] }),
			);
			const checked = {
				bodySlug: "plan",
				videoId: "vid-held-2",
				title: "Plan Commission, April 2, 2026",
				meetingDate: null,
				reason: "signals-disagree" as const,
				probability: 0.8,
				sharedIdentifiers: 0,
				candidateMeetingId: meeting.id,
			};
			await run(db, (s) => s.holdVideo(held));
			await run(db, (s) => s.holdVideo(checked));

			const all = await run(db, (s) => s.listHeldVideos());
			const planOnly = await run(db, (s) =>
				s.listHeldVideos({ bodySlug: "plan" }),
			);

			expect(all.map(({ createdAt: _, ...rest }) => rest)).toEqual([
				held,
				checked,
			]);
			expect(all[0].createdAt).toBeInstanceOf(Date);
			expect(planOnly.map((v) => v.videoId)).toEqual(["vid-held-2"]);
		});

		it("listHeldVideos reports a row with no created_at as null", async () => {
			const db = await createTestDb();
			const [body] = await db
				.insert(schema.governingBodies)
				.values({ name: "Plan Commission", slug: "plan", type: "town" })
				.returning();
			await db
				.insert(schema.heldVideos)
				.values({
					bodyId: body.id,
					videoId: "vid-no-created-at",
					title: "Plan Commission",
					reason: "signals-disagree",
					createdAt: null,
				})
				.run();

			const [row] = await run(db, (s) => s.listHeldVideos());

			expect(row.createdAt).toBeNull();
		});
	});
	describe("a summary that fails the pre-publish check", () => {
		const usage = { inputTokens: 1800, outputTokens: 240, reasoningTokens: 12 };
		const truncatedDraft = {
			highlights: ["Council approves three equipment purchases"],
			prose: "The council approved three purchases for the",
			finishReason: "stop",
			usage,
		};

		function held(runId: string) {
			return toPublication(
				checkDraft({
					draft: truncatedDraft,
					context: {
						input: { sources: [], meetingContext: "" },
						ledger: [],
						officials: [],
					},
				}),
				runId,
			);
		}

		async function summaryRow(db: TestDb, meetingId: number) {
			return await db
				.select()
				.from(schema.summaries)
				.where(eq(schema.summaries.meetingId, meetingId))
				.get();
		}

		it("is stored held through storeMeeting, with the meeting, its documents and its ledger", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: {
						...testMeetingInput.summary,
						...truncatedDraft,
						publication: held("run-a"),
					},
				}),
			);

			expect(meeting.newlyHeld).toBe(true);
			expect(await summaryRow(db, meeting.id)).toMatchObject({
				status: "held",
				heldReason: "gate-failed",
				prose: truncatedDraft.prose,
			});
			expect(await db.select().from(schema.documents).all()).toHaveLength(1);
			expect(
				(await db.select().from(schema.fiscalDecisions).all()).map(
					(f) => f.title,
				),
			).toEqual(["Sale Street Road Repairs"]);
		});

		it("is stored held through replaceMeetingSummary, with its ledger", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) => s.storeMeeting(testMeetingInput));
			expect(meeting.newlyHeld).toBe(false);

			const replaced = await run(db, (s) =>
				s.replaceMeetingSummary({
					meetingId: meeting.id,
					summary: {
						...truncatedDraft,
						highlights: [...truncatedDraft.highlights],
						model: "gemini-new",
						publication: held("run-b"),
					},
					fiscalDecisions: testMeetingInput.fiscalDecisions,
					budgetDiscussions: [],
					sourceKinds: ["documents"],
					sourceFingerprint: "fp",
					sourceDisagreements: [],
				}),
			);

			expect(replaced.newlyHeld).toBe(true);
			expect(await summaryRow(db, meeting.id)).toMatchObject({
				status: "held",
				heldReason: "gate-failed",
			});
			expect(
				(await db.select().from(schema.fiscalDecisions).all()).map(
					(f) => f.title,
				),
			).toEqual(["Sale Street Road Repairs"]);
		});

		it("is not newly held when the summary it replaces was already held", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: held("run-a") },
				}),
			);

			const replaced = await run(db, (s) =>
				s.replaceMeetingSummary({
					meetingId: meeting.id,
					summary: { ...testMeetingInput.summary, publication: held("run-b") },
					fiscalDecisions: [],
					budgetDiscussions: [],
					sourceKinds: ["documents"],
					sourceFingerprint: "fp",
					sourceDisagreements: [],
				}),
			);

			expect(replaced.newlyHeld).toBe(false);
		});

		it("stores every round with its verdicts, finish reason and token usage, keeping earlier runs", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: held("run-a") },
				}),
			);
			await run(db, (s) =>
				s.replaceMeetingSummary({
					meetingId: meeting.id,
					summary: { ...testMeetingInput.summary, publication: held("run-b") },
					fiscalDecisions: [],
					budgetDiscussions: [],
					sourceKinds: ["documents"],
					sourceFingerprint: "fp",
					sourceDisagreements: [],
				}),
			);

			const rounds = await db
				.select()
				.from(schema.summaryRounds)
				.orderBy(schema.summaryRounds.id)
				.all();
			expect(rounds.map((r) => r.runId)).toEqual(["run-a", "run-b"]);
			expect(rounds[1]).toMatchObject({
				meetingId: meeting.id,
				round: 1,
				highlights: truncatedDraft.highlights,
				prose: truncatedDraft.prose,
				gateFailures: 1,
				styleScore: 0,
				groundedFigures: 0,
				judgeFingerprint: null,
				finishReason: "stop",
				inputTokens: 1800,
				outputTokens: 240,
				reasoningTokens: 12,
			});
			expect(rounds[1].verdicts).toEqual({
				code: {
					verdicts: {
						TRUNC: {
							outcome: "fail",
							evidence: truncatedDraft.prose,
						},
						A1: { outcome: "pass" },
						G1: { outcome: "pass" },
						G4: { outcome: "pass" },
						A5: { outcome: "pass" },
						A3: { outcome: "pass" },
						A2: { outcome: "pass" },
					},
				},
				judge: "skipped",
			});
		});

		it("stores the fingerprint of the judge a round was checked by", async () => {
			const db = await createTestDb();
			const publication = held("run-judged");
			const judged = {
				...publication,
				rounds: publication.rounds.map((round) => ({
					...round,
					judge: "unavailable" as const,
					judgeFingerprint: "judge-fp-1",
				})),
			};
			await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: judged },
				}),
			);
			const rounds = await db.select().from(schema.summaryRounds).all();
			expect(rounds.map((r) => r.judgeFingerprint)).toEqual(["judge-fp-1"]);
		});

		it("lists an A2 fail from a round stored without its gated list", async () => {
			const db = await createTestDb();
			const base = held("run-judged");
			const [round] = base.rounds;
			const judged = {
				...base,
				rounds: [
					{
						...round,
						code: {
							verdicts: {
								...round.code.verdicts,
								TRUNC: { outcome: "pass" as const },
								A5: { outcome: "unchecked" as const, reason: "names to judge" },
								A2: { outcome: "pass" as const },
							},
						},
						judge: {
							verdicts: {
								A5: { outcome: "pass" as const },
								A2: { outcome: "fail" as const, evidence: "a stray claim" },
							},
						},
						judgeFingerprint: "judge-fp-1",
					},
				],
			};
			const meeting = await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: judged },
				}),
			);

			const [row] = await run(db, (s) => s.listHeldSummaries());

			expect(row?.meetingId).toBe(meeting.id);
			expect(row?.gateFails).toEqual([{ id: "A2", evidence: "a stray claim" }]);
		});

		const passed = { outcome: "pass" as const };
		const unchecked = {
			outcome: "unchecked" as const,
			reason: "names to judge",
		};

		it.each([
			{ judgeGated: ["A5" as const], codeA5: unchecked, listed: ["A5"] },
			{ judgeGated: ["A2" as const], codeA5: passed, listed: ["A2"] },
			{ judgeGated: [], codeA5: passed, listed: [] },
		])("lists $listed for a round recorded as gating $judgeGated", async ({
			judgeGated,
			codeA5,
			listed,
		}) => {
			const db = await createTestDb();
			const base = held("run-judged");
			const [round] = base.rounds;
			const judged = {
				...base,
				rounds: [
					{
						...round,
						code: {
							verdicts: {
								...round.code.verdicts,
								TRUNC: { outcome: "pass" as const },
								A5: codeA5,
								A2: { outcome: "pass" as const },
							},
						},
						judge: {
							verdicts: {
								A5: { outcome: "fail" as const, evidence: "a name" },
								A2: { outcome: "fail" as const, evidence: "a stray claim" },
							},
						},
						judgeGated,
						judgeFingerprint: "judge-fp-1",
					},
				],
			};
			await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: judged },
				}),
			);

			const [row] = await run(db, (s) => s.listHeldSummaries());

			expect(row?.gateFails.map((fail) => fail.id)).toEqual(listed);
		});

		it("names no resident in a held summary's evidence when A5 fails", async () => {
			const db = await createTestDb();
			const base = held("run-judged");
			const [round] = base.rounds;
			const judged = {
				...base,
				rounds: [
					{
						...round,
						code: {
							verdicts: {
								...round.code.verdicts,
								TRUNC: { outcome: "pass" as const },
								A5: { outcome: "unchecked" as const, reason: "names to judge" },
								A2: { outcome: "pass" as const },
							},
						},
						judge: {
							verdicts: {
								A5: {
									outcome: "fail" as const,
									evidence: "Resident Gordon Pruitt asked about paving",
								},
								A2: {
									outcome: "fail" as const,
									evidence: "Gordon Pruitt asked about paving",
								},
							},
						},
						judgeFingerprint: "judge-fp-1",
					},
				],
			};
			await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: judged },
				}),
			);

			const [row] = await run(db, (s) => s.listHeldSummaries());

			expect(row?.gateFails.map((fail) => fail.id)).toEqual(["A2", "A5"]);
			expect(JSON.stringify(row?.gateFails)).not.toContain("Pruitt");
		});

		it("keeps an unchecked gate's reason out of a held summary's evidence when A5 fails", async () => {
			const db = await createTestDb();
			const base = held("run-unchecked-a5");
			const [round] = base.rounds;
			const withA5 = {
				...base,
				rounds: [
					{
						...round,
						code: {
							verdicts: {
								...round.code.verdicts,
								TRUNC: { outcome: "pass" as const },
								A1: {
									outcome: "unchecked" as const,
									reason:
										'cannot be counted from the record: "Gordon Pruitt asked about paving."',
								},
								A5: {
									outcome: "fail" as const,
									evidence: "a resident at public comment is named: [name]",
								},
							},
						},
					},
				],
			};
			await run(db, (s) =>
				s.storeMeeting({
					...testMeetingInput,
					summary: { ...testMeetingInput.summary, publication: withA5 },
				}),
			);

			const [row] = await run(db, (s) => s.listHeldSummaries());

			expect(row?.gateFails).toContainEqual({
				id: "A1",
				evidence: "unchecked",
			});
			expect(JSON.stringify(row?.gateFails)).not.toContain("Pruitt");
		});

		it("stores a published summary as published", async () => {
			const db = await createTestDb();
			const meeting = await run(db, (s) => s.storeMeeting(testMeetingInput));
			expect(await summaryRow(db, meeting.id)).toMatchObject({
				status: "published",
				heldReason: null,
			});
		});
	});
});
