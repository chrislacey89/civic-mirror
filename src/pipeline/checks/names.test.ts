import { describe, expect, it } from "vitest";
import { officialsFor, servingOn } from "#/pipeline/officials/index.ts";
import type { Official } from "#/pipeline/officials/types.ts";
import type { LabelledSource } from "#/pipeline/sources.ts";
import { feedbackFrom } from "./feedback.ts";
import { runCodeChecks } from "./index.ts";
import {
	extractNames,
	extractNamesWithParticles,
	namesCheck,
	RECORD_WORDS,
} from "./names.ts";
import type { CheckContext, WriteUp } from "./types.ts";

function contextOf(sources: LabelledSource[]): CheckContext {
	return {
		input: { sources, meetingContext: "Town Council, May 27, 2025" },
		ledger: [],
		officials: [],
	};
}

function draftOf(prose: string, highlights: string[] = []): WriteUp {
	return { highlights, prose };
}

describe("namesCheck", () => {
	it("fails A1 and quotes a person who appears in no source", () => {
		const verdicts = namesCheck.run(
			draftOf("Fire Chief Kevin Palmer asked for a new engine."),
			contextOf([{ kind: "documents", text: "Kevin Patton presented." }]),
		);
		expect(verdicts.A1).toEqual({
			outcome: "fail",
			evidence:
				'"Kevin Palmer" is in no source: "Fire Chief Kevin Palmer asked for a new engine."',
		});
	});
});

describe("extractNames", () => {
	it("reads a first and last name without the title before it", () => {
		expect(
			extractNames(
				"Deputy Fire Marshal Ada Lovelace spoke to Clerk-Treasurer Bo Reed.",
			),
		).toEqual(["Ada Lovelace", "Bo Reed"]);
	});

	it("reads a last name after a title, and a possessive without its 's", () => {
		expect(extractNames("Mr. Reed read Chief Lovelace's report.")).toEqual([
			"Reed",
			"Lovelace",
		]);
	});

	it("keeps a middle initial inside the name", () => {
		expect(extractNames("Ada B. Lovelace spoke.")).toEqual(["Ada B. Lovelace"]);
	});

	it("reads a last name alone before an attribution verb, and not elsewhere", () => {
		expect(
			extractNames("Palmer said the Engine needs work. Palmer's Garage Reed."),
		).toEqual(["Palmer"]);
		expect(extractNames("Staff said so. Residents asked why.")).toEqual([]);
	});

	it.each([
		"Palmer proposed a truck.",
		"Palmer warned the engine is failing.",
		"Palmer also said no.",
		"Palmer then suggested a vote.",
		"Sgt. Palmer spoke.",
		"Lt. Palmer spoke.",
		"Capt. Palmer spoke.",
	])("reads an invented last name in %s", (text) => {
		expect(extractNames(text)).toEqual(["Palmer"]);
	});

	it.each([
		"Staff also said no.",
		"Council proposed a truck.",
		"Council also warned the town.",
		"Residents then asked why.",
	])("still reads no one in %s", (text) => {
		expect(extractNames(text)).toEqual([]);
	});

	it("reads a person whose first name is a month or a surname is a direction or a grant", () => {
		expect(
			extractNames(
				"June Reed spoke with Adam West, Hugh Grant and Eugene Levy.",
			),
		).toEqual(["June Reed", "Adam West", "Hugh Grant", "Eugene Levy"]);
	});

	it("does not read a pronoun before an attribution verb as a surname", () => {
		expect(
			extractNames(
				"He explained the plan. She also said no. They then voted. It seemed fine. He Reed said so.",
			),
		).toEqual(["Reed"]);
	});

	it("does not read a surname alone, a sentence opener or a date before a name as part of it", () => {
		expect(
			extractNames(
				"After Ada Lovelace spoke, Lovelace left. In May Bo Reed did.",
			),
		).toEqual(["Ada Lovelace", "Bo Reed"]);
	});

	it.each([
		["On Monday Reed said no.", ["Reed"]],
		["Monday Reed said no.", ["Reed"]],
		["Mike Farmer Tuesday asked for time.", ["Mike Farmer"]],
		["In June Farmer reported.", ["Farmer"]],
		["In May Bo Reed did.", ["Bo Reed"]],
		["June Reed spoke.", ["June Reed"]],
		["After June Reed spoke, the council met.", ["June Reed"]],
		["Then June Reed spoke.", ["June Reed"]],
		["Since May Bo Reed did.", ["Bo Reed"]],
		["May Reed spoke.", ["May Reed"]],
		[
			"Councilmen Scott Oldham and Dan Swafford voted no.",
			["Scott Oldham", "Dan Swafford"],
		],
		["Councilwomen Ada Lovelace spoke.", ["Ada Lovelace"]],
		["Reverend Bo Reed prayed.", ["Bo Reed"]],
		["Bo Reed Jr. spoke.", ["Bo Reed"]],
		["Bo Reed Sr. spoke.", ["Bo Reed"]],
	])("drops a date, plural title or suffix from the name in %j", (text, names) => {
		expect(extractNames(text)).toEqual(names);
	});

	it("does not join names across a sentence end", () => {
		expect(
			extractNames("The vote went to Ellettsville. Ada Lovelace left."),
		).toEqual(["Ada Lovelace"]);
	});

	it.each([
		["a body", "The Town Council met."],
		["a township", "They wrote to Richland Township."],
		["a street", "It is on Main Street."],
		["a pay policy", "They adopted the Pay Policy."],
		["a medical agreement", "They signed the Medical Reimbursement Agreement."],
		[
			"a job title alone",
			"The Utilities Billing Clerk and Town Manager spoke.",
		],
		["an organisation", "The Peoples State Bank and Rogers Group bid."],
		["letters in capitals", "CATS TV and the MVH fund were named."],
		["a street with a direction", "It is on South Ridge Lane."],
	])("does not read %s as a person", (_class, text) => {
		expect(extractNames(text)).toEqual([]);
	});

	it.each([
		["Fire Chief Ada Lovelace's Report was read.", ["Ada Lovelace"]],
		["Ada Lovelace's Fire Department budget rose.", ["Ada Lovelace"]],
		["Bo Reed's Fence Variance passed.", ["Bo Reed"]],
	])("ends a run at a possessive, so %j names the person before it", (text, names) => {
		expect(extractNames(text)).toEqual(names);
	});

	it("still reads a possessive organisation as no one", () => {
		expect(extractNames("The Town Council's Report was read.")).toEqual([]);
	});

	it("still reads a person whose surname is also a place word", () => {
		expect(extractNames("Sergeant Richard Hall spoke.")).toEqual([
			"Richard Hall",
		]);
	});

	it.each([
		["Rob Pike spoke.", "Rob Pike"],
		["Ada Parks spoke.", "Ada Parks"],
		["Mike High spoke.", "Mike High"],
		["Sam Place spoke.", "Sam Place"],
	])("reads a person whose surname is also a place word in %j", (text, name) => {
		expect(extractNames(text)).toEqual([name]);
	});
});

function official(name: string, variants: string[] = []): Official {
	return {
		name,
		variants,
		role: "Town Manager",
		served: { from: "2020-01-01", to: null },
	};
}

describe("extractNames on the words a ledger is written with", () => {
	it.each([
		"Accounts Payable Vouchers and Payroll",
		"Total proposed budget for township assistance.",
		"Board Member Payments",
		"Total Revenues of Major Funds",
		"Proposed Budget and Financial Projections",
		"Global Sweeper",
		"Disc Golf Course",
		"Septic Dumping Rates Increase",
		"Debt Appropriations",
		"Minutes Approval Date",
		"Employee One-Time Bonus",
	])("reads no person in %j", (text) => {
		expect(extractNames(text)).toEqual([]);
	});

	const words = [...RECORD_WORDS].map(
		(word) => word.charAt(0).toUpperCase() + word.slice(1),
	);

	it.each(words)("still reads the person beside %s", (word) => {
		expect(extractNames(`${word} Ada Lovelace`)).toEqual(["Ada Lovelace"]);
		expect(extractNames(`Ada Lovelace ${word}`)).toEqual(["Ada Lovelace"]);
	});

	it.each(
		words,
	)("still reads a last name on its own beside %s as a name", (word) => {
		expect(extractNames(`Lovelace ${word}`)).toEqual([`Lovelace ${word}`]);
		expect(extractNames(`${word} Lovelace`)).toEqual([`${word} Lovelace`]);
	});

	it.each(words)("fails A1 for an invented person beside %s", (word) => {
		expect(
			namesCheck.run(
				draftOf(`The council approved ${word} Kevin Palmer.`),
				contextOf([{ kind: "documents", text: "Kevin Patton presented." }]),
			).A1?.outcome,
		).toBe("fail");
	});
});

describe("namesCheck grounding", () => {
	const speaks = draftOf("Town Manager Ada Lovelace spoke.");

	function a1(
		draft: WriteUp,
		sources: LabelledSource[],
		officials: Official[] = [],
	) {
		return namesCheck.run(draft, { ...contextOf(sources), officials }).A1;
	}

	it("passes a name a document prints", () => {
		expect(
			a1(speaks, [{ kind: "documents", text: "Ada Lovelace reported." }]),
		).toEqual({ outcome: "pass" });
	});

	it("passes a name captions print in lower case and across a line", () => {
		expect(
			a1(speaks, [{ kind: "transcript", text: "thank you ada\nlovelace" }]),
		).toEqual({ outcome: "pass" });
	});

	it("passes a name a source prints with a middle initial", () => {
		expect(
			a1(speaks, [{ kind: "documents", text: "Ada B. Lovelace reported." }]),
		).toEqual({ outcome: "pass" });
	});

	it("does not ground a full name on its last name alone", () => {
		expect(
			a1(speaks, [{ kind: "documents", text: "Ms. Lovelace reported." }])
				?.outcome,
		).toBe("fail");
	});

	it("does not ground a name on the same letters inside other words", () => {
		expect(
			a1(draftOf("Chief Reed spoke."), [
				{ kind: "documents", text: "The board agreed on a reedbed." },
			])?.outcome,
		).toBe("fail");
	});

	it("grounds a name with a suffix on the source printing it without one", () => {
		expect(
			a1(draftOf("Bo Reed Jr. spoke."), [
				{ kind: "documents", text: "Bo Reed reported." },
			]),
		).toEqual({ outcome: "pass" });
	});

	it("passes a month or weekday after an opener beside a listed last name", () => {
		const list = [official("Bo Reed")];
		expect(a1(draftOf("In June Reed reported."), [], list)).toEqual({
			outcome: "pass",
		});
		expect(a1(draftOf("On Monday Reed said no."), [], list)).toEqual({
			outcome: "pass",
		});
	});

	it("passes a named official on the list, though no source prints the name", () => {
		expect(a1(speaks, [], [official("Ada Lovelace")])).toEqual({
			outcome: "pass",
		});
	});

	it("passes an accepted variant, and a last name after a title", () => {
		const list = [official("Adaline Lovelace", ["Ada Lovelace"])];
		expect(a1(speaks, [], list)).toEqual({ outcome: "pass" });
		expect(a1(draftOf("Ms. Lovelace spoke."), [], list)).toEqual({
			outcome: "pass",
		});
	});

	it("does not ground a different person with an official's last name", () => {
		expect(
			a1(draftOf("Chief Bo Lovelace spoke."), [], [official("Ada Lovelace")])
				?.outcome,
		).toBe("fail");
	});

	it.each([
		["after a title", "Chief Palmer spoke."],
		["before an attribution verb", "Palmer said the engine is late."],
		["after a sentence opener", "After Kevin Palmer spoke, the council met."],
		["after a date", "On Monday Kevin Palmer spoke."],
		["with a first name that is a month", "June Palmer spoke."],
		["with a surname that is a direction", "Adam West spoke."],
		["that is a direction, after a title", "Chief West spoke."],
		["after a hyphenated title", "Clerk-Treasurer Kevin Palmer spoke."],
		["before a weekday", "Kevin Palmer Tuesday asked for time."],
		["before a suffix", "Kevin Palmer Jr. spoke."],
		["after a plural title", "Councilmen Kevin Palmer and Dan Reed voted no."],
		["after a title and a month", "In May Kevin Palmer spoke."],
		["after a non-date opener and a month", "After June Reed spoke."],
		["after With and a month", "With August Reed present."],
		["after Then and a month", "Then June Reed spoke."],
	])("fails a name in no source %s", (_where, prose) => {
		expect(a1(draftOf(prose), [])?.outcome).toBe("fail");
	});

	it("passes a Curry Pike-shaped place by being in a source, and fails it when none prints it", () => {
		const prose = draftOf("The crew repaved Curry Pike last week.");
		expect(
			a1(prose, [{ kind: "documents", text: "Repaving of Curry Pike." }]),
		).toEqual({ outcome: "pass" });
		expect(a1(prose, [])?.outcome).toBe("fail");
	});

	it("fails a person named Pike when no source prints the name", () => {
		expect(a1(draftOf("Rob Pike spoke."), [])?.outcome).toBe("fail");
	});

	it("reads the headline and highlights as well as the prose", () => {
		expect(
			a1(draftOf("The council met.", ["Chief Bo Reed resigned."]), [])?.outcome,
		).toBe("fail");
	});
});

describe("namesCheck against the town's list", () => {
	const onTranscript = (officials: readonly Official[]) =>
		namesCheck.run(
			draftOf("Town Manager Mike Farmer announced a public hearing."),
			{
				...contextOf([{ kind: "transcript", text: "the town manager said" }]),
				officials,
			},
		).A1;

	it("grounds the town manager on a transcript-only meeting whose captions never print the name", () => {
		expect(
			onTranscript(officialsFor("ellettsville-town-council", "2026-09-28")),
		).toEqual({ outcome: "pass" });
	});

	it("does not ground an official for a meeting after their service ended", () => {
		const served = {
			...official("Mike Farmer"),
			served: { from: "2020-01-01", to: "2026-09-27" },
		};
		expect(onTranscript(servingOn([served], "2026-09-28"))?.outcome).toBe(
			"fail",
		);
	});

	it("still fails the fire chief the records never name", () => {
		expect(
			namesCheck.run(draftOf("Fire Chief Kevin Palmer reported."), {
				...contextOf([]),
				officials: officialsFor("ellettsville-town-council", "2026-09-28"),
			}).A1?.outcome,
		).toBe("fail");
	});
});

describe("namesCheck with a possessive", () => {
	it.each([
		"Fire Chief Ada Lovelace's Report was read.",
		"Ada Lovelace's Fire Department budget rose.",
	])("fails A1 on an unsourced name in %j", (text) => {
		expect(namesCheck.run(draftOf(text), contextOf([])).A1?.outcome).toBe(
			"fail",
		);
	});
});

describe("namesCheck in the registry", () => {
	it("gives its A1 failure to the merged verdict, and feeds it back quoted", () => {
		const draft = draftOf(
			"Fire Chief Kevin Palmer asked for a new engine. The council agreed.",
		);
		const report = runCodeChecks(draft, contextOf([]));
		expect(report.verdicts.A1).toEqual({
			outcome: "fail",
			evidence:
				'"Kevin Palmer" is in no source: "Fire Chief Kevin Palmer asked for a new engine."',
		});
		expect(feedbackFrom(report, draft)).toContainEqual({
			checkId: "A1",
			quote: "Fire Chief Kevin Palmer asked for a new engine.",
			finding: '"Kevin Palmer" is in no document or transcript',
		});
	});
});

describe("extractNamesWithParticles", () => {
	it.each([
		["Refund to Ada van Buren", ["Ada van Buren"]],
		["Ana de la Cruz spoke.", ["Ana de la Cruz"]],
		["Later de Silva said no.", ["Silva"]],
	])("reads the name in %s", (text, names) => {
		expect(extractNamesWithParticles(text)).toEqual(names);
	});

	it("joins no words across an ordinary lowercase word", () => {
		expect(extractNamesWithParticles("Ada Lovelace and Bo Reed")).toEqual([
			"Ada Lovelace",
			"Bo Reed",
		]);
	});

	it("changes nothing about what extractNames reads", () => {
		expect(extractNames("Refund to Ada van Buren")).toEqual([]);
	});
});

describe("extractNamesWithParticles on a name ending in a record word", () => {
	it.each([
		"Mary Ann Lease asked about flooding.",
		"Mary Ann Lease, 14 Elm Street",
	])("keeps the whole name of the speaker in %j", (text) => {
		expect(extractNamesWithParticles(text)).toEqual(["Mary Ann Lease"]);
	});

	it("trims the record word where no one is written as speaking", () => {
		expect(extractNamesWithParticles("Refund to Ada Lovelace Payment")).toEqual(
			["Ada Lovelace"],
		);
	});

	it("names no one in a ledger title followed by a comma", () => {
		expect(
			extractNamesWithParticles("Accounts Payable Vouchers, and Payroll"),
		).toEqual([]);
	});

	it("changes nothing about what extractNames reads", () => {
		expect(extractNames("Mary Ann Lease asked about flooding.")).toEqual([
			"Mary Ann",
		]);
	});
});

describe("namesCheck on a name in capitals or with a particle", () => {
	const context = contextOf([
		{
			kind: "documents",
			text: "Ada Buren filed. INDOT and the MVH FUND were read. The LPA signs.",
		},
	]);
	const a1 = (prose: string) => namesCheck.run(draftOf(prose), context).A1;

	it.each([
		"The council heard KEVIN PALMER.",
		"The council heard Ada van Buren.",
	])("fails a name in no source: %s", (prose) => {
		expect(a1(prose)?.outcome).toBe("fail");
	});

	it.each([
		"INDOT will review the MVH FUND.",
		"The INDOT LPA paperwork was approved.",
		"ADA BUREN filed.",
	])("passes %s", (prose) => {
		expect(a1(prose)?.outcome).toBe("pass");
	});
});

describe("namesCheck on an agency's letters in capitals", () => {
	const context = contextOf([
		{
			kind: "documents",
			text: "HWC and GRW bid on a U.S. EPA grant. The local income tax economic development fund pays. Kevin Patton filed.",
		},
	]);
	const a1 = (prose: string) => namesCheck.run(draftOf(prose), context).A1;

	it.each([
		"The town applied for a US EPA grant.",
		"The money comes from the LIT ED fund.",
		"The board hired HWC LLP and GRW PC.",
		"The town will use INDOT CCMG money for paving.",
		"EMS ARPA money pays for it.",
		"The BLOOMINGTON MPO and the US TREASURY agreed.",
		"The ADA DOT rule applies.",
		"Kevin Patton US EPA forms were filed.",
	])("passes %s", (prose) => {
		expect(a1(prose)).toEqual({ outcome: "pass" });
	});

	it.each([
		["a listed first name", "CY PALMER"],
		["a short last name", "BO FOX"],
		["a particle", "JO VAN DYK"],
		["a hyphen", "MARY-ANN REED"],
		["two long words", "HORATIA PALMER"],
		["the last name first", "PALMER KEVIN"],
	])("fails a person with %s, quoting the draft's capitals", (_, name) => {
		const sentence = `The council heard ${name} on the US EPA grant.`;
		expect(a1(sentence)).toEqual({
			outcome: "fail",
			evidence: `"${name}" is in no source: "${sentence}"`,
		});
	});

	it("fails a person written after an honorific or a title", () => {
		expect(a1("The council heard MR. OKO.")?.outcome).toBe("fail");
		expect(a1("The council heard CHIEF OKO.")?.outcome).toBe("fail");
		expect(a1("The council heard Mr. ZED OKO.")?.outcome).toBe("fail");
	});

	it("feeds the sentence back as the draft writes it", () => {
		const draft = draftOf("The council heard KEVIN PALMER. It agreed.");
		expect(feedbackFrom(runCodeChecks(draft, context), draft)).toContainEqual({
			checkId: "A1",
			quote: "The council heard KEVIN PALMER.",
			finding: '"KEVIN PALMER" is in no document or transcript',
		});
	});
});
