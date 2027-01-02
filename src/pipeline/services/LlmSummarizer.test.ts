import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEDGER_FIGURE_RULE } from "#/pipeline/checks/figures.ts";
import { claudeReply, fakeClaudeApi } from "./fakeClaudeApi.ts";
import { JUDGE_INSTRUCTIONS } from "./LlmJudge.ts";
import {
	buildSummarizationPrompt,
	buildWritingPrompt,
	createLlmSummarizer,
	createLlmWriter,
	LEDGER_INSTRUCTIONS,
	WRITING_INSTRUCTIONS,
} from "./LlmSummarizer.ts";

describe("buildSummarizationPrompt", () => {
	it("presents a documents source and a transcript source each under its own label", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "MINUTES TEXT" },
				{ kind: "transcript", text: "CAPTION TEXT" },
			],
			meetingContext: "Town Council, May 27, 2025",
		});

		const documentsLabel = prompt.indexOf("DOCUMENTS");
		const minutes = prompt.indexOf("MINUTES TEXT");
		const transcriptLabel = prompt.indexOf("TRANSCRIPT");
		const captions = prompt.indexOf("CAPTION TEXT");

		expect(prompt).toContain("Town Council, May 27, 2025");
		expect(documentsLabel).toBeGreaterThan(-1);
		expect(minutes).toBeGreaterThan(documentsLabel);
		expect(transcriptLabel).toBeGreaterThan(minutes);
		expect(captions).toBeGreaterThan(transcriptLabel);
	});

	it("puts every document under the one documents label", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "AGENDA TEXT" },
				{ kind: "documents", text: "MINUTES TEXT" },
			],
			meetingContext: "Town Council, May 27, 2025",
		});

		expect(prompt.match(/DOCUMENTS/g)).toHaveLength(1);
		expect(prompt).toContain("AGENDA TEXT");
		expect(prompt).toContain("MINUTES TEXT");
	});

	it("leaves out the label of a kind that has no source", () => {
		const prompt = buildSummarizationPrompt({
			sources: [{ kind: "transcript", text: "CAPTION TEXT" }],
			meetingContext: "Town Council, May 27, 2025",
		});

		expect(prompt).toContain("TRANSCRIPT");
		expect(prompt).not.toContain("DOCUMENTS");
	});

	it("lists the recorded decisions under their own label, after the sources", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "MINUTES TEXT" },
				{ kind: "transcript", text: "CAPTION TEXT" },
			],
			meetingContext: "Town Council, November 24, 2025",
			recordedDecisions: [
				{
					title: "Resolution 38-2025 crash team grant",
					description: "Interlocal agreement for a crash investigation team",
					amount: 43900,
					originalAmount: "$43,900.00",
					status: "approved",
					confidence: 0.9,
					isRecurring: false,
				},
			],
		});

		const label = prompt.indexOf("RECORDED DECISIONS");
		const decision = prompt.indexOf(
			"Resolution 38-2025 crash team grant ($43,900.00, approved)",
		);

		expect(label).toBeGreaterThan(prompt.indexOf("CAPTION TEXT"));
		expect(decision).toBeGreaterThan(label);
	});

	it("leaves out the recorded decisions label when none are passed", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "MINUTES TEXT" },
				{ kind: "transcript", text: "CAPTION TEXT" },
			],
			meetingContext: "Town Council, November 24, 2025",
			recordedDecisions: [],
		});

		expect(prompt).not.toContain("RECORDED DECISIONS");
	});

	it("lists unread figures under their own label, by title alone", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "MINUTES TEXT" },
				{ kind: "transcript", text: "CAPTION TEXT" },
			],
			meetingContext: "Town Council, May 27, 2025",
			unreadFigures: [
				{
					title: "Paving bid award to E & B Paving",
					description: "Accepted the low bid",
					amount: 215215.1,
					originalAmount: "$215,215.10",
					status: "approved",
					confidence: 0.9,
					isRecurring: false,
				},
			],
		});

		const label = prompt.indexOf("UNREAD FIGURES");

		expect(label).toBeGreaterThan(prompt.indexOf("CAPTION TEXT"));
		expect(
			prompt.indexOf("- Paving bid award to E & B Paving\n"),
		).toBeGreaterThan(label);
		expect(prompt).not.toContain("$215,215.10");
	});

	it("leaves out the unread figures label when there are none", () => {
		const prompt = buildSummarizationPrompt({
			sources: [
				{ kind: "documents", text: "MINUTES TEXT" },
				{ kind: "transcript", text: "CAPTION TEXT" },
			],
			meetingContext: "Town Council, May 27, 2025",
			unreadFigures: [],
		});

		expect(prompt).not.toContain("UNREAD FIGURES");
	});
});

describe("the ledger prompt and the writing prompt", () => {
	// A rule about the prose changes what the ledger call returns when the two
	// share a prompt: three repeat runs on 2026-08-10 added two no-dollar hires
	// to fiscalDecisions while a writing rule named "senior hires" as mattering,
	// and three on 2026-02-02 dropped a rates resolution while another writing
	// rule restated rule 2 in shorter words. The two prompts are kept apart.
	it("is the ledger prompt from before any writing rule existed, byte for byte", () => {
		const pinned = readFileSync(
			new URL("./__fixtures__/ledger-instructions.txt", import.meta.url),
			"utf8",
		);
		expect(LEDGER_INSTRUCTIONS).toBe(pinned.trimEnd());
	});

	// The reply's shape is part of what the model reads, so a field added to it
	// changes the ledger call with its prompt untouched.
	it("asks the ledger call for the reply shape it was measured with", async () => {
		const pinned = readFileSync(
			new URL("./__fixtures__/ledger-reply-schema.json", import.meta.url),
			"utf8",
		);
		const sent = fakeClaudeApi(() =>
			claudeReply("claude-opus-5-6", {
				highlights: [],
				prose: "",
				fiscalDecisions: [],
				budgetDiscussions: [],
				sourceDisagreements: [],
			}),
		);
		await createLlmSummarizer({ modelId: "claude-opus-5-6" })({
			sources: [{ kind: "documents", text: "The council met." }],
			meetingContext: "Town Council, May 11, 2026",
		});
		expect(sent[0]?.body.output_config).toEqual(JSON.parse(pinned));
	});

	it("never asks the writing call for fiscal decisions", () => {
		expect(WRITING_INSTRUCTIONS).not.toContain("fiscalDecisions");
		expect(WRITING_INSTRUCTIONS).not.toContain("sourceDisagreements");
		expect(WRITING_INSTRUCTIONS).toContain("LEDGER");
	});

	// Example headlines in the writing rules are invented. Three repeat runs
	// on 2026-10-05 returned a worked example verbatim while it was taken from
	// that meeting's own record.
	// One town's glossary in the shared prompt glossed another body's
	// "reorganization" with Ellettsville's merger. Terms come in per body.
	it("names no body's own terms; the glossary arrives with the input", () => {
		expect(WRITING_INSTRUCTIONS).not.toContain("Richland Township");
		expect(WRITING_INSTRUCTIONS).not.toContain("Unified Development Ordinance");
		expect(WRITING_INSTRUCTIONS).toContain("GLOSSARY");
	});

	it("uses invented example figures, not ones from a stored meeting", () => {
		const examples = WRITING_INSTRUCTIONS.match(/\$\d(?:[\d,.]*\d)?/g) ?? [];
		expect(examples.length).toBeGreaterThan(0);
		for (const real of [
			"$139,775.03",
			"$29,425",
			"$52,000",
			"$200,000",
			// the 2026-02-02 scan's string, and the amount it reads as
			"$258.400.00",
			"$258,400.00",
			"$258,400",
		]) {
			expect(examples).not.toContain(real);
		}
	});
});

describe("the ledger-figure rule A1 enforces", () => {
	const occurrences = (text: string) =>
		text.split(LEDGER_FIGURE_RULE).length - 1;

	it("is stated once in the writing prompt", () => {
		expect(occurrences(WRITING_INSTRUCTIONS)).toBe(1);
	});

	it("is not overruled by a rule that ranks LEDGER's figure above the sources", () => {
		expect(WRITING_INSTRUCTIONS).not.toMatch(/outranks/);
		expect(WRITING_INSTRUCTIONS).not.toMatch(
			/LEDGER's figure[^.]*even where DOCUMENTS or TRANSCRIPT states another/,
		);
		expect(WRITING_INSTRUCTIONS).not.toMatch(/neither LEDGER nor the sources/);
	});
});

describe("buildWritingPrompt", () => {
	const input = {
		sources: [
			{ kind: "documents" as const, text: "MINUTES TEXT" },
			{ kind: "transcript" as const, text: "CAPTION TEXT" },
		],
		meetingContext: "Town Council, May 26, 2026",
	};

	it("gives the writing call the sources and the ledger, each under its label", () => {
		const prompt = buildWritingPrompt(input, [
			{
				title: "Approve bid for Milestone Contractors",
				description: "",
				amount: 139775.03,
				originalAmount: "$139,775.03",
				status: "approved",
				confidence: 0.9,
				isRecurring: false,
			},
		]);

		expect(prompt.indexOf("DOCUMENTS")).toBeLessThan(
			prompt.indexOf("MINUTES TEXT"),
		);
		expect(prompt.indexOf("TRANSCRIPT")).toBeLessThan(
			prompt.indexOf("CAPTION TEXT"),
		);
		expect(prompt.indexOf("LEDGER")).toBeGreaterThan(
			prompt.indexOf("CAPTION TEXT"),
		);
		expect(prompt).toContain(
			"- Approve bid for Milestone Contractors ($139,775.03, approved)",
		);
		expect(prompt).toContain("Town Council, May 26, 2026");
	});

	it("says so when the ledger is empty, rather than leaving the label bare", () => {
		const prompt = buildWritingPrompt(input, []);
		expect(prompt).toContain("LEDGER:\n---\n(no fiscal decisions)\n---");
	});

	it("adds a GLOSSARY block, after the ledger, when the body has one", () => {
		const prompt = buildWritingPrompt(
			{
				...input,
				glossary: [
					"UDO — the Unified Development Ordinance",
					"TIF — a tax-increment financing district",
				],
			},
			[],
		);
		expect(prompt).toContain(
			"GLOSSARY:\n---\n- UDO — the Unified Development Ordinance\n- TIF — a tax-increment financing district\n---",
		);
		expect(prompt.indexOf("GLOSSARY:")).toBeGreaterThan(
			prompt.indexOf("LEDGER:"),
		);
	});

	it("leaves the GLOSSARY block out when the body has none or an empty one", () => {
		expect(buildWritingPrompt(input, [])).not.toContain("GLOSSARY:");
		expect(buildWritingPrompt({ ...input, glossary: [] }, [])).not.toContain(
			"GLOSSARY:",
		);
	});

	it("appends a FEEDBACK block quoting each failed check, with the rule on unsourced ledger figures, only when revising", () => {
		const prompt = buildWritingPrompt(input, [], {
			feedback: [
				{
					checkId: "A1",
					quote: "It accepted a $140,000 paving bid.",
					finding: '"$140,000" is in no document or transcript',
				},
			],
			draft: {
				highlights: ["Council accepts paving bid"],
				prose: "It accepted a $140,000 paving bid.",
			},
		});
		const feedback = prompt.slice(prompt.indexOf("FEEDBACK:"));
		expect(feedback).toContain(
			'- A1: "It accepted a $140,000 paving bid." — "$140,000" is in no document or transcript',
		);
		expect(feedback).toContain(LEDGER_FIGURE_RULE);
		expect(prompt.indexOf("FEEDBACK:")).toBeGreaterThan(
			prompt.indexOf("LEDGER:"),
		);
		expect(buildWritingPrompt(input, [])).not.toContain("FEEDBACK:");
	});

	it("when revising, gives the draft the feedback is about after the FEEDBACK block, and asks for a figure that is not in a source to be left out, not recomputed", () => {
		const prompt = buildWritingPrompt(input, [], {
			feedback: [
				{
					checkId: "TRUNC",
					quote: "The council approved the paving bid for",
					finding: "the prose stops before a sentence ends",
				},
			],
			draft: {
				highlights: ["Council accepts paving bid", "Park hours change"],
				prose: "The council approved the paving bid for",
			},
		});
		const previous = prompt.slice(prompt.indexOf("PREVIOUS DRAFT:"));
		expect(prompt.indexOf("PREVIOUS DRAFT:")).toBeGreaterThan(
			prompt.indexOf("FEEDBACK:"),
		);
		expect(previous).toContain(
			"0. Council accepts paving bid\n1. Park hours change",
		);
		expect(previous).toContain("The council approved the paving bid for");
		expect(prompt).toContain(
			"If a figure's amount cannot be found there as a clear numeral, leave it out; never correct or recompute it.",
		);
		expect(buildWritingPrompt(input, [])).not.toContain("PREVIOUS DRAFT:");
	});
});

describe("the summary's model calls", () => {
	const input = {
		sources: [{ kind: "documents" as const, text: "Council met." }],
		meetingContext: "Town Council, 2026-05-25",
	};
	const written = { highlights: ["Council met"], prose: "The council met." };
	const ledger = {
		...written,
		fiscalDecisions: [],
		budgetDiscussions: [],
		sourceDisagreements: [],
	};

	/** What a call sent and warned of when the model `answering` replied. */
	async function sentBy(
		call: () => Promise<unknown>,
		{
			answering,
			reply,
			usage,
		}: { answering: string; reply: unknown; usage?: Record<string, unknown> },
	) {
		const sent = fakeClaudeApi(() => claudeReply(answering, reply, usage));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const result = await call();
		return {
			bodies: sent.map((request) => request.body),
			result,
			warned: warn.mock.calls.flat().join("\n"),
		};
	}

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	const config = { modelId: "claude-opus-5-6" };
	const revision = {
		feedback: [
			{
				checkId: "TRUNC" as const,
				quote: "The council met to",
				finding: "the prose stops before a sentence ends",
			},
		],
		draft: { highlights: ["Council met"], prose: "The council met to" },
	};
	const calls = [
		{
			name: "ledger",
			title: "ledger",
			call: () => createLlmSummarizer(config)(input),
			prompt: buildSummarizationPrompt(input),
			instructions: LEDGER_INSTRUCTIONS,
			reply: ledger,
		},
		{
			name: "writer",
			title: "writer",
			call: () => createLlmWriter(config)({ input, ledger: [] }),
			prompt: buildWritingPrompt(input, []),
			instructions: WRITING_INSTRUCTIONS,
			reply: written,
		},
		{
			name: "writer",
			title: "revising writer",
			call: () => createLlmWriter(config)({ input, ledger: [], revision }),
			prompt: buildWritingPrompt(input, [], revision),
			instructions: WRITING_INSTRUCTIONS,
			reply: written,
		},
	];

	it.each(
		calls,
	)("sends the $title call to the Claude model named, with its instructions and prompt, thinking at a set effort and with no temperature", async ({
		call,
		prompt,
		instructions,
		reply,
	}) => {
		const { bodies, result, warned } = await sentBy(call, {
			answering: "claude-opus-5-6",
			reply,
		});
		expect(result).toMatchObject(written);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({
			model: "claude-opus-5-6",
			system: [{ type: "text", text: instructions }],
			messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
			output_config: { effort: "medium" },
			thinking: { type: "adaptive" },
		});
		expect(bodies[0]).not.toHaveProperty("temperature");
		expect(warned).toBe("");
	});

	it("sends a revision the feedback and the draft it is about", async () => {
		const { bodies } = await sentBy(
			() => createLlmWriter(config)({ input, ledger: [], revision }),
			{ answering: "claude-opus-5-6", reply: written },
		);
		const sent = JSON.stringify(bodies[0]?.messages);
		expect(sent).toContain("the prose stops before a sentence ends");
		expect(sent).toContain("YOUR PREVIOUS DRAFT");
		expect(sent).toContain("The council met to");
	});

	it("leaves out of a decision the fields the model answered null", async () => {
		const decision = {
			title: "Paving bid",
			description: "Paving",
			amount: 212400,
			originalAmount: "$212,400",
			status: "approved",
			confidence: 0.95,
			isRecurring: false,
		};
		const { result } = await sentBy(() => createLlmSummarizer(config)(input), {
			answering: "claude-opus-5-6",
			reply: {
				...ledger,
				fiscalDecisions: [
					{
						...decision,
						budgetCategory: null,
						voteRecord: null,
						vendor: "E & B Paving",
						fundingSource: null,
						ordinanceNumber: null,
					},
				],
			},
		});
		expect(result).toEqual({
			...ledger,
			fiscalDecisions: [{ ...decision, vendor: "E & B Paving" }],
		});
	});

	it("records the writing call's finish reason and token counts, thinking included", async () => {
		const write = () => createLlmWriter(config)({ input, ledger: [] });
		const { result } = await sentBy(write, {
			answering: "claude-opus-5-6",
			reply: written,
			usage: {
				input_tokens: 1500,
				output_tokens: 320,
				output_tokens_details: { thinking_tokens: 40 },
			},
		});
		expect(result).toEqual({
			...written,
			finishReason: "stop",
			usage: { inputTokens: 1500, outputTokens: 320, reasoningTokens: 40 },
		});
	});

	it("records a thinking count the API did not report as null", async () => {
		const { result } = await sentBy(
			() => createLlmWriter(config)({ input, ledger: [] }),
			{ answering: "claude-opus-5-6", reply: written },
		);
		expect(result).toMatchObject({ usage: { reasoningTokens: null } });
	});

	it.each(
		calls,
	)("keeps the $title call's reply but warns when another model answers", async ({
		name,
		call,
		reply,
	}) => {
		const { result, warned } = await sentBy(call, {
			answering: "claude-haiku-5-5",
			reply,
		});
		expect(result).toMatchObject(written);
		expect(warned).toBe(
			`[${name}] asked for claude-opus-5-6, but claude-haiku-5-5 answered`,
		);
	});
});

describe("the line between a fair inference and an opinion", () => {
	it("is given to the writer in the judge's words, under rule 13", () => {
		const line = JUDGE_INSTRUCTIONS.match(
			/A plain inference .*?improve efficiency"\)\./,
		)?.[0];
		expect(line).toBeDefined();
		const rule13 =
			WRITING_INSTRUCTIONS.split("\n").find((each) => each.startsWith("13.")) ??
			"";
		expect(rule13).toContain(line);
	});
});
