import { sql } from "drizzle-orm";
import {
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { DramaCategory, DramaLevel } from "../lib/drama-levels";
import type { MoneyKind } from "../lib/money-kind";
import type {
	CheckReport,
	GateId,
	SummaryHeldReason,
} from "../pipeline/checks/types";
import type { HeldReason } from "../pipeline/held";
import type { SourceDisagreement, SourceKind } from "../pipeline/sources";

/**
 * Star schema with `meetings` at the center.
 *
 * governingBodies ──< meetings ──< documents
 *                          ├──< transcripts
 *                          ├──< summaries
 *                          ├──< summaryRounds
 *                          ├──< fiscalDecisions
 *                          └──< budgetDiscussions
 *
 * Every child table references `meetings.id` via a foreign key, so a single
 * meeting record fans out to all of its related artifacts.
 */

/**
 * Local government bodies that Civic Mirror tracks.
 * Each body has a unique slug used in URL routing
 * (e.g. `/meetings/ellettsville-town-council/2026-03-23`) and optional
 * source-specific identifiers for scraping (eGov search type, YouTube
 * playlist, Finalsite URL).
 */
export const governingBodies = sqliteTable("governing_bodies", {
	id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
	name: text().notNull(),
	slug: text().notNull().unique(),
	type: text().notNull(), // "town" | "county" | "school"
	egovSearchType: text("egov_search_type"), // eGov document center search type ID
	youtubePlaylistId: text("youtube_playlist_id"),
	finalsiteUrl: text("finalsite_url"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * A single meeting session. The composite of (bodyId, date, session) is the
 * natural key — e.g. "Ellettsville Town Council on 2026-03-23."
 *
 * `session` tells apart meetings a body holds on the same day (a Board of
 * Finance meeting before the regular meeting). It is a slug of the source's
 * own row label, and the empty string for sources that list one document per
 * row, where rows sharing a date are parts of one meeting.
 */
export const meetings = sqliteTable(
	"meetings",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		bodyId: integer("body_id")
			.notNull()
			.references(() => governingBodies.id),
		date: text().notNull(), // ISO date string YYYY-MM-DD
		session: text().notNull().default(""),
		meetingType: text("meeting_type").notNull().default("regular"), // "regular" | "special" | "workshop"
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [
		// (bodyId, date, session) is the natural key — see block comment above.
		// The unique index turns that into a DB-enforced invariant so the weekly
		// ingestion cron can't silently produce duplicate meeting rows on re-run.
		uniqueIndex("meetings_body_id_date_session_unique").on(
			table.bodyId,
			table.date,
			table.session,
		),
	],
);

/**
 * Source documents (agendas, minutes, ordinances) scraped from the eGov portal.
 * `rawText` holds the extracted text content from the PDF, which becomes the
 * input for the LLM summarization step. `sourceUrl` links back to the original.
 *
 * `extractionMethod` records which path produced `rawText`:
 *   - `text-layer`: PDF had a native text layer (fast path, high fidelity)
 *   - `ocr`:        rasterize + tesseract fallback for scanned/image-only PDFs
 *   - `unreadable`: neither path yielded text; `rawText` is empty and no
 *                   summary or fiscal decisions are stored for the meeting,
 *                   but the document row still exists so the meeting appears
 *                   in listings with a link to the source PDF.
 *
 * Default `'text-layer'` keeps pre-OCR rows valid without a backfill.
 */
export const documents = sqliteTable(
	"documents",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		meetingId: integer("meeting_id")
			.notNull()
			.references(() => meetings.id),
		sourceUrl: text("source_url").notNull(),
		rawText: text("raw_text").notNull(),
		documentType: text("document_type").notNull(), // "agenda" | "minutes" | "ordinance"
		extractionMethod: text("extraction_method").notNull().default("text-layer"), // "text-layer" | "ocr" | "unreadable"
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [
		// (meetingId, sourceUrl) is the natural key — one document row per
		// (meeting, source PDF) pair. The storage layer attaches documents to
		// an existing meeting when a sibling listing (agenda + minutes +
		// ordinance for the same meeting date) comes through on a later run;
		// this index guarantees those inserts are idempotent. See #27.
		uniqueIndex("documents_meeting_id_source_url_unique").on(
			table.meetingId,
			table.sourceUrl,
		),
	],
);

/**
 * Meeting transcripts sourced from YouTube captions or Whisper speech-to-text.
 * `segments` stores timestamped chunks as JSON, enabling future features like
 * "jump to the moment they discussed this budget item."
 */
export const transcripts = sqliteTable(
	"transcripts",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		meetingId: integer("meeting_id")
			.notNull()
			.references(() => meetings.id),
		source: text().notNull(), // "captions" | "whisper"
		rawText: text("raw_text").notNull(),
		segments: text({ mode: "json" }), // timestamped segments array
		sourceUrl: text("source_url"),
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [
		// (meetingId, source) is the natural key — a meeting can have at most one
		// captions transcript and one whisper transcript. Enforcing uniqueness at
		// the DB level matches the pattern on meetings(body_id, date, session); see #37.
		uniqueIndex("transcripts_meeting_id_source_unique").on(
			table.meetingId,
			table.source,
		),
	],
);

/**
 * LLM-generated meeting summaries. Each summary includes structured highlights
 * (JSON array of bullet-point strings) and a prose paragraph. The `model` field
 * records which LLM produced the summary for reproducibility and auditing.
 *
 * A meeting has at most one summary. `sourceKinds` and `sourceFingerprint`
 * record what it was built from; a summary with no recorded sources carries
 * `[]` and `""`, and `""` never equals a computed fingerprint.
 *
 * A `held` summary failed the pre-publish check: its text is kept for the
 * operator and never shown to a reader.
 */
export const summaries = sqliteTable(
	"summaries",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		meetingId: integer("meeting_id")
			.notNull()
			.references(() => meetings.id),
		highlights: text({ mode: "json" }).notNull(), // string[]
		prose: text().notNull(),
		model: text().notNull(), // e.g. "claude-opus-5-6"
		sourceKinds: text("source_kinds", { mode: "json" })
			.notNull()
			.default(sql`'[]'`)
			.$type<SourceKind[]>(),
		sourceFingerprint: text("source_fingerprint").notNull().default(""),
		sourceDisagreements: text("source_disagreements", { mode: "json" })
			.notNull()
			.default(sql`'[]'`)
			.$type<SourceDisagreement[]>(),
		status: text().notNull().default("published").$type<"published" | "held">(),
		heldReason: text("held_reason").$type<SummaryHeldReason>(),
		releasedAt: integer("released_at", { mode: "timestamp" }),
		releaseNote: text("release_note"),
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [uniqueIndex("summaries_meeting_id_unique").on(table.meetingId)],
);

/**
 * Every draft the pre-publish check read, one row per round. A check run is
 * one `runId` and one or more rounds. Rows outlive the summary they led to,
 * so a replaced summary's history stays.
 */
export const summaryRounds = sqliteTable(
	"summary_rounds",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		meetingId: integer("meeting_id")
			.notNull()
			.references(() => meetings.id, { onDelete: "cascade" }),
		runId: text("run_id").notNull(),
		round: integer().notNull(),
		highlights: text({ mode: "json" }).notNull().$type<string[]>(),
		prose: text().notNull(),
		verdicts: text({ mode: "json" }).notNull().$type<{
			code: CheckReport;
			judge: CheckReport | "unavailable" | "skipped";
			judgeGated?: readonly GateId[];
		}>(),
		gateFailures: integer("gate_failures").notNull(),
		styleScore: integer("style_score").notNull(),
		groundedFigures: integer("grounded_figures").notNull(),
		/** Model, prompt hash and settings; null when no judge ran. */
		judgeFingerprint: text("judge_fingerprint"),
		finishReason: text("finish_reason"),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
		reasoningTokens: integer("reasoning_tokens"),
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	// A run id comes from the caller (a saved preview file), so applying the
	// same file twice must fail instead of storing its rounds twice.
	(table) => [
		uniqueIndex("summary_rounds_run_id_round_unique").on(
			table.runId,
			table.round,
		),
	],
);

/**
 * Structured spending data extracted from meeting minutes — the core value prop.
 *
 * Stores both the parsed numeric `amount` and the raw `originalAmount` string
 * (e.g. "$50,000") to enable two-pass verification: if the originalAmount
 * string doesn't appear in the source text, the `confidence` score gets
 * downgraded, signaling the LLM may have hallucinated or confused a historical
 * reference with a new decision.
 *
 * The `confidence` field (0.0–1.0) lets the UI visually distinguish
 * high-confidence decisions from uncertain ones.
 *
 * `moneyKind`, `amountIsRate` and `kindSetBy` are all null, for a decision not
 * yet sorted, or all set. StorageService rejects a row that sets only some.
 */
export const fiscalDecisions = sqliteTable("fiscal_decisions", {
	id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
	meetingId: integer("meeting_id")
		.notNull()
		.references(() => meetings.id),
	title: text().notNull(),
	description: text().notNull(),
	amount: real().notNull(),
	originalAmount: text("original_amount").notNull(), // raw string from source e.g. "$1,234.56"
	budgetCategory: text("budget_category"), // e.g. "infrastructure", "public-safety"
	status: text().notNull().default("approved"), // "approved" | "denied" | "tabled"
	voteRecord: text("vote_record", { mode: "json" }), // { yea: number, nay: number, abstain: number }
	vendor: text(),
	fundingSource: text("funding_source"),
	ordinanceNumber: text("ordinance_number"),
	confidence: real().notNull().default(1.0), // 0.0-1.0, lower when verification fails
	isRecurring: integer("is_recurring", { mode: "boolean" })
		.notNull()
		.default(false),
	moneyKind: text("money_kind").$type<MoneyKind>(),
	/** True when `amount` is a price to multiply by a count. */
	amountIsRate: integer("amount_is_rate", { mode: "boolean" }),
	kindSetBy: text("kind_set_by").$type<"model" | "person">(),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Budget topics that were discussed but not voted on. Separated from
 * `fiscalDecisions` so the UI can clearly distinguish "they approved X"
 * from "they talked about Y." This prevents citizens from mistaking a
 * discussion item for a committed expenditure.
 */
export const budgetDiscussions = sqliteTable("budget_discussions", {
	id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
	meetingId: integer("meeting_id")
		.notNull()
		.references(() => meetings.id),
	topic: text().notNull(),
	estimatedAmount: real("estimated_amount"),
	notes: text(),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Drama assessments scored by the LLM across seven friction categories.
 * One assessment per (meeting_id, prompt_version, model) tuple ensures
 * idempotent re-runs: re-scoring the same transcript with the same prompt
 * version overwrites the prior assessment rather than accumulating duplicates.
 *
 * `publishedAt` is nullable: routine/bumpy/heated auto-publish at insert time;
 * off-the-rails assessments land with publishedAt = null and require operator
 * approval before appearing on the public `/process` page.
 *
 * The `level` field is the mechanical sum-to-tier mapping: it must equal
 * `mapSumToLevel(sum(category_scores.*.score))` and is enforced at the
 * storage boundary, not the DB level.
 */
export const dramaAssessments = sqliteTable(
	"drama_assessments",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		meetingId: integer("meeting_id")
			.notNull()
			.references(() => meetings.id),
		level: text().notNull().$type<DramaLevel>(),
		confidence: real().notNull(), // 0.0–1.0
		promptVersion: text("prompt_version").notNull(), // e.g. "v1"
		model: text().notNull(), // e.g. "gemini-3.5-flash-lite"
		headline: text().notNull(),
		narrative: text().notNull(),
		publishedAt: integer("published_at", { mode: "timestamp" }), // nullable
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [
		// (meeting_id, prompt_version, model) is the natural key — one assessment
		// row per (meeting, prompt version, model) tuple. Re-runs with the same
		// prompt version overwrite prior rows rather than accumulating duplicates.
		uniqueIndex("drama_assessments_meeting_prompt_model_unique").on(
			table.meetingId,
			table.promptVersion,
			table.model,
		),
	],
);

/**
 * Per-category scores for each drama assessment. Each assessment has exactly
 * one row per category (even if the score is 0, in which case evidenceQuotes
 * is an empty array). This shape enables future slicing and filtering by
 * category on the public `/process` page.
 */
export const dramaCategoryScores = sqliteTable(
	"drama_category_scores",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		assessmentId: integer("assessment_id")
			.notNull()
			.references(() => dramaAssessments.id),
		category: text().notNull().$type<DramaCategory>(),
		score: integer().notNull(), // 0, 1, 2, or 3
		evidenceQuotes: text("evidence_quotes", { mode: "json" })
			.notNull()
			.$type<string[]>(),
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [
		// Each assessment has exactly one row per category
		uniqueIndex("drama_category_scores_assessment_category_unique").on(
			table.assessmentId,
			table.category,
		),
	],
);

/**
 * Playlist videos the pipeline cannot use, one row per video. The playlist is
 * read in full on every run, so a row here is what stops the same video being
 * fetched and alerted on again.
 *
 * `probability`, `sharedIdentifiers` and `candidateMeetingId` are set only
 * for a video held by the same-meeting check.
 */
export const heldVideos = sqliteTable(
	"held_videos",
	{
		id: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
		bodyId: integer("body_id")
			.notNull()
			.references(() => governingBodies.id),
		videoId: text("video_id").notNull(),
		title: text().notNull(),
		meetingDate: text("meeting_date"), // null when the title has no readable date
		reason: text().notNull().$type<HeldReason>(),
		probability: real(),
		sharedIdentifiers: integer("shared_identifiers"),
		candidateMeetingId: integer("candidate_meeting_id").references(
			() => meetings.id,
		),
		createdAt: integer("created_at", { mode: "timestamp" }).default(
			sql`(unixepoch())`,
		),
	},
	(table) => [uniqueIndex("held_videos_video_id_unique").on(table.videoId)],
);
