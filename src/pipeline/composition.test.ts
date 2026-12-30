import { Effect, Exit } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { YoutubeTranscriptDisabledError } from "youtube-transcript";

import {
	buildProductionLayers,
	parseSourcesFlag,
	requireEnv,
	summaryModelId,
} from "#/pipeline/composition.ts";
import { AlertService } from "#/pipeline/services/AlertService.ts";
import { TranscriptionService } from "#/pipeline/services/TranscriptionService.ts";

const { fetchTranscript, execFileSync, sendEmail } = vi.hoisted(() => ({
	fetchTranscript: vi.fn(),
	execFileSync: vi.fn(),
	sendEmail: vi.fn(),
}));

vi.mock("resend", () => ({
	Resend: class {
		emails = { send: sendEmail };
	},
}));

vi.mock("youtube-transcript", async (importOriginal) => ({
	...(await importOriginal<typeof import("youtube-transcript")>()),
	YoutubeTranscript: { fetchTranscript },
}));
vi.mock("node:child_process", () => ({ execFileSync }));

const TOUCHED = ["CM_TEST_PRIMARY", "CM_TEST_ALIAS"] as const;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	for (const name of TOUCHED) delete process.env[name];
});

describe("requireEnv", () => {
	it("returns the primary variable when it is set", () => {
		process.env.CM_TEST_PRIMARY = "primary-value";
		process.env.CM_TEST_ALIAS = "alias-value";

		expect(requireEnv("CM_TEST_PRIMARY", "CM_TEST_ALIAS")).toBe(
			"primary-value",
		);
	});

	it("falls back to an alias when the primary is unset", () => {
		process.env.CM_TEST_ALIAS = "alias-value";

		expect(requireEnv("CM_TEST_PRIMARY", "CM_TEST_ALIAS")).toBe("alias-value");
	});

	it("treats an empty primary as unset and falls back to the alias", () => {
		process.env.CM_TEST_PRIMARY = "";
		process.env.CM_TEST_ALIAS = "alias-value";

		expect(requireEnv("CM_TEST_PRIMARY", "CM_TEST_ALIAS")).toBe("alias-value");
	});

	it("names every accepted variable when none is set", () => {
		expect(() => requireEnv("CM_TEST_PRIMARY", "CM_TEST_ALIAS")).toThrow(
			/Missing required environment variable: CM_TEST_PRIMARY or CM_TEST_ALIAS\./,
		);
	});

	it("still names a single variable when called without aliases", () => {
		expect(() => requireEnv("CM_TEST_PRIMARY")).toThrow(
			/Missing required environment variable: CM_TEST_PRIMARY\./,
		);
	});
});

describe("parseSourcesFlag", () => {
	it("reads a comma-separated list, ignoring spaces and repeats", () => {
		expect(parseSourcesFlag("youtube, egov,youtube")).toEqual({
			ok: true,
			sources: ["youtube", "egov"],
		});
	});

	it("names every entry that is not a source path", () => {
		expect(parseSourcesFlag("youtube,vimeo,pdf")).toEqual({
			ok: false,
			unknown: ["vimeo", "pdf"],
		});
	});

	it("refuses a list with nothing in it", () => {
		expect(parseSourcesFlag(" , ")).toEqual({ ok: false, unknown: [] });
	});
});

describe("buildProductionLayers transcription", () => {
	it("surfaces a caption failure without falling back to Whisper", async () => {
		vi.stubEnv("DATABASE_URL", "file::memory:");
		fetchTranscript.mockRejectedValue(new Error("captions blocked"));

		const layers = buildProductionLayers({ dryRun: true });
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const transcription = yield* TranscriptionService;
				return yield* Effect.flip(transcription.transcribe("abc123"));
			}).pipe(Effect.provide(layers)),
		);

		expect(result.message).toBe("captions blocked");
		expect(execFileSync).not.toHaveBeenCalled();
		vi.unstubAllEnvs();
	});

	it("transcribes from the English caption track when a video carries translations", async () => {
		vi.stubEnv("DATABASE_URL", "file::memory:");
		// The library takes the first listed track unless a language is named,
		// and CATS videos list their Arabic translation first.
		fetchTranscript.mockImplementation(
			async (_videoId: string, config?: { lang?: string }) =>
				config?.lang === "en"
					? [
							{
								text: "We call the meeting to order.",
								offset: 700,
								duration: 2860,
							},
						]
					: [{ text: "نفتتح الاجتماع.", offset: 700, duration: 2860 }],
		);

		const layers = buildProductionLayers({ dryRun: true });
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const transcription = yield* TranscriptionService;
				return yield* transcription.transcribe("abc123");
			}).pipe(Effect.provide(layers)),
		);

		expect(result.rawText).toBe("We call the meeting to order.");
		vi.unstubAllEnvs();
	});

	describe("when the library reports captions disabled", () => {
		const videoId = "abc123DEF45";
		const watchPage = (playerResponse: unknown) =>
			`<html><script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script></html>`;
		const playableResponse = {
			playabilityStatus: { status: "OK" },
			videoDetails: { videoId, title: "Council meeting" },
			streamingData: { formats: [] },
		};

		const transcribeWithWatchPage = async (
			playerResponse: unknown,
			status = 200,
		) => {
			vi.stubEnv("DATABASE_URL", "file::memory:");
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(watchPage(playerResponse), { status })),
			);
			fetchTranscript.mockRejectedValue(
				new YoutubeTranscriptDisabledError(videoId),
			);

			const layers = buildProductionLayers({ dryRun: true });
			return Effect.runPromise(
				Effect.gen(function* () {
					const transcription = yield* TranscriptionService;
					return yield* Effect.flip(transcription.transcribe(videoId));
				}).pipe(Effect.provide(layers)),
			);
		};

		it("flags captionsDisabled when the watch page confirms a playable video without tracks", async () => {
			const result = await transcribeWithWatchPage(playableResponse);

			expect(result.captionsDisabled).toBe(true);
			expect(execFileSync).not.toHaveBeenCalled();
		});

		it("fails as an ordinary error when the watch page does not confirm it", async () => {
			const result = await transcribeWithWatchPage({
				...playableResponse,
				captions: {
					playerCaptionsTracklistRenderer: {
						captionTracks: [{ languageCode: "en" }],
					},
				},
			});

			expect(result.captionsDisabled).toBeFalsy();
			expect(result.message).toContain("captions disabled not confirmed");
			expect(execFileSync).not.toHaveBeenCalled();
		});

		it("does not flag captionsDisabled when the watch page responds with a non-2xx status", async () => {
			const result = await transcribeWithWatchPage(playableResponse, 429);

			expect(result.captionsDisabled).toBeFalsy();
			expect(execFileSync).not.toHaveBeenCalled();
		});
	});
});

describe("summaryModelId", () => {
	it("is the Claude model SUMMARY_MODEL names", () => {
		vi.stubEnv("SUMMARY_MODEL", "claude-sonnet-5-6");
		expect(summaryModelId()).toBe("claude-sonnet-5-6");
	});

	it("is a Claude model when SUMMARY_MODEL is unset", () => {
		vi.stubEnv("SUMMARY_MODEL", "");
		expect(summaryModelId()).toMatch(/^claude-/);
	});

	it("refuses a model that is not Claude, naming it and the variable", () => {
		vi.stubEnv("SUMMARY_MODEL", "gemini-3.5-flash");
		expect(() => summaryModelId()).toThrow(
			/SUMMARY_MODEL.*"gemini-3\.5-flash"/,
		);
	});
});

describe("buildProductionLayers alerts", () => {
	it("emails an alert and prints nothing when Resend accepts it", async () => {
		sendEmail.mockReset().mockResolvedValue({ data: { id: "1" }, error: null });

		const { printed } = await sendOneAlert({ from: "alerts@civic.test" });

		expect(sendEmail).toHaveBeenCalledOnce();
		expect(printed).toEqual([]);
	});

	it("fails and prints the warning when Resend rejects the email", async () => {
		sendEmail.mockReset().mockResolvedValue({
			data: null,
			error: { message: "The domain is not verified" },
		});

		const { exit, printed } = await sendOneAlert({ from: "alerts@civic.test" });

		expect(Exit.isFailure(exit)).toBe(true);
		expect(printed).toEqual([
			"::warning title=Summary held::Check the meeting.%0A%0ANot emailed: The domain is not verified",
		]);
	});

	it("prints the warning instead of sending when RESEND_FROM is unset", async () => {
		sendEmail.mockReset();

		const { printed } = await sendOneAlert({ from: "" });

		expect(sendEmail).not.toHaveBeenCalled();
		expect(printed).toEqual([
			"::warning title=Summary held::Check the meeting.",
		]);
	});
});

async function sendOneAlert(input: { from: string }) {
	vi.stubEnv("DATABASE_URL", "file::memory:");
	vi.stubEnv("RESEND_API_KEY", "re_test");
	vi.stubEnv("RESEND_FROM", input.from);
	vi.stubEnv("ALERT_EMAIL", "operator@civic.test");
	vi.stubEnv("GITHUB_ACTIONS", "true");
	const log = vi.spyOn(console, "log").mockImplementation(() => {});

	const exit = await Effect.runPromiseExit(
		Effect.gen(function* () {
			const alert = yield* AlertService;
			yield* alert.sendAlert({
				subject: "Summary held",
				body: "Check the meeting.",
			});
		}).pipe(Effect.provide(buildProductionLayers({ dryRun: false }))),
	);
	const printed = log.mock.calls.map(([line]) => line);
	log.mockRestore();
	return { exit, printed };
}
