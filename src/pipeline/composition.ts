import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Layer } from "effect";
import { Resend } from "resend";
import { resolveDatabaseUrl } from "#/db/database-url.ts";
import * as schema from "#/db/schema.ts";
import {
	type BodyConfig,
	PIPELINE_SOURCES,
	type PipelineSource,
} from "#/pipeline/orchestrator.ts";
import { formatWarningAnnotation } from "#/pipeline/runReport.ts";
import { AlertServiceLive } from "#/pipeline/services/AlertService.ts";
import { DramaDetectionServiceLive } from "#/pipeline/services/DramaDetectionService.ts";
import { FinalsiteScraperLive } from "#/pipeline/services/FinalsiteScraper.ts";
import { createGeminiDramaDetector } from "#/pipeline/services/GeminiDramaDetector.ts";
import { createGeminiMeetingMatcher } from "#/pipeline/services/GeminiMeetingMatcher.ts";
import {
	createKindLabeller,
	KIND_MODEL_ID,
} from "#/pipeline/services/KindLabeller.ts";
import {
	createLlmJudge,
	JUDGE_MODEL_ID,
} from "#/pipeline/services/LlmJudge.ts";
import {
	createLlmSummarizer,
	createLlmWriter,
} from "#/pipeline/services/LlmSummarizer.ts";
import { MeetingMatchServiceLive } from "#/pipeline/services/MeetingMatchService.ts";
import { extractPdfText } from "#/pipeline/services/PdfExtractor.ts";
import { EgovScraperLive } from "#/pipeline/services/ScraperService.ts";
import { StorageServiceLive } from "#/pipeline/services/StorageService.ts";
import { SummarizationServiceLive } from "#/pipeline/services/SummarizationService.ts";
import { YouTubeCaptionProviderLive } from "#/pipeline/services/TranscriptionService.ts";
import { YouTubeScraperLive } from "#/pipeline/services/YouTubeScraper.ts";
import { v2 as dramaProfile } from "../../evals/profiles/v2.ts";

/**
 * Effect teaching note: This file is the composition root — the single place
 * where every real service layer is constructed with production config and
 * merged into one big Layer that the orchestrator runs against. Everything
 * below the CLI boundary (orchestrator, services) has never heard of Resend,
 * Turso, or the YouTube API; they only see their injected dependencies.
 *
 * Separating the composition root from cli.ts means the CLI file owns only
 * command shapes and `NodeRuntime.runMain` wiring — the layer graph, the
 * body list, and the env binding all live here where they can be read and
 * maintained without navigating past `effect/cli` Flag/Command boilerplate.
 */

/**
 * How many drafts the writing call may write for a meeting, the first
 * included, before the best is kept: the first draft and up to seven
 * revisions.
 *
 * Measured in #194: seven revisions is the fewest at which 95% of the
 * meetings it eventually fixed were fixed, across 36 meetings and two runs.
 * That loop revised until the draft was clean or a call failed. Measured on
 * this loop in #213, over the same meetings in two runs: every fix took one
 * or two revisions, no meeting wrote more than three drafts, and the stops
 * in the `prePublish` docstring ended every loop before the cap.
 */
const DEFAULT_ROUND_CAP = 8;

/**
 * Hardcoded governing body list for this initial CLI. Later iterations should
 * read this from the `governing_bodies` table so adding a body is a DB insert,
 * not a code change — but for the first end-to-end run, hardcoding keeps the
 * slice small.
 */
/**
 * Terms that mean the same in every Indiana body's meetings. The writing
 * call glosses them from here, so the shared prompt names none.
 */
const INDIANA_GLOSSARY = [
	"MVH — the Motor Vehicle Highway fund, the town's main road-money account",
	"PERF physical — the physical the state police and fire pension fund requires",
	"IURC — the state utility regulator",
	"TIF — a tax-increment financing district",
	"Community Crossings — a state matching grant for local roads",
] as const;

/** Ellettsville's own terms, on top of the state-wide ones. */
const ELLETTSVILLE_GLOSSARY = [
	...INDIANA_GLOSSARY,
	"UDO — the Unified Development Ordinance, the town's zoning and building rules",
	"C-2 to R-2 — from commercial to medium-density residential zoning",
	"reorganization — the proposed merger of the town and Richland Township",
	"claims — the town's bills",
] as const;

const DEFAULT_BODIES: BodyConfig[] = [
	{
		slug: "ellettsville-town-council",
		name: "Ellettsville Town Council",
		egovSearchType: "12",
		egovTitlePattern: /^Town Council/i,
		// The body's own CATS playlist. The start date is the first meeting
		// whose video is taken; earlier recordings in the playlist are ignored.
		youtubePlaylistId: "PLLKIocQNuYstrABBQ0PL_J-B_op4n6Mxo",
		youtubeTitlePrefix: "Ellettsville Town Council",
		youtubeSince: "2025-05-27",
		glossary: ELLETTSVILLE_GLOSSARY,
	},
	{
		slug: "ellettsville-plan-commission",
		name: "Ellettsville Plan Commission",
		egovSearchType: "12",
		egovTitlePattern: /^Plan Commission/i,
		glossary: ELLETTSVILLE_GLOSSARY,
	},
	{
		// Monroe County lives on its own eGov portal, not Ellettsville's — a
		// per-body base URL is a separate concern tracked outside #35. Until
		// that lands, this pattern guarantees zero cross-pollination: no row
		// on the Ellettsville portal starts with "Monroe County", so the
		// filter drops them all instead of misattributing them.
		slug: "monroe-county-commissioners",
		name: "Monroe County Commissioners",
		egovSearchType: "12",
		egovTitlePattern: /^Monroe County/i,
		glossary: INDIANA_GLOSSARY,
	},
	{
		slug: "rbb-school-board",
		name: "Richland-Bean Blossom School Board",
		finalsiteUrl: "https://www.rbbschools.net/school-board",
		// Before removing this: the page lists over 150 meetings with documents,
		// and the first run would write a paid summary for each new one (#255).
		paused:
			"The district's site answers automated requests with a bot challenge (HTTP 403), so its documents can't be read.",
	},
];

/** Extracts a meeting's ledger and writes its summary, unless SUMMARY_MODEL is set. */
const DEFAULT_SUMMARY_MODEL = "claude-opus-5-6";

/**
 * Matches a video to its meeting and scores Process Watch, unless GEMINI_MODEL
 * is set.
 */
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

/**
 * The Claude model summaries are written with. Throws when SUMMARY_MODEL names
 * another vendor's, before anything is scraped or asked.
 */
function summaryModelId(): string {
	const modelId = readEnv("SUMMARY_MODEL") ?? DEFAULT_SUMMARY_MODEL;
	if (!modelId.startsWith("claude-")) {
		throw new Error(
			`SUMMARY_MODEL must be a claude-* model, but it is "${modelId}"`,
		);
	}
	return modelId;
}

function readEnv(name: string): string | undefined {
	const value = process.env[name];
	return value && value.length > 0 ? value : undefined;
}

// `aliases` are additional accepted names, tried in order after `name`. They
// exist so a canonical variable can be renamed without breaking a deployment
// that still sets the old name, and so the error names every name that works.
function requireEnv(name: string, ...aliases: string[]): string {
	for (const candidate of [name, ...aliases]) {
		const value = readEnv(candidate);
		if (value) return value;
	}
	throw new Error(
		`Missing required environment variable: ${[name, ...aliases].join(" or ")}. Set it in .env.local or the shell.`,
	);
}

type SourcesFlagReading =
	| { ok: true; sources: PipelineSource[] }
	| { ok: false; unknown: string[] };

/**
 * Reads the `--sources` value, a comma-separated list of source paths. A
 * list with an unknown entry, or with no entries, is refused whole; `unknown`
 * names the entries that are not source paths.
 */
function parseSourcesFlag(raw: string): SourcesFlagReading {
	const entries = [
		...new Set(
			raw
				.split(",")
				.map((entry) => entry.trim().toLowerCase())
				.filter((entry) => entry !== ""),
		),
	];
	const isSource = (entry: string): entry is PipelineSource =>
		(PIPELINE_SOURCES as readonly string[]).includes(entry);
	const sources = entries.filter(isSource);
	if (sources.length === 0 || sources.length !== entries.length) {
		return { ok: false, unknown: entries.filter((e) => !isSource(e)) };
	}
	return { ok: true, sources };
}

/** Whether a real run's alerts have a key, a sender and an address. */
function alertsAreEmailed(): boolean {
	return (
		readEnv("RESEND_API_KEY") !== undefined &&
		readEnv("RESEND_FROM") !== undefined &&
		readEnv("ALERT_EMAIL") !== undefined
	);
}

type BuildLayersInput = { dryRun: boolean };

function buildProductionLayers(input: BuildLayersInput) {
	// Resolved by the same shared helper as src/db/index.ts and
	// src/db/seed.ts, so the DATABASE_URL / TURSO_DATABASE_URL fallback rule
	// (including the empty-string case) can't diverge between them again.
	const databaseUrl = resolveDatabaseUrl();
	if (!databaseUrl) {
		throw new Error(
			"Missing required environment variable: DATABASE_URL or TURSO_DATABASE_URL. Set it in .env.local or the shell.",
		);
	}
	const authToken = readEnv("TURSO_AUTH_TOKEN");

	const client = createClient({
		url: databaseUrl,
		...(authToken ? { authToken } : {}),
	});
	const db = drizzle(client, { schema });

	const summaryModel = summaryModelId();
	const geminiModelId = readEnv("GEMINI_MODEL") ?? DEFAULT_GEMINI_MODEL;

	const resendApiKey =
		input.dryRun || !alertsAreEmailed() ? undefined : readEnv("RESEND_API_KEY");
	const resendFrom =
		readEnv("RESEND_FROM") ?? "civic-mirror@alerts.example.com";
	const resendTo = readEnv("ALERT_EMAIL") ?? "ops@example.com";

	const resendClient = resendApiKey ? new Resend(resendApiKey) : null;

	const egovBaseUrl =
		readEnv("EGOV_BASE_URL") ??
		"https://ellettsville.in.us/egov/apps/document/center.egov";

	const egov = EgovScraperLive({ baseUrl: egovBaseUrl });

	const finalsite = FinalsiteScraperLive({
		baseUrl: readEnv("FINALSITE_BASE_URL") ?? "https://www.rbbschools.net",
	});

	const youtube = YouTubeScraperLive({
		apiKey: readEnv("YOUTUBE_API_KEY") ?? "missing-key",
	});

	// Captions only: a caption failure surfaces as that failure. The Whisper
	// fallback in TranscriptionServiceLive shells out to yt-dlp/ffmpeg, which
	// is out of scope for the pipeline (and would mask a blocked fetch as a
	// spawn error).
	const transcription = YouTubeCaptionProviderLive();

	const summarization = SummarizationServiceLive({
		model: summaryModel,
		generateFn: createLlmSummarizer({ modelId: summaryModel }),
		writeFn: createLlmWriter({ modelId: summaryModel }),
		// Like the judge, the labeller runs the model its prompt was tested with.
		labelFn: createKindLabeller({ modelId: KIND_MODEL_ID }),
		roundCap: DEFAULT_ROUND_CAP,
		// The judge runs the model it was calibrated with, whatever the writer runs.
		judge: createLlmJudge({ modelId: JUDGE_MODEL_ID }),
	});

	const meetingMatch = MeetingMatchServiceLive({
		decideFn: createGeminiMeetingMatcher({ modelId: geminiModelId }),
	});

	const dramaDetector = createGeminiDramaDetector({
		modelId: geminiModelId,
		promptVersion: dramaProfile.promptVersion,
		systemPrompt: dramaProfile.systemPrompt,
		...(dramaProfile.temperature !== undefined
			? { temperature: dramaProfile.temperature }
			: {}),
		...(dramaProfile.thinkingBudget !== undefined
			? { thinkingBudget: dramaProfile.thinkingBudget }
			: {}),
		...(dramaProfile.includeThoughts !== undefined
			? { includeThoughts: dramaProfile.includeThoughts }
			: {}),
	});
	const dramaDetection = DramaDetectionServiceLive({
		model: geminiModelId,
		promptVersion: dramaProfile.promptVersion,
		generateFn: dramaDetector,
	});

	const storage = StorageServiceLive(db);

	const alert = AlertServiceLive({
		to: resendTo,
		from: resendFrom,
		sendFn: resendClient
			? async ({ to, from, subject, body }) => {
					// Resend resolves with `error` for a refused or undelivered
					// request rather than throwing.
					const { error } = await resendClient.emails.send({
						to,
						from,
						subject,
						text: body,
					});
					if (error) {
						printAlert({
							subject,
							body: `${body}\n\nNot emailed: ${error.message}`,
						});
						throw new Error(error.message);
					}
				}
			: async (alert) => printAlert(alert),
	});

	return Layer.mergeAll(
		egov,
		finalsite,
		youtube,
		transcription,
		summarization,
		meetingMatch,
		dramaDetection,
		storage,
		alert,
	);
}

/** Shows an alert that is not emailed: in the log, or on a GitHub run's page. */
function printAlert(alert: { subject: string; body: string }): void {
	console.log(
		process.env.GITHUB_ACTIONS === "true"
			? formatWarningAnnotation(alert)
			: `[alert-stub] ${alert.subject}\n${alert.body}`,
	);
}

export {
	alertsAreEmailed,
	DEFAULT_BODIES,
	DEFAULT_ROUND_CAP,
	extractPdfText,
	parseSourcesFlag,
	readEnv,
	requireEnv,
	summaryModelId,
	buildProductionLayers,
};
export type { BuildLayersInput };
