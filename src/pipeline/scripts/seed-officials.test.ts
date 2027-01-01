import { describe, expect, it } from "vitest";
import { officialCandidates } from "./seed-officials.ts";

const meeting = (date: string, text: string) => ({ date, text });

describe("officialCandidates", () => {
	const minutes = [
		meeting("2025-01-13", "Town Manager Ada Lovelace reported. Bo Reed spoke."),
		meeting("2025-02-10", "Ada Lovelace, Town Manager, reported."),
		meeting(
			"2025-03-10",
			"Mx. Lovelace left. Town Manager Ada Lovelace stayed.",
		),
	];

	it("lists a name in at least the given number of meetings, with the dates it was seen and the roles beside it", () => {
		expect(officialCandidates(minutes, 2)).toEqual([
			{
				name: "Ada Lovelace",
				meetings: 3,
				first: "2025-01-13",
				last: "2025-03-10",
				roles: ["Town Manager"],
			},
		]);
	});

	it("leaves out a name in fewer meetings", () => {
		expect(officialCandidates(minutes, 4)).toEqual([]);
	});
});

describe("officialCandidates on a surname with a particle or a record word", () => {
	const namesIn = (text: string) =>
		officialCandidates([meeting("2025-01-13", text)], 1).map(
			({ name }) => name,
		);

	it.each([
		["Town Manager Ada van Buren reported.", "Ada van Buren"],
		["Mary Ann Lease, Town Manager, reported.", "Mary Ann Lease"],
	])("lists the whole name in %j", (text, name) => {
		expect(namesIn(text)).toEqual([name]);
	});

	it("leaves a record word off a name no one is written as speaking", () => {
		expect(namesIn("Refund to Ada Lovelace Payment")).toEqual(["Ada Lovelace"]);
	});
});

describe("officialCandidates on a name some meetings cut at a record word", () => {
	const counts = (...texts: string[]) =>
		officialCandidates(
			texts.map((text, i) => meeting(`2025-0${i + 1}-13`, text)),
			1,
		).map(({ name, meetings }) => [name, meetings]);

	it("counts the shorter form towards the longer name another meeting gives", () => {
		expect(
			counts(
				"Present: Mary Ann Lease",
				"Motion by Mary Ann Lease and passed.",
				"Mary Ann Lease reported.",
			),
		).toEqual([["Mary Ann Lease", 3]]);
	});

	it("keeps a second person who has the shorter name", () => {
		expect(
			counts(
				"Mary Ann reported.",
				"Present: Mary Ann Lease, Mary Ann",
				"Mary Ann Lease reported. Mary Ann Lease Road was paved.",
				"Mary Ann spoke on Mary Ann Lease Road.",
			),
		).toEqual([
			["Mary Ann", 3],
			["Mary Ann Lease", 2],
		]);
	});

	it.each([
		"Rose Mary Ann Lease was absent.",
		"North Mary Ann Lease was paved.",
	])("does not count %j towards the longer name", (text) => {
		expect(counts("Mary Ann Lease reported.", text)).toContainEqual([
			"Mary Ann Lease",
			1,
		]);
	});
});

describe("officialCandidates on a name with an initial", () => {
	const rolesOf = (text: string) =>
		officialCandidates(
			[meeting("2025-01-13", `Ada B. Lovelace reported. ${text}`)],
			1,
		).find(({ name }) => name === "Ada B. Lovelace")?.roles;

	it.each([
		"Town Clerk Ada B. Lovelace reported.",
		"Ada B. Lovelace, Town Clerk, reported.",
	])("lists the role beside it in %j", (text) => {
		expect(rolesOf(text)).toEqual(["Town Clerk"]);
	});

	it.each([
		"Town Clerk Ada Bo Lovelace reported.",
		"Ada Bo Lovelace, Town Clerk, reported.",
	])("leaves another person's role in %j", (text) => {
		expect(rolesOf(text)).toEqual([]);
	});
});
