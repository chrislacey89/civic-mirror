import { appendFileSync, readFileSync } from "node:fs";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { config as loadDotenv } from "dotenv";
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { officialsFor } from "#/pipeline/officials/index.ts";

loadDotenv({ path: [".env.local", ".env"] });

import { resolveDatabaseUrl } from "#/db/database-url.ts";
import { auditSummaries, formatAuditLine } from "#/pipeline/audit.ts";
import { describeRowNote } from "#/pipeline/checks/rowNames.ts";
import { CHECK_IDS, type CheckId } from "#/pipeline/checks/types.ts";
import {
	alertsAreEmailed,
	buildProductionLayers,
	DEFAULT_BODIES,
	extractPdfText,
	parseSourcesFlag,
} from "#/pipeline/composition.ts";
import { detachDocumentAndRegenerate } from "#/pipeline/detach.ts";
import { resolveDetectMeeting } from "#/pipeline/detect-date.ts";
import { formatHeldVideoLine } from "#/pipeline/held.ts";
import {
	PIPELINE_SOURCES,
	runDramaDetectForVideo,
	runPipeline,
} from "#/pipeline/orchestrator.ts";
import {
	loadRecheckEntry,
	saveRecheckPreview,
} from "#/pipeline/recheckPreview.ts";
import {
	incompleteRegeneration,
	regenerateBodySummaries,
} from "#/pipeline/regenerate.ts";
import {
	applyRecheckEntry,
	describeRecheck,
	previewMeetingRecheck,
} from "#/pipeline/rewrite.ts";
import { formatRunSummary, runFailure } from "#/pipeline/runReport.ts";
import { StorageService } from "#/pipeline/services/StorageService.ts";
import {
	describeRelease,
	formatHeldSummaryLine,
	formatHoldStats,
	HOLD_STATS_DAYS,
	holdStats,
	planRelease,
	ReleaseRefused,
} from "#/pipeline/summaryHolds.ts";

/**
 * Effect teaching note: This file owns the CLI surface — `effect/cli` Command
 * and Flag definitions plus the `NodeRuntime.runMain` entrypoint — and
 * nothing else. The production layer graph, the hardcoded body list, the env
 * binding, and the real PDF extractor all live in composition.ts, so
 * changing how services are wired for production doesn't force edits past
 * a wall of Option / Command boilerplate.
 */

// ---------------------------------------------------------------------------
// `run` subcommand — full pipeline execution
// ---------------------------------------------------------------------------

const dryRun = Flag.Boolean("dry-run").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Run all stages except storage and alerts — safe smoke test.",
	),
);

const skipCrawlDelay = Flag.Boolean("skip-crawl-delay").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Skip the 300-second eGov crawl delay between downloads (local testing only).",
	),
);

const bodySlug = Flag.String("body").pipe(
	Flag.optional,
	Flag.withDescription(
		"Only process the body with this slug (defaults to all bodies).",
	),
);

const sources = Flag.String("sources").pipe(
	Flag.optional,
	Flag.withDescription(
		`Comma-separated source paths to run: ${PIPELINE_SOURCES.join(", ")} (defaults to all).`,
	),
);

const runCommand = Command.make(
	"run",
	{ dryRun, skipCrawlDelay, bodySlug, sources },
	({ dryRun, skipCrawlDelay, bodySlug, sources }) =>
		Effect.gen(function* () {
			const sourcesReading = Option.match(sources, {
				onNone: () => ({ ok: true as const, sources: [...PIPELINE_SOURCES] }),
				onSome: parseSourcesFlag,
			});
			// A mistyped list fails the run. Exiting cleanly would let a dispatched
			// run that did nothing show as passed.
			if (!sourcesReading.ok) {
				const unknown =
					sourcesReading.unknown.length > 0
						? ` Not a source: ${sourcesReading.unknown.join(", ")}.`
						: "";
				return yield* Effect.fail(
					new Error(
						`--sources takes a comma-separated list of: ${PIPELINE_SOURCES.join(", ")}.${unknown}`,
					),
				);
			}

			const bodies = Option.match(bodySlug, {
				onNone: () => DEFAULT_BODIES,
				onSome: (slug) => DEFAULT_BODIES.filter((b) => b.slug === slug),
			});

			if (bodies.length === 0) {
				yield* Console.error(
					`No body matched the provided --body slug. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
				);
				return;
			}

			yield* Console.log(
				`[pipeline] starting run: bodies=${bodies.length} sources=${sourcesReading.sources.join(",")} dryRun=${dryRun} skipCrawlDelay=${skipCrawlDelay}`,
			);

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			const result = yield* runPipeline({
				bodies,
				crawlDelayMs: skipCrawlDelay ? 0 : 300_000,
				extractPdfText,
				dryRun,
				sources: sourcesReading.sources,
			}).pipe(Effect.provide(layers));

			yield* Console.log(
				`[pipeline] done: processed=${result.processed} errors=${result.errors}`,
			);

			const failure = runFailure({ result, dryRun });
			const summaryFile = process.env.GITHUB_STEP_SUMMARY;
			if (summaryFile) {
				appendFileSync(
					summaryFile,
					formatRunSummary({
						result,
						failure,
						alertsEmailed: alertsAreEmailed(),
					}),
				);
			}
			// Failing here is what makes the scheduled job fail, and GitHub notify.
			if (failure) {
				return yield* Effect.fail(new Error(`Run failed: ${failure}`));
			}
		}),
);

// ---------------------------------------------------------------------------
// `list-bodies` subcommand — prints the configured bodies so the operator
// can see what `run` will process without running anything.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// `drama:detect` subcommand — first-run inspection on a single YouTube video.
// Bypasses the playlist scraper so the operator can target one meeting,
// observe the structured output, and confirm Heated-band assignment on the
// RBB hiring transcript before configuring full playlist ingestion.
// ---------------------------------------------------------------------------

const detectVideoId = Flag.String("video-id").pipe(
	Flag.withDescription("YouTube video ID (the part after `?v=`)."),
);

const detectBodySlug = Flag.String("body").pipe(
	Flag.withDescription(
		"Body slug to attribute the meeting to (must exist in governing_bodies).",
	),
);

const detectTitle = Flag.String("title").pipe(
	Flag.optional,
	Flag.withDescription(
		"Meeting title used as the prompt context (defaults to a stub).",
	),
);

const detectDate = Flag.String("date").pipe(
	Flag.optional,
	Flag.withDescription(
		"ISO date (YYYY-MM-DD) recorded as the meeting date. Required unless --title carries the date.",
	),
);

const dramaDetectCommand = Command.make(
	"drama:detect",
	{
		videoId: detectVideoId,
		bodySlug: detectBodySlug,
		title: detectTitle,
		date: detectDate,
	},
	({ videoId, bodySlug, title, date }) =>
		Effect.gen(function* () {
			const body = DEFAULT_BODIES.find((b) => b.slug === bodySlug);
			if (!body) {
				yield* Console.error(
					`Unknown body slug: ${bodySlug}. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
				);
				return;
			}

			// The meeting date is half of the meeting's key, so a run with no
			// date to read stops here instead of filing the video under today.
			const { title: resolvedTitle, meetingDate: resolvedDate } =
				resolveDetectMeeting({ videoId, date, title });
			if (resolvedDate === null) {
				yield* Console.error(
					"No meeting date: pass --date YYYY-MM-DD, or a --title that carries the date.",
				);
				return;
			}

			yield* Console.log(
				`[drama:detect] body=${bodySlug} videoId=${videoId} date=${resolvedDate}`,
			);

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			const result = yield* runDramaDetectForVideo({
				body,
				video: { videoId, title: resolvedTitle },
				meetingDate: resolvedDate,
			}).pipe(Effect.provide(layers));

			yield* Console.log(
				`[drama:detect] done: processed=${result.processed} errors=${result.errors}`,
			);
		}),
);

const listBodiesCommand = Command.make("list-bodies", {}, () =>
	Effect.gen(function* () {
		for (const body of DEFAULT_BODIES) {
			const sources: string[] = [];
			if (body.egovSearchType) sources.push(`egov:${body.egovSearchType}`);
			if (body.finalsiteUrl) sources.push(`finalsite`);
			if (body.youtubePlaylistId) sources.push(`youtube`);
			yield* Console.log(
				`  ${body.slug.padEnd(40)} ${body.name} [${sources.join(", ")}]${body.paused ? ` — paused: ${body.paused}` : ""}`,
			);
		}
	}),
);

// ---------------------------------------------------------------------------
// `held:list` subcommand — prints the videos the pipeline holds and why, one
// per line.
// ---------------------------------------------------------------------------

const heldBodySlug = Flag.String("body").pipe(
	Flag.optional,
	Flag.withDescription(
		"Only list videos held for the body with this slug (defaults to all bodies).",
	),
);

const heldListCommand = Command.make(
	"held:list",
	{ bodySlug: heldBodySlug },
	({ bodySlug }) =>
		Effect.gen(function* () {
			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			const held = yield* Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.listHeldVideos(
					Option.match(bodySlug, {
						onNone: () => ({}),
						onSome: (slug) => ({ bodySlug: slug }),
					}),
				);
			}).pipe(Effect.provide(layers));

			if (held.length === 0) {
				yield* Console.error("No held videos.");
				return;
			}
			for (const video of held) {
				yield* Console.log(formatHeldVideoLine(video));
			}
		}),
);

// ---------------------------------------------------------------------------
// `summaries:held` subcommand — prints the meetings whose summary the
// pre-publish check held, one per line, with each failing gate and its
// quoted evidence. Read-only.
// ---------------------------------------------------------------------------

const heldStats = Flag.Boolean("stats").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Report the hold rate over the last 8 weeks instead of listing.",
	),
);

const summariesHeldCommand = Command.make(
	"summaries:held",
	{ stats: heldStats },
	({ stats }) =>
		Effect.gen(function* () {
			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			if (stats) {
				const now = new Date();
				const rounds = yield* Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.listSummaryRoundsSince(
						new Date(now.getTime() - HOLD_STATS_DAYS * 24 * 60 * 60 * 1000),
					);
				}).pipe(Effect.provide(layers));
				yield* Console.log(formatHoldStats(holdStats(rounds, now)));
				return;
			}

			const held = yield* Effect.gen(function* () {
				const storage = yield* StorageService;
				return yield* storage.listHeldSummaries();
			}).pipe(Effect.provide(layers));

			if (held.length === 0) {
				yield* Console.error("No held summaries.");
				return;
			}
			for (const summary of held) {
				yield* Console.log(formatHeldSummaryLine(summary));
			}
		}),
);

// ---------------------------------------------------------------------------
// `summaries:release` subcommand — publishes one meeting's held summary.
// Reports what it would change until `--confirm` is passed, because the
// local .env points at production.
// ---------------------------------------------------------------------------

const releaseBodySlug = Flag.String("body").pipe(
	Flag.withDescription("Slug of the body whose meeting is held."),
);

const releaseMeetingDate = Flag.String("date").pipe(
	Flag.withDescription("ISO date (YYYY-MM-DD) of the meeting."),
);

const releaseSession = Flag.String("session").pipe(
	Flag.withDefault(""),
	Flag.withDescription(
		"Session slug of the meeting (defaults to the meeting stored without one).",
	),
);

const releaseNote = Flag.String("note").pipe(
	Flag.withDescription("Why the summary is released; stored with it."),
);

const releaseFile = Flag.String("file").pipe(
	Flag.optional,
	Flag.withDescription(
		'An edited draft to publish instead: highlights as a "- " list, a blank line, then the prose. It must pass every gate.',
	),
);

const releaseConfirm = Flag.Boolean("confirm").pipe(
	Flag.withDefault(false),
	Flag.withDescription("Publish the summary. Without it, nothing is written."),
);

const summariesReleaseCommand = Command.make(
	"summaries:release",
	{
		bodySlug: releaseBodySlug,
		date: releaseMeetingDate,
		session: releaseSession,
		note: releaseNote,
		file: releaseFile,
		confirm: releaseConfirm,
	},
	({ bodySlug, date, session, note, file, confirm }) =>
		Effect.gen(function* () {
			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			yield* Effect.gen(function* () {
				yield* Console.log(
					`[summaries:release] target=${(resolveDatabaseUrl() ?? "").replace(/\?.*$/, "")}`,
				);
				const editedText = yield* Option.match(file, {
					onNone: () => Effect.succeed(undefined),
					onSome: (path) =>
						Effect.try({
							try: () => readFileSync(path, "utf8"),
							catch: (error) =>
								new ReleaseRefused({
									message: `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
									details: [],
								}),
						}),
				});
				const plan = yield* planRelease({
					bodySlug,
					date,
					session,
					note,
					...(editedText === undefined ? {} : { editedText }),
				});
				const now = new Date();
				yield* Console.log(
					`[summaries:release] meeting id=${plan.held.meetingId} body=${bodySlug} date=${date} session=${JSON.stringify(session)}`,
				);
				for (const line of describeRelease(plan, note, now)) {
					yield* Console.log(line);
				}
				if (!confirm) {
					yield* Console.log(
						"[summaries:release] dry run. Re-run with --confirm to publish the summary.",
					);
					return;
				}
				const storage = yield* StorageService;
				const { released } = yield* storage.releaseSummary({
					meetingId: plan.held.meetingId,
					note,
					edited: plan.edited,
					releasedAt: now,
				});
				if (!released) {
					return yield* new ReleaseRefused({
						message: "The summary was no longer held; nothing was written.",
						details: [],
					});
				}
				yield* Console.log("[summaries:release] released.");
			}).pipe(
				Effect.provide(layers),
				Effect.catchTag("ReleaseRefused", (refused) =>
					Effect.gen(function* () {
						yield* Console.error(
							`[summaries:release] refused: ${refused.message}`,
						);
						for (const line of refused.details) {
							yield* Console.error(`  ${line}`);
						}
						return yield* Effect.fail(new Error(refused.message));
					}),
				),
			);
		}),
);

// ---------------------------------------------------------------------------
// `document:detach` subcommand — removes one document from a meeting and
// rebuilds the meeting's summary from the sources that remain. For a document
// the source filed under the wrong meeting. Reports what it would do until
// `--confirm` is passed.
// ---------------------------------------------------------------------------

const detachBodySlug = Flag.String("body").pipe(
	Flag.withDescription("Slug of the body whose meeting holds the document."),
);

const detachMeetingDate = Flag.String("date").pipe(
	Flag.withDescription("ISO date (YYYY-MM-DD) of the meeting."),
);

const detachSession = Flag.String("session").pipe(
	Flag.withDefault(""),
	Flag.withDescription(
		"Session slug of the meeting (defaults to the meeting stored without one).",
	),
);

const detachUrl = Flag.String("url").pipe(
	Flag.withDescription("Source URL of the document, as stored."),
);

const detachConfirm = Flag.Boolean("confirm").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Delete the document and rebuild the summary. Without it, nothing is written.",
	),
);

const documentDetachCommand = Command.make(
	"document:detach",
	{
		bodySlug: detachBodySlug,
		date: detachMeetingDate,
		session: detachSession,
		url: detachUrl,
		confirm: detachConfirm,
	},
	({ bodySlug, date, session, url, confirm }) =>
		Effect.gen(function* () {
			const body = DEFAULT_BODIES.find((b) => b.slug === bodySlug);
			if (!body) {
				return yield* Effect.fail(
					new Error(
						`Unknown body slug: ${bodySlug}. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
					),
				);
			}

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			yield* Effect.gen(function* () {
				const storage = yield* StorageService;
				const meeting = yield* storage.getMeetingSourceState({
					bodySlug,
					date,
					session,
				});
				if (meeting === null) {
					return yield* Effect.fail(
						new Error(
							`No meeting for ${bodySlug} on ${date} with session ${JSON.stringify(session)}.`,
						),
					);
				}

				const held = yield* storage.getMeetingSources(meeting.meetingId);
				yield* Console.log(
					`[document:detach] target=${(resolveDatabaseUrl() ?? "").replace(/\?.*$/, "")}`,
				);
				yield* Console.log(
					`[document:detach] meeting id=${meeting.meetingId} body=${bodySlug} date=${date} session=${JSON.stringify(session)}`,
				);
				for (const document of held.documents) {
					const action = document.sourceUrl === url ? "detach" : "keep  ";
					const opening = document.rawText.replace(/\s+/g, " ").slice(0, 60);
					yield* Console.log(
						`  ${action} ${document.sourceUrl} ${JSON.stringify(opening)}`,
					);
				}
				if (held.transcript) {
					yield* Console.log(`  keep   ${held.transcript.sourceUrl}`);
				}

				if (!confirm) {
					yield* Console.log(
						held.documents.some((d) => d.sourceUrl === url)
							? "[document:detach] dry run. Re-run with --confirm to detach and rebuild the summary."
							: "[document:detach] dry run. The meeting holds no document under that URL; --confirm would only rebuild a summary that is behind its sources.",
					);
					return;
				}

				const result = yield* detachDocumentAndRegenerate({
					meetingId: meeting.meetingId,
					sourceUrl: url,
					meetingContext: `${body.name}, ${date}`,
					glossary: body.glossary,
					officials: officialsFor(body.slug, date),
				});
				if (result.outcome === "last-source") {
					return yield* Effect.fail(
						new Error(
							"That document is the last source this meeting's summary can be built from. Nothing was removed; delete the meeting with src/pipeline/scripts/delete-meeting.ts instead.",
						),
					);
				}
				yield* Console.log(
					`[document:detach] done: outcome=${result.outcome} regenerated=${result.regenerated}`,
				);
				for (const note of result.rowNotes ?? []) {
					yield* Console.log(`  ${describeRowNote(note)}`);
				}
				if (result.unsortedRows) {
					yield* Console.log(
						`  ledger rows not yet sorted: ${result.unsortedRows.join(", ")}`,
					);
				}
			}).pipe(Effect.provide(layers));
		}),
);

// ---------------------------------------------------------------------------
// `summaries:regenerate` subcommand — summarizes again a body's meetings, for
// when the summarizer changed and the sources did not: those whose summary
// was built from documents and a transcript together, or every one with
// `--all`.
// ---------------------------------------------------------------------------

const regenerateBodySlug = Flag.String("body").pipe(
	Flag.withDescription("Slug of the body whose summaries to rebuild."),
);

const regenerateDate = Flag.String("date").pipe(
	Flag.optional,
	Flag.withDescription(
		"Only the meeting on this ISO date (defaults to every summary of the body in scope).",
	),
);

const regenerateDryRun = Flag.Boolean("dry-run").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"List the meetings that would be summarized again, and change nothing.",
	),
);

const regenerateAll = Flag.Boolean("all").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Rebuild every summary of the body, not only those built from documents and a transcript together.",
	),
);

const summariesRegenerateCommand = Command.make(
	"summaries:regenerate",
	{
		bodySlug: regenerateBodySlug,
		date: regenerateDate,
		dryRun: regenerateDryRun,
		all: regenerateAll,
	},
	({ bodySlug, date, dryRun, all }) =>
		Effect.gen(function* () {
			const body = DEFAULT_BODIES.find((b) => b.slug === bodySlug);
			if (!body) {
				return yield* Effect.fail(
					new Error(
						`Unknown body slug: ${bodySlug}. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
					),
				);
			}
			const onDate = Option.getOrUndefined(date);
			const scope = all ? "all" : "combined";

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			if (dryRun) {
				const meetings = yield* Effect.gen(function* () {
					const storage = yield* StorageService;
					return yield* storage.listSummaryMeetings({
						bodySlug: body.slug,
						date: onDate,
						scope,
					});
				}).pipe(Effect.provide(layers));
				for (const meeting of meetings) {
					yield* Console.log(`${meeting.date}  would regenerate`);
				}
				yield* Console.log(
					`[summaries:regenerate] dry run: ${meetings.length} meeting(s), nothing changed`,
				);
				return;
			}

			const outcomes = yield* regenerateBodySummaries({
				body,
				date: onDate,
				scope,
			}).pipe(Effect.provide(layers));

			for (const outcome of outcomes) {
				yield* Console.log(
					`${outcome.date}  ${outcome.outcome}${outcome.message ? `: ${outcome.message}` : ""}${outcome.heldGates ? ` (held: ${outcome.heldGates.join(", ")})` : ""}`,
				);
				for (const note of outcome.rowNotes ?? []) {
					yield* Console.log(`  ${describeRowNote(note)}`);
				}
				if (outcome.unsortedRows) {
					yield* Console.log(
						`  ledger rows not yet sorted: ${outcome.unsortedRows.join(", ")}`,
					);
				}
			}
			const failed = outcomes.filter((o) => o.outcome === "failed").length;
			const skipped = outcomes.filter((o) => o.outcome === "skipped").length;
			yield* Console.log(
				`[summaries:regenerate] done: meetings=${outcomes.length} failed=${failed} skipped=${skipped}`,
			);
			// A run that left a summary as it was, or found no meeting, must not show as passed.
			const incomplete = incompleteRegeneration(outcomes);
			if (incomplete) {
				return yield* Effect.fail(new Error(incomplete));
			}
		}),
);

// ---------------------------------------------------------------------------
// `summaries:recheck` subcommand — writes one meeting's summary text again
// from the ledger and sources it stores, and runs the pre-publish check. The
// ledger is never redrawn. A run prints the outcome and saves it to a file;
// `--confirm --from <file>` stores that saved outcome without calling the
// model again, so production gets the draft the operator read. The local
// .env points at production.
// ---------------------------------------------------------------------------

const recheckBodySlug = Flag.String("body").pipe(
	Flag.withDescription("Slug of the body whose meeting to recheck."),
);

const recheckMeetingDate = Flag.String("date").pipe(
	Flag.withDescription("ISO date (YYYY-MM-DD) of the meeting."),
);

const recheckSession = Flag.String("session").pipe(
	Flag.withDefault(""),
	Flag.withDescription(
		"Session slug of the meeting (defaults to the meeting stored without one).",
	),
);

const recheckFrom = Flag.String("from").pipe(
	Flag.optional,
	Flag.withDescription(
		"A preview file a run without --confirm saved. Its outcome is printed, or stored with --confirm; the model is not called.",
	),
);

const recheckConfirm = Flag.Boolean("confirm").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"Store the outcome saved in --from. Without it, nothing is written.",
	),
);

const summariesRecheckCommand = Command.make(
	"summaries:recheck",
	{
		bodySlug: recheckBodySlug,
		date: recheckMeetingDate,
		session: recheckSession,
		from: recheckFrom,
		confirm: recheckConfirm,
	},
	({ bodySlug, date, session, from, confirm }) =>
		Effect.gen(function* () {
			const body = DEFAULT_BODIES.find((b) => b.slug === bodySlug);
			if (!body) {
				return yield* Effect.fail(
					new Error(
						`Unknown body slug: ${bodySlug}. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
					),
				);
			}
			if (confirm && Option.isNone(from)) {
				return yield* Effect.fail(
					new Error(
						"--confirm stores a previewed outcome: run without --confirm first, then pass the file it saves with --from.",
					),
				);
			}

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			yield* Effect.gen(function* () {
				const storage = yield* StorageService;
				const meeting = yield* storage.getMeetingSourceState({
					bodySlug,
					date,
					session,
				});
				if (meeting === null) {
					return yield* Effect.fail(
						new Error(
							`No meeting for ${bodySlug} on ${date} with session ${JSON.stringify(session)}.`,
						),
					);
				}
				if ((yield* storage.getStoredWriteUp(meeting.meetingId)) === null) {
					return yield* Effect.fail(
						new Error(
							`${bodySlug} on ${date} has no summary to recheck; summaries:regenerate builds one.`,
						),
					);
				}

				yield* Console.log(
					`[summaries:recheck] target=${(resolveDatabaseUrl() ?? "").replace(/\?.*$/, "")}`,
				);
				yield* Console.log(
					`[summaries:recheck] meeting id=${meeting.meetingId} body=${bodySlug} date=${date} session=${JSON.stringify(session)}`,
				);
				if (Option.isSome(from)) {
					const path = from.value;
					const entry = yield* Effect.try({
						try: () => loadRecheckEntry(path, meeting.meetingId),
						catch: (error) =>
							error instanceof Error ? error : new Error(String(error)),
					});
					yield* Console.log(
						`[summaries:recheck] saved preview ${path} run=${entry.runId}`,
					);
					for (const line of describeRecheck(entry.outcome)) {
						yield* Console.log(line);
					}
					if (!confirm) {
						yield* Console.log(
							`[summaries:recheck] dry run. Re-run with --confirm --from ${path} to store this outcome.`,
						);
						return;
					}
					yield* applyRecheckEntry(entry);
					yield* Console.log("[summaries:recheck] stored.");
					return;
				}

				const entry = yield* previewMeetingRecheck({
					meetingId: meeting.meetingId,
					meetingContext: `${body.name}, ${date}`,
					glossary: body.glossary,
					officials: officialsFor(body.slug, date),
				});
				for (const line of describeRecheck(entry.outcome)) {
					yield* Console.log(line);
				}
				const path = yield* Effect.try({
					try: () => saveRecheckPreview([entry], entry.runId),
					catch: (error) =>
						error instanceof Error ? error : new Error(String(error)),
				});
				yield* Console.log(`[summaries:recheck] preview saved: ${path}`);
				yield* Console.log(
					`[summaries:recheck] dry run. Re-run with --confirm --from ${path} to store this outcome.`,
				);
			}).pipe(Effect.provide(layers));
		}),
);

// ---------------------------------------------------------------------------
// `summaries:audit` subcommand — runs the registered code checks over every
// stored summary, and A5 over the rows beside it, and prints each verdict that
// is not a pass and which row it is in. Read-only, so a
// check can be measured against the published summaries before it enforces.
// ---------------------------------------------------------------------------

const auditBodySlug = Flag.String("body").pipe(
	Flag.optional,
	Flag.withDescription(
		"Only audit the body with this slug (defaults to all bodies).",
	),
);

const auditCheckId = Flag.String("check").pipe(
	Flag.optional,
	Flag.withDescription(
		`Only report this check (one of ${CHECK_IDS.join(", ")}).`,
	),
);

const summariesAuditCommand = Command.make(
	"summaries:audit",
	{ bodySlug: auditBodySlug, checkId: auditCheckId },
	({ bodySlug, checkId }) =>
		Effect.gen(function* () {
			const check = Option.getOrUndefined(checkId);
			if (check !== undefined && !CHECK_IDS.includes(check as CheckId)) {
				return yield* Effect.fail(
					new Error(
						`Unknown check: ${check}. Known checks: ${CHECK_IDS.join(", ")}`,
					),
				);
			}
			const bodies = Option.match(bodySlug, {
				onNone: () => DEFAULT_BODIES,
				onSome: (slug) => DEFAULT_BODIES.filter((b) => b.slug === slug),
			});
			if (bodies.length === 0) {
				return yield* Effect.fail(
					new Error(
						`No body matched the provided --body slug. Known slugs: ${DEFAULT_BODIES.map((b) => b.slug).join(", ")}`,
					),
				);
			}

			const layers = yield* Effect.try({
				try: () => buildProductionLayers({ dryRun: false }),
				catch: (error) =>
					new Error(
						`Failed to construct pipeline layers: ${error instanceof Error ? error.message : String(error)}`,
					),
			});

			let total = 0;
			for (const body of bodies) {
				const findings = yield* auditSummaries({
					bodySlug: body.slug,
					checkId: check as CheckId | undefined,
				}).pipe(Effect.provide(layers));
				if (findings.length === 0) continue;
				yield* Console.log(`== ${body.slug}`);
				for (const finding of findings) {
					yield* Console.log(formatAuditLine(finding));
				}
				total += findings.length;
			}
			yield* Console.log(
				`[summaries:audit] done: bodies=${bodies.length} findings=${total}`,
			);
		}),
);

// ---------------------------------------------------------------------------
// Command root and entrypoint
// ---------------------------------------------------------------------------

const rootCommand = Command.make("pipeline", {}, () =>
	Console.log(
		"Civic Mirror pipeline — run `pipeline run --help` or `pipeline list-bodies`.",
	),
).pipe(
	Command.withSubcommands([
		runCommand,
		listBodiesCommand,
		dramaDetectCommand,
		heldListCommand,
		summariesHeldCommand,
		summariesReleaseCommand,
		summariesRegenerateCommand,
		summariesRecheckCommand,
		summariesAuditCommand,
		documentDetachCommand,
	]),
);

Command.run(rootCommand, { version: "0.1.0" }).pipe(
	Effect.provide(NodeServices.layer),
	NodeRuntime.runMain,
);
