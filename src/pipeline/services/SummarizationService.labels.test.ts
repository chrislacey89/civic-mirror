import { Duration, Effect, Schedule } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DecisionLabel } from "#/lib/money-kind.ts";
import { LlmError } from "#/pipeline/errors.ts";
import {
	claudeError,
	claudeReply,
	fakeClaudeApi,
	noReply,
} from "./fakeClaudeApi.ts";
import { createKindLabeller, type LabelFn } from "./KindLabeller.ts";
import {
	type SummarizationOutput,
	SummarizationService,
	type SummarizationServiceConfig,
	SummarizationServiceLive,
} from "./SummarizationService.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const MINUTES = [
	"Old Business",
	"The council approved the drain for $1,200.00 and a mower for $9,000.00.",
	"Privilege of the Floor",
	"Ada Lovelace, 12 Elm Street, asked about flooding.",
	"Supervisor Comments",
	"The supervisors had nothing to add.",
].join("\n");

const decision = (title: string, originalAmount: string) => ({
	title,
	description: "Approved.",
	amount: Number(originalAmount.replace(/[$,]/g, "")),
	originalAmount,
	status: "approved" as const,
	confidence: 0.9,
	isRecurring: false,
});

const OUTPUT: SummarizationOutput = {
	highlights: [],
	prose: "",
	fiscalDecisions: [
		decision("Drain asked for by Ada Lovelace", "$1,200.00"),
		decision("Mower", "$9,000.00"),
	],
	budgetDiscussions: [],
	sourceDisagreements: [],
};

/** Summarizes the meeting above, with these calls in place of stubs. */
function summarize(
	calls: Partial<SummarizationServiceConfig> & { labelFn: LabelFn },
) {
	return Effect.runPromise(
		Effect.gen(function* () {
			const service = yield* SummarizationService;
			return yield* service.summarize({
				officials: [],
				sources: [{ kind: "documents", text: MINUTES }],
				meetingContext: "Town Council, May 11, 2026",
			});
		}).pipe(
			Effect.provide(
				SummarizationServiceLive({
					model: "claude-opus-5-6",
					generateFn: async () => OUTPUT,
					writeFn: async () => ({
						highlights: ["Council buys a mower"],
						prose: "The council bought a mower.",
						finishReason: "stop",
						usage: null,
					}),
					callRetry: Schedule.recurs(0),
					...calls,
				}),
			),
		),
	);
}

const SPENDING: DecisionLabel = { moneyKind: "spending", amountIsRate: false };
const MOVED: DecisionLabel = { moneyKind: "moved", amountIsRate: false };
const labelsOf = (result: Awaited<ReturnType<typeof summarize>>) =>
	result.fiscalDecisions.map(({ label }) => label);

describe("the kinds of a summary's decisions", () => {
	it("are put on the decisions in order, leaving the rest of each row as it was", async () => {
		const result = await summarize({ labelFn: async () => [SPENDING, MOVED] });
		expect(labelsOf(result)).toEqual([SPENDING, MOVED]);
		expect(result.fiscalDecisions[1]).toEqual({
			...OUTPUT.fiscalDecisions[1],
			label: MOVED,
		});
	});

	it("are asked for after residents' names are taken out of the rows", async () => {
		const asked: string[] = [];
		await summarize({
			labelFn: async ({ rows, meetingContext }) => {
				asked.push(meetingContext, ...rows.map((row) => row.title));
				return [];
			},
		});
		expect(asked).toEqual([
			"Town Council, May 11, 2026",
			"Drain asked for by a resident",
			"Mower",
		]);
	});

	it("are null for a row the labeller gives none", async () => {
		expect(
			labelsOf(await summarize({ labelFn: async () => [null, MOVED] })),
		).toEqual([null, MOVED]);
	});

	it("are not asked for when the meeting decided nothing", async () => {
		const labelFn = vi.fn<LabelFn>(async () => []);
		const result = await summarize({
			labelFn,
			generateFn: async () => ({ ...OUTPUT, fiscalDecisions: [] }),
		});
		expect(labelFn).not.toHaveBeenCalled();
		expect(result.fiscalDecisions).toEqual([]);
	});
});

describe("a labelling call that fails", () => {
	it("if every retry fails, still returns the summary with every label null", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const labelFn = vi.fn<LabelFn>(async () => {
			throw new LlmError({ model: "m", message: "busy" });
		});
		const result = await summarize({ labelFn, callRetry: Schedule.recurs(3) });
		expect(labelFn).toHaveBeenCalledTimes(4);
		expect(labelsOf(result)).toEqual([null, null]);
		expect(result.prose).toBe("The council bought a mower.");
		const logged = warn.mock.calls.flat().join("\n");
		expect(logged).toContain("busy");
		expect(logged).not.toContain("Mower");
	});

	it("if the reply holds an unknown kind, is made again and its next reply used", async () => {
		const reply = (kind: string) =>
			claudeReply("claude-sonnet-5-6", {
				labels: [
					{ row: 1, kind, is_rate: false },
					{ row: 2, kind: "moved", is_rate: false },
				],
			});
		const sent = fakeClaudeApi((_, index) =>
			reply(index === 0 ? "gift" : "spending"),
		);
		const result = await summarize({
			labelFn: createKindLabeller({ modelId: "claude-sonnet-5-6" }),
			callRetry: Schedule.recurs(3),
		});
		expect(sent).toHaveLength(2);
		expect(labelsOf(result)).toEqual([SPENDING, MOVED]);
	});

	it("if the key is refused, is made once", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const sent = fakeClaudeApi(() => claudeError(401, "authentication_error"));
		const result = await summarize({
			labelFn: createKindLabeller({ modelId: "claude-sonnet-5-6" }),
			callRetry: Schedule.recurs(3),
		});
		expect(sent).toHaveLength(1);
		expect(labelsOf(result)).toEqual([null, null]);
	});

	it("if no reply comes, has its request aborted and the summary returned", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const sent = fakeClaudeApi(noReply);
		const result = await summarize({
			labelFn: createKindLabeller({ modelId: "claude-sonnet-5-6" }),
			labelTimeout: Duration.millis(100),
		});
		expect(sent[0]?.signal?.aborted).toBe(true);
		expect(labelsOf(result)).toEqual([null, null]);
	});
});
