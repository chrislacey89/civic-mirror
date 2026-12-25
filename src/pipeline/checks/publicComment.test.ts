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
	])("passes a name the section writes with a role or office beside it: %s", (line) => {
		const minutes = `Privilege of the Floor\n${line}\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bridge."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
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

	it("passes a name when the honorific in the section goes with a different surname", () => {
		expect(a5("Mr. Reed, 12 Elm Street, asked about flooding.")).toEqual({
			outcome: "pass",
		});
	});

	// A name the prose takes from outside the marked section is resolved, so a
	// speaker label in the transcript does not fail A5. The judge in #205
	// covers this case.
	it("passes a resident named only in a transcript speaker label, by the issue's rule that names outside the section are resolved", () => {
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
			).A5,
		).toEqual({ outcome: "pass" });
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
	])("fails A5 when a role with no office or government body clears %j", (line) => {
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
	])("passes A5 when an office or government body is beside %j", (line) => {
		expect(a5(line)).toBe("pass");
	});
});

/**
 * Titles that never clear a name inside the section, even beside a
 * government body: an honorific or "resident" is no role, and an owner, a
 * teacher or an assistant there is a resident.
 */
const TITLES_THAT_NEVER_CLEAR = new Set(
	"assistant dr mr mrs ms owner resident teacher".split(" "),
);

describe("every title the extractor knows, beside a government body in the section", () => {
	it.each([...TITLES].sort())("decides %j on purpose", (word) => {
		const minutes = `Privilege of the Floor\nAda Lovelace, ${word} of Richland Township, spoke about the bar.\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe(TITLES_THAT_NEVER_CLEAR.has(word) ? "fail" : "pass");
	});
});

describe("every government word, beside a role title in the section", () => {
	// "commissioners" is an office word too, so its row passes without the
	// government list.
	const words =
		"city commission commissioners council county court department district federal highway police state town township utilities utility".split(
			" ",
		);

	it.each(words)("passes A5 for %j alone", (word) => {
		const minutes = `Privilege of the Floor\nAda Lovelace, director of the ${word}, spoke about the bar.\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("pass");
	});
});

describe("every shared body word, beside a role title in the section", () => {
	const words = "board fire library parks school schools".split(" ");

	const a5 = (body: string) => {
		const minutes = `Privilege of the Floor\nAda Lovelace, director of the ${body}, spoke about the bar.\nSupervisor Comments`;
		return publicCommentCheck.run(
			draftOf("Ada Lovelace spoke about the bar."),
			contextOf(minutes),
		).A5?.outcome;
	};

	it.each(words)("fails A5 for %j with no qualifier", (word) => {
		expect(a5(word)).toBe("fail");
	});

	// "corporation" names no government on its own, so the shared word has to
	// count for the pair to clear.
	it.each(words)("passes A5 for %j beside a qualifier", (word) => {
		expect(a5(`${word} corporation`)).toBe("pass");
	});
});

describe("every body qualifier, after the name of a shared body's officer", () => {
	// The body word before the title differs from row to row. "board" is left
	// out, since a title after it names no officer.
	const rows = [
		["City", "Fire"],
		["Corporation", "Library"],
		["County", "Parks"],
		["Department", "School"],
		["District", "Schools"],
		["Town", "Fire"],
		["Township", "Library"],
	];

	it.each(rows)("passes A5 for %j after a %j chief", (qualifier, body) => {
		const minutes = `Privilege of the Floor\n${body} Chief Ada Lovelace of Richland ${qualifier} spoke about the bar.\nSupervisor Comments`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("pass");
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
				'a name is on no officials list and has no role in the documents: "[name] asked about flooding on Elm Street." (name at 0)',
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

	it("resolves a person the documents write with a role or organisation beside", () => {
		expect(
			publicCommentCheck.run(
				draftOf("Engineer Ada Lovelace presented the bridge plans."),
				contextOf(UNMARKED_MINUTES),
			).A5,
		).toEqual({ outcome: "pass" });
	});

	it.each([
		"Ada Lovelace with Baker Tilly Municipal Advisors presented a financial outlook.",
		"Ada Lovelace, financial consultants, presented on reorganization.",
		"Ada Lovelace from Elm Paving presented the bid.",
	])("resolves a vendor the documents write as %s", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace presented to the council."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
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

	it("reads a name, title and body wrapped across lines as one", () => {
		const minutes =
			"Privilege of the Floor\nFire\nChief Ada\nLovelace of Richland\nTownship spoke.\nSupervisor Comments";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke about the bar."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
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
	])("resolves a person the documents write as %j", (line) => {
		const minutes = `Old Business\n${line}\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace presented to the council."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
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

	it("reads an organisation whose name opens with St. after the name", () => {
		const minutes =
			"Old Business\nAda Lovelace with St. Elm Bank asked about flooding.\nAdjournment";
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace spoke on flooding."),
				contextOf(minutes),
			).A5,
		).toEqual({ outcome: "pass" });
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

describe("every organisation word, after a name on a meeting with no marked public comment", () => {
	const words =
		"advisors agency architects associates association authority bank board builders bureau chamber church city co college commission committee company concrete construction consultants consulting contracting contractors corp corporation council county department designers development district electric engineering engineers excavating fire foundation group hospital inc institute legion library llc llp ltd lumber office partners paving plumbing police realty school schools services state supply town township university utilities utility".split(
			" ",
		);

	it.each(words)("passes A5 for %j", (word) => {
		const organisation = `Elm ${word.charAt(0).toUpperCase()}${word.slice(1)}`;
		const minutes = `Old Business\nAda Lovelace of ${organisation} presented the bridge plans.\nAdjournment`;
		expect(
			publicCommentCheck.run(
				draftOf("Ada Lovelace presented to the council."),
				contextOf(minutes),
			).A5?.outcome,
		).toBe("pass");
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
		).toEqual(["Bo Reed", "Reed"]);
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

/**
 * Titles that clear a name beside a private group inside the public-comment
 * section, because each names a government office on its own. Every other
 * title the extractor knows must hold there: a business owner, an HOA
 * president or a club treasurer at public comment is a resident. A title
 * added to the office list in code goes red here until it is added to this
 * list on purpose.
 */
const OFFICES_THAT_CLEAR_BESIDE_A_PRIVATE_GROUP = new Set(
	"auditor commissioner commissioners councilman councilmember councilor councilperson councilwoman judge marshal mayor prosecutor recorder representative senator sheriff superintendent treasurer trustee".split(
		" ",
	),
);

describe("every title the extractor knows, beside a private group in the section", () => {
	const minutes = (word: string) =>
		`Privilege of the Floor\nAda Lovelace, ${word} of the Oak Hills HOA, spoke about the bar.\nSupervisor Comments`;
	const draft = draftOf("Ada Lovelace spoke about the bar.");

	it.each([...TITLES].sort())("decides %j on purpose", (word) => {
		const expected = OFFICES_THAT_CLEAR_BESIDE_A_PRIVATE_GROUP.has(word)
			? "pass"
			: "fail";
		expect(
			publicCommentCheck.run(draft, contextOf(minutes(word))).A5?.outcome,
		).toBe(expected);
	});

	it("lists only words the extractor knows", () => {
		for (const word of OFFICES_THAT_CLEAR_BESIDE_A_PRIVATE_GROUP) {
			expect(TITLES.has(word)).toBe(true);
		}
	});
});
