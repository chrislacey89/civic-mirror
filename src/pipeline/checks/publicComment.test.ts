import { describe, expect, it } from "vitest";
import type { Official } from "#/pipeline/officials/types.ts";
import { TITLES } from "./names.ts";
import {
	publicCommentCheck,
	publicCommentSection,
	unresolvedNames,
} from "./publicComment.ts";
import type { CheckContext, WriteUp } from "./types.ts";

/** Minutes whose public-comment section names an invented resident. */
const MARKED_MINUTES = [
	"Old Business",
	"The council approved the bid from Elm Paving.",
	"Privilege of the Floor",
	"Ada Lovelace, 12 Elm Street, asked about flooding on Elm Street.",
	"Supervisor Comments",
	"Town Manager Bo Reed reported on the move.",
].join("\n");

function contextOf(
	documents: string | null,
	officials: readonly Official[] = [],
): CheckContext {
	return {
		input: {
			sources:
				documents === null ? [] : [{ kind: "documents", text: documents }],
			meetingContext: "Town Council, May 27, 2025",
		},
		ledger: [],
		officials,
	};
}

function draftOf(prose: string, highlights: string[] = []): WriteUp {
	return { highlights, prose };
}

describe("publicCommentCheck on minutes that mark public comment", () => {
	it("fails A5 when the prose names a non-official who spoke there, without repeating the name", () => {
		const verdict = publicCommentCheck.run(
			draftOf("Ada Lovelace asked the council about flooding on Elm Street."),
			contextOf(MARKED_MINUTES),
		).A5;
		expect(verdict).toEqual({
			outcome: "fail",
			evidence:
				'a resident at public comment is named: "[name] asked the council about flooding on Elm Street." (name at 0)',
		});
	});

	it("passes a name the prose takes from outside the section", () => {
		expect(
			publicCommentCheck.run(
				draftOf("Town Manager Bo Reed reported on the move."),
				contextOf(MARKED_MINUTES),
			).A5,
		).toEqual({ outcome: "pass" });
	});

	it("passes an official on the list who spoke there", () => {
		const lovelace: Official = {
			name: "Ada Lovelace",
			variants: [],
			role: "Town Council member",
			served: { from: "2024-01-01", to: null },
		};
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace asked about flooding."),
				contextOf(MARKED_MINUTES, [lovelace]),
			).A5,
		).toEqual({ outcome: "pass" });
	});

	it.each([
		"County Commissioner Ada Lovelace spoke about the bridge.",
		"Monroe County Highway Director Ada Lovelace spoke.",
		"Ada Lovelace, Monroe County Highway Director, spoke about the bridge.",
		"Ada Lovelace, representing Elm Paving, spoke about the bridge.",
	])("fails a name on no officials list, whatever role the section writes beside it: %s", (line) => {
		const minutes = `Privilege of the Floor\n${line}\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bridge."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});

	it("passes a street the extractor reads as a person when the record writes it after a place word", () => {
		const minutes =
			"Privilege of the Floor\nA resident on 792 Lantern Lane asked about speed limits.\nSupervisor Comments";
		expect(
			publicCommentCheck.run(
				draftOf("A resident asked for solutions to speeding on Lantern Lane."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
	});

	it("still fails a person whose surname is a street word", () => {
		const minutes =
			"Privilege of the Floor\nDenise Lane, 12 Elm Street, asked about speeding.\nSupervisor Comments";
		expect(
			publicCommentCheck.run(
				draftOf("Denise Lane asked about speeding on Elm Street."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});

	it.each([
		"Ada Lovelace, 12 Elm Street, spoke about the bridge.",
		"Ada Lovelace of Elm Street spoke about the bridge.",
		"Ada Lovelace asked the Town Manager about the bridge.",
		"Ada Lovelace, who owns the bar on Main Street, spoke about the fine.",
		"Ada Lovelace of Elm Builders LLC spoke about her fine.",
		"Ada Lovelace with the Richland Township Board spoke about the bridge.",
		"Chairman Smith recognized Ada Lovelace, 12 Elm Street, who asked about flooding.",
		"The Mayor thanked Ada Lovelace for her comments on flooding.",
	])("still fails a resident the section writes as %s", (line) => {
		const minutes = `Privilege of the Floor\n${line}\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bridge."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});
});

describe("publicCommentCheck on a resident the section writes by surname", () => {
	const a5 = (line: string, prose = "Ada Lovelace asked about flooding.") =>
		publicCommentCheck.run(
			draftOf(prose),
			contextOf(`Privilege of the Floor\n${line}\nSupervisor Comments`),
		).A5;

	it("fails a name whose surname the section writes after an honorific", () => {
		expect(
			a5("Mr. Lovelace, 12 Elm Street, asked about flooding.")?.outcome,
		).toBe("fail");
	});

	it("does not fail a name when the honorific in the section goes with a different surname", () => {
		expect(a5("Mr. Reed, 12 Elm Street, asked about flooding.")?.outcome).toBe(
			"unchecked",
		);
	});

	it("leaves a name only the transcript gives to the judge", () => {
		const context = contextOf(
			"Privilege of the Floor\nThree residents spoke.\nSupervisor Comments",
		);
		context.input.sources.push({
			kind: "transcript",
			text: "ada lovelace my basement floods",
		});
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace asked about flooding."),
				context,
			).A5?.outcome,
		).toBe("unchecked");
	});
});

describe("publicCommentCheck on a role written beside a name in the section", () => {
	const a5 = (line: string) => {
		const minutes = `Privilege of the Floor\n${line}\nSupervisor Comments`;
		return publicCommentCheck.run(
			draftOf("Ada Lovelace spoke about the bar."),
			contextOf(minutes),
		).A5?.outcome;
	};

	it.each([
		"Ada Lovelace, president of the Oak Hills HOA, spoke about the bar.",
		"Ada Lovelace, a member of the Elm Street neighbors, spoke about the bar.",
		"Attorney Ada Lovelace spoke for the neighbors.",
		"Engineer Ada Lovelace spoke about the drainage.",
		"Ada Lovelace, manager of Elm Bar, spoke about the bar.",
		"Ada Lovelace, director of the Oak Hills HOA, spoke about the bar.",
		"Chief Ada Lovelace spoke about the bar.",
		"Ada Lovelace, a member of the fire auxiliary, spoke about the bar.",
		"Ada Lovelace, chair of the Elm neighbors, spoke about the bar.",
		"Ada Lovelace, a school teacher, spoke about the bar.",
		"Ada Lovelace, library assistant, spoke about the bar.",
		"Ada Lovelace, a Richland Township school teacher, spoke about the bar.",
		"Ada Lovelace, an assistant at the county library, spoke about the bar.",
		"School Teacher Ada Lovelace of Richland Township spoke about the bar.",
		"Engineer Ada Lovelace of Richland Township spoke about the bar.",
		"Board Member Ada Lovelace of Richland Township spoke about the bar.",
		"Fire Chief Ada Lovelace spoke about the bar.",
		"School Coach Ada Lovelace of Elm Street. Town Manager Bo Reed replied.",
		"School Principal Ada Lovelace of Elm Street.\nCounty Commissioner Bo Reed replied.",
		"School Coach Ada Lovelace of Main St. Town Manager Bo Reed replied.",
		"School Coach Ada Lovelace of Elm Dr. County Commissioner Bo Reed replied.",
		"School Coach Ada Lovelace of Elm Street\nTown Manager Bo Reed replied.",
		"School Coach Ada Lovelace of Main St\nTown Manager Bo Reed replied.",
		"School Coach Ada Lovelace of County Road 12 spoke.",
		"State Street Manager Ada Lovelace spoke about the bar.",
		"Court Street President Ada Lovelace spoke about the bar.",
		"Ada Lovelace, president of the Maple Court HOA, spoke.",
		"Ada Lovelace, president of the Library Court HOA, spoke.",
		"Ada Lovelace, president of the Circle Court HOA, spoke.",
		"Ada Lovelace, president of the Lane Court HOA, spoke.",
		"Ada Lovelace, manager of the Elm Court apartments, spoke.",
		"Elm Court President Ada Lovelace spoke.",
		"Ada Lovelace, president of the Court Street association, spoke.",
		"Ada Lovelace, manager of the Court Place apartments, spoke.",
		"Ada Lovelace, director of the Highway Street clinic, spoke.",
		"Ada Lovelace, president of the State Highway 46 neighbors, spoke.",
		"Ada Lovelace, manager of the Highway 46 bar, spoke.",
		"Elm Highway President Ada Lovelace spoke.",
		"Ada Lovelace, president of the County Line Road association, spoke.",
		"School Coach Ada Lovelace of County Road South spoke.",
		"School Coach Ada Lovelace of Town Hill Road East spoke.",
		"Ada Lovelace, whose street the mayor visited, asked about paving.",
		"Ada Lovelace, in place of the mayor, spoke.",
		"Ada Lovelace, her street a town council member visited, spoke.",
		"Ada Lovelace, who asked the mayor about the bar, spoke.",
		"Ada Lovelace, who asked the town manager about the bar, spoke.",
		"Ada Lovelace, a teacher who thanked the mayor, spoke.",
		"Ada Lovelace, whose neighbor is a county commissioner, spoke.",
		"Ada Lovelace, asked the mayor about the bar.",
		"Ada Lovelace, asking the mayor about the bar, spoke.",
		"Ada Lovelace, and she asked the town manager about the bar.",
		"Ada Lovelace, a resident that asked the mayor about the bar, spoke.",
		"Ada Lovelace, a member asking the mayor about the bar, spoke.",
		"Ada Lovelace, a director of the county road association, spoke.",
		"Ada Lovelace, wife of the mayor, spoke.",
		"Ada Lovelace, a neighbor of the county commissioner, spoke.",
		"Ada Lovelace, a teacher thanking the mayor, spoke.",
		"Ada Lovelace, the mayor's wife, spoke.",
		"Ada Lovelace, the mayor’s wife, spoke.",
		"Ada Lovelace, a county commissioner's daughter, spoke.",
		"Ada Lovelace, the town manager's sister, spoke.",
		"Ada Lovelace, Mayor Reed's neighbor, spoke.",
		"Ada Lovelace, the county commissioners' clerk's son, spoke.",
		"Ada Lovelace, a member of the mayor's fan club, spoke.",
		"Ada Lovelace, a member Mayor Reed thanked, spoke.",
		"Ada Lovelace, Mayor Reed asked her to wait, spoke.",
		"Ada Lovelace, the mayor asked her to wait, spoke.",
		"Ada Lovelace, a county commissioner told her to call.",
		"Ada Lovelace, member of the Board of Directors of the Elm Valley Community Foundation of Greater Monroe County, spoke.",
		"Ada Lovelace, a member Bo Reed of the county council thanked, spoke.",
		"Friend of Ada Lovelace spoke about the bar.",
		"Mayor's Neighbor Ada Lovelace spoke.",
		"Mayor’s Neighbor Ada Lovelace spoke.",
		"Mayor Reed's Neighbor Ada Lovelace spoke.",
		"County Commissioners' Neighbor Ada Lovelace spoke.",
		"The council thanked everyone. Ada Lovelace, 12 Elm Street, spoke about the bar.",
	])("fails A5 for a resident the section writes as %j", (line) => {
		expect(a5(line)).toBe("fail");
	});

	it.each([
		"County Commissioner Ada Lovelace spoke about the bridge.",
		"Ada Lovelace, Monroe County Highway Director, spoke about the bridge.",
		"Town Attorney Ada Lovelace spoke about the fine.",
		"Council President Ada Lovelace spoke about the budget.",
		"Ada Lovelace, representing Elm Paving, spoke about the bridge.",
		"Mayor Ada Lovelace of Stinesville spoke.",
		"Fire Chief Ada Lovelace of Richland Township spoke.",
		"Ada Lovelace, Fire Chief of Richland Township, spoke about the bar.",
		"Ada Lovelace, director of the school corporation, spoke about the bar.",
		"Assistant Town Manager Ada Lovelace spoke about the bar.",
		"Ada Lovelace, the county highway director who oversees the bridge, spoke.",
		"Chief of Police Ada Lovelace spoke about the bar.",
		"Superintendent of Schools Ada Lovelace spoke about the bar.",
		"County Court Administrator Ada Lovelace spoke about the bar.",
		"Thanks for coming. County Commissioner Ada Lovelace spoke about the bridge.",
		"Town's Manager Ada Lovelace spoke about the bridge.",
	])("fails A5 for a visiting official or a group's speaker on no list: %j", (line) => {
		expect(a5(line)).toBe("fail");
	});
});

describe("every title the extractor knows, beside a name in the section", () => {
	const a5 = (line: string) =>
		publicCommentCheck.run(
			draftOf("Ada Lovelace spoke about the bar."),
			contextOf(`Privilege of the Floor\n${line}\nSupervisor Comments`),
		).A5?.outcome;

	it.each([...TITLES].sort())("fails A5 for %j", (word) => {
		expect(a5(`Ada Lovelace, ${word} of Richland Township, spoke.`)).toBe(
			"fail",
		);
		expect(a5(`Ada Lovelace, ${word} of the Oak Hills HOA, spoke.`)).toBe(
			"fail",
		);
	});
});

describe("every street word, ending a road written after a shared body's officer", () => {
	const words =
		"avenue ave boulevard blvd circle court ct drive dr highway lane ln parkway pike place pl road rd street st trail way".split(
			" ",
		);

	it.each(words)("fails A5 for %j", (word) => {
		const road = `County ${word.charAt(0).toUpperCase()}${word.slice(1)}`;
		const minutes = `Privilege of the Floor\nFire Chief Ada Lovelace of ${road} spoke about the bar.\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});
});

describe("publicCommentSection", () => {
	it("gives the lines between a Privilege of the Floor heading and the next heading", () => {
		const minutes = [
			"Old Business",
			"The council approved the bid.",
			"Privilege of the Floor",
			"Ada Lovelace, 12 Elm Street, asked about flooding.",
			"Bo Reed spoke on the same.",
			"Supervisor Comments",
			"Town Manager Mike Farmer reported on the move.",
		].join("\n");
		expect(publicCommentSection(minutes)).toBe(
			"Ada Lovelace, 12 Elm Street, asked about flooding.\nBo Reed spoke on the same.",
		);
	});

	it("is null when no heading marks public comment", () => {
		expect(
			publicCommentSection("Old Business\nThe council approved the bid."),
		).toBeNull();
	});

	it("is empty, not null, when the heading says no one spoke", () => {
		expect(
			publicCommentSection(
				"Privilege of the Floor — None\nSupervisor Comments\nThe manager spoke.",
			),
		).toBe("");
		expect(
			publicCommentSection("Privilege of the Floor - None\nAdjournment"),
		).toBe("");
	});

	it.each([
		"Privilege of the Floor §",
		"Privilege of the Floor:",
		"PUBLIC COMMENT",
		"Public Comments (3 minute limit)",
		"Citizen Comments",
	])("reads %j as the heading", (heading) => {
		expect(
			publicCommentSection(`${heading}\nAda Lovelace spoke.\nNew Business`),
		).toBe("Ada Lovelace spoke.");
	});

	it.each([
		"Nn Council Comments",
		"MN Council Comments",
		"Council Comments - None",
		"N Adjournment",
		"1 New Business",
		"Old Business",
		"Unfinished Business",
		"Reports",
		"Public Hearing",
		"Resolutions",
	])("closes the section at %j", (heading) => {
		expect(
			publicCommentSection(
				`Privilege of the Floor\nAda Lovelace spoke.\n${heading}\nBo Reed reported.`,
			),
		).toBe("Ada Lovelace spoke.");
	});

	it("does not read a mention inside a sentence as the heading", () => {
		expect(
			publicCommentSection(
				"He said public input is important to the plan.\nThe public comment period closed.\nNew Business",
			),
		).toBeNull();
	});

	it("runs to the end of the text when no heading closes it", () => {
		expect(
			publicCommentSection(
				"Privilege of the Floor\nAda Lovelace spoke.\nMotion carries.",
			),
		).toBe("Ada Lovelace spoke.\nMotion carries.");
	});

	it("keeps a section that a line like a heading interrupts", () => {
		expect(
			publicCommentSection(
				"Privilege of the Floor\nAda Lovelace spoke.\nCarries\nBo Reed spoke.\nAdjournment",
			),
		).toBe("Ada Lovelace spoke.\nCarries\nBo Reed spoke.");
	});
});

describe("publicCommentCheck on a name outside the sections it read", () => {
	const AGENDA = "Call to Order\nPublic Comment\nNew Business\nAdjournment";
	const a5 = (...documents: string[]) =>
		publicCommentCheck.run(draftOf("Ada Lovelace asked about flooding."), {
			...contextOf(null),
			input: {
				sources: documents.map((text) => ({ kind: "documents", text })),
				meetingContext: "Town Council, May 27, 2025",
			},
		}).A5?.outcome;

	it.each([
		"",
		"\nThree residents spoke.",
	])("leaves a name to the judge when its document marks no section but the agenda does, with %j under it", (text) => {
		expect(
			a5(
				AGENDA.replace("Public Comment", `Public Comment${text}`),
				"Public Comment: Ada Lovelace asked about flooding.\nNew Business",
			),
		).toBe("unchecked");
	});

	it("leaves a name to the judge when its document's only section is empty", () => {
		expect(a5(`${AGENDA}\nAda Lovelace asked about flooding.`)).toBe(
			"unchecked",
		);
	});

	it("fails a name in the second section of one document", () => {
		expect(
			a5(
				`${AGENDA}\nPublic Comment\nAda Lovelace asked about flooding.\nNew Business`,
			),
		).toBe("fail");
	});

	it("fails a name after a wrapped line that is one heading word", () => {
		expect(
			a5(
				"Public Comment\nBo Reed asked for the\nreports.\nAda Lovelace asked about flooding.\nNew Business",
			),
		).toBe("fail");
	});

	it("passes a name outside a section whose heading says no one spoke", () => {
		expect(
			a5(
				"Privilege of the Floor - None\nNew Business\nAda Lovelace was hired.",
			),
		).toBe("pass");
	});

	it("leaves a name to the judge when one of the documents that write it marks no section", () => {
		const minutes =
			"Public Comment\nBo Reed spoke.\nNew Business\nAda Lovelace was hired.";
		expect(a5(minutes)).toBe("pass");
		expect(a5(minutes, "Ada Lovelace asked about flooding.")).toBe("unchecked");
	});
});

/** Minutes with no public-comment heading, naming an invented presenter. */
const UNMARKED_MINUTES = [
	"Old Business",
	"Ada Lovelace of Elm Engineering Inc. presented the bridge plans.",
	"Bo Reed asked about flooding on Elm Street.",
	"Adjournment",
].join("\n");

const CLERK: Official = {
	name: "Bo Reed",
	variants: [],
	role: "Clerk-Treasurer",
	served: { from: "2024-01-01", to: null },
};

describe("publicCommentCheck on a meeting with no marked public comment", () => {
	it("is unchecked for A5 when the prose names a person it cannot resolve, without repeating the name", () => {
		expect(
			publicCommentCheck.run(
				draftOf("Bo Reed asked about flooding on Elm Street."),
				contextOf(UNMARKED_MINUTES),
			).A5,
		).toEqual({
			outcome: "unchecked",
			reason:
				'a name is on no officials list and code cannot tell who it is: "[name] asked about flooding on Elm Street." (name at 0)',
		});
	});

	it("resolves an official on the list", () => {
		expect(
			publicCommentCheck.run(
				draftOf("Bo Reed asked about flooding on Elm Street."),
				contextOf(UNMARKED_MINUTES, [CLERK]),
			).A5,
		).toEqual({ outcome: "pass" });
	});

	it("leaves a person the documents write with a role or organisation beside to the judge", () => {
		expect(
			publicCommentCheck.run(
				draftOf("Engineer Ada Lovelace presented the bridge plans."),
				contextOf(UNMARKED_MINUTES),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it.each([
		"Ada Lovelace with Baker Tilly Municipal Advisors presented a financial outlook.",
		"Ada Lovelace, financial consultants, presented on reorganization.",
		"Ada Lovelace from Elm Paving presented the bid.",
	])("leaves a vendor to the judge that the documents write as %s", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace presented to the council."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("ends an organisation at a line that ends on a street word", () => {
		const minutes =
			"Old Business\nAda Lovelace of Elm Street\nTown Council adjourned.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("fails a name and title wrapped across lines", () => {
		const minutes =
			"Privilege of the Floor\nFire\nChief Ada\nLovelace of Richland\nTownship spoke.\nSupervisor Comments";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});

	it.each([
		"Ada Lovelace, the mayor's wife, spoke.",
		"Ada Lovelace, who asked the town council about flooding, spoke.",
	])("does not read a title about someone else as theirs in %j", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it.each([
		"Ada Lovelace, thanked council, and left.",
		"Ada Lovelace, thanking police, spoke.",
		"Ada Lovelace, praised schools, spoke.",
		"Ada Lovelace, called office, spoke.",
	])("does not read a group's name in %j", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it.each([
		"Ada Lovelace, Elm Engineering, presented the plans.",
		"Ada Lovelace, Town Engineer, presented the plans.",
	])("leaves a person to the judge that the documents write as %j", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace presented to the council."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("does not resolve a person by an organisation word that is not beside the name", () => {
		const minutes =
			"Old Business\nCouncil heard Ada Lovelace on flooding.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it.each([
		"Ada Lovelace of Richland. Council members asked about flooding.",
		"Ada Lovelace of Main St. Council members asked about flooding.",
		"Ada Lovelace of County Road 12 asked about flooding.",
		"Ada Lovelace of County Road South spoke.",
		"Ada Lovelace of Town Hill Road East spoke.",
		"Ada Lovelace, 4510 County Road 12, asked about flooding.",
		"Ada Lovelace, 4510 West State Road 46, asked about flooding.",
		"Ada Lovelace, County Road 12, asked about flooding.",
		"Ada Lovelace, 12 State Route 46, asked about flooding.",
		"Ada Lovelace, 12B Church Hill, asked about flooding.",
	])("does not read an organisation after the name in %j", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("does not read an organisation from a road's name before the name", () => {
		const minutes =
			"Old Business\nCounty Road South Ada Lovelace spoke.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("leaves a person beside an organisation that opens with St. to the judge", () => {
		const minutes =
			"Old Business\nAda Lovelace with St. Elm Bank asked about flooding.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("is unchecked on a transcript-only meeting for anyone not on the list", () => {
		const ctx: CheckContext = {
			...contextOf(null, [CLERK]),
			input: {
				sources: [{ kind: "transcript", text: "ada lovelace said the bridge" }],
				meetingContext: "Town Council, May 27, 2025",
			},
		};
		expect(
			publicCommentCheck.run(
				draftOf("Bo Reed and Ada Lovelace discussed the bridge."),
				ctx,
			).A5?.outcome,
		).toBe("unchecked");
	});

	it("passes when every name is resolved or there is none", () => {
		expect(
			publicCommentCheck.run(
				draftOf("The council approved the bridge plans."),
				contextOf(UNMARKED_MINUTES),
			).A5,
		).toEqual({ outcome: "pass" });
	});
});

describe("publicCommentCheck on a name written after the word from", () => {
	it("is unchecked for a person with a street surname whom the documents write after from", () => {
		const minutes =
			"Old Business\nA letter from Denise Lane was read.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Denise Lane asked about flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});
});

describe("unresolvedNames", () => {
	it("lists the names the check could not resolve, as the draft writes them", () => {
		expect(
			unresolvedNames(
				draftOf("Bo Reed and Ada Lovelace discussed the bridge. Reed said no."),
				contextOf(UNMARKED_MINUTES),
			),
		).toEqual(["Bo Reed", "Ada Lovelace", "Reed"]);
	});

	it("is empty when the minutes mark public comment", () => {
		expect(
			unresolvedNames(
				draftOf("Ada Lovelace asked about flooding."),
				contextOf(MARKED_MINUTES),
			),
		).toEqual([]);
	});
});

describe("A5 evidence", () => {
	const minutes = [
		"Privilege of the Floor",
		"Ada Lovelace and Bo Reed asked about flooding.",
		"Adjournment",
	].join("\n");

	it("replaces every flagged name in the sentence, each line at its own offset", () => {
		const verdict = publicCommentCheck.run(
			draftOf("Ada Lovelace and Bo Reed asked about flooding on Elm Street."),
			contextOf(minutes),
		).A5;
		expect(verdict).toEqual({
			outcome: "fail",
			evidence: [
				'a resident at public comment is named: "[name] and [name] asked about flooding on Elm Street." (name at 0)',
				'a resident at public comment is named: "[name] and [name] asked about flooding on Elm Street." (name at 17)',
			].join("\n"),
		});
	});

	it("blanks whole words only, and each word of a full name on its own", () => {
		const section = [
			"Privilege of the Floor",
			"Ada Lovelace and her spouse Ada spoke. Bo Reed spoke.",
			"Adjournment",
		].join("\n");
		const verdict = publicCommentCheck.run(
			draftOf(
				"Ada Lovelace, whose spouse Ada owns the Lovelaceville bar, spoke. Reed said the Reedsville road is bad.",
			),
			contextOf(section),
		).A5;
		expect(verdict?.outcome).toBe("fail");
		expect(verdict?.outcome === "fail" ? verdict.evidence : "").toBe(
			[
				'a resident at public comment is named: "[name], whose spouse [name] owns the Lovelaceville bar, spoke." (name at 0)',
				'a resident at public comment is named: "[name] said the Reedsville road is bad." (name at 0)',
			].join("\n"),
		);
	});

	it("leaves no part of a name behind when the prose also uses the surname alone, in a highlight or the prose", () => {
		const draft = draftOf(
			"Ada Lovelace asked about flooding. Lovelace said the creek rose.",
			["Ada Lovelace asks council to fix flooding"],
		);
		const unmarked = "Old Business\nAda Lovelace asked about flooding.";
		for (const ctx of [contextOf(minutes), contextOf(unmarked)]) {
			const verdict = publicCommentCheck.run(draft, ctx).A5;
			const text =
				verdict?.outcome === "fail"
					? verdict.evidence
					: verdict?.outcome === "unchecked"
						? verdict.reason
						: "";
			expect(text).not.toBe("");
			expect(text).not.toMatch(/Ada|Lovelace/);
			expect(text).toContain("[name] asks council to fix flooding");
		}
	});
});

describe("publicCommentCheck on a heading word a wrapped sentence leaves on its own line", () => {
	it.each([
		"Ordinance 2025-07.",
		"Ordinance 2025-07",
		"Resolution 2025-14.",
		"New Business.",
	])("fails a resident written after the line %j", (line) => {
		const minutes = `Privilege of the Floor\nCarl Gauss, 4 Oak Street, spoke against\n${line}\nAda Lovelace, 12 Elm Street, asked about flooding.\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace asked about flooding."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("fail");
	});

	it("leaves a name to the judge when only numbered items follow the heading", () => {
		const agenda =
			"Public Comment\nResolution 2025-14\nAda Lovelace Park design\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace was discussed."),
				contextOf(agenda),
			).A5?.outcome,
		).toBe("unchecked");
	});
});

describe("publicCommentCheck on a public-comment heading with a qualifier", () => {
	const a5 = (minutes: string) =>
		publicCommentCheck.run(
			draftOf("Ada Lovelace asked about flooding."),
			contextOf(minutes),
		).A5?.outcome;

	it.each([
		"Public Comment on Agenda Items",
		"Public Comment - Agenda Items",
		"Public Comment Period",
		"Public Comments on Non-Agenda Items",
		"Public Comment (Agenda Items Only)",
		"PUBLIC COMMENT PERIOD:",
		"3. Public Input Session",
	])("fails a resident named under %j beside a section it can read", (heading) => {
		for (const other of [
			"Public Comment\nBo Reed spoke.",
			"Public Comment - None",
		]) {
			expect(
				a5(
					`${other}\nNew Business\n${heading}\nAda Lovelace asked about flooding.\nNew Business`,
				),
			).toBe("fail");
		}
	});

	it.each([
		"public comment period.",
		"public comment on agenda items",
		"Public Comment Period.",
		"The Public Comment Period",
		"Public comment period closed",
	])("does not read %j as a heading that clears a name elsewhere", (line) => {
		expect(a5(`Ada Lovelace was hired.\n${line}\nBo Reed spoke.`)).toBe(
			"unchecked",
		);
	});
});

describe("publicCommentCheck on what a qualified heading may decide", () => {
	const a5 = (minutes: string) =>
		publicCommentCheck.run(
			draftOf("Ada Lovelace asked about flooding."),
			contextOf(minutes),
		).A5?.outcome;

	it("does not clear a name outside its sections", () => {
		expect(
			a5(
				"Public Comment on Agenda Items\nNone\nNew Business\nA motion carried.\nPublic Comment on Items Not on the Agenda\nAda Lovelace asked about flooding.\nAdjournment",
			),
		).toBe("unchecked");
	});

	it("holds a name written on its own line inside another section", () => {
		expect(
			a5(
				"Public Comment\nBo Reed spoke.\nPublic Comment Period (Ada Lovelace)\nShe spoke.\nNew Business",
			),
		).toBe("fail");
	});

	it.each([
		"New Business\nA motion carried.",
		"Public Comment\nNew Business",
	])("does not count as read when another heading follows it: %j", (rest) => {
		expect(a5(`Ada Lovelace was hired.\nPublic Comment Period\n${rest}`)).toBe(
			"unchecked",
		);
	});
});

describe("A5 evidence on names the draft's flagged names do not cover", () => {
	const evidenceOf = (prose: string, minutes: string) => {
		const verdict = publicCommentCheck.run(
			draftOf(prose),
			contextOf(minutes),
		).A5;
		return verdict?.outcome === "fail"
			? verdict.evidence
			: verdict?.outcome === "unchecked"
				? verdict.reason
				: "";
	};

	it("blanks a commenter's surname written alone beside another flagged name", () => {
		const minutes =
			"Privilege of the Floor\nAda Lovelace, 12 Elm Street, spoke.\nBo Reed asked about flooding.\nAdjournment";
		expect(
			evidenceOf("Bo Reed asked about the Lovelace culvert.", minutes),
		).toBe(
			'a resident at public comment is named: "[name] asked about the [name] culvert." (name at 0)',
		);
	});

	it.each([
		"Privilege of the Floor\nAda and Dan Lovelace spoke.\nAdjournment",
		"Privilege of the Floor\nDan Lovelace spoke.\nAdjournment",
		"Old Business\nDan Lovelace spoke.",
	])("blanks a first name paired under one surname, given %j", (minutes) => {
		const evidence = evidenceOf(
			"Ada and Dan Lovelace asked about flooding.",
			minutes,
		);
		expect(evidence).toContain('"[name] and [name] asked about flooding."');
		expect(evidence).not.toMatch(/Ada|Dan|Lovelace/);
	});

	it("keeps words that are no part of a flagged or commenter's name", () => {
		expect(
			evidenceOf(
				"Dan Lovelace asked about Elm Street and Oak Street.",
				"Privilege of the Floor\nDan Lovelace spoke.\nAdjournment",
			),
		).toBe(
			'a resident at public comment is named: "[name] asked about Elm Street and Oak Street." (name at 0)',
		);
	});
});

describe("publicCommentCheck on a summary that writes a name another way", () => {
	const minutes = [
		"PUBLIC COMMENT",
		"Ada van Buren spoke about the culvert.",
		"Grace Hopper spoke about the INDOT LPA agreement.",
		"COUNCIL COMMENTS",
		"The INDOT LPA paperwork is filed. MVH FUND balances were read.",
	].join("\n");
	const context = contextOf(minutes);
	const a5 = (prose: string) =>
		publicCommentCheck.run(draftOf(prose), context).A5;

	it.each([
		"The council heard GRACE HOPPER on the culvert.",
		"The council heard Ada van Buren on the culvert.",
		"The council heard ADA VAN BUREN on the culvert.",
	])("fails a commenter written as %s", (prose) => {
		const verdict = a5(prose);
		expect(verdict?.outcome).toBe("fail");
		expect(JSON.stringify(verdict)).not.toMatch(/hopper|buren/i);
	});

	it.each([
		"The culvert complaint from Hopper was tabled.",
		"The culvert complaint from HOPPER was tabled.",
	])("leaves a surname alone unchecked in %s", (prose) => {
		const verdict = a5(prose);
		expect(verdict?.outcome).toBe("unchecked");
		expect(JSON.stringify(verdict)).not.toMatch(/hopper/i);
	});

	it.each([
		"INDOT will review the MVH FUND.",
		"The INDOT LPA agreement was approved.",
		"Hoppers were bought for the salt barn.",
	])("passes %s", (prose) => {
		expect(a5(prose)?.outcome).toBe("pass");
	});
});

describe("publicCommentCheck on a surname with particles after an honorific", () => {
	const a5 = (lines: string, name: string) =>
		publicCommentCheck.run(
			draftOf(`A refund went to ${name}.`),
			contextOf(`Privilege of the Floor\n${lines}\nSupervisor Comments`),
		).A5?.outcome;

	it.each([
		["Mr. van Buren spoke.", "Ada van Buren"],
		["Mr. Van Buren spoke.", "Ada van Buren"],
		["Mr. van\nBuren spoke.", "Ada van Buren"],
		["Mr. van Buren spoke.", "Ada Van Buren"],
		["Ms. de la Cruz spoke.", "Ana de la Cruz"],
		["Mr. Buren spoke.", "Ada van Buren"],
	])("fails a name where the section writes %j", (lines, name) => {
		expect(a5(lines, name)).toBe("fail");
	});

	it.each([
		["Mr. van Buren spoke.", "Ada Buren"],
		["Mr. van Reed spoke.", "Ada van Buren"],
	])("does not fail where the section writes %j and the draft %s", (lines, name) => {
		expect(a5(lines, name)).toBe("unchecked");
	});

	it("does not clear a name that only an honorific outside the section writes", () => {
		const minutes =
			"Privilege of the Floor\nThree residents spoke.\nSupervisor Comments\nMr. van Buren presented the bid.";
		expect(
			publicCommentCheck.run(
				draftOf("A refund went to Ada van Buren."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("unchecked");
	});
});

describe("publicCommentCheck on the second speaker in a list", () => {
	const minutes =
		"Privilege of the Floor\nAda Lovelace, 12 Elm Street\nCy Palmer, 14 Oak Street\nSupervisor Comments";

	it.each([
		["Cy Palmer asked for a drain.", "fail"],
		["The council heard about the Palmer drain.", "unchecked"],
	])("decides %j as %s", (prose, outcome) => {
		expect(
			publicCommentCheck.run(draftOf(prose), contextOf(minutes)).A5?.outcome,
		).toBe(outcome);
	});
});

describe("publicCommentCheck on a listed speaker's surname alone", () => {
	const ctx = contextOf(
		"Privilege of the Floor\nAda Lovelace, 12 Elm Street\nCy Palmer, 14 Oak Street\nSupervisor Comments",
	);
	const a5 = (prose: string) =>
		publicCommentCheck.run(draftOf(prose), ctx).A5?.outcome;

	it.each([
		"PALMER asked for a drain.",
		"THE PALMER DRAIN was discussed.",
	])("leaves %j unchecked", (prose) => {
		expect(a5(prose)).toBe("unchecked");
	});

	it.each([
		"The Oak Street drain was discussed.",
		"The palmer drain was discussed.",
	])("passes %j", (prose) => {
		expect(a5(prose)).toBe("pass");
	});
});

describe("publicCommentCheck on a summary with words in capitals", () => {
	const section = (...lines: string[]) =>
		contextOf(
			["Privilege of the Floor", ...lines, "Supervisor Comments"].join("\n"),
		);
	const mixed = section("Ada Lovelace asked about flooding.");
	const capitals = section(
		"ADA LOVELACE ASKED ABOUT FLOODING ON ELM STREET.",
		"",
		"GRACE HOPPER AND DAN REED SPOKE.",
	);
	const list = section(
		"1. ADA LOVELACE, 12 ELM STREET",
		"2. CY PALMER, 9 OAK STREET",
	);
	const a5 = (prose: string, ctx: CheckContext) =>
		publicCommentCheck.run(draftOf(prose), ctx).A5?.outcome;

	it.each([
		["ADA LOVELACE asked for a drain.", mixed],
		["A refund went to MR. LOVELACE.", mixed],
		["RESIDENT ADA LOVELACE SPOKE.", mixed],
		["ADA LOVELACE asked for a drain.", capitals],
		["DAN REED asked for a drain.", capitals],
		["ADA LOVELACE AND GRACE HOPPER asked for a drain.", capitals],
		["CY PALMER asked for a drain.", list],
	])("fails a commenter in %s", (prose, ctx) => {
		expect(a5(prose, ctx)).toBe("fail");
	});

	it("leaves a commenter's surname after another first name unchecked", () => {
		expect(a5("DAN LOVELACE asked for a drain.", mixed)).toBe("unchecked");
	});

	it.each([
		"The town applied for a US EPA grant.",
		"The money comes from the LIT ED fund.",
		"The board hired HWC LLP and GRW PC.",
		"The town will use INDOT CCMG money for paving.",
		"LANTERN LANE was paved.",
	])("passes %s", (prose) => {
		for (const ctx of [mixed, capitals, list]) {
			expect(a5(prose, ctx)).toBe("pass");
		}
	});

	it("reads a surname after another first name by who spoke", () => {
		const prose = "KEVIN PALMER presented the bid.";
		expect(a5(prose, mixed)).toBe("pass");
		expect(a5(prose, capitals)).toBe("pass");
		expect(a5(prose, list)).toBe("unchecked");
	});

	it("passes an engineer the minutes name who shares a commenter's surname", () => {
		const minutes =
			"Privilege of the Floor\nAda Lovelace asked about flooding.\nSupervisor Comments\nEngineer Dan Lovelace presented the bid.";
		expect(a5("DAN LOVELACE presented the bid.", contextOf(minutes))).toBe(
			"pass",
		);
	});
});

describe("publicCommentCheck on a surname that is also a word of a place or a group", () => {
	const minutesWith = (outside: string) =>
		contextOf(
			MARKED_MINUTES.replace("Ada Lovelace,", "Ada Park,").replace(
				"Old Business",
				`Old Business\n${outside}`,
			),
		);
	const a5Of = (prose: string, outside: string) =>
		publicCommentCheck.run(draftOf(prose), minutesWith(outside)).A5?.outcome;

	it("passes the word when the minutes write it in a department's name", () => {
		expect(
			a5Of("Repairs to the Park shelter.", "The Park Department mowed."),
		).toBe("pass");
	});

	it("does not pass the surname alone when the minutes write no such name", () => {
		expect(a5Of("Repairs for Park.", "The board met.")).toBe("unchecked");
	});

	it.each([
		"The Ada Park Annexation was tabled.",
		"Ada Park Easement Agreement",
		"ADA B. PARK FENCE PERMIT",
	])("does not pass the surname alone when the minutes write %j", (outside) => {
		expect(a5Of("Repairs for Park.", outside)).toBe("unchecked");
	});

	it("passes the word when a department's name stands beside the commenter's full name", () => {
		expect(
			a5Of(
				"Repairs to the Park shelter.",
				"Ada Park Easement\nThe Park Department mowed.",
			),
		).toBe("pass");
	});

	it("still fails the commenter's full name", () => {
		expect(a5Of("Ada Park asked.", "The Park Department mowed.")).toBe("fail");
	});
});

describe("publicCommentCheck evidence for a name in capitals that does not fail", () => {
	const ctx = contextOf(
		"Privilege of the Floor\nAda Lovelace asked about flooding.\nSupervisor Comments",
	);
	const evidence = (prose: string) => {
		const verdict = publicCommentCheck.run(draftOf(prose), ctx).A5;
		return verdict?.outcome === "fail" ? verdict.evidence : "";
	};

	it("blanks it", () => {
		expect(evidence("ADA LOVELACE and CY PALMER asked for a drain.")).toContain(
			'"[name] and [name] asked for a drain."',
		);
	});

	it("keeps words in capitals that are no one's name", () => {
		expect(evidence("Ada Lovelace asked about the MVH FUND.")).toContain(
			"the MVH FUND",
		);
	});
});

describe("publicCommentCheck on an official's name followed by a record word", () => {
	const officials: Official[] = [
		{
			name: "Bo Reed",
			role: "Manager",
			variants: [],
			served: { from: "2025-01-01", to: null },
		},
	];
	const a5Of = (comment: string, prose: string) =>
		publicCommentCheck.run(
			draftOf(prose),
			contextOf(
				`Privilege of the Floor\n${comment}\nSupervisor Comments`,
				officials,
			),
		).A5?.outcome;

	it.each([
		"The council reviewed Bo Reed Training, a new course.",
		"BO REED TRAINING was reviewed.",
	])("passes %j when public comment asks about it", (prose) => {
		expect(
			a5Of("Ada Lovelace asked about Bo Reed Training, a new course.", prose),
		).toBe("pass");
	});

	it("still fails a speaker whose surname is a record word", () => {
		expect(a5Of("Mary Ann Lease asked.", "Mary Ann Lease asked.")).toBe("fail");
	});
});
