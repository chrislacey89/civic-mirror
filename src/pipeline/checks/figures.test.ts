import { describe, expect, it } from "vitest";
import type { LabelledSource } from "#/pipeline/sources.ts";
import {
	figuresCheck,
	groundedFigureCount,
	LEDGER_FIGURE_RULE,
	rollCallTally,
} from "./figures.ts";
import { spelledValues } from "./spelledNumbers.ts";
import type { CheckContext, WriteUp } from "./types.ts";

function contextOf(
	sources: LabelledSource[],
	ledger: CheckContext["ledger"] = [],
): CheckContext {
	return {
		input: { sources, meetingContext: "Town Council, May 27, 2025" },
		ledger,
		officials: [],
	};
}

function documents(text: string): LabelledSource {
	return { kind: "documents", text };
}

function transcript(text: string): LabelledSource {
	return { kind: "transcript", text };
}

function draftOf(prose: string, highlights: string[] = []): WriteUp {
	return { highlights, prose };
}

const MINUTES = `
Michael Farmer, Town Manager discussed consolidation with Richland Township.
Pamela Samples made a motion to enter into an agreement to explore
reorganization with the Township of Richland. William Ellis seconded. Roll call
vote: Scott Oldham — no; Dan Swafford — yes; William Ellis —
yes; Trevor Sager — yes; Pamela Samples — yes. Motion carries.

Kevin Tolloty presented Ordinance 2025-25 creating a vehicle replacement fund
for the Stormwater Utility. Dan Swafford seconded. Roll call vote: Scott Oldham
— yes; Dan Swafford — yes; William Ellis — yes; Trevor Sager — yes; Pamela
Samples — yes. Motion Carries
Old Business - None
`;

describe("rollCallTally", () => {
	it("counts the yes and no votes of the roll call on the named motion, up to Motion carries", () => {
		expect(
			rollCallTally(
				MINUTES,
				"The council voted 4-1 to explore reorganization with Richland Township.",
			),
		).toEqual({ yes: 4, no: 1 });
		expect(
			rollCallTally(
				MINUTES,
				"The council created a vehicle replacement fund for the Stormwater Utility.",
			),
		).toEqual({ yes: 5, no: 0 });
	});

	it('reads a roll call headed "Roll call for the original motion"', () => {
		const minutes = `William Ellis made a motion to explore reorganization with the
Township of Richland. Dan Swafford made an amendment that all meetings be
public. Roll call vote for the amendment: Scott Oldham — yes; Dan Swafford —
yes; William Ellis — yes. Motion carries. Roll call for the original motion:
Scott Oldham — no; Dan Swafford — yes; William Ellis — yes. Motion carries.`;
		expect(
			figuresCheck.run(
				draftOf(
					"The council voted 2-1 to explore reorganization with Richland Township.",
				),
				contextOf([documents(minutes)]),
			).A1,
		).toEqual({ outcome: "pass" });
	});

	it("does not let the attendance roll hide the motion of the roll call after it", () => {
		const minutes = `Roll Call: Members present were Scott Oldham — President, William
Ellis and Trevor Sager. Award Bid for Septic Receiving Station: the bid went to
the lowest bidder at $57,830.00. Roll call vote: Scott Oldham — yes; William
Ellis — yes; Trevor Sager — yes. Motion carries.`;
		expect(
			rollCallTally(
				minutes,
				"The council awarded the septic receiving station bid.",
			),
		).toEqual({ yes: 3, no: 0 });
	});

	it("is null when no roll call is on the motion", () => {
		expect(
			rollCallTally(
				MINUTES,
				"The council approved the Santa on Sale Street parade.",
			),
		).toBeNull();
		expect(
			rollCallTally(
				"Motion to approve the claims. All in favor, motion carries.",
				"The council approved the claims.",
			),
		).toBeNull();
	});
});

describe("figuresCheck", () => {
	it("owns A1, G1 and G4", () => {
		expect(figuresCheck.owns).toEqual(["A1", "G1", "G4"]);
	});

	describe("A1, figures", () => {
		it("If the prose states a figure in neither source, then it fails A1 and quotes the figure and its sentence", () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council met. The council approved a $48,000 paving contract.",
				),
				contextOf([
					documents("Motion to approve the paving contract for $45,000."),
				]),
			);
			expect(verdicts.A1).toEqual({
				outcome: "fail",
				evidence:
					'"$48,000" is in no source: "The council approved a $48,000 paving contract."',
			});
		});

		it.each([
			[
				"a sum of three prices the record never adds up",
				"The three bids total $682,824.",
				"Bids: $227,608.00, $227,608.00 and $227,608.00.",
			],
			[
				"a figure found only inside a garbled token",
				"Town awards $57,830 bid for septic work.",
				"Bid from Smith Septic for $57830,000 was accepted.",
			],
			[
				"a figure that is only the tail of a garbled token",
				"E & B Paving won the bid for $215.10.",
				"two bids from E & B Paving for fpaa-215.10 and Milestone Paving for $277,571.80.",
			],
			[
				"a figure found only after letters",
				"The grant is $460.",
				"Grant 1 million JD460 awarded.",
			],
			[
				"a figure with its cents dropped",
				"The council paid $139,775 for the truck.",
				"Purchase of a truck for $139,775.03.",
			],
			[
				"a figure only the ledger carries",
				"The council paid $12,000 for salt.",
				"Motion to purchase road salt. All in favor, motion carries.",
			],
		])("fails A1 on %s", (_label, prose, source) => {
			const verdicts = figuresCheck.run(
				draftOf(prose),
				contextOf(
					[documents(source)],
					[
						{
							title: "Road salt",
							description: "",
							amount: 12000,
							originalAmount: "$12,000",
							status: "approved",
							confidence: 1,
							isRecurring: false,
						},
					],
				),
			);
			expect(verdicts.A1?.outcome).toBe("fail");
		});

		it.each([
			[
				"a figure the documents write",
				"The council approved a $45,000 contract.",
				[documents("Contract for $45,000.00 approved.")],
			],
			[
				"a figure only the transcript states",
				"The council approved a $45,000 contract.",
				[documents("Contract approved."), transcript("that's 45,000 dollars")],
			],
			[
				'"$1.2 million" against "1,200,000"',
				"The bond is $1.2 million.",
				[documents("Bond in the amount of $1,200,000.")],
			],
			[
				'"1,200,000" against "$1.2 million"',
				"The bond is $1,200,000.",
				[documents("Bond of $1.2 million.")],
			],
			[
				"a percent written in words in the record",
				"Taxes rise 61.9%.",
				[documents("an increase of 61.9 percent")],
			],
			[
				"a phone number",
				"Call the clerk at 812-876-3860.",
				[documents("Contact the clerk.")],
			],
			[
				"an ordinance number",
				"The council adopted Ordinance 2026-14.",
				[documents("Ordinance 2026–14 adopted.")],
			],
			[
				"a resolution number",
				"The council adopted Resolution No. 12-2025.",
				[documents("Resolution adopted.")],
			],
			[
				"a street address",
				"The house at 1204 West Temperance Street was razed.",
				[documents("The house was razed.")],
			],
			[
				"a year after a month",
				"The referendum is set for November 2026.",
				[documents("A referendum next fall.")],
			],
			[
				"a tax-code section",
				"As a 501(c)(3) non-profit, it pays no property tax.",
				[documents("a non-profit")],
			],
			[
				"a clock time",
				"The meeting began at 6:30 p.m.",
				[documents("Called to order.")],
			],
			[
				"a number the record spells out",
				"Five members attended.",
				[documents("Present: five members.")],
			],
			[
				"a count the record spells out",
				"The council heard from 3 residents.",
				[documents("three residents spoke")],
			],
			[
				"an ordinal",
				"The corporation marks its 40th anniversary.",
				[documents("celebrating 40 years")],
			],
		])("passes A1 on %s", (_label, prose, sources) => {
			expect(figuresCheck.run(draftOf(prose), contextOf(sources)).A1).toEqual({
				outcome: "pass",
			});
		});

		it("checks the highlights as well as the prose (A1)", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council met.", ["Council approves $9,999 purchase."]),
				contextOf([documents("Purchase approved.")]),
			);
			expect(verdicts.A1?.outcome).toBe("fail");
		});
	});
	describe("A1, prose the gate must not hold", () => {
		const a1 = (prose: string, ...sources: LabelledSource[]) =>
			figuresCheck.run(draftOf(prose), contextOf(sources)).A1;

		it("reads three decimals before a scale word as a decimal", () => {
			expect(
				a1("The bond is $1.375 million.", documents("The bond is $1,375,000.")),
			).toEqual({ outcome: "pass" });
			expect(
				a1("The bond is $1.375 million.", documents("The bond is $1,376,000.")),
			).toMatchObject({ outcome: "fail" });
		});

		it("does not read a range as a tally because a word like approved is near it", () => {
			expect(
				a1(
					"The council approved plans for 5-6 buildings.",
					documents("Plans for buildings."),
				),
			).toEqual({ outcome: "pass" });
		});

		it.each([
			"The constructor asked for more time.",
			"A constructor million.",
		])("If a source writes a word that spells no number, then it is skipped: %j", (text) => {
			expect(a1("It cost $5.", documents(`${text} Five dollars.`))).toEqual({
				outcome: "pass",
			});
			expect(a1("It cost $5.", documents(text))).toMatchObject({
				outcome: "fail",
			});
		});

		describe("numbers the record spells out", () => {
			it.each([
				["a grant of twenty-one thousand dollars", "$21,000", "$1,000"],
				["a grant of twenty one thousand dollars", "$21,000", "$1,000"],
				["a grant of twenty-\none thousand dollars", "$21,000", "$1,000"],
				["Twenty-One Thousand Dollars", "$21,000", "$1,000"],
				["thirty-five hundred dollars", "$3,500", "$5"],
				["two-hundred thousand dollars", "$200,000", "$2"],
				["a hundred thousand dollars", "$100,000", "$100"],
				["two hundred and five dollars", "$205", "$5"],
				["one hundred twenty-five thousand dollars", "$125,000", "$5,000"],
				[
					"two million five hundred thousand dollars",
					"$2,500,000",
					"$2 million",
				],
				["two thousand, five hundred dollars", "$2,500", "$2,000"],
				["ninety-nine dollars", "$99", "$9"],
			])("reads the whole of %j", (text, whole, part) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["half a million dollars", "$1 million"],
				["a quarter of a million dollars", "$1 million"],
				["two point five million dollars", "$5 million"],
				["two point five million dollars", "$2"],
				["two and a half million dollars", "$2"],
				["Half-a-million dollars", "$1 million"],
				["a quarter-of-a-million dollars", "$1 million"],
				["three-quarters of a million dollars", "$3"],
				["three-quarters of a million dollars", "$1 million"],
				["three fourths of a million dollars", "$1 million"],
				["a tenth of a million dollars", "$1 million"],
				["an eighth of a million dollars", "$1 million"],
				["one third of a million dollars", "$1 million"],
				["two thirds majority", "$2"],
				["one point two five million dollars", "$5 million"],
				["one point twenty-five million dollars", "$5 million"],
				["one point oh five million dollars", "$5 million"],
				["two hundred fifty point five million dollars", "$200"],
				["thirty-two and a half thousand dollars", "$30"],
				["two-and-a-half million dollars", "$2"],
				["two and one-half million dollars", "$2"],
				["two and one-half million dollars", "$1"],
				["a million and a quarter dollars", "$1 million"],
				["a million and an eighth dollars", "$1 million"],
				["two fifths of a million dollars", "$1 million"],
				["two sixths of a million dollars", "$1 million"],
				["two sevenths of a million dollars", "$1 million"],
				["two ninths of a million dollars", "$1 million"],
				["two elevenths of a million dollars", "$1 million"],
				["two twelfths of a million dollars", "$1 million"],
				["two sixteenths of a million dollars", "$1 million"],
				["two twentieths of a million dollars", "$1 million"],
				["two hundredths of a million dollars", "$1 million"],
				["two thousandths of a million dollars", "$1 million"],
			])("reads no part of a fraction as the figure: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["the third five year plan", "$5"],
				["a quarter after the first, five members left", "$5"],
				["one of twenty-one thousand dollars", "$21,000"],
			])("reads a number beside no fraction: %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["another hundred and fifty thousand dollars", "$50,000"],
				["a couple hundred fifty thousand dollars", "$50,000"],
				["a couple of hundred fifty thousand dollars", "$50,000"],
				["several hundred and forty thousand dollars", "$40,000"],
				["another million five hundred thousand dollars", "$500,000"],
				["another hundred and five thousand dollars", "$5,000"],
				["another hundred thousand, five hundred dollars", "$500"],
				["another million, five hundred thousand dollars", "$500,000"],
				["another thousand and twenty dollars", "$20"],
				[
					"another hundred and fifty thousand dollars, and another hundred and forty thousand dollars",
					"$40,000",
				],
			])("reads no part of an amount with no leading number: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["another hundred or fifty thousand dollars", "$50,000"],
				["another hundred, or fifty thousand dollars", "$50,000"],
				["another thousand or two members", "$2"],
				["another hundred or five or six thousand dollars", "$6,000"],
				["fifty or hundred thousand dollars", "$50"],
				["twenty-five, or thousand dollar, fines", "$25"],
			])('reads no part of an amount joined by "or" to a bare one: %j', (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["five or six members", "$5"],
				["five or six members", "$6"],
				["a hundred or fifty thousand dollars", "$50,000"],
			])('reads both sides of "or" between whole amounts: %j', (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["another hundred, and then five thousand dollars", "$5,000"],
				["hundreds of residents and five thousand dollars", "$5,000"],
				["a couple hundred. Five thousand dollars", "$5,000"],
			])("reads the amount after a bare hundred: %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["At this point five residents spoke", "5"],
				["At this point five million dollars has been spent", "$5 million"],
				["At that point two members left", "2"],
				["At this point twenty-five thousand dollars", "$25,000"],
				["They split it in half two members to a side", "2"],
				["In half two members voted", "2"],
				["At which point five residents spoke", "5"],
				["At some point five residents spoke", "5"],
				["At any point five residents may speak", "5"],
			])("reads the number after an everyday phrase: %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["point five million dollars", "$5 million"],
				["in half a million dollar steps", "$1 million"],
				["in half-a-million dollar steps", "$1 million"],
				["paid in half million dollar steps", "$1 million"],
				["At this point two point five million dollars", "$5 million"],
				["At this point half a million dollars", "$1 million"],
			])("still drops a fraction or a decimal said like one: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["Five thousand and twenty dollars", "$5,020", "$5,000"],
				["five thousand and two members", "5,002", "5,000"],
				["ten thousand, ninety-nine dollars", "$10,099", "$10,000"],
				["six thousand five dollars", "$6,005", "$6,000"],
				["two million and fifty dollars", "$2,000,050", "$2 million"],
			])("reads a small number after a scale as part of it: %j", (text, whole, part) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["five thousand two million dollars", "$2 million"],
				["five thousand two million dollars", "$5,000"],
				["one hundred five hundred dollars", "$500"],
				["one hundred five hundred dollars", "$105"],
				["one fifty thousand dollars", "$50,000"],
			])("reads nothing from amounts run together: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["between five thousand and ten thousand dollars", "$5,000"],
				["between five thousand and ten thousand dollars", "$10,000"],
				["five hundred and six hundred dollars", "$500"],
				["five hundred and six hundred dollars", "$600"],
				["the first twenty thousand dollars", "$20,000"],
				["two to three million dollars", "$3 million"],
			])("reads each of two amounts a word joins: %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["two to three million dollars", "$2"],
				["five or six hundred thousand dollars", "$5"],
				["two hundred and three hundred thousand dollars", "$200"],
				["fifty or sixty or hundred thousand dollars", "$50"],
				["another hundred to fifty thousand dollars", "$50,000"],
				["some point five million dollars", "$5 million"],
				["any point two five million dollars", "$5 million"],
				["three quarter million dollars", "$3"],
				["the one hundred and 25th anniversary", "100"],
				["the thirty-2nd annual fair", "30"],
				["seventy\u2013two thousand dollars", "$2,000"],
				["Ayes: twenty\n\nOne member spoke", "21"],
			])("reads no amount the words leave unclear: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it("reads a long run of number words in linear time", () => {
				const started = performance.now();
				spelledValues("one hundred ".repeat(20_000));
				spelledValues("twenty or ".repeat(20_000));
				spelledValues("a\n".repeat(50_000));
				expect(performance.now() - started).toBeLessThan(2_000);
			});

			it.each([
				["Thirty-first of July", "30"],
				["thirty first of July", "30"],
				["Forty-Second Street", "40"],
				["twenty-first century plan", "20"],
				["The thirty-second annual fair", "30"],
				["The thirty-second annual fair", "32"],
				["One hundred and twenty-fifth anniversary", "120"],
				["One hundred and twenty-fifth anniversary", "100"],
				["the hundred and first meeting", "100"],
				["the one thousand and twelfth permit", "1,000"],
				["the two hundredth anniversary", "2"],
				["the five thousandth visitor", "5"],
				["the twenty millionth rider", "20"],
				["the twenty-third annual fair", "20"],
				["the twenty-fourth annual fair", "20"],
				["the twenty-sixth annual fair", "20"],
				["the twenty-seventh annual fair", "20"],
				["the twenty-eighth annual fair", "20"],
				["the twenty-ninth annual fair", "20"],
				["the one hundred and tenth meeting", "100"],
				["the one hundred and eleventh meeting", "100"],
				["the one hundred and thirteenth meeting", "100"],
				["the one hundred and fourteenth meeting", "100"],
				["the one hundred and fifteenth meeting", "100"],
				["the one hundred and sixteenth meeting", "100"],
				["the one hundred and seventeenth meeting", "100"],
				["the one hundred and eighteenth meeting", "100"],
				["the one hundred and nineteenth meeting", "100"],
				["the one hundred and twentieth meeting", "100"],
				["the one hundred and thirtieth meeting", "100"],
				["the one hundred and fortieth meeting", "100"],
				["the one hundred and fiftieth meeting", "100"],
				["the one hundred and sixtieth meeting", "100"],
				["the one hundred and seventieth meeting", "100"],
				["the one hundred and eightieth meeting", "100"],
				["the one hundred and ninetieth meeting", "100"],
			])("reads no part of an ordinal as a count: %j", (text, part) => {
				expect(a1(`It counted ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["two first responders", "2"],
				["the first twenty members", "20"],
				["On the thirty-first, five members left", "5"],
				["thirty members, second reading", "30"],
			])("reads a count beside an ordinal: %j", (text, whole) => {
				expect(a1(`It counted ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["32 residents attended.", "Welcome to the 32nd annual fair."],
				["It cost $5.", "The 5th item was tabled."],
				["It drew 1,000 riders.", "Crowning the 1,000TH rider."],
				["Turnout was 41.", "The 41st session and the 2nd reading."],
			])("grounds no count or amount from a digit ordinal: %j", (prose, text) => {
				expect(a1(prose, documents(text))).toMatchObject({ outcome: "fail" });
			});

			it.each([
				["The 32nd annual fair opened.", "Welcome to the 32nd annual fair."],
				["The fair turned 32nd.", "The 32ND annual fair."],
				["It was the 3rd reading.", "Third reading. Ordinance in 3rd reading."],
				["32 residents attended the 32nd fair.", "32 residents, 32nd fair."],
			])("grounds a digit ordinal or a count the source writes: %j", (prose, text) => {
				expect(a1(prose, documents(text))).toEqual({ outcome: "pass" });
			});

			it("counts no figure grounded only by a digit ordinal", () => {
				const ctx = contextOf([documents("The 32nd annual fair.")]);
				expect(
					groundedFigureCount(draftOf("32 residents attended."), ctx),
				).toBe(0);
				expect(groundedFigureCount(draftOf("The 32nd fair."), ctx)).toBe(1);
			});

			it.each([
				["A million two dollars", "$1 million"],
				["A million two dollars", "$1,000,002"],
				["Two million five dollars", "$2 million"],
				["a billion three dollars", "$1 billion"],
			])("reads no figure from a clipped amount: %j", (text, part) => {
				expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["two million five hundred dollars", "$2,000,500"],
				["two thousand and five hundred dollars", "$2,500"],
				["a million two hundred thousand dollars", "$1,200,000"],
			])("keeps a later hundred or scale: %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["zero", "$0"],
				["one", "$1"],
				["two", "$2"],
				["three", "$3"],
				["four", "$4"],
				["five", "$5"],
				["six", "$6"],
				["seven", "$7"],
				["eight", "$8"],
				["nine", "$9"],
				["ten", "$10"],
				["eleven", "$11"],
				["twelve", "$12"],
				["thirteen", "$13"],
				["fourteen", "$14"],
				["fifteen", "$15"],
				["sixteen", "$16"],
				["seventeen", "$17"],
				["eighteen", "$18"],
				["nineteen", "$19"],
				["twenty", "$20"],
				["thirty", "$30"],
				["forty", "$40"],
				["fifty", "$50"],
				["sixty", "$60"],
				["seventy", "$70"],
				["eighty", "$80"],
				["ninety", "$90"],
				["a hundred", "$100"],
				["a thousand", "$1,000"],
				["a million", "$1 million"],
				["a billion", "$1 billion"],
			])("reads the number word %j", (words, figure) => {
				expect(a1(`It cost ${figure}.`, documents(`${words} dollars`))).toEqual(
					{ outcome: "pass" },
				);
			});

			it.each([
				["two billion five hundred million dollars", "$2,500,000,000"],
				["two million, five hundred thousand dollars", "$2,500,000"],
				["twenty\u2010one thousand dollars", "$21,000"],
				["twenty\u2011one thousand dollars", "$21,000"],
				["twenty  one   thousand dollars", "$21,000"],
			])("reads the amount written as %j", (text, whole) => {
				expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it.each([
				["someone spoke", "$1"],
				["they often met", "$10"],
			])("reads no such figure in %j", (text, figure) => {
				expect(a1(`It cost ${figure}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["it's one fifty a month", "$50"],
				["six fifty dollars", "$50"],
				["we met at six thirty", "30 residents"],
				["six fifteen dollars", "$15"],
				["six ten dollars", "$10"],
				["one oh five dollars", "$5"],
				["one oh five thousand dollars", "$5,000"],
				["one, oh, five thousand dollars", "$5,000"],
				["one hundred, fifty thousand dollars", "$50,000"],
				["one hundred and and fifty thousand dollars", "$50,000"],
				["one hundred and, fifty thousand dollars", "$50,000"],
				["a hundred, two million dollars", "$2 million"],
			])("reads no part of numbers it cannot tell apart: %j", (text, part) => {
				expect(a1(`It counted ${part}.`, documents(text))).toMatchObject({
					outcome: "fail",
				});
			});

			it.each([
				["oh five members left", "5 members"],
				["five or fifteen members", "15 members"],
				["six, thirty residents in all", "30 residents"],
				["one hundred, fifty dollars", "$50"],
				["two hundred, five members", "5 members"],
				["one hundred and two thousand dollars", "$102,000"],
				["two to three hundred thousand dollars", "$300,000"],
				["one hundred thousand, five thousand dollars", "$5,000"],
			])("reads numbers kept apart or joined in %j", (text, whole) => {
				expect(a1(`It counted ${whole}.`, documents(text))).toEqual({
					outcome: "pass",
				});
			});

			it("does not add up numbers said one after another", () => {
				const rollCall = transcript("one two three four five six one");
				expect(a1("The council heard from 3 residents.", rollCall)).toEqual({
					outcome: "pass",
				});
				expect(a1("It cost $6.", rollCall)).toEqual({ outcome: "pass" });
				expect(a1("It cost $22.", rollCall)).toMatchObject({ outcome: "fail" });
				expect(a1("It cost $123.", rollCall)).toMatchObject({
					outcome: "fail",
				});
			});
		});

		it.each([
			["half of $5 million", "$5 million"],
			["Half of the $5 million", "$5 million"],
			["half a $5 million bond", "$5 million"],
			["half-of-$5,000", "$5,000"],
			["a quarter of $5 million", "$5 million"],
			["one third of $9,000", "$9,000"],
			["two-thirds of the $9,000", "$9,000"],
			["a tenth of $5,000", "$5,000"],
			["$2 and a half million", "$2"],
			["$2-and-a-half million", "$2"],
			["$2 and one half million", "$2"],
			["$2 and a quarter million", "$2"],
			["$2 and three quarters million", "$2"],
			["$5 million and a half", "$5 million"],
		])("grounds nothing in a digit figure within a fraction: %j", (text, part) => {
			expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
				outcome: "fail",
			});
		});

		it.each([
			["a grant of $2.5 million", "$2.5 million"],
			["a grant of $5 million", "$5 million"],
			["in the second half, $5 million", "$5 million"],
			["the third $5,000 payment", "$5,000"],
			["$5,000 and a new truck", "$5,000"],
			["half of the fee, or $5,000", "$5,000"],
		])("grounds a digit figure beside no fraction: %j", (text, whole) => {
			expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
				outcome: "pass",
			});
		});

		it.each([
			"half of the five million dollars",
			"A third of the five million dollars",
			"half the five million dollars",
			"two-thirds of the five million dollars",
			...[
				"about",
				"almost",
				"approximately",
				"around",
				"nearly",
				"roughly",
				"that",
				"this",
				"its",
				"our",
				"their",
			].flatMap((word) => [
				`half of ${word} $5 million`,
				`half of ${word} five million dollars`,
			]),
			"a quarter of roughly the $5 million",
			"a quarter of about a five million dollar bond",
		])("grounds no amount a fraction takes part of: %j", (text) => {
			expect(a1("It cost $5 million.", documents(text))).toMatchObject({
				outcome: "fail",
			});
		});

		it.each([
			"the third five million dollar payment",
			"in the second half we spent five million dollars",
			"half of the fee, or five million dollars",
			"half of the fee was five million dollars",
			"an hour and a half about five million dollars",
		])("grounds a spelled amount no fraction takes part of: %j", (text) => {
			expect(a1("It cost $5 million.", documents(text))).toEqual({
				outcome: "pass",
			});
		});

		it.each([
			["5 hundred thousand dollars", "$5"],
			["$3 hundred thousand", "$3"],
			["$3 hundred thousand", "$3,000"],
			["$1.5 hundred thousand", "$1"],
			["$4 hundred", "$4"],
		])("grounds no digits read alone before hundred: %j", (text, part) => {
			expect(a1(`It cost ${part}.`, documents(text))).toMatchObject({
				outcome: "fail",
			});
		});

		it.each([
			["5 hundred thousand dollars", "$500,000"],
			["$3 hundred thousand", "$3 hundred thousand"],
			["$1.5 hundred thousand", "$150,000"],
			["$4 hundred", "$400"],
			["a fee of $5", "$5"],
			["5 thousand dollars", "$5,000"],
			["a grant of $5 million", "$5 million"],
		])("reads digits before hundred with it: %j", (text, whole) => {
			expect(a1(`It cost ${whole}.`, documents(text))).toEqual({
				outcome: "pass",
			});
		});

		it("checks a draft figure that follows a fraction word (A1)", () => {
			expect(
				a1("It cost half of $7,000.", documents("a grant of $5,000")),
			).toMatchObject({ outcome: "fail" });
		});

		it("does not look for a date in words in the record", () => {
			expect(
				a1(
					"The hearing is set for March 23.",
					documents("Hearing on 3/23/2026."),
				),
			).toEqual({ outcome: "pass" });
			expect(
				a1("On May 27 the board met.", transcript("The board met today.")),
			).toEqual({ outcome: "pass" });
			expect(
				a1("Comments are due January 19-25.", transcript("Comments are due.")),
			).toEqual({ outcome: "pass" });
		});

		it.each([
			["a day past 31", "Later in May 40 came to the hearing."],
			["a day past 31 and a plural noun", "Later in May 40 residents spoke."],
			[
				"a day followed by a plural noun",
				"In March 25 employees were laid off.",
			],
		])("does not read %s after a month as a date", (_label, prose) => {
			expect(
				a1(prose, documents("The board met and residents spoke."))?.outcome,
			).toBe("fail");
		});

		it("does not read a backward pair after a month as a date range", () => {
			const verdict = figuresCheck.run(
				draftOf(
					"The motion to explore reorganization with Richland Township was voted on May 3-2.",
				),
				contextOf([documents(MINUTES)]),
			).A1;
			expect(verdict?.outcome).toBe("fail");
		});

		// The roll call is chosen by two shared naming words, so a paragraph on a
		// second motion that mentions the first one's topic is counted against
		// it. Closing this needs a stricter match that the whole-paragraph
		// matching of tallyFinding would pay for with unchecked verdicts.
		it.todo(
			"does not check a paragraph on one motion against another motion's roll call that shares two words",
		);
	});
	describe("G1, figures as the record writes them", () => {
		it("If a prose figure rounds a figure the record writes, then it fails G1 and names the record's figure", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council paid $139,775 for the truck."),
				contextOf([documents("Purchase of a truck for $139,775.03.")]),
			);
			expect(verdicts.G1).toEqual({
				outcome: "fail",
				evidence:
					'"$139,775" rounds "$139,775.03": "The council paid $139,775 for the truck."',
			});
		});

		it("fails G1 on a figure rounded to millions", () => {
			const verdicts = figuresCheck.run(
				draftOf("The budget is $2.2 million."),
				contextOf([documents("Total budget $2,213,400.")]),
			);
			expect(verdicts.G1?.outcome).toBe("fail");
		});

		it("passes G1 on a figure that drops only a trailing .00", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council paid $29,425 for the truck."),
				contextOf([documents("Purchase of a truck for $29,425.00.")]),
			);
			expect(verdicts.G1).toEqual({ outcome: "pass" });
		});

		it("If the prose writes one sum both as millions and in full, then it fails G1", () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The bond is $2.2 million. The council approved the $2,200,000 bond.",
				),
				contextOf([documents("Bond of $2,200,000.")]),
			);
			expect(verdicts.G1?.outcome).toBe("fail");
		});
	});
	describe("A1, votes", () => {
		it("If minutes carry a roll call, then a stated tally that disagrees with its count fails A1", () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council voted 5-0 to explore reorganization with Richland Township.",
				),
				contextOf([documents(MINUTES)]),
			);
			expect(verdicts.A1).toEqual({
				outcome: "fail",
				evidence:
					'"5-0" disagrees with the roll call, 4 yes and 1 no: "The council voted 5-0 to explore reorganization with Richland Township."',
			});
		});

		it("passes a tally that agrees with the roll call, found through its paragraph", () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council created a vehicle replacement fund for the Stormwater Utility. The council voted 5–0 to approve.\n\nThe council voted 4-1 to explore reorganization with Richland Township.",
				),
				contextOf([documents(MINUTES)]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it('fails "unanimously" when the roll call has a no', () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council unanimously agreed to explore reorganization with Richland Township.",
				),
				contextOf([documents(MINUTES)]),
			);
			expect(verdicts.A1?.outcome).toBe("fail");
		});

		it('passes "unanimously" when the roll call has no no', () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council unanimously created a vehicle replacement fund for the Stormwater Utility.",
				),
				contextOf([documents(MINUTES)]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it("If a transcript-only meeting's prose states a tally the transcript does not, then A1 is unchecked", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council voted 4-1 to buy a $30,000 truck."),
				contextOf([transcript("all in favor of the 30,000 truck say aye")]),
			);
			expect(verdicts.A1?.outcome).toBe("unchecked");
		});

		it.each([
			["4-1", "the motion passes 4-1"],
			["4-1", "the motion passes 4 to 1"],
			["unanimously", "it passes unanimously"],
		])("passes %s on a transcript that states it", (tally, said) => {
			const verdicts = figuresCheck.run(
				draftOf(`The council voted ${tally} to buy a truck.`),
				contextOf([transcript(said)]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it("passes A1 on figures when the prose states no tally", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council approved a $30,000 truck."),
				contextOf([transcript("the 30,000 truck, all in favor")]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it.each([
			[
				"a range of counts",
				"The district plans 5-6 buildings with 10-20 employees per building.",
			],
			["a date range", "The road closes January 19-25, 2026 for paving."],
			["an ordinance number", "The council approved Ordinance 26-10."],
		])("does not read %s as a vote count", (_label, prose) => {
			const verdicts = figuresCheck.run(
				draftOf(prose),
				contextOf([documents(MINUTES)]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it("does not match a roll call on the members' names that most roll calls share", () => {
			const roll = (motion: string, votes: string) =>
				`${motion} Roll call vote: ${votes} Motion carries.`;
			const unanimous =
				"Scott Oldham — yes; Dan Swafford — yes; William Ellis — yes.";
			const minutes = [
				roll(
					"Council President Scott Oldham made a motion to pay the claims. Dan Swafford seconded.",
					unanimous,
				),
				roll(
					"Council President Scott Oldham called for a motion to approve the minutes. William Ellis seconded.",
					unanimous,
				),
				roll(
					"Dan Swafford made a motion to adopt Resolution 23-2025, opening a new checking account. William Ellis seconded.",
					"Scott Oldham — no; Dan Swafford — yes; William Ellis — yes.",
				),
				roll(
					"Council President Scott Oldham called for a motion to adjourn. William Ellis seconded.",
					unanimous,
				),
			].join("\n\n");
			const verdicts = figuresCheck.run(
				draftOf(
					"The council took up Resolution 23-2025 for the account. Council President Scott Oldham voted no, but the motion passed 2-1.",
				),
				contextOf([documents(minutes)]),
			);
			expect(verdicts.A1).toEqual({ outcome: "pass" });
		});

		it("fails rather than leaves unchecked when a figure fails and a tally cannot be counted", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council voted 4-1 to buy a $31,000 truck."),
				contextOf([transcript("the 30,000 truck")]),
			);
			expect(verdicts.A1?.outcome).toBe("fail");
		});
	});
	describe("G4, an unstated sum says so", () => {
		const claims = (
			originalAmount: string,
		): CheckContext["ledger"][number] => ({
			title: "Accounts Payable Vouchers and Payroll",
			description: "",
			amount: 0,
			originalAmount,
			status: "approved",
			confidence: 1,
			isRecurring: false,
		});
		const minutes = documents(
			"Motion to approve the accounts payable vouchers and payroll. All in favor.",
		);

		it("If the prose names a total the record does not state and does not say it is unstated, then it fails G4", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council paid $412,880 in payroll and vouchers."),
				contextOf([minutes], [claims("not stated")]),
			);
			expect(verdicts.G4).toEqual({
				outcome: "fail",
				evidence:
					'"$412,880" is given for "Accounts Payable Vouchers and Payroll", whose amount the record does not state: "The council paid $412,880 in payroll and vouchers."',
			});
		});

		it.each([
			[
				"says no total was read",
				"The council paid its payroll and vouchers; no total was read into the record.",
			],
			[
				"says the total was not stated",
				"The council paid $412,880 in payroll and vouchers, a total not stated in the record.",
			],
		])("passes G4 on prose that %s", (_label, prose) => {
			const verdicts = figuresCheck.run(
				draftOf(prose),
				contextOf([minutes], [claims("not stated")]),
			);
			expect(verdicts.G4).toEqual({ outcome: "pass" });
		});

		it.each([
			"St.",
			"Dr.",
		])("does not read 'not stated' from the sentence after a street ending %s", (street) => {
			const verdicts = figuresCheck.run(
				draftOf(
					`The council paid $412,880 in payroll and vouchers on Main ${street} The date was not stated.`,
				),
				contextOf([minutes], [claims("not stated")]),
			);
			expect(verdicts.G4?.outcome).toBe("fail");
		});

		it("passes G4 when 'Dr.' before a name ends no sentence", () => {
			const verdicts = figuresCheck.run(
				draftOf(
					"The council paid $412,880 in payroll and vouchers, a sum not announced by Dr. Reed.",
				),
				contextOf([minutes], [claims("not stated")]),
			);
			expect(verdicts.G4).toEqual({ outcome: "pass" });
		});

		it("passes G4 when the record states the figure", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council paid $412,880 in payroll and vouchers."),
				contextOf(
					[documents("Payroll and vouchers of $412,880.00 approved.")],
					[claims("not stated")],
				),
			);
			expect(verdicts.G4).toEqual({ outcome: "pass" });
		});

		it("passes G4 when the ledger states an amount", () => {
			const verdicts = figuresCheck.run(
				draftOf("The council paid $412,880 in payroll and vouchers."),
				contextOf([minutes], [claims("$412,880.00")]),
			);
			expect(verdicts.G4).toEqual({ outcome: "pass" });
		});
	});
});

describe("groundedFigureCount", () => {
	it("counts the distinct figures the draft states that a source writes", () => {
		const draft = draftOf(
			"The council paid $45,000 for paving and $9,999 for salt. The $45,000 contract runs a year.",
			["Council approves $45,000 paving contract"],
		);
		expect(
			groundedFigureCount(
				draft,
				contextOf([documents("Paving contract $45,000.00. Three bids.")]),
			),
		).toBe(1);
	});
});

describe("LEDGER_FIGURE_RULE, the sentence the writer is given for A1", () => {
	const ledger: CheckContext["ledger"] = [
		{
			title: "Road salt",
			description: "",
			amount: 12000,
			originalAmount: "$12,000",
			status: "approved",
			confidence: 1,
			isRecurring: false,
		},
	];
	const verdictOn = (prose: string, source: string) =>
		figuresCheck.run(draftOf(prose), contextOf([documents(source)], ledger)).A1
			?.outcome;

	it("names LEDGER, the thing A1 does not treat as a source", () => {
		expect(LEDGER_FIGURE_RULE).toContain("LEDGER");
	});

	it(`${LEDGER_FIGURE_RULE} A1 fails the draft that uses it`, () => {
		expect(
			verdictOn(
				"The council paid $12,000 for salt.",
				"Motion to purchase road salt. Motion carries.",
			),
		).toBe("fail");
	});

	it("A1 passes the same draft once the figure is left out", () => {
		expect(
			verdictOn(
				"The council bought road salt.",
				"Motion to purchase road salt. Motion carries.",
			),
		).toBe("pass");
	});

	it("A1 passes the figure once a source writes it", () => {
		expect(
			verdictOn(
				"The council paid $12,000 for salt.",
				"Purchase of road salt for $12,000.",
			),
		).toBe("pass");
	});
});

describe("A1, a scale word after digits, however it is set", () => {
	const a1 = (prose: string, source: string) =>
		figuresCheck.run(draftOf(prose), contextOf([documents(source)])).A1;

	it.each([
		["5 Hundred thousand dollars", "$500,000", "$5"],
		["5 Hundred Thousand dollars", "$500,000", "$500"],
		["$5 Million", "$5,000,000", "$5"],
		["$5-million", "$5,000,000", "$5"],
		["5  hundred thousand dollars", "$500,000", "$5"],
		["$5\nMILLION", "$5,000,000", "$5"],
		["$1.2-million", "$1,200,000", "$1"],
		["$1.2  Million", "$1,200,000", "$1"],
	])("reads the whole of %j", (text, whole, part) => {
		expect(a1(`It cost ${whole}.`, text)).toEqual({ outcome: "pass" });
		expect(a1(`It cost ${part}.`, text)).toMatchObject({ outcome: "fail" });
	});

	it("does not join a number to a word in the next paragraph", () => {
		expect(a1("The plan has 5 lots.", "Lots: 5\n\nThousand Oaks")).toEqual({
			outcome: "pass",
		});
	});
});

describe("A1, filler and slang inside an amount", () => {
	const a1 = (prose: string, source: string) =>
		figuresCheck.run(draftOf(prose), contextOf([documents(source)])).A1;

	it.each([
		["Two hundred uh fifty thousand dollars", "$200"],
		["Two hundred uh fifty thousand dollars", "$50,000"],
		["Two hundred, um, fifty thousand dollars", "$50,000"],
		["Two million plus five hundred thousand dollars", "$2,000,000"],
		["Fifty some thousand dollars", "$50"],
		["fifty, some thousand dollars", "$50"],
		["fifty or so thousand dollars", "$50"],
		["fifty grand for the roof", "$50"],
		["fifty, uh grand for the roof", "$50"],
		["thirty-odd thousand dollars", "$30"],
		["fifty-some dollars", "$50"],
	])("gives no part of %j", (text, part) => {
		expect(a1(`It cost ${part}.`, text)).toMatchObject({ outcome: "fail" });
	});

	it.each([
		["Some five residents spoke.", "5 residents spoke."],
		["so five members left", "5 members left."],
		["two million dollars, so five members voted yes", "It cost $2,000,000."],
		["two million dollars, some of it from grants", "It cost $2,000,000."],
		["on the first, um, five items", "The council took 5 items."],
		["Five thousand dollars plus fees", "It cost $5,000."],
	])("still reads %j", (text, prose) => {
		expect(a1(prose, text)).toEqual({ outcome: "pass" });
	});
});
