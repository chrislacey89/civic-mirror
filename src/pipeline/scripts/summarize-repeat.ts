/**
 * Summarizes one stored meeting several times and prints each run's fiscal
 * decisions, source disagreements, highlights and prose, so run-to-run
 * differences can be seen before a prompt or summarizer change is trusted. It
 * reads the meeting's stored sources and calls the model; it writes nothing
 * to the database. With --json it also writes the runs' highlights and prose
 * to a file in the shape the article compare page imports.
 *
 *   pnpm tsx src/pipeline/scripts/summarize-repeat.ts <body-slug> <YYYY-MM-DD> [runs] [--json <path>] [--session <name>]
 *
 * A meeting stored under a named session (a budget hearing, say) is only
 * found when --session names it; the default is the regular meeting.
 *
 * Exit codes:
 *   0  every run gave the same decisions
 *   1  the runs disagree on a decision's amount, status or ordinance number
 *   2  bad usage (including a --json path that cannot be written, checked before
 *      any model call), or no stored meeting for that body and date
 *   3  a model or database call failed, so the runs could not all be compared;
 *      the failed runs are printed and nothing is compared
 */

import { writeFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { config } from "dotenv";
import { drizzle } from "drizzle-orm/libsql";
import { Effect, Layer, Result } from "effect";
import { resolveDatabaseUrl } from "#/db/database-url.ts";
import * as schema from "#/db/schema.ts";
import { DEFAULT_BODIES, summaryModelId } from "#/pipeline/composition.ts";
import { officialsFor } from "#/pipeline/officials/index.ts";
import {
	createLlmSummarizer,
	createLlmWriter,
} from "#/pipeline/services/LlmSummarizer.ts";
import {
	StorageService,
	StorageServiceLive,
} from "#/pipeline/services/StorageService.ts";
import {
	SummarizationService,
	SummarizationServiceLive,
} from "#/pipeline/services/SummarizationService.ts";
import { readableSources } from "#/pipeline/sources.ts";
import { compareImport } from "./summarize-repeat-export.ts";
import {
	EXIT_FAILED,
	jsonPathProblem,
	judgeRuns,
	parseRepeatArgs,
	type RepeatRun,
} from "./summarize-repeat-verdict.ts";

config({ path: [".env.local", ".env"] });

const USAGE =
	"usage: summarize-repeat.ts <body-slug> <YYYY-MM-DD> [runs] [--json <path>] [--session <name>]\n" +
	`known slugs: ${DEFAULT_BODIES.map((candidate) => candidate.slug).join(", ")}`;
const parsed = parseRepeatArgs(process.argv.slice(2));
if (!parsed.ok) {
	console.error(`${parsed.reason}\n${USAGE}`);
	process.exit(2);
}
const { bodySlug, date, runs, jsonPath, session } = parsed;
const body = DEFAULT_BODIES.find((candidate) => candidate.slug === bodySlug);
if (!body || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(runs >= 1)) {
	console.error(USAGE);
	process.exit(2);
}
const jsonProblem = jsonPath === null ? null : jsonPathProblem(jsonPath);
if (jsonProblem !== null) {
	console.error(jsonProblem);
	process.exit(2);
}

const client = createClient({
	url: resolveDatabaseUrl() ?? "",
	...(process.env.TURSO_AUTH_TOKEN
		? { authToken: process.env.TURSO_AUTH_TOKEN }
		: {}),
});
const modelId = summaryModelId();
const layers = Layer.mergeAll(
	StorageServiceLive(drizzle(client, { schema })),
	SummarizationServiceLive({
		model: modelId,
		generateFn: createLlmSummarizer({ modelId }),
		writeFn: createLlmWriter({ modelId }),
		// Kinds are not compared here, so no labelling call is paid for.
		labelFn: async ({ rows }) => rows.map(() => null),
	}),
);

const attempt = await Effect.runPromise(
	Effect.gen(function* () {
		const storage = yield* StorageService;
		const summarizer = yield* SummarizationService;
		const meeting = yield* storage.getMeetingSourceState({
			bodySlug: body.slug,
			date,
			session,
		});
		if (meeting === null) return null;
		const sources = readableSources(
			yield* storage.getMeetingSources(meeting.meetingId),
		);
		return yield* Effect.forEach(
			Array.from({ length: runs }),
			() =>
				summarizer
					.summarize({
						sources,
						meetingContext: `${body.name}, ${date}`,
						glossary: body.glossary,
						officials: officialsFor(body.slug, date),
					})
					.pipe(Effect.result),
			{ concurrency: runs },
		);
	}).pipe(Effect.provide(layers), Effect.result),
);

if (Result.isFailure(attempt)) {
	console.error(
		`could not load the meeting: ${attempt.failure.message}; nothing was compared`,
	);
	process.exit(EXIT_FAILED);
}
const results = attempt.success;

if (results === null) {
	console.error(
		`no meeting stored for ${body.slug} on ${date}${session ? ` in session ${session}` : ""}`,
	);
	process.exit(2);
}

results.forEach((result, run) => {
	console.log(`\nrun ${run + 1}`);
	if (Result.isFailure(result)) {
		console.log(`  failed  ${result.failure.message}`);
		return;
	}
	const summary = result.success;
	for (const decision of summary.fiscalDecisions) {
		console.log(
			`  ${decision.status}  ${decision.amount}  (${decision.originalAmount})  ${decision.title}`,
		);
	}
	for (const disagreement of summary.sourceDisagreements) {
		console.log(
			`  disagreement  ${disagreement.topic}: ${disagreement.documentsSay} / ${disagreement.transcriptSays}`,
		);
	}
	for (const highlight of summary.highlights) console.log(`  - ${highlight}`);
	console.log(`\n${summary.prose}\n`);
});

const repeatRuns: ReadonlyArray<RepeatRun> = results.map((result) =>
	Result.isFailure(result)
		? { failure: result.failure.message }
		: { summary: result.success },
);

if (jsonPath !== null) {
	writeFileSync(
		jsonPath,
		JSON.stringify(compareImport(date, modelId, repeatRuns), null, 2),
	);
	console.log(`wrote ${jsonPath}`);
}

const verdict = judgeRuns(repeatRuns);
if (verdict.distinct === null) {
	console.error(
		`\n${verdict.failedRuns.length} of ${runs} run(s) failed (${verdict.failedRuns.map((failed) => failed.run).join(", ")}); nothing was compared`,
	);
} else {
	console.log(
		`\n${runs} run(s), ${verdict.distinct} distinct set(s) of decisions by status, amount and ordinance number`,
	);
}
process.exit(verdict.exitCode);
