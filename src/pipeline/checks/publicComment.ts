import {
	AFTER_STREET_ABBREVIATION,
	failOrPass,
	passagesOf,
	sentencesOf,
} from "./figures.ts";
import { extractNames, namedIn, onOfficialsList, TITLES } from "./names.ts";
import type { CheckContext, CodeCheck, WriteUp } from "./types.ts";

/**
 * What may sit on a heading line beside its words: OCR noise before it
 * ("Nn Council Comments", "1 New Business"), a time limit after it, and
 * "None" where no one spoke.
 */
const BEFORE_HEADING = String.raw`^(?:[^\p{L}\n]{0,4}|\p{L}{1,2} |\d{1,2}[.)]? )?`;
const AFTER_HEADING = String.raw`(?:[^\p{L}\n]*(?:none|\([^)]*\))?[^\p{L}\n]*)?$`;

function heading(names: readonly string[]): RegExp {
	return new RegExp(
		`${BEFORE_HEADING}(?:${names.join("|")})${AFTER_HEADING}`,
		"iu",
	);
}

/** A line that heads the public-comment section, as the minutes print it. */
const SECTION_HEADING = heading([
	"privilege of the floor",
	"public comments?",
	"citizens?'? comments?",
	"public input",
	"public participation",
	"comments? from the public",
]);

/**
 * A line that heads the section after public comment. Any agenda heading
 * will do: a section no heading closes runs to the end of the text.
 */
const NEXT_HEADING = heading([
	"supervisor comments",
	"council comments",
	"commissioner comments",
	"board comments",
	"staff comments",
	"adjournment",
	"new business",
	"old business",
	"unfinished business",
	"reports?",
	"department reports?",
	"staff reports?",
	"public hearings?",
	"resolutions?",
	"ordinances?",
	"consent agenda",
	"action items",
	"announcements",
	"executive session",
	"approval of minutes",
	"next meeting",
]);

/**
 * The public-comment section of a document's text: the lines after its
 * heading, up to the next heading. Empty when the heading says no one spoke;
 * null when no heading marks one.
 */
export function publicCommentSection(documentsText: string): string | null {
	const lines = documentsText.split(/\r?\n/).map((line) => line.trim());
	const start = lines.findIndex((line) => SECTION_HEADING.test(line));
	if (start === -1) return null;
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => NEXT_HEADING.test(line));
	return rest.slice(0, end === -1 ? undefined : end).join("\n");
}

/**
 * The public-comment sections of a meeting's documents, joined; null when
 * no document marks one.
 */
function publicCommentOf(ctx: CheckContext): string | null {
	const sections = ctx.input.sources
		.filter((source) => source.kind === "documents")
		.map((source) => publicCommentSection(source.text))
		.filter((section) => section !== null);
	return sections.length === 0 ? null : sections.join("\n");
}

/**
 * Title words that give a person a role. An honorific gives none, and the
 * rubric reads a business owner at public comment as a resident.
 */
const ROLE_WORDS: ReadonlySet<string> = new Set(
	[...TITLES].filter(
		(word) => !["mr", "mrs", "ms", "dr", "owner", "resident"].includes(word),
	),
);

/**
 * The role words that may clear a name inside the public-comment section. A
 * teacher or an assistant speaking there is a resident, whoever employs them.
 */
const SECTION_ROLE_WORDS: ReadonlySet<string> = new Set(
	[...ROLE_WORDS].filter((word) => !["teacher", "assistant"].includes(word)),
);

/**
 * Offices that name a government body on their own. Inside the public-comment
 * section one of these beside a name reads as an official of another body
 * speaking. Any other title (manager, chief, director, chair, member) is
 * also held by private groups, so it clears only beside a government word.
 */
const OFFICE_WORDS: ReadonlySet<string> = new Set(
	"commissioner commissioners councilman councilwoman councilmember councilor councilperson mayor marshal sheriff superintendent trustee treasurer auditor recorder prosecutor judge senator representative".split(
		" ",
	),
);

/** Words that name a government body wherever they stand in a run. */
const GOVERNMENT_WORDS: ReadonlySet<string> = new Set(
	"county town city township state federal department commission commissioners council district police highway utilities utility court".split(
		" ",
	),
);

/**
 * Words that name a government body only beside a qualifier: a private group
 * has a board, a fire auxiliary or a library club too, and a resident may be
 * a school teacher.
 */
const SHARED_BODY_WORDS: ReadonlySet<string> = new Set(
	"fire school schools board parks library".split(" "),
);

/** Words that make a shared body word a government's: "fire department". */
const BODY_QUALIFIERS: ReadonlySet<string> = new Set(
	"department county town township city district corporation".split(" "),
);

/**
 * `text` without roads' names: a street word with the capitalised words and
 * the one word written before it ("County Line Road", "State Street"), and a
 * numbered highway with its "State" or "County" ("State Highway 46"). A street
 * word before another ends no road: "Court" is the name in "Court Street". "Court"
 * and "Highway" also name bodies, so they end a road only after a capitalised
 * name ("Maple Court"), not after a government or role word ("County Court",
 * "Assistant Highway Director").
 */
function withoutRoadNames(text: string): string {
	const streetWords = [...STREET_WORDS]
		.map((word) =>
			[...word].map((letter) => `[${letter}${letter.toUpperCase()}]`).join(""),
		)
		.join("|");
	const roadName = new RegExp(
		String.raw`(?<![\p{L}'’-])(?:\p{Lu}[\p{L}'’-]* )*([\p{L}'’-]+) (${streetWords})(?![\p{L}])(?! (?:${streetWords})(?![\p{L}]))`,
		"gu",
	);
	return text
		.replace(roadName, (road, name: string, street: string) => {
			const namesBody =
				GOVERNMENT_WORDS.has(street.toLowerCase()) &&
				(!/^\p{Lu}/u.test(name) ||
					name === "The" ||
					hasAny(name, ROLE_WORDS) ||
					hasAny(name, GOVERNMENT_WORDS));
			return namesBody ? road : "";
		})
		.replace(/(?:\b(?:state|county)\s+)?\bhighway\s+\d+/giu, "");
}

/** Whether `text` names a government body, outside any road's name. */
function hasGovernmentBody(text: string): boolean {
	const body = withoutRoadNames(text);
	return (
		hasAny(body, GOVERNMENT_WORDS) ||
		(hasAny(body, SHARED_BODY_WORDS) && hasAny(body, BODY_QUALIFIERS))
	);
}

/**
 * Whether `text` names an office: an office that names a government body on
 * its own, or a role title beside a government body. "President", "member"
 * or "manager" alone names no office.
 */
function hasOffice(text: string): boolean {
	return (
		hasAny(text, OFFICE_WORDS) ||
		(hasAny(text, SECTION_ROLE_WORDS) && hasGovernmentBody(text))
	);
}

/**
 * Whether the name between `before` and `after` belongs to an officer of the
 * body written after it: "Fire Chief Ada Lovelace of Richland Township". The
 * title must follow a shared body word, because a resident is "of Richland
 * Township" too ("Engineer Ada Lovelace of Richland Township"). "Board" is
 * left out, since "board member" is as common in a private group.
 */
function isOfficerOfBodyAfter(before: string, after: string): boolean {
	const words = wordsOf(before);
	const hasBodyTitle = words.some(
		(word, index) =>
			word !== "board" &&
			SHARED_BODY_WORDS.has(word) &&
			SECTION_ROLE_WORDS.has(words[index + 1] ?? ""),
	);
	return hasBodyTitle && hasAny(bodyAfter(after), BODY_QUALIFIERS);
}

/** Words an organisation's name ends with or contains, never a street's. */
const ORG_WORDS: ReadonlySet<string> = new Set(
	"advisors agency architects associates association authority bank board builders bureau chamber church city co college commission committee company concrete construction consultants consulting contracting contractors corp corporation council county department designers development district electric engineering engineers excavating fire foundation group hospital inc institute legion library llc llp ltd lumber office partners paving plumbing police realty school schools services state supply town township university utilities utility".split(
		" ",
	),
);

/** Lowercased words, with punctuation gone. */
function wordsOf(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^\p{L}]+/u)
		.filter((word) => word !== "");
}

function hasAny(text: string, words: ReadonlySet<string>): boolean {
	return wordsOf(text).some((word) => words.has(word));
}

/** An organisation written after of, with, from or representing. */
const ORG_AFTER =
	/^,?\s*(?:of|with|from|for|representing|on behalf of)\s+((?:the\s+)?(?:\p{Lu}[\p{L}&.'’-]*\s*){1,6})/u;

/**
 * The body or organisation written after a name, or nothing. It ends with its
 * sentence, with "St." or "Dr." closing a street's name, or with a line that
 * ends on a street word, which may have no period. Any other line break is a
 * wrapped line. One that ends in a
 * street word is a road ("of County Road 12"), and a road's name inside it is
 * left out ("of County Road South").
 */
function bodyAfter(after: string): string {
	const lines = after.split("\n");
	const road = lines.findIndex((line) =>
		STREET_WORDS.has(wordsOf(line).at(-1) ?? ""),
	);
	const written = lines
		.slice(0, road === -1 ? undefined : road + 1)
		.join(" ")
		.replace(/\s+/g, " ");
	const sentence = sentencesOf(written.match(ORG_AFTER)?.[1] ?? "")[0] ?? "";
	const body = sentence.split(AFTER_STREET_ABBREVIATION)[0] ?? "";
	return STREET_WORDS.has(wordsOf(body).at(-1) ?? "")
		? ""
		: withoutRoadNames(body);
}

/**
 * The capitalised words written directly before a name, with nothing else
 * between: "County Commissioner " in "met County Commissioner Ada Lovelace".
 * A lowercase "of" or "for" (with an optional "the") between two capitalised
 * words is part of the run: "Chief of Police ". Any other lowercase word, or
 * punctuation after a word, ends it.
 */
function capitalisedRunBefore(before: string): string {
	return (
		before.match(
			/(?:\p{Lu}[\p{L}'’-]* (?:(?:of|for)(?: the)? (?=\p{Lu}))?)+$/u,
		)?.[0] ?? ""
	);
}

/** Whether `word` is a role, body, qualifier or street word ("county road"). */
function isTitleVocabulary(word: string): boolean {
	const lower = word.toLowerCase();
	return (
		ROLE_WORDS.has(lower) ||
		GOVERNMENT_WORDS.has(lower) ||
		SHARED_BODY_WORDS.has(lower) ||
		BODY_QUALIFIERS.has(lower) ||
		STREET_WORDS.has(lower)
	);
}

/** Whether `word` may stand in a title: a capitalised word ("Monroe") too. */
function isTitleWord(word: string): boolean {
	return /^\p{Lu}/u.test(word) || isTitleVocabulary(word);
}

/** "Mayor's", or the plural "commissioners'". */
const POSSESSIVE = /(?:['’]s|s['’])$/u;

/**
 * `run` without any person's possessive and what stands before it: in
 * "Mayor's Neighbor " the office is the mayor's. A possessive is a person's
 * when it is a role word or no title vocabulary ("Reed's"); a body's
 * ("Town's Manager ") stays.
 */
function withoutAnothersTitle(run: string): string {
	const words = run.split(" ");
	const last = words
		.map((word) => {
			const owner = word.replace(/['’]s?$/u, "");
			return (
				POSSESSIVE.test(word) &&
				(ROLE_WORDS.has(owner.toLowerCase()) || !isTitleVocabulary(owner))
			);
		})
		.lastIndexOf(true);
	return words.slice(last + 1).join(" ");
}

/** A capitalised word after a role word is a person's name: "Mayor Reed". */
function isNameAfterRole(word: string, previous: string): boolean {
	return (
		ROLE_WORDS.has(previous.toLowerCase()) &&
		/^\p{Lu}/u.test(word) &&
		!isTitleVocabulary(word)
	);
}

/** "of" or "for" inside a title, and the "the" after one. */
function isBridge(word: string, previous: string): boolean {
	const bridge = /^(?:of|for)$/;
	return bridge.test(word) || (word === "the" && bridge.test(previous));
}

/**
 * The part of the clause after a name that can clear it: the title it opens
 * with, after an optional article ("the county highway
 * director"), bridging "of" and "for" ("Fire Chief of Richland Township").
 * Any other word ends the title. Nothing when that word is not "who", since
 * the clause may then be about the title's holder ("the mayor asked her to
 * wait"), when the title has no `clearing` word ("wife of the mayor"), or
 * when it names a person ("Mayor Reed").
 */
function ownTitle(clause: string, clearing: ReadonlySet<string>): string {
	const words = clause
		.replace(/^\s*(?:an?|the)\s+/i, "")
		.split(/[^\p{L}'’]+/u)
		.filter((word) => word !== "");
	const end = words.findIndex(
		(word, index) =>
			POSSESSIVE.test(word) ||
			!(isTitleWord(word) || isBridge(word, words[index - 1] ?? "")),
	);
	const run = words.slice(0, end === -1 ? undefined : end);
	const goesOn = (words[end] ?? "who") !== "who";
	const namesAnother = run.some((word, index) =>
		isNameAfterRole(word, run[index - 1] ?? ""),
	);
	const title = run
		.filter((word, index) => !isBridge(word, run[index - 1] ?? ""))
		.join(" ");
	return !goesOn && !namesAnother && hasAny(title, clearing) ? title : "";
}

/**
 * Whether the whole clause is one word and a plural organisation word, a group
 * written in lowercase: "financial consultants". A government body is no such
 * group ("thanked police").
 */
function isGroupName(clause: string): boolean {
	const words = clause.trim().split(/\s+/);
	const group = words[1]?.toLowerCase() ?? "";
	return (
		words.length === 2 &&
		ORG_WORDS.has(group) &&
		group.endsWith("s") &&
		!GOVERNMENT_WORDS.has(group) &&
		!SHARED_BODY_WORDS.has(group)
	);
}

/**
 * Whether `text` writes a role or office beside `name`: a title in the
 * capitalised run of up to three words right before it ("County
 * Commissioner Ada Lovelace"), a clause after it
 * with a title in it ("Ada Lovelace, Highway Director,"), or "representing".
 * Without `organisations` (inside a marked section) a title clears a name
 * only as an office or beside a government word, so "president" or "member"
 * alone does not. The clause after the name counts only when `ownTitle` reads
 * a title in it, or with `organisations` as a whole when `isGroupName`. No
 * title is read from a clause longer than 80 characters. The one title that
 * reads its body from after the name is `isOfficerOfBodyAfter`'s.
 * With `organisations`, an organisation counts too, before or after
 * ("Ada Lovelace of Elm Engineering", "Ada Lovelace, financial consultants").
 * An address is neither.
 */
function hasRoleBeside(
	name: string,
	text: string,
	organisations: boolean,
): boolean {
	const occurrence = new RegExp(
		String.raw`((?:[^\s.;:!?]+\s+){0,3})${escaped(name).replaceAll(" ", "\\s+")}(?![\p{L}])`,
		"gu",
	);
	const words = new Set([...ROLE_WORDS, ...ORG_WORDS]);
	const clears = (run: string) =>
		organisations ? hasAny(run, words) : hasOffice(run);
	return [...text.matchAll(occurrence)].some((match) => {
		const rest = text.slice(match.index + match[0].length);
		const after = rest.replace(/\s+/g, " ");
		const written = (match[1] ?? "").replace(/\s+/g, " ");
		const before = withoutAnothersTitle(capitalisedRunBefore(written));
		// A clause that opens with a house number is an address, not a title.
		const clause = after.match(/^,(?!\s*\d+\p{L}?\s)\s*([^,.;]+)/u)?.[1] ?? "";
		// The title must clear as written, where a road's words still end it, and
		// without roads' names, so that none of them counts as a body.
		const opensWithTitle =
			clause.length <= 80 &&
			[clause, withoutRoadNames(clause)].every((reading) =>
				clears(ownTitle(reading, organisations ? words : SECTION_ROLE_WORDS)),
			);
		return (
			clears(withoutRoadNames(before)) ||
			isOfficerOfBodyAfter(before, rest) ||
			/^,\s*(?:representing|on behalf of)\b/i.test(after) ||
			opensWithTitle ||
			(organisations && isGroupName(clause)) ||
			(organisations && hasAny(bodyAfter(rest), ORG_WORDS))
		);
	});
}

function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `name` as whole words: "Reed" is not in "Reedsville" or "Headdy". */
function wholeWords(name: string): RegExp {
	return new RegExp(
		String.raw`(?<![\p{L}\d])${escaped(name)}(?![\p{L}\d])`,
		"gu",
	);
}

/** Words a street's name ends with that are also surnames. */
const STREET_WORDS: ReadonlySet<string> = new Set(
	"avenue ave boulevard blvd circle court ct drive dr highway lane ln parkway pike place pl road rd street st trail way".split(
		" ",
	),
);

/**
 * Whether `name` is a street rather than a person: it ends in a street word
 * and `text` writes it after a place word, with or without a house number
 * ("on Lantern Lane", "of 792 Lantern Lane"). A person with such a surname
 * is written after neither.
 */
function writtenAsPlace(name: string, text: string): boolean {
	const last = name.split(" ").at(-1)?.toLowerCase() ?? "";
	if (!STREET_WORDS.has(last)) return false;
	const afterPlaceWord = new RegExp(
		String.raw`\b(?:on|at|along|near|off|onto|of)\s+(?:\d+[\p{L}]?\s+)?${escaped(name)}(?![\p{L}\d])`,
		"iu",
	);
	return afterPlaceWord.test(text.replace(/\s+/g, " "));
}

/**
 * The sentence of `passage` that names `name`, with every one of `names`
 * replaced by "[name]" and the offset `name` had, so the evidence shows
 * which sentence without repeating who. Whole names go first, longest
 * first, then each word of a full name on its own, so a surname alone or a
 * first name alone cannot be left behind.
 */
function redacted(
	name: string,
	passage: string,
	names: readonly string[],
): string {
	const sentence =
		sentencesOf(passage).find((s) => wholeWords(name).test(s)) ?? passage;
	const at = sentence.search(wholeWords(name));
	const words = names.flatMap((each) =>
		each.includes(" ") ? each.split(" ").filter((w) => w.length > 1) : [],
	);
	const blanked = [...new Set([...names, ...words])]
		.sort((a, b) => b.length - a.length)
		.reduce((text, each) => text.replace(wholeWords(each), "[name]"), sentence);
	return `"${blanked}" (name at ${at})`;
}

/**
 * Who a name in the draft is, as far as code can tell. On a meeting whose
 * minutes mark public comment, a name taken from inside that section is a
 * `resident` unless `hasRoleBeside` clears it; an organisation
 * is not enough there, since a business owner at public comment is a
 * resident. Every other name on such a meeting is `resolved`. On any other
 * meeting, a name is `resolved` by the officials list or by what
 * `hasRoleBeside` finds in the documents, and is otherwise
 * `unresolved`: code cannot tell a resident from a presenter.
 */
type Standing = "resident" | "resolved" | "unresolved";

/**
 * Whether `text` writes the last word of a full `name` right after an
 * honorific ("Mr. Lovelace" for "Ada Lovelace").
 */
function surnameAfterHonorific(name: string, text: string): boolean {
	const words = name.split(" ");
	const surname = words.at(-1);
	if (words.length < 2 || surname === undefined) return false;
	return new RegExp(
		String.raw`(?<![\p{L}])(?:mr|mrs|ms|dr)\.?\s+${escaped(surname)}(?![\p{L}\d])`,
		"iu",
	).test(text.replace(/\s+/g, " "));
}

function standingOf(name: string, ctx: CheckContext): Standing {
	if (onOfficialsList(name, ctx.officials)) return "resolved";
	const documents = ctx.input.sources
		.filter((source) => source.kind === "documents")
		.map((source) => source.text)
		.join("\n");
	if (writtenAsPlace(name, documents)) return "resolved";
	const section = publicCommentOf(ctx);
	if (section !== null) {
		const inSection =
			namedIn(name, section) || surnameAfterHonorific(name, section);
		return inSection && !hasRoleBeside(name, section, false)
			? "resident"
			: "resolved";
	}
	return hasRoleBeside(name, documents, true) ? "resolved" : "unresolved";
}

/** Each name in each passage of the draft, with its standing. */
function namesOf(
	draft: WriteUp,
	ctx: CheckContext,
): { name: string; passage: string; standing: Standing }[] {
	return passagesOf(draft).flatMap((passage) =>
		extractNames(passage).map((name) => ({
			name,
			passage,
			standing: standingOf(name, ctx),
		})),
	);
}

/**
 * The names the draft writes that code can neither clear nor fail for A5:
 * on no officials list, with no role in the documents, on a meeting whose
 * minutes do not mark public comment. The judge decides A5 for these.
 */
export function unresolvedNames(
	draft: WriteUp,
	ctx: CheckContext,
): readonly string[] {
	return [
		...new Set(
			namesOf(draft, ctx)
				.filter(({ standing }) => standing === "unresolved")
				.map(({ name }) => name),
		),
	];
}

/**
 * A5. Officials by name and role; the public by count. A resident named
 * from the public-comment section fails; a name code cannot resolve leaves
 * A5 unchecked, which holds the draft until a judge resolves it.
 */
export const publicCommentCheck: CodeCheck = {
	owns: ["A5"],
	run: (draft, ctx) => {
		const names = namesOf(draft, ctx);
		const flagged = names
			.filter(({ standing }) => standing !== "resolved")
			.map(({ name }) => name);
		const failures = names
			.filter(({ standing }) => standing === "resident")
			.map(
				({ name, passage }) =>
					`a resident at public comment is named: ${redacted(name, passage, flagged)}`,
			);
		const unresolved = names
			.filter(({ standing }) => standing === "unresolved")
			.map(
				({ name, passage }) =>
					`a name is on no officials list and has no role in the documents: ${redacted(name, passage, flagged)}`,
			);
		return { A5: failOrPass(failures, unresolved) };
	},
};
