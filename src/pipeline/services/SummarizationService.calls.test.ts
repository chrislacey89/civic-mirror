import { Duration, Effect, Fiber, Schedule } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LABELS_NOTHING } from "#/pipeline/checks/test-outcomes.ts";
import { LlmError } from "#/pipeline/errors.ts";
import {
	claudeError,
	claudeReply,
	fakeClaudeApi,
	noReply,
} from "./fakeClaudeApi.ts";
import { createLlmJudge } from "./LlmJudge.ts";
import { createLlmSummarizer, createLlmWriter } from "./LlmSummarizer.ts";
import {
	CALL_RETRY,
	SummarizationService,
	type SummarizationServiceConfig,
	SummarizationServiceLive,
} from "./SummarizationService.ts";

// The service with the real Claude calls, and only the network faked.

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const WHOLE = {
	highlights: ["Council approves paving bid"],
	prose: "The council approved the paving bid.",
};
const LEDGER = {
	...WHOLE,
	fiscalDecisions: [],
	budgetDiscussions: [],
	sourceDisagreements: [],
};

/** Summarizes a meeting that has minutes, with these calls in place of stubs. */
function summarize(calls: Partial<SummarizationServiceConfig>) {
	return Effect.gen(function* () {
		const service = yield* SummarizationService;
		return yield* service.summarize({
			officials: [],
			sources: [{ kind: "documents", text: "The council met." }],
			meetingContext: "Town Council, May 11, 2026",
		});
	}).pipe(
		Effect.provide(
			SummarizationServiceLive({
				labelFn: LABELS_NOTHING,
				model: "claude-opus-5-6",
				generateFn: async () => LEDGER,
				writeFn: async () => ({ ...WHOLE, finishReason: "stop", usage: null }),
				callRetry: Schedule.recurs(0),
				...calls,
			}),
		),
	);
}

describe("a judge call that times out", () => {
	it("has its HTTP request aborted", async () => {
		const sent = fakeClaudeApi(noReply);
		const result = await Effect.runPromise(
			summarize({
				judge: createLlmJudge({ modelId: "claude-sonnet-5-6" }),
				judgeTimeout: Duration.millis(200),
			}),
		);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.signal?.aborted).toBe(true);
		expect(result.prePublish).toMatchObject({
			kind: "held",
			reason: "critic-unavailable",
		});
	});
});

describe("a judge call with no timeout of its own", () => {
	it("has its HTTP request aborted after five minutes", async () => {
		// TestClock does not reach the runtime the timeout waits on, so long
		// timers are held here and fired by the test.
		const realSetTimeout = setTimeout;
		const held: { ms: number; fire: () => void }[] = [];
		vi.stubGlobal("setTimeout", (fire: () => void, ms = 0) =>
			ms < 1000 ? realSetTimeout(fire, ms) : held.push({ ms, fire }),
		);
		let asked = () => {};
		const request = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const sent = fakeClaudeApi((each) => {
			asked();
			return noReply(each);
		});
		const result = Effect.runPromise(
			summarize({ judge: createLlmJudge({ modelId: "claude-sonnet-5-6" }) }),
		);
		await request;
		expect(held.map((timer) => timer.ms)).toEqual([5 * 60 * 1000]);
		expect(sent[0]?.signal?.aborted).toBe(false);
		held[0]?.fire();
		expect((await result).prePublish).toMatchObject({
			kind: "held",
			reason: "critic-unavailable",
		});
		expect(sent[0]?.signal?.aborted).toBe(true);
	});
});

const OPUS = { modelId: "claude-opus-5-6" };
const JUDGE = { modelId: "claude-sonnet-5-6" };
const passed = { examined: [], verdict: "pass", evidence: "", reason: "ok" };

/** Each call the service makes, run against the real client. */
const CALLS = [
	{
		name: "ledger",
		calls: { generateFn: createLlmSummarizer(OPUS) },
		reply: () => claudeReply("claude-opus-5-6", LEDGER),
	},
	{
		name: "writing",
		calls: { writeFn: createLlmWriter(OPUS) },
		reply: () => claudeReply("claude-opus-5-6", WHOLE),
	},
	{
		name: "judge",
		calls: { judge: createLlmJudge(JUDGE) },
		reply: () =>
			claudeReply("claude-sonnet-5-6", { A2: passed, A4: passed, A5: passed }),
	},
];

describe("a call the API refuses or defers", () => {
	const threeRetries = { callRetry: Schedule.recurs(3) };

	it.each(CALLS)("if the key is refused, sends the $name request once", async ({
		calls,
	}) => {
		const sent = fakeClaudeApi(() => claudeError(401, "authentication_error"));
		await Effect.runPromiseExit(summarize({ ...calls, ...threeRetries }));
		expect(sent).toHaveLength(1);
	});

	it("if the key is refused, fails the summary with the API's own message", async () => {
		fakeClaudeApi(() => claudeError(401, "authentication_error"));
		const error = await Effect.runPromise(
			summarize({
				generateFn: createLlmSummarizer(OPUS),
				...threeRetries,
			}).pipe(Effect.flip),
		);
		expect(error._tag).toBe("LlmError");
		expect(error.message).toContain("authentication_error message");
		expect(error.message).not.toContain("test-key");
	});

	it.each(
		CALLS,
	)("if a rate limit is reported, sends the $name request again and uses its reply", async ({
		calls,
		reply,
	}) => {
		const sent = fakeClaudeApi((_, index) =>
			index === 0 ? claudeError(429, "rate_limit_error") : reply(),
		);
		const result = await Effect.runPromise(
			summarize({ ...calls, ...threeRetries }),
		);
		expect(sent).toHaveLength(2);
		expect(result.prePublish.kind).toBe("publish");
	});

	it.each(
		CALLS,
	)("if every try fails, sends the $name request four times", async ({
		calls,
	}) => {
		const sent = fakeClaudeApi(() => claudeError(529, "overloaded_error"));
		await Effect.runPromiseExit(summarize({ ...calls, ...threeRetries }));
		expect(sent).toHaveLength(4);
	});

	it("with no policy of its own, sends a request that always fails four times", async () => {
		// TestClock does not reach the runtime a retry waits on, so the waits
		// are cut at the timer.
		const realSetTimeout = setTimeout;
		vi.stubGlobal("setTimeout", (done: () => void) => realSetTimeout(done, 0));
		// A fifth request is refused, so a policy with no limit still ends.
		const sent = fakeClaudeApi((_, index) =>
			index < 4
				? claudeError(529, "overloaded_error")
				: claudeError(401, "authentication_error"),
		);
		await Effect.runPromiseExit(
			summarize({
				generateFn: createLlmSummarizer(OPUS),
				callRetry: undefined,
			}),
		);
		expect(sent).toHaveLength(4);
	});

	it("asks again when Claude reports that its reply broke the schema", async () => {
		const sent = fakeClaudeApi(async (_, index) => {
			const reply = await claudeReply("claude-opus-5-6", LEDGER).json();
			return Response.json(
				index === 0
					? { ...reply, stop_reason: "schema_enforcement_failed" }
					: reply,
			);
		});
		await Effect.runPromise(
			summarize({ generateFn: createLlmSummarizer(OPUS), ...threeRetries }),
		);
		expect(sent).toHaveLength(2);
	});

	it("keeps the reply's text out of the error when it does not fit the schema", async () => {
		fakeClaudeApi(() =>
			claudeReply("claude-opus-5-6", {
				...LEDGER,
				prose: { text: "Ada Lovelace spoke" },
			}),
		);
		const error = await Effect.runPromise(
			summarize({ generateFn: createLlmSummarizer(OPUS) }).pipe(Effect.flip),
		);
		expect(error.message).toContain("prose");
		expect(error.message).not.toContain("Lovelace");
	});
});

describe("CALL_RETRY", () => {
	/** The seconds between tries of a call that always fails with `error`. */
	function waitsFor(error: LlmError) {
		const tries: number[] = [];
		return Effect.gen(function* () {
			const asking = yield* Effect.forkChild(
				TestClock.testClockWith((clock) =>
					Effect.sync(() => tries.push(clock.currentTimeMillisUnsafe() / 1000)),
				).pipe(
					Effect.andThen(Effect.fail(error)),
					Effect.retry(CALL_RETRY),
					Effect.exit,
				),
			);
			yield* TestClock.adjust(Duration.hours(3));
			yield* Fiber.join(asking);
			return tries.slice(1).map((at, i) => at - (tries[i] ?? 0));
		}).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
	}

	it("asks at most four times, waiting 2, 4 and 8 seconds", async () => {
		expect(
			await waitsFor(new LlmError({ model: "m", message: "busy" })),
		).toEqual([2, 4, 8]);
	});

	it.each([
		["as long as the API asks", 5, [5, 5, 8]],
		["no more than a minute, however long the API asks", 7200, [60, 60, 60]],
	])("waits %s", async (_, seconds, waits) => {
		const retryAfter = Duration.seconds(seconds);
		expect(
			await waitsFor(new LlmError({ model: "m", message: "busy", retryAfter })),
		).toEqual(waits);
	});
});
