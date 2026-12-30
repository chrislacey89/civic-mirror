/**
 * Runs the real CLI's `run` command the way the weekly workflow does, against
 * a temp database and a local stand-in for the town's document portal. The
 * database URL and API keys are set for the child, and dotenv never overrides
 * a variable already set, so nothing real is read, written or paid for.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { afterAll, describe, expect, it } from "vitest";
import * as schema from "#/db/schema.ts";

const execFileAsync = promisify(execFile);
const COUNCIL = "ellettsville-town-council";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** One row that no configured body claims, so nothing is downloaded. */
const LISTING_PAGE = `<table><tr class="eGov_rowOdd">
	<td class="eGov_listSortDesc">02/04/2026</td>
	<td class="eGov_DataCell3"><a class="eGov_listItemLink" href="?view=item&id=1">Reorganization Board Meeting February 4, 2026</a></td>
</tr></table>`;

const cleanUps: Array<() => void> = [];
afterAll(() => {
	for (const cleanUp of cleanUps) cleanUp();
});

describe.concurrent("pipeline run (CLI)", () => {
	it("exits 0 when the source answers and the body is current", async () => {
		const result = await runIngest({
			portal: { status: 200, body: LISTING_PAGE },
			newestMeeting: daysAgo(5),
		});

		expect(result.code).toBe(0);
		expect(result.summary).toContain("**Passed.**");
	}, 60_000);

	it("exits 1 when the source refuses the request, and says why on the run's page", async () => {
		const result = await runIngest({
			portal: { status: 403, body: "Forbidden" },
			newestMeeting: daysAgo(5),
		});

		expect(result.code).toBe(1);
		expect(result.summary).toContain(
			"**Failed:** 1 error (Ellettsville Town Council).",
		);
		expect(result.summary).toContain("Alerts are not emailed");
		expect(result.stdout).toMatch(/^::warning title=.*scrape failed.*403/m);
	}, 60_000);

	it("exits 1 when the source answers but the body has gone stale", async () => {
		const result = await runIngest({
			portal: { status: 200, body: LISTING_PAGE },
			newestMeeting: daysAgo(45),
		});

		expect(result.code).toBe(1);
		expect(result.stdout).toContain("processed=0 errors=0");
		expect(result.summary).toContain("No meeting from the last 30 days");
	}, 60_000);

	it("exits 0 for the paused school board without asking its site", async () => {
		const result = await runIngest({
			body: "rbb-school-board",
			portal: { status: 500, body: "" },
			newestMeeting: daysAgo(300),
		});

		expect(result.code).toBe(0);
		expect(result.requests).toBe(0);
		expect(result.summary).toContain("Paused:");
	}, 60_000);
});

async function runIngest(input: {
	body?: string;
	portal: { status: number; body: string };
	newestMeeting: string;
}) {
	const slug = input.body ?? COUNCIL;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "civic-mirror-run-"));
	const databaseUrl = `file:${path.join(dir, "test.db")}`;
	const summaryFile = path.join(dir, "summary.md");
	const portal = await startPortal(input.portal);
	cleanUps.push(() => {
		portal.server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	await seedMeeting({ databaseUrl, slug, date: input.newestMeeting });

	const args = ["run", "--body", slug, "--sources", "egov,finalsite"];
	const outcome = await execFileAsync(
		"node_modules/.bin/tsx",
		["src/pipeline/cli.ts", ...args],
		{
			env: {
				...process.env,
				DATABASE_URL: databaseUrl,
				TURSO_DATABASE_URL: databaseUrl,
				TURSO_AUTH_TOKEN: "",
				ANTHROPIC_API_KEY: "",
				GOOGLE_GENERATIVE_AI_API_KEY: "",
				RESEND_API_KEY: "",
				ALERT_EMAIL: "",
				EGOV_BASE_URL: portal.url,
				FINALSITE_BASE_URL: portal.url,
				GITHUB_ACTIONS: "true",
				GITHUB_STEP_SUMMARY: summaryFile,
			},
		},
	).then(
		({ stdout }) => ({ code: 0, stdout }),
		(error: { code?: number; stdout?: string }) => ({
			code: error.code ?? -1,
			stdout: error.stdout ?? "",
		}),
	);

	return {
		...outcome,
		summary: fs.existsSync(summaryFile)
			? fs.readFileSync(summaryFile, "utf8")
			: "",
		requests: portal.requests(),
	};
}

async function startPortal(answer: { status: number; body: string }) {
	let requests = 0;
	const server = http.createServer((_request, response) => {
		requests += 1;
		response.writeHead(answer.status, { "content-type": "text/html" });
		response.end(answer.body);
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	return {
		server,
		url: `http://127.0.0.1:${port}/`,
		requests: () => requests,
	};
}

async function seedMeeting(input: {
	databaseUrl: string;
	slug: string;
	date: string;
}) {
	const client = createClient({ url: input.databaseUrl });
	const db = drizzle(client, { schema });
	await migrate(db, { migrationsFolder: "./drizzle" });
	const body = await db
		.insert(schema.governingBodies)
		.values({ name: input.slug, slug: input.slug, type: "town" })
		.returning()
		.get();
	await db
		.insert(schema.meetings)
		.values({ bodyId: body.id, date: input.date, meetingType: "regular" })
		.run();
	client.close();
}

function daysAgo(days: number): string {
	return new Date(Date.now() - days * MS_PER_DAY).toISOString().slice(0, 10);
}
