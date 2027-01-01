import { failOrPass, passagesOf, sentencesOf } from "./figures.ts";
import {
	escaped,
	matchesAny,
	namedIn,
	namePattern,
	opensWithSpeaking,
	surnameOf,
	wholeWords,
} from "./nameMatch.ts";
import {
	extractNamesWithParticles,
	inMixedCase,
	NOT_A_PERSON,
	nameParts,
	namesInPassage,
	onOfficialsList,
	PARTICLES,
	RECORD_WORDS,
} from "./names.ts";
import type { CheckContext, CodeCheck, WriteUp } from "./types.ts";

/**
 * What may sit on a heading line beside its words: OCR noise before it
 * ("Nn Council Comments", "1 New Business"), a time limit after it, and
 * "None" where no one spoke.
 */
const BEFORE_HEADING = String.raw`^(?:[^\p{L}\n]{0,4}|\p{L}{1,2} |\d{1,2}[.)]? )?`;
const AFTER_HEADING = String.raw`(?:[^\p{L}\n]*(?:none|\([^)]*\))?[^\p{L}\n]*)?$`;

function heading(names: readonly string[], qualifier = ""): RegExp {
	return new RegExp(
		`${BEFORE_HEADING}(?:${names.join("|")})${qualifier}${AFTER_HEADING}`,
		"iu",
	);
}

const SECTION_NAMES = [
	"privilege of the floor",
	"public comments?",
	"citizens?'? comments?",
	"public input",
	"public participation",
	"comments? from the public",
];

/**
 * The words that may follow a section's name on its heading line ("Period",
 * "- Agenda Items"). A line with such words only adds text to hold names from:
 * it never shows that the document was read.
 */
const QUALIFIER = String.raw`(?:[^\p{L}\n]+(?:period|session|portion|(?:(?:on|regarding) )?(?:non[- ]?)?agenda items?(?: only)?)){1,2}`;

const SECTION_HEADING = heading(SECTION_NAMES);
const QUALIFIED_SECTION_HEADING = heading(SECTION_NAMES, QUALIFIER);

/**
 * A line that reads as the heading of the section after public comment. Any
 * agenda heading will do: a section no heading closes runs to the end of the
 * text.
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
 * What a document writes under its public-comment headings, one section after
 * another, each up to the next heading. A qualified heading's line is part of
 * its own section. Only an unqualified heading shows that the document was
 * read: empty when such a heading says no one spoke, and null when none has
 * text under it or says "None", as in an agenda.
 */
export function publicCommentSection(documentsText: string): string | null {
	const lines = documentsText.split(/\r?\n/).map((line) => line.trim());
	const starts = lines.flatMap((line, index) =>
		headsSection(line) ? [index] : [],
	);
	const unqualified = starts.filter((start) =>
		SECTION_HEADING.test(lines[start] ?? ""),
	);
	const sections = starts.map((start) => {
		const end = lines.findIndex(
			(line, index) => index > start && closesSection(line),
		);
		const from = unqualified.includes(start) ? start + 1 : start;
		return lines.slice(from, end === -1 ? undefined : end).join("\n");
	});
	const read = unqualified.some((start) => {
		const first = lines.slice(start + 1).find((line) => line !== "");
		return first !== undefined && !readsAsHeading(first);
	});
	const saysNone = unqualified.some((start) =>
		/\bnone\b/i.test(lines[start] ?? ""),
	);
	const written = sections.filter((section) => section.trim() !== "");
	return !read && !saysNone ? null : written.join("\n");
}

/**
 * Whether a line ends the public-comment section above it. A heading word with
 * a number after it or a full stop at the end ("Ordinance 2025-07.") may be
 * the end of a wrapped sentence, so the section runs on past it.
 */
function closesSection(line: string): boolean {
	if (headsSection(line)) return true;
	return readsAsHeading(line) && !/\p{L}.*\p{N}|\.$/u.test(line);
}

/**
 * Whether a line has the shape of a heading. One that opens in lowercase is the
 * end of a wrapped sentence ("reports.").
 */
function readsAsHeading(line: string): boolean {
	return (
		headsSection(line) || (NEXT_HEADING.test(line) && !/^\p{Ll}/u.test(line))
	);
}

/**
 * Whether a line heads a public-comment section, as the minutes print it. A
 * qualified name that opens in lowercase or ends in a full stop reads as part
 * of a sentence ("public comment period.").
 */
function headsSection(line: string): boolean {
	return (
		SECTION_HEADING.test(line) ||
		(QUALIFIED_SECTION_HEADING.test(line) && !/^\p{Ll}|\.$/u.test(line))
	);
}

/** Words a street's name ends with that are also surnames. */
export const STREET_WORDS: ReadonlySet<string> = new Set(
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
	if (!STREET_WORDS.has(surnameOf(name).toLowerCase())) return false;
	const afterPlaceWord = new RegExp(
		String.raw`\b(?:on|at|along|near|off|onto|of)\s+(?:\d+[\p{L}]?\s+)?${escaped(name)}(?![\p{L}\d])`,
		"iu",
	);
	return afterPlaceWord.test(text.replace(/\s+/g, " "));
}

/**
 * The sentence of `passage` that names `name`, with every one of `names`
 * blanked and the offset `name` had, so the evidence shows which sentence
 * without repeating who.
 */
function redacted(
	name: string,
	passage: string,
	names: readonly string[],
): string {
	const written = wholeWords(escaped(name), "u");
	const sentence = sentencesOf(passage).find((s) => written.test(s)) ?? passage;
	const at = sentence.search(written);
	return `"${blankNames(sentence, names)}" (name at ${at})`;
}

/**
 * `text` with every one of `names` replaced by "[name]". Whole names go first,
 * longest first, then each word of a full name and each half of a hyphenated
 * one on its own, so a surname alone or a first name alone cannot be left
 * behind. A name in capitals goes too.
 */
export function blankNames(text: string, names: readonly string[]): string {
	const words = names.flatMap((each) => [
		...(each.includes(" ") ? each.split(" ").filter((w) => w.length > 1) : []),
		...nameParts(each),
	]);
	return [...new Set([...names, ...words])]
		.sort((a, b) => b.length - a.length)
		.flatMap((each) => [each, each.toUpperCase()])
		.reduce(
			(blanked, each) =>
				blanked.replace(wholeWords(escaped(each), "gu"), "[name]"),
			text,
		);
}

/**
 * Whether `text` writes the last word of a full `name` right after an
 * honorific ("Mr. Lovelace" for "Ada Lovelace").
 */
function surnameAfterHonorific(name: string, text: string): boolean {
	if (!name.includes(" ")) return false;
	return new RegExp(
		String.raw`(?<![\p{L}])(?:mr|mrs|ms|dr)\.?\s+${escaped(surnameOf(name))}(?![\p{L}\d])`,
		"iu",
	).test(text.replace(/\s+/g, " "));
}

/**
 * Who a name in the draft is, as far as code can tell.
 *
 * - `resolved`: on the officials list, a street, or written only outside the
 *   public-comment section, by documents whose sections were all read.
 * - `resident`: written inside a section by someone on no officials list,
 *   whatever role the minutes give them.
 * - `unresolved`: anyone else. Code cannot tell a resident from a presenter.
 */
export type Standing = "resident" | "resolved" | "unresolved";

export function standingOf(name: string, ctx: CheckContext): Standing {
	if (onOfficialsList(name, ctx.officials)) return "resolved";
	const documents = ctx.input.sources
		.filter((source) => source.kind === "documents")
		.map(({ text }) => ({ text, section: publicCommentSection(text) }));
	const everything = documents.map(({ text }) => text).join("\n");
	if (writtenAsPlace(name, everything)) return "resolved";
	const inSection = (section: string) =>
		writes(name, section) ||
		surnameAfterHonorific(name, withoutOwnParticles(name, section));
	if (documents.some(({ section }) => section && inSection(section))) {
		return "resident";
	}
	const naming = documents.filter(({ text }) => writes(name, text));
	return naming.length > 0 && naming.every(({ section }) => section !== null)
		? "resolved"
		: "unresolved";
}

/**
 * The people a public-comment section writes as speakers, by the names written
 * there, less this body's officials. A name the section wraps across lines or
 * writes in capitals is among them, and so is each speaker in a list. A street,
 * a project or a company the section only mentions is not.
 */
export function publicCommenters(ctx: CheckContext): readonly string[] {
	return commentersWritten(
		ctx,
		(name, section) =>
			writtenAsSpeaker(name, section) || listedAsSpeaker(name, section),
	);
}

/**
 * The names `speaks` accepts among those each public-comment section writes,
 * less this body's officials.
 */
function commentersWritten(
	ctx: CheckContext,
	speaks: (name: string, section: string) => boolean,
): readonly string[] {
	const speakers = commentSections(ctx).flatMap((written) => {
		// "Mr. van Buren" is read as "Mr. Buren", a surname after an honorific.
		const section = withoutParticles(written, [...PARTICLES]);
		return [
			...extractNamesWithParticles(section, ctx.officials),
			...extractNamesWithParticles(unwrapped(section), ctx.officials),
		].filter((name) => speaks(name, section));
	});
	return [...new Set(speakers)].filter(
		(name) => standingOf(name, ctx) === "resident",
	);
}

/**
 * The first names public comment pairs with `name` under one surname ("Ada"
 * in "Ada and Dan Lovelace"), less this body's officials.
 */
export function pairedFirstNames(
	name: string,
	ctx: CheckContext,
): readonly string[] {
	return firstNamesPairedIn({
		name,
		texts: commentSections(ctx),
		officials: ctx.officials,
	});
}

/** What the first names paired with a name are read from. */
interface PairedRead {
	readonly name: string;
	readonly texts: readonly string[];
	readonly officials: CheckContext["officials"];
}

/** Words a letter labels ("Exhibit B."), so the letter is no one's initial. */
const LETTERED: ReadonlySet<string> = new Set(
	"appendix area attachment block building class exhibit grade group lot option phase plan room route schedule section site suite tract type unit variance ward wing zone".split(
		" ",
	),
);

/**
 * The first names a printed line blanks beside `name`: those paired with it,
 * and one written with an initial ("Ada B. and Dan Lovelace").
 */
export function firstNamesToBlank(read: PairedRead): readonly string[] {
	const initialled = firstNamesPairedIn({
		...read,
		initials: String.raw`(?:\s+\p{Lu}\.)+`,
	}).filter(
		(first) =>
			!LETTERED.has(first.toLowerCase()) && readsAsFirstName(first, read.name),
	);
	return [...firstNamesPairedIn(read), ...initialled];
}

/**
 * The first names `texts` pair with `name`, less `officials`. A word after
 * another capitalised word is a surname, not a first name. `initials` is a
 * pattern for what stands between the first name and the "and".
 */
function firstNamesPairedIn({
	name,
	texts,
	officials,
	initials = "",
}: PairedRead & { initials?: string }): readonly string[] {
	const paired = new RegExp(
		String.raw`(?<!(?!Residents? )\p{Lu}[\p{L}'’-]* )(?<![\p{L}\d'’-])(?<first>\p{Lu}[\p{L}'’-]*\p{Ll})${initials}\s+(?:[Aa]nd|&)\s+${namePattern(name)}(?![\p{L}\d])`,
		"gu",
	);
	return texts
		.flatMap((text) => [...text.matchAll(paired)])
		.map((match) => match.groups?.first ?? "")
		.filter((first) => !onOfficialsList(first, officials));
}

/**
 * Whether `word` can be a first name beside the surname of `name`: a title, a
 * record word or a word such as "Town" cannot.
 */
export function readsAsFirstName(word: string, name: string): boolean {
	const full = `${word} ${surnameOf(name)}`;
	return (
		!RECORD_WORDS.has(word.toLowerCase()) &&
		extractNamesWithParticles(full).includes(full)
	);
}

/** Each document's public-comment section, with its capitals in mixed case. */
export function commentSections({ input }: CheckContext): string[] {
	return input.sources
		.filter((source) => source.kind === "documents")
		.map(({ text }) => inMixedCase(publicCommentSection(text) ?? ""));
}

/** `text` with the lines of each paragraph joined, so a wrapped name is whole. */
function unwrapped(text: string): string {
	return text.replace(/(?<!\n)\n(?!\n)/g, " ");
}

/** What may stand before a name that opens an entry. */
const ENTRY_LEAD = /^[^\p{L}]*(?:(?:mr|mrs|ms|dr|resident)\.?\s+)?$/iu;

/** A word that puts a place or a thing after it, not a speaker. */
const PLACE_BEFORE =
	/\b(?:on|at|along|near|off|onto|of|in|from|the)\s+(?:\d+\p{L}?\s+)?$/iu;

/** What may part a speaker's name from the verb: an address, "who". */
const BEFORE_VERB = /^(?:, \d+[^,]{0,40},)?(?:,? who)?/;

/**
 * Whether `section` writes `name` as someone speaking: opening an entry, or
 * right before a verb of speaking.
 */
function writtenAsSpeaker(name: string, section: string): boolean {
	return placesOf(name, section).some((match) => {
		const before = section.slice(0, match.index);
		if (opensEntry(before)) return true;
		const after = section
			.slice(match.index + match[0].length)
			.replace(/\s+/g, " ")
			.replace(BEFORE_VERB, "");
		return opensWithSpeaking(after) && !PLACE_BEFORE.test(before);
	});
}

/** Each place `section` writes `name`, on one line or wrapped. */
function placesOf(name: string, section: string): RegExpExecArray[] {
	return [...section.matchAll(wholeWords(namePattern(name), "gu"))];
}

/** A number or a bullet that starts an item of a list. */
const LIST_MARKER = /^\s*(?:\(?\d{1,3}[.)]|[-–—*•·▪])\s*/u;

/** A capitalised word or a number, as a street or a town is written. */
const ADDRESS_WORD = String.raw`[\p{Lu}\d][\p{L}\d.'’-]*`;

/**
 * A street address after a name: ", 14 Oak Street", " - 14 N. Oak St.",
 * " of 14 State Road 46". A number with no street word is not one.
 */
const ADDRESS = String.raw`(?:,? (?:of |at )?| [-–—] |,? \()\d+\p{L}?(?: ${ADDRESS_WORD}){0,4} (?:${[
	...STREET_WORDS,
	"highway",
	"hwy",
	"terrace",
]
	.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
	.join("|")})(?![\p{L}\d])`;

/** "Jr." and the like after a name. */
const SUFFIX = String.raw`(?:,? (?:Jr|Sr|II|III|IV)(?![\p{L}\d])\.?)?`;

/** The rest of a town or a unit after an address, then a topic or nothing. */
const ENTRY_END = String.raw`\.?\)?(?:,? ${ADDRESS_WORD})*[,;]?(?:$| ?[-–—:] )`;

const ADDRESS_NEXT = new RegExp(`^${SUFFIX}${ADDRESS}`, "u");
const ADDRESS_ENDS_ENTRY = new RegExp(`^${SUFFIX}${ADDRESS}${ENTRY_END}`, "u");

/** A dash or a colon, then a verb only a person does: " - asked about". */
const DASH_THEN_SPEAKS = new RegExp(
	String.raw`^${SUFFIX}(?: [-–—]|:) (?:[Aa]sked|[Ss]aid|[Ss]tated|[Ss]poke|[Ii]nquired|[Ee]xpressed|[Tt]hanked|[Tt]old)\b(?! by\b)`,
	"u",
);

/** A line that is an entry of a list: a name, with or without an address. */
const ENTRY_LINE = new RegExp(
	String.raw`^[^\p{L}]*\p{Lu}[\p{L}.'’-]*(?: (?:and|&|${[...PARTICLES].join("|")}|\p{Lu}[\p{L}.'’-]*)){1,5}(?:$|${ADDRESS}${ENTRY_END})`,
	"u",
);

/**
 * Words a place, a business or a topic ends with in a list ("Lantern Park",
 * "Hopper Plumbing", "Speed Bumps"). A speaker with such a surname is left as a
 * name code cannot tell. Common surnames such as Hall and Lane are not here.
 */
const NOT_SPEAKER_ENDINGS: ReadonlySet<string> = new Set([
	...[...STREET_WORDS].filter((word) => word !== "lane"),
	..."apartments cemetery garden gardens hollow manor meadow park pavilion ridge square terrace".split(
		" ",
	),
	..."auto bakery brewery cafe contracting daycare diner excavating hardware heating landscaping motors plumbing properties realty rentals restaurant roofing salon tavern towing".split(
		" ",
	),
	..."bumps cleanup complaint complaints concern concerns days demolition dispute drainage flooding issue issues lights noise parking paving permit potholes problem problems removal repair repairs request requests rezone rezoning sidewalk sidewalks sign signs trees variance violation violations weeds".split(
		" ",
	),
]);

/**
 * Whether `section` lists `name` as a speaker on a line of its own, with an
 * address or a verb of speaking after it. A line with no list marker and no
 * verb may be the end of a wrapped sentence, so it counts only as a whole entry
 * under another.
 */
function listedAsSpeaker(name: string, section: string): boolean {
	if (NOT_SPEAKER_ENDINGS.has(surnameOf(name).toLowerCase())) return false;
	return placesOf(name, section).some((match) => {
		const lines = section.slice(0, match.index).split("\n");
		const lead = lines.pop() ?? "";
		if (!ENTRY_LEAD.test(lead) || match[0].includes("\n")) return false;
		const [restOfLine = ""] = section
			.slice(match.index + match[0].length)
			.split("\n");
		const after = restOfLine.replace(/\s+/g, " ").trimEnd();
		if (DASH_THEN_SPEAKS.test(after)) return true;
		if (LIST_MARKER.test(lead)) return ADDRESS_NEXT.test(after);
		const above = (lines.at(-1) ?? "").replace(/\s+/g, " ").trim();
		return ADDRESS_ENDS_ENTRY.test(after) && ENTRY_LINE.test(above);
	});
}

/**
 * Whether what follows `before` opens an entry: it starts a line, after a
 * heading, a blank line, the end of a sentence or nothing at all.
 */
function opensEntry(before: string): boolean {
	const lines = before.split("\n");
	const lead = lines.pop() ?? "";
	const above = lines.at(-1)?.trim() ?? "";
	return (
		ENTRY_LEAD.test(lead) &&
		(above === "" || /[.!?:]["”)]?$/.test(above) || headsSection(above))
	);
}

/** `section` less the particles of `name` that it writes after an honorific. */
function withoutOwnParticles(name: string, section: string): string {
	const own = name
		.split(" ")
		.slice(1, -1)
		.map((word) => word.toLowerCase())
		.filter((word) => PARTICLES.has(word));
	const capitalised = own.map((w) => w.charAt(0).toUpperCase() + w.slice(1));
	return withoutParticles(section, [...own, ...capitalised]);
}

/**
 * `text` less any of `particles` between an honorific and the capitalised word
 * after it.
 */
function withoutParticles(text: string, particles: readonly string[]): string {
	if (particles.length === 0) return text;
	const between = new RegExp(
		String.raw`(?<![\p{L}])(?<honorific>(?:Mr|Mrs|Ms|Dr|MR|MRS|MS|DR)\.?\s+)(?:(?:${particles.join("|")})\s+)+(?=\p{Lu})`,
		"gu",
	);
	return text.replace(between, "$<honorific>");
}

function writes(name: string, text: string): boolean {
	return namedIn(name, text) || surnameAfterHonorific(name, text);
}

/**
 * Each name in each passage of the draft, with its standing. Words in capitals
 * are read as a name only when they name a public commenter or end in the
 * surname of one.
 */
function namesOf(
	draft: WriteUp,
	ctx: CheckContext,
): { name: string; passage: string; standing: Standing }[] {
	const speakers = publicCommenters(ctx);
	// A name only a list gives as a speaker's is not among these.
	const commenters = commentersWritten(ctx, writtenAsSpeaker);
	const surnames = unsharedSurnames(commenters, ctx.officials);
	const loneSurnames = surnamesThatStandAlone(commenters, ctx);
	const mayBeSpeaker = (name: string) =>
		matchesAny(name, speakers) ||
		surnames.some((surname) => name.endsWith(` ${surname}`));
	return passagesOf(draft).flatMap((passage) => {
		const written = namesInPassage(passage, ctx.officials);
		const mixed = inMixedCase(passage);
		const inCapitals = namesInPassage(mixed, ctx.officials).filter(
			(name) => !written.includes(name) && mayBeSpeaker(name),
		);
		const names = [...written, ...inCapitals];
		const alone = surnamesAloneIn(passage, {
			names,
			commenters,
			surnames: loneSurnames,
		});
		return [
			...written.map((name) => ({
				name,
				passage,
				standing: standingOf(name, ctx),
			})),
			...inCapitals.map((name) => ({
				name,
				passage: mixed,
				standing: standingInCapitals(name, speakers, ctx),
			})),
			// A surname alone may be anyone's, so code cannot tell who it is.
			...alone.map((name) => ({
				name,
				passage,
				standing: "unresolved" as const,
			})),
		];
	});
}

/**
 * The standing of a name read from capitals. The run may hold a speaker's full
 * name beside other words ("ADA LOVELACE AND GRACE HOPPER").
 */
function standingInCapitals(
	name: string,
	speakers: readonly string[],
	ctx: CheckContext,
): Standing {
	const standing = standingOf(name, ctx);
	const holdsSpeaker = speakers.some(
		(speaker) => speaker.includes(" ") && namedIn(speaker, name),
	);
	return standing === "unresolved" && holdsSpeaker ? "resident" : standing;
}

/** The surname of each of `commenters` that no official shares. */
export function unsharedSurnames(
	commenters: readonly string[],
	officials: CheckContext["officials"],
): string[] {
	return commenters
		.map(surnameOf)
		.filter((surname) => !onOfficialsList(surname, officials));
}

/**
 * The unshared surnames that name someone when written alone: not those the
 * documents write, outside public comment, in the name of a place or an
 * organisation. A commenter's full name there is the person, and no part of
 * such a name.
 */
export function surnamesThatStandAlone(
	commenters: readonly string[],
	{ input, officials }: CheckContext,
): string[] {
	const outside = input.sources
		.filter((source) => source.kind === "documents")
		.map(({ text }) => inMixedCase(outsidePublicComment(text)))
		.join("\n");
	const unnamed = withoutFullNames(outside, commenters);
	return unsharedSurnames(commenters, officials).filter(
		(surname) => !inPlaceOrGroupName(surname, unnamed),
	);
}

/**
 * `text` with a comma for each full name among `names`, with or without a
 * middle initial, so the words on either side stay apart.
 */
function withoutFullNames(text: string, names: readonly string[]): string {
	return names
		.filter((name) => name.includes(" "))
		.reduce((left, name) => {
			const written = name
				.split(" ")
				.map(escaped)
				.join(String.raw`\s+(?:\p{Lu}\.\s+)?`);
			return left.replace(wholeWords(written, "giu"), ",");
		}, text);
}

/** `text` less the lines of its public-comment section. */
function outsidePublicComment(text: string): string {
	const section = new Set(publicCommentSection(text)?.split("\n"));
	return text
		.split(/\r?\n/)
		.filter((line) => !section.has(line.trim()))
		.join("\n");
}

/**
 * Whether `text` writes `word` in a capitalised name that also holds a word no
 * person's name carries: "Park Department", "City Park", "Young Farmers Club".
 */
function inPlaceOrGroupName(word: string, text: string): boolean {
	const named = new RegExp(
		String.raw`(?<![\p{L}\d'’-])(?:(?<before>\p{Lu}\p{Ll}+) )?${escaped(word)}(?![\p{L}\d'’-])(?: (?<next>\p{Lu}\p{Ll}+))?(?: (?<last>\p{Lu}\p{Ll}+))?`,
		"gu",
	);
	return [...text.matchAll(named)].some((match) =>
		Object.values(match.groups ?? {}).some((each) => {
			const beside = each?.toLowerCase() ?? "";
			return NOT_A_PERSON.has(beside) || STREET_WORDS.has(beside);
		}),
	);
}

/**
 * Each of `surnames`, the public commenters' own, that `passage` writes outside
 * a full name, as it writes it. `names` are those already read there.
 */
function surnamesAloneIn(
	passage: string,
	{
		names,
		commenters,
		surnames,
	}: {
		names: readonly string[];
		commenters: readonly string[];
		surnames: readonly string[];
	},
): string[] {
	const rest = [...names, ...commenters]
		.filter((name) => name.includes(" "))
		.sort((a, b) => b.length - a.length)
		.reduce(
			(left, name) => left.replace(new RegExp(namePattern(name), "giu"), " "),
			passage,
		);
	return [...new Set(surnames)]
		.flatMap((surname) => [surname, surname.toUpperCase()])
		.filter(
			(form) =>
				!names.includes(form) && wholeWords(escaped(form), "u").test(rest),
		);
}

/**
 * The names the draft writes that code can neither clear nor fail for A5:
 * on no officials list, and in no document, or in one whose public-comment
 * section could not be read. The judge decides A5 for these.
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
 * The names `text` writes in capitals, whoever they are, less the listed
 * officials. Only printed lines blank these. An agency's letters may be among
 * them.
 */
export function namesInCapitalsToBlank(
	text: string,
	officials: CheckContext["officials"],
): readonly string[] {
	const unlisted = withoutFullNames(
		text,
		officials.flatMap(({ name, variants }) => [name, ...variants]),
	);
	return extractNamesWithParticles(inMixedCase(unlisted), officials).filter(
		(name) =>
			!onOfficialsList(name, officials) &&
			wholeWords(namePattern(name.toUpperCase()), "u").test(unlisted),
	);
}

/**
 * Every name A5's evidence blanks: the draft's flagged names and those in
 * capitals, the meeting's public commenters, and the first names that public
 * comment or the draft pairs with any of them.
 */
function namesToBlank(
	flagged: readonly string[],
	draft: WriteUp,
	ctx: CheckContext,
): readonly string[] {
	const passages = passagesOf(draft);
	const names = [
		...flagged,
		...publicCommenters(ctx),
		...passages.flatMap((text) => namesInCapitalsToBlank(text, ctx.officials)),
	];
	const texts = [...commentSections(ctx), ...passages.map(inMixedCase)];
	return [
		...names,
		...names.flatMap((name) =>
			firstNamesToBlank({ name, texts, officials: ctx.officials }),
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
		const blanked = namesToBlank(flagged, draft, ctx);
		const failures = names
			.filter(({ standing }) => standing === "resident")
			.map(
				({ name, passage }) =>
					`a resident at public comment is named: ${redacted(name, passage, blanked)}`,
			);
		const unresolved = names
			.filter(({ standing }) => standing === "unresolved")
			.map(
				({ name, passage }) =>
					`a name is on no officials list and code cannot tell who it is: ${redacted(name, passage, blanked)}`,
			);
		return { A5: failOrPass(failures, unresolved) };
	},
};
