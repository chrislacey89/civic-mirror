// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { Effect, Layer, Schedule } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMeetingByBodyAndDateQuery } from "#/db/queries.ts";
import * as schema from "#/db/schema.ts";
import { regenerateMeetingSummary } from "#/pipeline/regenerate.ts";
import {
	claudeReply,
	fakeClaudeApi,
} from "#/pipeline/services/fakeClaudeApi.ts";
import {
	createKindLabeller,
	KIND_INSTRUCTIONS,
	KIND_MODEL_ID,
} from "#/pipeline/services/KindLabeller.ts";
import {
	createLlmSummarizer,
	createLlmWriter,
	LEDGER_INSTRUCTIONS,
} from "#/pipeline/services/LlmSummarizer.ts";
import { StorageServiceLive } from "#/pipeline/services/StorageService.ts";
import { SummarizationServiceLive } from "#/pipeline/services/SummarizationService.ts";
import { createMigratedTestDb } from "#/pipeline/test-db.ts";
import { MeetingDetailView } from "#/routes/meetings/$bodySlug/$date.tsx";

// One meeting from its minutes to its page, with only the Claude API faked.

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const OPUS = "claude-opus-5-6";
const MINUTES =
	"The council approved a mower for $9,000, trips at $30 per trip, and a transfer of $700.";

const decision = (title: string, amount: number, originalAmount: string) => ({
	title,
	description: "Approved.",
	amount,
	originalAmount,
	status: "approved",
	confidence: 0.95,
	isRecurring: false,
});

const text = {
	highlights: ["Council buys a mower"],
	prose: "The council approved a mower for $9,000.",
};

/** What the model answers, by which prompt it was sent. */
function answer(system: string): Response {
	if (system.includes(KIND_INSTRUCTIONS)) {
		return claudeReply(KIND_MODEL_ID, {
			labels: [
				{ row: 1, kind: "spending", is_rate: false },
				{ row: 2, kind: "spending", is_rate: true },
				{ row: 3, kind: "moved", is_rate: false },
			],
		});
	}
	if (system.includes(LEDGER_INSTRUCTIONS)) {
		return claudeReply(OPUS, {
			...text,
			fiscalDecisions: [
				decision("Mower", 9000, "$9,000"),
				decision("Bus trips", 30, "$30"),
				decision("Postage to printing", 700, "$700"),
			],
			budgetDiscussions: [],
			sourceDisagreements: [],
		});
	}
	return claudeReply(OPUS, text);
}

describe("a new meeting's kinds of money (tracer)", () => {
	it("are stored on every decision and shown on the meeting's page, with its total unchanged", async () => {
		const db = await createMigratedTestDb();
		const body = await db
			.insert(schema.governingBodies)
			.values({ name: "Town Council", slug: "town-council", type: "town" })
			.returning()
			.get();
		const meeting = await db
			.insert(schema.meetings)
			.values({ bodyId: body.id, date: "2026-05-11" })
			.returning()
			.get();
		await db
			.insert(schema.documents)
			.values({
				meetingId: meeting.id,
				sourceUrl: "https://example.gov/minutes.pdf",
				rawText: MINUTES,
				documentType: "minutes",
			})
			.run();
		const sent = fakeClaudeApi(({ body }) =>
			answer((body.system as { text: string }[])[0]?.text ?? ""),
		);

		await Effect.runPromise(
			regenerateMeetingSummary({
				meetingId: meeting.id,
				meetingContext: "Town Council, 2026-05-11",
				glossary: undefined,
				officials: [],
			}).pipe(
				Effect.provide(
					Layer.mergeAll(
						StorageServiceLive(db),
						SummarizationServiceLive({
							model: OPUS,
							generateFn: createLlmSummarizer({ modelId: OPUS }),
							writeFn: createLlmWriter({ modelId: OPUS }),
							labelFn: createKindLabeller({ modelId: KIND_MODEL_ID }),
							callRetry: Schedule.recurs(0),
						}),
					),
				),
			),
		);

		expect(sent.map(({ body }) => body.model)).toEqual([
			OPUS,
			OPUS,
			KIND_MODEL_ID,
		]);
		const stored = await db.select().from(schema.fiscalDecisions).all();
		expect(
			stored.map((d) => [d.title, d.moneyKind, d.amountIsRate, d.kindSetBy]),
		).toEqual([
			["Mower", "spending", false, "model"],
			["Bus trips", "spending", true, "model"],
			["Postage to printing", "moved", false, "model"],
		]);

		const detail = await getMeetingByBodyAndDateQuery(
			db,
			"town-council",
			"2026-05-11",
		);
		if (detail === null) throw new Error("the meeting has no page");
		render(<MeetingDetailView meeting={detail} />);
		const tagsOf = (title: string) => {
			const row = screen.getByText(title).parentElement as HTMLElement;
			return ["Spending", "Moved", "Rate"].filter(
				(name) => within(row).queryByText(name) !== null,
			);
		};
		expect(tagsOf("Mower")).toEqual(["Spending"]);
		expect(tagsOf("Bus trips")).toEqual(["Spending", "Rate"]);
		expect(tagsOf("Postage to printing")).toEqual(["Moved"]);
		const footer = screen.getByText("Total approved, this meeting")
			.parentElement as HTMLElement;
		expect(within(footer).getByText("$9,730")).toBeDefined();
	});
});
