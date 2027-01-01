import { describe, expect, it } from "vitest";
import type { Official } from "#/pipeline/officials/types.ts";
import type { LabelledSource } from "#/pipeline/sources.ts";
import {
	describeRowFinding,
	describeRowNote,
	type MeetingRows,
	namesInRows,
	withoutResidentNames,
} from "./rowNames.ts";
import type { CheckContext } from "./types.ts";

/** Minutes whose public-comment section names invented residents. */
const MINUTES = [
	"Old Business",
	"Town Manager Bo Reed reported on the move.",
	"Dan Lovelace asked for a rezone.",
	"Privilege of the Floor",
	"Ada Lovelace, 12 Elm Street, asked about flooding on Elm Street.",
	"Supervisor Comments",
	"The supervisors had nothing to add.",
].join("\n");

/** A document whose public-comment section cannot be read, naming one person. */
const AGENDA = "Agenda\nHire Cy Palmer as a planner.";

function contextOf(
	sources: LabelledSource[] = [{ kind: "documents", text: MINUTES }],
	officials: readonly Official[] = [],
): CheckContext {
	return {
		input: { sources, meetingContext: "Town Council, May 27, 2025" },
		ledger: [],
		officials,
	};
}

const WITH_AGENDA = contextOf([
	{ kind: "documents", text: MINUTES },
	{ kind: "documents", text: AGENDA },
]);

type LedgerRow = MeetingRows["ledger"][number];

function ledgerRow(over: Partial<LedgerRow> = {}): LedgerRow {
	return {
		title: "Drainage work on Elm Street",
		description: "Approved the drainage work.",
		amount: 1200,
		originalAmount: "$1,200.00",
		status: "approved",
		confidence: 0.9,
		isRecurring: false,
		...over,
	};
}

function rowsOf(over: Partial<MeetingRows>): MeetingRows {
	return {
		ledger: [],
		budgetDiscussions: [],
		sourceDisagreements: [],
		...over,
	};
}

describe("withoutResidentNames on a known public commenter", () => {
	it("replaces the name in a ledger row, a budget discussion and a source disagreement", () => {
		const { rows } = withoutResidentNames(
			rowsOf({
				ledger: [
					ledgerRow({
						title: "Refund to Ada Lovelace",
						description: "Ada Lovelace asked for the refund.",
						fundingSource: "Fee paid by Mr. Lovelace",
					}),
				],
				budgetDiscussions: [
					{
						topic: "Flooding raised by Ada Lovelace",
						estimatedAmount: 500,
						notes: "The council heard resident Ada Lovelace.",
					},
				],
				sourceDisagreements: [
					{
						topic: "Fine for Ada Lovelace's fence",
						documentsSay: "$50",
						transcriptSays: "$15",
					},
				],
			}),
			contextOf(),
		);

		expect(rows).toEqual({
			ledger: [
				ledgerRow({
					title: "Refund to a resident",
					description: "A resident asked for the refund.",
					fundingSource: "Fee paid by a resident",
				}),
			],
			budgetDiscussions: [
				{
					topic: "Flooding raised by a resident",
					estimatedAmount: 500,
					notes: "The council heard a resident.",
				},
			],
			sourceDisagreements: [
				{
					topic: "Fine for a resident's fence",
					documentsSay: "$50",
					transcriptSays: "$15",
				},
			],
		});
	});
});

/** The rows after cleaning, and each note as "place: action". */
function cleaned(over: Partial<MeetingRows>, ctx = contextOf()) {
	const { rows, notes } = withoutResidentNames(rowsOf(over), ctx);
	return {
		rows,
		notes: notes.map((n) => `${n.kind} ${n.number}, ${n.field}: ${n.action}`),
		lines: notes.map(describeRowNote).join("\n"),
	};
}

const discussion = (topic: string, notes?: string) => ({
	budgetDiscussions: [
		{ topic, estimatedAmount: 500, ...(notes === undefined ? {} : { notes }) },
	],
});

describe("withoutResidentNames on how a resident is written", () => {
	it.each([
		"Paid",
		"Hire",
		"Pay",
		"Contract",
	])("finds a resident written right after the capitalised word %s", (word) => {
		const { rows, notes } = cleaned({
			ledger: [ledgerRow({ title: `${word} Ada Lovelace for a drain` })],
		});
		expect(rows.ledger[0]?.title).toBe(`${word} a resident for a drain`);
		expect(notes).toEqual(["ledger row 1, title: replaced"]);
	});

	it("finds a resident written only in capitals", () => {
		const { rows } = cleaned(discussion("Drains", "Raised by ADA LOVELACE."));
		expect(rows.budgetDiscussions[0]?.notes).toBe("Raised by a resident.");
	});

	it("replaces a resident the minutes write with a middle initial", () => {
		const { rows } = cleaned(
			discussion("Drains", "Ada Lovelace and Ada B. Lovelace asked."),
			contextOf([
				{
					kind: "documents",
					text: MINUTES.replace("Ada Lovelace,", "Ada B. Lovelace,"),
				},
			]),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe(
			"A resident and a resident asked.",
		);
	});

	it.each([
		[
			"Ada Lovelace asked. Then Ada Lovelace left.",
			"A resident asked. Then a resident left.",
		],
		["Mrs. Lovelace asked for a drain.", "A resident asked for a drain."],
		[
			"Raised by the resident Ada Lovelace Jr. in May.",
			"Raised by a resident in May.",
		],
		[
			"Raised by ADA LOVELACE and Ada Lovelace.",
			"Raised by a resident and a resident.",
		],
	])("writes %j as %j", (notes, expected) => {
		const { rows } = cleaned(discussion("Drains", notes));
		expect(rows.budgetDiscussions[0]?.notes).toBe(expected);
	});

	it("leaves an official who spoke at public comment named", () => {
		const row = discussion("Drains", "Ada Lovelace asked for a drain.");
		const official: Official = {
			name: "Ada Lovelace",
			variants: [],
			role: "Town Council member",
			served: { from: "2024-01-01", to: null },
		};
		const { rows, notes } = cleaned(row, contextOf(undefined, [official]));
		expect(rows).toEqual(rowsOf(row));
		expect(notes).toEqual([]);
	});

	it("leaves someone the minutes name only outside public comment, surname shared or not", () => {
		const row = discussion("Rezone for Dan Lovelace", "Bo Reed agreed.");
		expect(cleaned(row)).toEqual({ rows: rowsOf(row), notes: [], lines: "" });
	});

	it("replaces the resident and keeps the applicant who shares the surname", () => {
		const { rows } = cleaned(
			discussion("Drains", "Mr. Lovelace asked Dan Lovelace to wait."),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe(
			"A resident asked Dan Lovelace to wait.",
		);
	});
});

/** Minutes whose public-comment section is the one line or lines given. */
function commentedAs(entry: string): CheckContext {
	const text = ["Privilege of the Floor", entry, "Supervisor Comments"];
	return contextOf([{ kind: "documents", text: text.join("\n") }]);
}

describe("withoutResidentNames on how the minutes write a commenter", () => {
	it.each([
		[
			"wraps the name",
			"A drain was raised by one Ada\nLovelace asked about it.",
		],
		["wraps the entry's name", "Ada\nLovelace, 12 Elm Street, asked about it."],
		["writes the name in capitals", "ADA LOVELACE asked about flooding."],
		["wraps a name in capitals", "ADA\nLOVELACE asked about flooding."],
	])("replaces a commenter where public comment %s", (_how, entry) => {
		const { rows } = cleaned(
			{
				ledger: [
					ledgerRow({
						title: "Paid Ada Lovelace for drain",
						description: "Reimburse ADA LOVELACE for a mailbox.",
					}),
				],
			},
			commentedAs(entry),
		);
		expect(rows.ledger[0]).toMatchObject({
			title: "Paid a resident for drain",
			description: "Reimburse a resident for a mailbox.",
		});
	});

	it("replaces a commenter written by surname in capitals after an honorific", () => {
		const { rows } = cleaned(
			discussion("Drains", "Mr. Lovelace wants a drain."),
			commentedAs("MR. LOVELACE asked about flooding."),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe("A resident wants a drain.");
	});

	it("keeps an apostrophe's capital in a name read from capitals", () => {
		const { rows } = cleaned(
			discussion("Drains", "Paid Ada O'Brien."),
			commentedAs("ADA O'BRIEN asked about flooding."),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe("Paid a resident.");
	});

	it.each([
		["an agency in capitals", "INDOT asked for a study."],
		[
			"capitals that are not a speaker's",
			"A letter about ADA LOVELACE was read.",
		],
	])("reads no commenter in %s", (_what, entry) => {
		const row = discussion("Drains", "INDOT and Ada Lovelace agreed.");
		expect(cleaned(row, commentedAs(entry)).lines).not.toContain("replaced");
	});
});

describe("withoutResidentNames when part of a resident's name is left", () => {
	const LEFT = "Ada Lovelace asked about the Lovelace drain.";

	it("gives a ledger title its category and the description a neutral line, and keeps the row and its amount", () => {
		const { rows, notes } = cleaned({
			ledger: [
				ledgerRow({
					title: LEFT,
					description: LEFT,
					fundingSource: LEFT,
					budgetCategory: "Stormwater",
				}),
			],
		});
		expect(rows.ledger).toEqual([
			ledgerRow({
				title: "Stormwater",
				description:
					"The description was left out because it named a resident.",
				budgetCategory: "Stormwater",
			}),
		]);
		expect(notes).toEqual([
			"ledger row 1, title: neutral-text",
			"ledger row 1, description: neutral-text",
			"ledger row 1, funding source: field-left-out",
		]);
	});

	it("gives a ledger title a neutral one when there is no category to fall back to", () => {
		const { rows } = cleaned({
			ledger: [
				ledgerRow({ title: LEFT }),
				ledgerRow({ title: LEFT, budgetCategory: LEFT }),
			],
		});
		expect(rows.ledger.map(({ title }) => title)).toEqual([
			"Item voted on",
			"Item voted on",
		]);
	});

	it.each([
		"",
		"  ",
	])("gives a ledger title a neutral one when the category is the blank %j", (budgetCategory) => {
		const { rows } = cleaned({
			ledger: [ledgerRow({ title: LEFT, budgetCategory })],
		});
		expect(rows.ledger).toEqual([
			ledgerRow({
				title: "Item voted on",
				budgetCategory,
			}),
		]);
	});

	it("gives a ledger title a one-letter category, which is not blank", () => {
		const { rows } = cleaned({
			ledger: [ledgerRow({ title: LEFT, budgetCategory: "A" })],
		});
		expect(rows.ledger[0]?.title).toBe("A");
	});

	it("finds a surname in one field that only another field gives in full", () => {
		const { rows, notes } = cleaned(
			discussion("The Lovelace drain", "Ada Lovelace asked for it."),
		);
		expect(rows.budgetDiscussions).toEqual([]);
		expect(notes).toEqual(["budget discussion 1, topic: row-left-out"]);
	});

	it("leaves out a budget discussion's notes and keeps its topic and amount", () => {
		const { rows, notes } = cleaned(discussion("Drains", LEFT));
		expect(rows.budgetDiscussions).toEqual([
			{ topic: "Drains", estimatedAmount: 500 },
		]);
		expect(notes).toEqual(["budget discussion 1, notes: field-left-out"]);
	});

	it("leaves out a source disagreement", () => {
		const { rows, notes } = cleaned({
			sourceDisagreements: [
				{ topic: "Drain", documentsSay: LEFT, transcriptSays: "$5" },
			],
		});
		expect(rows.sourceDisagreements).toEqual([]);
		expect(notes).toEqual([
			"source disagreement 1, documents' side: row-left-out",
		]);
	});
});

describe("withoutResidentNames on an unidentified name with a resident's surname", () => {
	it("treats the surname as part of the resident's name", () => {
		const { rows } = cleaned(
			{
				ledger: [
					ledgerRow({
						description: "Ada Lovelace asked for Adah Lovelace's refund.",
					}),
				],
			},
			WITH_AGENDA,
		);
		expect(rows.ledger[0]?.description).toBe(
			"The description was left out because it named a resident.",
		);
	});
});

describe("withoutResidentNames on a name code cannot identify", () => {
	it("leaves out a budget discussion's notes and keeps its topic and amount", () => {
		const { rows, notes } = cleaned(
			discussion("Planner", "Cy Palmer would start in May."),
			WITH_AGENDA,
		);
		expect(rows.budgetDiscussions).toEqual([
			{ topic: "Planner", estimatedAmount: 500 },
		]);
		expect(notes).toEqual(["budget discussion 1, notes: field-left-out"]);
	});

	it("leaves out the whole budget discussion when its topic names them, and keeps the others", () => {
		const { rows, notes } = cleaned(
			{
				budgetDiscussions: [
					{ topic: "Hiring Cy Palmer", notes: "In May." },
					{ topic: "Road salt", notes: "In June." },
				],
			},
			WITH_AGENDA,
		);
		expect(rows.budgetDiscussions).toEqual([
			{ topic: "Road salt", notes: "In June." },
		]);
		expect(notes).toEqual(["budget discussion 1, topic: row-left-out"]);
	});

	it.each([
		"topic",
		"documentsSay",
		"transcriptSays",
	] as const)("leaves out a source disagreement whose %s names them, and keeps the others", (field) => {
		const plain = {
			topic: "Paving bid",
			documentsSay: "$5",
			transcriptSays: "$6",
		};
		const { rows, notes } = cleaned(
			{ sourceDisagreements: [{ ...plain, [field]: "Cy Palmer" }, plain] },
			WITH_AGENDA,
		);
		expect(rows.sourceDisagreements).toEqual([plain]);
		expect(notes).toHaveLength(1);
	});

	it("publishes a ledger row unchanged and notes each field that names them", () => {
		const row = ledgerRow({
			title: "Hire Cy Palmer",
			description: "Cy Palmer starts in May.",
			vendor: "Cy Palmer",
		});
		const { rows, notes } = cleaned({ ledger: [row] }, WITH_AGENDA);
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: unidentified-kept",
			"ledger row 1, description: unidentified-kept",
			"ledger row 1, vendor: unidentified-kept",
		]);
	});

	it("keeps an unidentified name beside a resident who only shares a first name", () => {
		const { rows } = cleaned(
			{
				ledger: [
					ledgerRow({ description: "Ada Lovelace asked about Ada Palmer." }),
				],
			},
			WITH_AGENDA,
		);
		expect(rows.ledger[0]?.description).toBe(
			"A resident asked about Ada Palmer.",
		);
	});
});

describe("withoutResidentNames on a commenter who is the row's vendor", () => {
	it("keeps them named in that row and notes it", () => {
		const row = ledgerRow({
			title: "Drain bid from Ada Lovelace",
			vendor: "Ada Lovelace",
		});
		const { rows, notes } = cleaned({ ledger: [row] });
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: vendor-kept",
			"ledger row 1, vendor: vendor-kept",
		]);
	});

	it("replaces them in a row where someone else is the vendor", () => {
		const { rows, notes } = cleaned({
			ledger: [
				ledgerRow({
					description: "Ada Lovelace asked Lovelace Paving LLC for the work.",
					vendor: "Lovelace Paving LLC",
				}),
			],
		});
		expect(rows.ledger[0]).toMatchObject({
			description: "A resident asked Lovelace Paving LLC for the work.",
			vendor: "Lovelace Paving LLC",
		});
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});
});

describe.each([
	"",
	"   ",
])("withoutResidentNames on a ledger row whose vendor is %j", (vendor) => {
	it("still catches the part of a commenter's name left after replacing", () => {
		const row = ledgerRow({
			description: "Ada Lovelace asked about the Lovelace drain.",
			vendor,
		});
		const { rows, notes } = cleaned({ ledger: [row] });
		expect(rows.ledger[0]?.description).toBe(
			"The description was left out because it named a resident.",
		);
		expect(notes).toEqual(["ledger row 1, description: neutral-text"]);
	});

	it("still catches their surname written alone", () => {
		const row = ledgerRow({ description: "The Lovelace drain.", vendor });
		const { rows, notes } = cleaned({ ledger: [row] });
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
	});

	it("only replaces the name where no part of it is left", () => {
		const row = ledgerRow({
			description: "Ada Lovelace asked about the drain.",
			vendor,
		});
		const { rows, notes } = cleaned({ ledger: [row] });
		expect(rows.ledger[0]?.description).toBe(
			"A resident asked about the drain.",
		);
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});
});

describe("what a note prints", () => {
	it("says the row, the field and what was done, and never a name", () => {
		const { lines } = cleaned(
			{
				ledger: [ledgerRow({ title: "Hiring of Cy Palmer" })],
				budgetDiscussions: [
					{ topic: "Drains", notes: "Ada Lovelace, or LOVELACE, asked." },
				],
				sourceDisagreements: [
					{
						topic: "Cy Palmer's pay",
						documentsSay: "$5",
						transcriptSays: "$6",
					},
				],
			},
			WITH_AGENDA,
		);
		expect(lines).toBe(
			[
				'ledger row 1, title: kept: code cannot tell who a name is: "Hiring of [name]"',
				'budget discussion 1, notes: left out, since it names someone who may be a resident: "[name], or [name], asked."',
				'source disagreement 1, topic: the whole row was left out, since it names someone who may be a resident: "[name]\'s pay"',
			].join("\n"),
		);
	});
});

describe("what a line prints of a commenter the field was not read as naming", () => {
	it.each([
		[
			"Cy Palmer will mow the Lovelace property.",
			"[name] will mow the [name] property.",
		],
		[
			"Hire Cy Palmer after Lovelace's complaint.",
			"[name] after [name]'s complaint.",
		],
	])("blanks them in a note and a finding on %j", (description, quote) => {
		const rows = rowsOf({ ledger: [ledgerRow({ description })] });
		const { notes } = withoutResidentNames(rows, WITH_AGENDA);
		expect(notes.map(describeRowNote)).toEqual([
			`ledger row 1, description: kept: code cannot tell who a name is: "${quote}"`,
		]);
		expect(namesInRows(rows, WITH_AGENDA).map(describeRowFinding)).toEqual([
			`ledger row 1, description: a name is on no officials list and code cannot tell who it is: "${quote}"`,
		]);
	});

	it("leaves a longer word that starts like their name", () => {
		const { lines } = cleaned(
			{
				ledger: [
					ledgerRow({ description: "Cy Palmer will mow Lovelaceville." }),
				],
			},
			WITH_AGENDA,
		);
		expect(lines).toBe(
			'ledger row 1, description: kept: code cannot tell who a name is: "[name] will mow Lovelaceville."',
		);
	});
});

describe("withoutResidentNames on a public-comment name that is not a speaker's", () => {
	const commentOf = (...lines: string[]) =>
		contextOf([
			{
				kind: "documents",
				text: ["Privilege of the Floor", ...lines, "Supervisor Comments"].join(
					"\n",
				),
			},
		]);

	it.each([
		["Lantern Lane", "Ada Lovelace, 12 Lantern Lane, asked about flooding."],
		["Karst Greenway", "Ada Lovelace asked about the Karst Greenway repairs."],
		["Duke Realty", "Ada Lovelace thanked the crew and Duke Realty."],
		["Cedar Bluffs", "Ada Lovelace asked why Cedar Bluffs was chosen."],
		["Karst Greenway", "A neighbor of the Karst Greenway said it floods."],
		[
			"Karst Greenway",
			"Ada Lovelace asked about the drain on the\nKarst Greenway.",
		],
	])("leaves %s in a ledger row, listed", (name, minutes) => {
		const row = ledgerRow({
			title: `${name} repairs`,
			description: `Approved work for ${name}.`,
		});
		const { rows, notes } = cleaned({ ledger: [row] }, commentOf(minutes));
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: unidentified-kept",
			"ledger row 1, description: unidentified-kept",
		]);
	});

	it.each([
		"Ada Lovelace, 12 Lantern Lane, was worried.",
		"Resident Ada Lovelace was worried.",
		"The floor opened.\nMs. Ada Lovelace was worried.",
		"The chair recognized Ada Lovelace, 12 Lantern Lane, who asked about it.",
		"Then Ada Lovelace spoke.",
		"Then Ada Lovelace said it floods.",
		"Then Mr. Lovelace asked about it.",
	])("replaces a speaker written as %j", (minutes) => {
		const { rows } = cleaned(
			discussion("Drains", "Ada Lovelace wants a drain."),
			commentOf(minutes),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe("A resident wants a drain.");
	});

	it("reads the first line under a qualified heading as opening an entry", () => {
		const { rows } = cleaned(
			discussion("Drains", "Ada Lovelace wants a drain."),
			contextOf([
				{
					kind: "documents",
					text: [
						"Public Comments",
						"Three residents spoke.",
						"New Business",
						"Public Comment - Agenda Items",
						"Ada Lovelace was worried.",
					].join("\n"),
				},
			]),
		);
		expect(rows.budgetDiscussions[0]?.notes).toBe("A resident wants a drain.");
	});
});

describe("withoutResidentNames on a commenter's surname alone", () => {
	const ALONE = "Concerns from Lovelace about drains";

	it("keeps a ledger row unchanged and lists it", () => {
		const row = ledgerRow({
			title: "Easement on the Lovelace property",
			description: "Approved the LOVELACE refund.",
		});
		const { rows, notes, lines } = cleaned({ ledger: [row] });
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: unidentified-kept",
			"ledger row 1, description: unidentified-kept",
		]);
		expect(lines).not.toMatch(/lovelace/i);
		expect(namesInRows(rowsOf({ ledger: [row] }), contextOf())).toHaveLength(2);
	});

	it("leaves out a discussion's notes, the row when the topic has it, and a disagreement", () => {
		const { rows } = cleaned({
			budgetDiscussions: [
				{ topic: "Drains", notes: ALONE },
				{ topic: "The Lovelace drain" },
			],
			sourceDisagreements: [
				{ topic: "Drain", documentsSay: ALONE, transcriptSays: "$5" },
			],
		});
		expect(rows.budgetDiscussions).toEqual([{ topic: "Drains" }]);
		expect(rows.sourceDisagreements).toEqual([]);
	});

	it.each([
		["another person's full name", "Rezone for Dan Lovelace", undefined],
		["the vendor's name", "Work by Lovelace Paving", "Lovelace Paving LLC"],
		["a longer word", "Work in Lovelaceville", undefined],
		["a first name alone", "The Ada ramp", undefined],
	])("passes the surname in %s", (_what, description, vendor) => {
		const row = ledgerRow({
			description,
			...(vendor === undefined ? {} : { vendor }),
		});
		expect(namesInRows(rowsOf({ ledger: [row] }), contextOf())).toEqual([]);
	});

	it("passes a surname an official shares", () => {
		const official: Official = {
			name: "Grace Lovelace",
			variants: [],
			role: "Town Council member",
			served: { from: "2024-01-01", to: null },
		};
		const row = discussion("Drains", ALONE);
		expect(cleaned(row, contextOf(undefined, [official]))).toEqual({
			rows: rowsOf(row),
			notes: [],
			lines: "",
		});
	});
});

describe("namesInRows", () => {
	it("finds each row and field that names someone, and passes the rest", () => {
		const found = namesInRows(
			rowsOf({
				ledger: [
					ledgerRow(),
					ledgerRow({
						description: "Paid Ada Lovelace.",
						title: "Hire Cy Palmer",
					}),
					ledgerRow({ vendor: "Ada Lovelace" }),
				],
				budgetDiscussions: [
					{ topic: "Salt" },
					{ topic: "Drains", notes: "Ada Lovelace asked." },
				],
				sourceDisagreements: [
					{
						topic: "Pay",
						documentsSay: "Cy Palmer",
						transcriptSays: "Ada Lovelace",
					},
				],
			}),
			WITH_AGENDA,
		);
		expect(
			found.map((f) => `${f.kind} ${f.number}, ${f.field}: ${f.names}`),
		).toEqual([
			"ledger row 2, title: unidentified",
			"ledger row 2, description: resident",
			"ledger row 3, vendor: vendor",
			"budget discussion 2, notes: resident",
			"source disagreement 1, documents' side: unidentified",
			"source disagreement 1, transcript's side: resident",
		]);
	});
});

describe("withoutResidentNames on a surname with a lowercase particle", () => {
	const spoke = (line: string) =>
		contextOf([
			{
				kind: "documents",
				text: ["Privilege of the Floor", line, "Supervisor Comments"].join(
					"\n",
				),
			},
		]);

	it.each([
		"Ada van Buren asked about flooding.",
		"Ada van Buren spoke about flooding.",
		"ADA VAN BUREN spoke about flooding.",
	])("replaces the whole name when the minutes write %s", (line) => {
		const { rows } = withoutResidentNames(
			rowsOf({
				ledger: [
					ledgerRow({
						title: "Refund to Ada van Buren",
						description: "Ada van Buren asked.",
					}),
				],
			}),
			spoke(line),
		);

		expect(rows.ledger[0]?.title).toBe("Refund to a resident");
		expect(rows.ledger[0]?.description).toBe("A resident asked.");
	});

	it("leaves the particle's word alone where the row writes it as a word", () => {
		const { rows } = withoutResidentNames(
			rowsOf({
				ledger: [ledgerRow({ description: "A van for Ada van Buren." })],
			}),
			spoke("Ada van Buren spoke about flooding."),
		);

		expect(rows.ledger[0]?.description).toBe("A van for a resident.");
	});
});

describe("withoutResidentNames on a commenter whose surname is a record word", () => {
	const ctx = (entry: string) =>
		contextOf([
			{
				kind: "documents",
				text: MINUTES.replace(
					"Supervisor Comments",
					`${entry}\nSupervisor Comments`,
				),
			},
		]);

	it.each([
		"Mary Ann Lease asked about flooding.",
		"Mary Ann Lease, 14 Elm Street, asked about flooding.",
		"MARY ANN LEASE: flooding.",
		"Mary Ann Lease spoke about flooding.",
	])("replaces the whole name where the minutes write %j", (entry) => {
		const { rows, lines } = cleaned(
			{
				ledger: [ledgerRow({ title: "Refund to Mary Ann Lease" })],
				...discussion("Drains", "Raised by Mary Ann."),
			},
			ctx(entry),
		);

		expect(rows.ledger[0]?.title).toBe("Refund to a resident");
		expect(rows.budgetDiscussions[0]?.notes).toBe("Raised by a resident.");
		expect(lines).not.toContain("Lease");
	});

	it("leaves a record word that follows a commenter's name in a row", () => {
		const { rows } = cleaned({
			ledger: [ledgerRow({ title: "Refund of Ada Lovelace Payment" })],
		});

		expect(rows.ledger[0]?.title).toBe("Refund of a resident Payment");
	});
});

describe("withoutResidentNames on a couple who share a surname", () => {
	const ctx = (entry: string) =>
		contextOf([
			{
				kind: "documents",
				text: MINUTES.replace(
					"Supervisor Comments",
					`${entry}\nSupervisor Comments`,
				),
			},
		]);

	it.each([
		"Cora and Dan Lovelace spoke about the easement.",
		"Cora & Dan Lovelace spoke about the easement.",
		"CORA AND DAN LOVELACE: the easement.",
		"Residents Cora and\nDan Lovelace spoke about the easement.",
	])("leaves no first name behind where the minutes write %j", (entry) => {
		const { rows, lines } = cleaned(
			{
				ledger: [
					ledgerRow({
						title: "Easement from Cora and Dan Lovelace",
						description: "Easement from Cora and Dan Lovelace.",
					}),
				],
				...discussion("Drains", "Cora and Dan Lovelace asked."),
			},
			ctx(entry),
		);

		expect(rows.ledger[0]?.title).toBe("Item voted on");
		expect(rows.ledger[0]?.description).toBe(
			"The description was left out because it named a resident.",
		);
		expect(rows.ledger[0]?.amount).toBe(1200);
		expect(rows.budgetDiscussions[0]?.notes).toBeUndefined();
		expect(lines).not.toContain("Cora");
	});

	it("takes no surname before the and as a first name", () => {
		const entry =
			"Staff met Cy Reed and Dan Lovelace spoke about the easement.";
		const row = discussion("Drains", "Dan Lovelace met the Reed family.");
		const { rows } = cleaned(row, ctx(entry));

		expect(rows.budgetDiscussions[0]?.notes).toBe(
			"A resident met the Reed family.",
		);
	});
});

describe("withoutResidentNames on a resident written with initials", () => {
	const description = (text: string) =>
		cleaned({ ledger: [ledgerRow({ description: text })] }).rows.ledger[0]
			?.description;

	it("replaces the initials along with the name", () => {
		expect(description("Easement from A. Lovelace and Ms. Lovelace.")).toBe(
			"Easement from a resident and a resident.",
		);
		expect(description("A. B. Lovelace asked. Ms. Lovelace agreed.")).toBe(
			"A resident asked. A resident agreed.",
		);
		expect(description("Easement from Mr. A. Lovelace and Ms. Lovelace.")).toBe(
			"Easement from a resident and a resident.",
		);
	});

	it("keeps a lowercase abbreviation before the name", () => {
		expect(description("Heard at 7 p.m. Ms. Lovelace asked.")).toBe(
			"Heard at 7 p.m. A resident asked.",
		);
		expect(description("Heard at 7 p.m. Lovelace and Ms. Lovelace.")).toBe(
			"Heard at 7 p.m. A resident and a resident.",
		);
	});
});

describe("withoutResidentNames on a name written only in capitals", () => {
	it("leaves every row as it is when they never spoke at public comment", () => {
		const rows = rowsOf({
			ledger: [ledgerRow({ description: "Refund for CY PALMER." })],
			...discussion("Planner", "CY PALMER would start in May."),
			sourceDisagreements: [
				{ topic: "Pay", documentsSay: "CY PALMER", transcriptSays: "$5" },
			],
		});

		expect(cleaned(rows, WITH_AGENDA)).toEqual({ rows, notes: [], lines: "" });
	});

	it.each([
		"INDOT",
		"MVH FUND",
		"ACCOUNTS PAYABLE VOUCHERS",
		"CULVERT PIPE",
	])("passes %s, as the record prints it", (printed) => {
		const ctx = contextOf([
			{ kind: "documents", text: MINUTES },
			{ kind: "documents", text: `${AGENDA}\n${printed}` },
		]);
		const rows = rowsOf({
			ledger: [ledgerRow({ title: printed, description: printed })],
			...discussion(printed, printed),
		});

		expect(cleaned(rows, ctx)).toEqual({ rows, notes: [], lines: "" });
		expect(namesInRows(rows, ctx)).toEqual([]);
	});
});

describe.each([
	"a",
	"e",
	"Love",
])("withoutResidentNames on a ledger row whose short vendor is %j", (vendor) => {
	it("still catches the part of a commenter's name left after replacing", () => {
		const row = ledgerRow({
			description: "Ada Lovelace asked about the Lovelace drain.",
			vendor,
		});
		const { rows, notes } = cleaned({ ledger: [row] });
		expect(rows.ledger[0]?.description).toBe(
			"The description was left out because it named a resident.",
		);
		expect(notes).toEqual(["ledger row 1, description: neutral-text"]);
	});

	it("still catches their surname written alone", () => {
		const row = ledgerRow({ description: "The Lovelace drain.", vendor });
		const { notes } = cleaned({ ledger: [row] });
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
	});

	it("only replaces the name where no part of it is left", () => {
		const row = ledgerRow({
			description: "Ada Lovelace asked about the drain.",
			vendor,
		});
		const { notes } = cleaned({ ledger: [row] });
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});
});

describe("withoutResidentNames on a speaker written by an honorific and a particle", () => {
	const title = (line: string, written: string) =>
		withoutResidentNames(
			rowsOf({ ledger: [ledgerRow({ title: written })] }),
			contextOf([
				{
					kind: "documents",
					text: ["Privilege of the Floor", line, "Supervisor Comments"].join(
						"\n",
					),
				},
			]),
		).rows.ledger[0]?.title;

	it.each([
		"Mr. van Buren spoke.",
		"Mr. van Buren, 12 Elm Street, asked about flooding.",
	])("replaces the whole name where the minutes write %j", (line) => {
		expect(title(line, "Refund to Ada van Buren")).toBe("Refund to a resident");
	});

	it("keeps the name of someone without the particle's surname", () => {
		expect(title("Mr. van Buren spoke.", "Refund to Bo Reed")).toBe(
			"Refund to Bo Reed",
		);
	});
});

describe("withoutResidentNames on a list of speakers", () => {
	const listOf = (...lines: string[]) =>
		contextOf([
			{
				kind: "documents",
				text: ["Privilege of the Floor", ...lines, "Supervisor Comments"].join(
					"\n",
				),
			},
		]);
	const refundTo = (name: string) =>
		ledgerRow({ description: `Refund to ${name}.` });

	it.each([
		["Ada Lovelace, 12 Elm Street", "Cy Palmer, 14 Oak Street"],
		["Ada Lovelace, 12 Elm Street", "Cy Palmer, 14 N. Oak St., Springfield"],
		["Ada Lovelace - 12 Elm Street", "Cy Palmer - 14 Oak Street - drains"],
		["Ada and Dan Lovelace, 12 Elm Street", "Cy Palmer, 14 Oak Street"],
		["ADA LOVELACE, 12 ELM STREET", "CY PALMER, 14 OAK STREET"],
		["Ada Lovelace", "Mr. Cy Palmer, Jr., 14 State Road 46"],
		[
			"1. Ada Lovelace, 12 Elm Street",
			"2. Cy Palmer, 14 Oak Street, on drains",
		],
		["1. Ada Lovelace - asked for a drain", "2. Cy Palmer - asked about noise"],
		["- Ada Lovelace (12 Elm Street)", "- Cy Palmer (14 Oak Street)"],
		["• Ada Lovelace: spoke on drains", "• Cy Palmer: spoke on noise"],
		["Ada Lovelace - asked for a drain", "Cy Palmer - Asked about noise"],
	])("replaces the second speaker in %j, %j", (first, second) => {
		const { rows, notes } = cleaned(
			{ ledger: [refundTo("Cy Palmer")] },
			listOf(first, second),
		);
		expect(rows.ledger).toEqual([refundTo("a resident")]);
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});

	it("replaces every speaker after the first, in a budget discussion too", () => {
		const list = listOf(
			"Ada Lovelace, 12 Elm Street",
			"Cy Palmer, 14 Oak Street",
			"Dan Hopper, 9 Oak Street",
		);
		const { rows } = cleaned(
			discussion("Drain by Dan Hopper", "Cy Palmer wants a drain."),
			list,
		);
		expect(rows.budgetDiscussions).toEqual([
			{
				topic: "Drain by a resident",
				estimatedAmount: 500,
				notes: "A resident wants a drain.",
			},
		]);
	});

	it.each([
		[
			"Lantern Park",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Lantern Park - mowing",
		],
		[
			"Lantern Park",
			"Ada Lovelace, 12 Elm Street",
			"Lantern Park, 9 Oak Street",
		],
		["Cedar Bluffs", "1. Ada Lovelace, 12 Elm Street", "2. Cedar Bluffs"],
		[
			"Cedar Bluffs",
			"- Ada Lovelace, 12 Elm Street",
			"- Cedar Bluffs, 14 Lots",
		],
		[
			"Speed Bumps",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Speed Bumps - Oak Street",
		],
		[
			"Speed Bumps",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Speed Bumps, 9 Oak Street",
		],
		[
			"Hopper Plumbing",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Hopper Plumbing, 9 Oak Street",
		],
		[
			"Snow Days",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Snow Days, 9 Oak Street",
		],
		[
			"Karst Greenway",
			"1. Ada Lovelace asked",
			"2. Karst Greenway - requested by Ada",
		],
		[
			"Cy Palmer",
			"1. Ada Lovelace, 12 Elm Street",
			"2. Councilman Cy Palmer, 14 Oak Street",
		],
		[
			"Cy Palmer",
			"Ada Lovelace said the fence belongs to",
			"Cy Palmer, 14 Oak Street",
		],
		[
			"Cy Palmer",
			"Ada Lovelace, 12 Elm Street",
			"Cy Palmer, 14 Oak Street, and his dog were",
		],
	])("leaves %s unchanged and listed, given %j, %j", (name, first, second) => {
		const row = refundTo(name);
		const { rows, notes } = cleaned({ ledger: [row] }, listOf(first, second));
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
	});
});

describe("withoutResidentNames on capitals beside a known commenter", () => {
	const spoken = (line: string) =>
		contextOf([
			{
				kind: "documents",
				text: ["Privilege of the Floor", line, "Supervisor Comments"].join(
					"\n",
				),
			},
		]);
	const description = (written: string, ctx = contextOf()) =>
		cleaned({ ledger: [ledgerRow({ description: written })] }, ctx);

	it.each([
		"The LIT ED fund was suggested.",
		"A US EPA grant.",
		"INDOT CCMG money.",
		"HWC LLP and GRW PC.",
		"LANTERN LANE paving.",
	])("leaves %s as it is, which no source writes", (written) => {
		const rows = rowsOf({
			ledger: [ledgerRow({ description: written })],
			...discussion("Funds", written),
		});
		expect(cleaned(rows)).toEqual({ rows, notes: [], lines: "" });
	});

	it.each([
		"Ada Lovelace asked about flooding.",
		"ADA LOVELACE, 12 ELM STREET, asked about flooding.",
		"ADA LOVELACE ASKED ABOUT FLOODING ON ELM STREET.",
	])("replaces the commenter where the minutes write %j", (line) => {
		const { rows, notes } = description(
			"Refund to ADA LOVELACE.",
			spoken(line),
		);
		expect(rows.ledger[0]?.description).toBe("Refund to a resident.");
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});

	it("still lists someone else with the commenter's surname", () => {
		const { rows, notes } = description("Refund to DAN LOVELACE.");
		expect(rows.ledger[0]?.description).toBe("Refund to DAN LOVELACE.");
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
	});

	it("does not replace half of someone else's name", () => {
		const { rows } = description("Mr. Lovelace paid DAN LOVELACE.");
		expect(rows.ledger[0]?.description).toBe(
			"The description was left out because it named a resident.",
		);
	});
});

describe("withoutResidentNames on an official's name followed by a record word", () => {
	const ctx = contextOf(undefined, [
		{
			name: "Bo Reed",
			role: "Manager",
			variants: [],
			served: { from: "2025-01-01", to: null },
		},
	]);

	it.each([
		"Stipend for Bo Reed Training, $300.",
		"Bo Reed Payroll: raised to $300.",
	])("leaves %j alone and lists nothing", (text) => {
		const given = rowsOf({
			ledger: [ledgerRow({ description: text })],
			budgetDiscussions: [{ topic: "Pay", notes: text }],
		});

		expect(withoutResidentNames(given, ctx)).toEqual({
			rows: given,
			notes: [],
		});
	});

	it("still leaves out notes naming a speaker who is not on the list", () => {
		const { rows } = withoutResidentNames(
			rowsOf({
				budgetDiscussions: [
					{ topic: "Pay", notes: "Mary Ann Lease, 14 Elm Street, asked." },
				],
			}),
			ctx,
		);

		expect(rows.budgetDiscussions).toEqual([{ topic: "Pay" }]);
	});
});

describe("withoutResidentNames on a name public comment does not show speaking", () => {
	const commentOf = (...lines: string[]) =>
		contextOf([
			{
				kind: "documents",
				text: ["Privilege of the Floor", ...lines, "Supervisor Comments"].join(
					"\n",
				),
			},
		]);

	it.each([
		["Karst Greenway", ["Karst Greenway: Ada Lovelace asked when it opens."]],
		["Karst Greenway", ["Karst Greenway: trail hours."]],
		["Karst Greenway", ["KARST GREENWAY: a resident asked when it opens."]],
		["Karst Greenway", ["Karst Greenway was discussed."]],
		["Karst Greenway", ["Karst Greenway repairs were requested."]],
		["Karst Greenway", ["Karst Greenway, requested by Ada Lovelace."]],
		["Lantern Lane", ["Lantern Lane - a resident asked about it."]],
		["Duke Realty", ["Duke Realty asked for a delay."]],
		["Duke Realty", ["Duke Realty representative Ada Lovelace spoke."]],
		["Cedar Bluffs", ["Cedar Bluffs residents attended."]],
		["Cedar Bluffs", ["Cedar Bluffs and Elm Ridge residents asked about it."]],
		[
			"Park Impact Fees",
			[
				"Ada Lovelace asked about flooding.",
				"PARK IMPACT FEES",
				"The study was presented.",
			],
		],
		[
			"Cal Oldham",
			["Ada Lovelace spoke.", "Board member Cal Oldham thanked her."],
		],
		[
			"Park Impact Fees",
			["PARK IMPACT FEES", "Ada Lovelace asked about them."],
		],
		["Cal Oldham", ["Board member Cal Oldham thanked her. Oldham said no."]],
		["Cal Oldham", ["Cal Oldham, Town Council member, thanked her."]],
		["Cal Oldham", ["COUNCIL PRESIDENT CAL OLDHAM asked for order."]],
	])("leaves %s in a ledger row, listed, given %j", (name, lines) => {
		const row = ledgerRow({
			title: `${name} item`,
			description: `Approved for ${name}.`,
		});
		const { rows, notes } = cleaned({ ledger: [row] }, commentOf(...lines));
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: unidentified-kept",
			"ledger row 1, description: unidentified-kept",
		]);
	});

	it.each([
		"Ada Lovelace, 12 Elm Street",
		"Ada Lovelace of Elm Street asked about flooding.",
		"Ada Lovelace with the Elm Valley Garden Club spoke.",
		"Ada Lovelace, a school teacher, spoke about the bar.",
		"Ada Lovelace, who owns the bar on Main Street, spoke.",
		"Ada Lovelace and Cy Palmer asked about flooding.",
		"Ada Lovelace, Cy Palmer and Dan Hopper spoke.",
		"Ada Lovelace and her husband spoke.",
		"Ada Lovelace Jr. asked about flooding.",
		"Ada Lovelace complained about noise.",
		"Ada Lovelace raised concerns about noise.",
		"Ada Lovelace spoke by phone.",
		"Duke Realty representative Ada Lovelace spoke.",
		"She thanked the mayor. Ada Lovelace asked about flooding.",
		"Owner Ada Lovelace asked about her fine.",
	])("still replaces a speaker written as %j", (line) => {
		const { rows, notes } = cleaned(
			{ ledger: [ledgerRow({ description: "Refund to Ada Lovelace." })] },
			commentOf(line),
		);
		expect(rows.ledger[0]?.description).toBe("Refund to a resident.");
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});

	it("still replaces a speaker whose surname is a place's word", () => {
		const { rows } = cleaned(
			{ ledger: [ledgerRow({ description: "Refund to Denise Hall." })] },
			commentOf("Denise Hall asked about flooding."),
		);
		expect(rows.ledger[0]?.description).toBe("Refund to a resident.");
	});

	it("lists a name that only opens a line, in capitals or by surname alone", () => {
		const row = ledgerRow({
			title: "Refund to ADA LOVELACE",
			description: "The Lovelace drain.",
		});
		const { rows, notes, lines } = cleaned(
			{ ledger: [row] },
			commentOf("Ada Lovelace - drains"),
		);
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual([
			"ledger row 1, title: unidentified-kept",
			"ledger row 1, description: unidentified-kept",
		]);
		expect(lines).not.toMatch(/lovelace/i);
	});
});

describe("the printed lines for a couple one of whom public comment names", () => {
	const row = (text: string) => ({
		ledger: [ledgerRow({ description: text })],
	});

	it.each([
		"Easement from Cora and Ada Lovelace.",
		"CORA AND ADA LOVELACE: the easement.",
	])("blanks a first name only the row pairs in %j", (text) => {
		const { lines } = cleaned(row(text));

		expect(lines).toContain("[name]");
		expect(lines).not.toMatch(/cora/i);
	});

	it("blanks a first name paired with a name code cannot identify", () => {
		const ctx = contextOf([
			{
				kind: "documents",
				text: MINUTES.replace(
					"Dan Lovelace asked for a rezone.",
					"The board met.",
				).replace(
					"Supervisor Comments",
					"Dora Hopper spoke. She thanked Cora and Dan Lovelace.\nSupervisor Comments",
				),
			},
		]);
		const { rows, lines } = cleaned(row("Easement from Dan Lovelace."), ctx);

		expect(rows.ledger[0]?.description).toBe("Easement from Dan Lovelace.");
		expect(lines).not.toContain("Dan");

		const paired = cleaned(row("Easement from Cora and Dan Lovelace."), ctx);

		expect(paired.lines).not.toContain("Cora");
	});

	it.each([
		"Town",
		"Utilities",
		"Parcel",
		"Trustee",
	])("keeps %s, which is no first name, beside the name", (word) => {
		const { lines } = cleaned(row(`Easement for ${word} and Ada Lovelace.`));

		expect(lines).toContain(`${word} and [name]`);
	});

	it("leaves a word the row does not pair with the name", () => {
		const { lines } = cleaned(
			row("Easement for Karst and the drain, requested by Ada Lovelace."),
		);

		expect(lines).toContain("Karst and the drain");
	});
});

describe("withoutResidentNames on a name inside a paragraph of public comment", () => {
	const commentOf = (line: string) =>
		contextOf([
			{
				kind: "documents",
				text: [
					"Privilege of the Floor",
					`The floor was opened. ${line}`,
					"Supervisor Comments",
				].join("\n"),
			},
		]);

	it.each([
		"Ada Lovelace complained about flooding.",
		"Ada Lovelace also commented on flooding.",
		"Ada Lovelace wanted a stop sign.",
		"Ada Lovelace shared concerns about flooding.",
		"Ada Lovelace voiced concern.",
		"Ada Lovelace urged them to wait.",
		"Ada Lovelace objected to the rezone.",
		"Ada Lovelace opposed the rezone.",
		"Ada Lovelace wondered when it opens.",
		"Ada Lovelace brought up flooding.",
		"Ada Lovelace read a letter.",
		"Ada Lovelace came forward to speak.",
		"Ada Lovelace approached the council about flooding.",
		"Ada Lovelace on 12 Elm Street stated that it floods.",
		"Ada Lovelace, co-owner and spouse of Bo, stated that it floods.",
		"Ada Lovelace from the public also commented on flooding.",
		"Ada Lovelace, 12 Elm Street, complained about flooding.",
		"Later, resident Ada Lovelace complained about flooding.",
		"Cy Palmer and Ada Lovelace complained about flooding.",
	])("replaces a speaker written as %j", (line) => {
		const { rows, notes } = cleaned(
			{ ledger: [ledgerRow({ description: "Refund to Ada Lovelace." })] },
			commentOf(line),
		);
		expect(rows.ledger[0]?.description).toBe("Refund to a resident.");
		expect(notes).toEqual(["ledger row 1, description: replaced"]);
	});

	it.each([
		"Ada Lovelace on 12 Elm Street stated that it floods.",
		"Ada Lovelace from the public also commented on flooding.",
		"Ada Lovelace approached the Town Council.",
	])("replaces a speaker whose entry opens %j", (line) => {
		const { rows } = cleaned(
			{ ledger: [ledgerRow({ description: "Refund to Ada Lovelace." })] },
			contextOf([
				{
					kind: "documents",
					text: `Privilege of the Floor\n${line}\nSupervisor Comments`,
				},
			]),
		);
		expect(rows.ledger[0]?.description).toBe("Refund to a resident.");
	});

	it.each([
		["Karst Greenway", "Karst Greenway was opposed."],
		["Karst Greenway", "Karst Greenway raised questions about cost."],
		["Karst Greenway", "Karst Greenway came forward in May."],
		[
			"Karst Greenway",
			"Karst Greenway, a new trail, proposed in May, is shut.",
		],
		["Karst Greenway", "Karst Greenway, asked Ada Lovelace, is when?"],
		["Karst Greenway", "People who use Karst Greenway complained."],
		["Cedar Bluffs", "A woman from Cedar Bluffs complained."],
		["Duke Realty", "Duke Realty wanted the lot."],
		[
			"Bean Blossom",
			"Ada Lovelace asked about Bean Blossom, complained and left.",
		],
		["Cal Oldham", "Clerk Cal Oldham read a letter."],
		["Cal Oldham", "Pres. Cal Oldham wanted order."],
		["Cal Oldham", "Cal Oldham from the Highway Department said it floods."],
		["Cal Oldham", "Cal Oldham, the town's consultant, said it floods."],
	])("leaves %s in a ledger row, listed, given %j", (name, line) => {
		const row = ledgerRow({ description: `Approved for ${name}.` });
		const { rows, notes } = cleaned({ ledger: [row] }, commentOf(line));
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
	});

	it("lists the surname alone of someone shown speaking there", () => {
		const row = ledgerRow({ description: "The Lovelace drain." });
		const { rows, notes, lines } = cleaned(
			{ ledger: [row] },
			commentOf("Ada Lovelace complained about flooding."),
		);
		expect(rows.ledger).toEqual([row]);
		expect(notes).toEqual(["ledger row 1, description: unidentified-kept"]);
		expect(lines).not.toMatch(/lovelace/i);
	});
});
