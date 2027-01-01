import { failOrPass, passagesOf, sentencesOf } from "./figures.ts";
import {
	ATTRIBUTION,
	extractNamesWithParticles,
	inMixedCase,
	namedIn,
	namesInPassage,
	onOfficialsList,
	PARTICLES,
	TITLES,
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
 * blanked and the offset `name` had, so the evidence shows which sentence
 * without repeating who.
 */
function redacted(
	name: string,
	passage: string,
	names: readonly string[],
): string {
	const sentence =
		sentencesOf(passage).find((s) => wholeWords(name).test(s)) ?? passage;
	const at = sentence.search(wholeWords(name));
	return `"${blankNames(sentence, names)}" (name at ${at})`;
}

/**
 * `text` with every one of `names` replaced by "[name]". Whole names go first,
 * longest first, then each word of a full name on its own, so a surname alone
 * or a first name alone cannot be left behind. A name in capitals goes too.
 */
export function blankNames(text: string, names: readonly string[]): string {
	const words = names.flatMap((each) =>
		each.includes(" ") ? each.split(" ").filter((w) => w.length > 1) : [],
	);
	return [...new Set([...names, ...words])]
		.sort((a, b) => b.length - a.length)
		.flatMap((each) => [each, each.toUpperCase()])
		.reduce(
			(blanked, each) => blanked.replace(wholeWords(each), "[name]"),
			text,
		);
}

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
 * The names a public-comment section writes where a speaker's goes, less this
 * body's officials: opening an entry, before a verb of speaking, or in a list
 * of speakers. A name the section wraps across lines or writes in capitals is
 * among them. So is a heading or a topic that opens a line, so a name here may
 * not be a person's: see `provenSpeakers`.
 */
export function publicCommenters(ctx: CheckContext): readonly string[] {
	return commentersWritten(
		ctx,
		(name, section) =>
			writtenAsSpeaker(name, section) || listedAsSpeaker(name, section),
	);
}

/**
 * The public commenters whom a section shows to be people speaking, by an
 * address or a verb of speaking, and gives no office. A heading, a topic, a
 * company and a titled official are not among them.
 */
export function provenSpeakers(ctx: CheckContext): readonly string[] {
	const asWritten = ctx.input.sources
		.filter((source) => source.kind === "documents")
		.map(({ text }) => publicCommentSection(text) ?? "")
		.join("\n");
	return commentersWritten(
		ctx,
		(name, section) =>
			!THING_ENDINGS.has(lastWordOf(name)) &&
			!givenAnOffice(name, section) &&
			(shownSpeaking(name, section) ||
				labelsTopicInCapitals(name, asWritten) ||
				listedAsSpeaker(name, section)),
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
			...extractNamesWithParticles(section),
			...extractNamesWithParticles(unwrapped(section)),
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

/**
 * The first names `texts` pair with `name`, less `officials`. A word after
 * another capitalised word is a surname, not a first name.
 */
export function firstNamesPairedIn({
	name,
	texts,
	officials,
}: {
	name: string;
	texts: readonly string[];
	officials: CheckContext["officials"];
}): readonly string[] {
	const paired = new RegExp(
		String.raw`(?<!(?!Residents? )\p{Lu}[\p{L}'’-]* )(?<![\p{L}\d'’-])(?<first>\p{Lu}[\p{L}'’-]*\p{Ll})\s+(?:[Aa]nd|&)\s+${escaped(name).replace(/ /g, String.raw`\s+`)}(?![\p{L}\d])`,
		"gu",
	);
	return texts
		.flatMap((text) => [...text.matchAll(paired)])
		.map((match) => match.groups?.first ?? "")
		.filter((first) => !onOfficialsList(first, officials));
}

/** Each document's public-comment section, with its capitals in mixed case. */
function commentSections({ input }: CheckContext): string[] {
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

/** Verbs of speaking that are not among the attribution verbs. */
const SPEAKS = /^ (?:also )?(?:spoke|addressed|inquired)\b/;

/**
 * Whether `section` writes `name` where a speaker's goes: opening an entry, or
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
		return (
			(ATTRIBUTION.test(after) || SPEAKS.test(after)) &&
			!PLACE_BEFORE.test(before)
		);
	});
}

/** More verbs a person does, read for only where a name opens an entry or a clause. */
const ENTRY_SPEAKS =
	/^ (?:also )?(?:approached the (?:[\w-]+ ){0,2}(?:[Bb]oard|[Cc]ommission|[Cc]ouncil|microphone|podium)(?= (?:about|and|on|to|with)\b|[.,;])|brought up|came forward (?:and (?:asked|said|spoke|stated)|to (?:ask|comment|say|speak|talk))|commented|complained|lives|objected|opposed|raised (?:an?|concerns?|questions?)|read (?:an?|her|his|their)|resides|shared (?:an? (?:concern|letter|story)|concerns?|her|his|their)|supported|talked|urged|voiced|wanted|wondered|would like|(?:is|was|were) (?:against|concerned|in favor|opposed|present|upset|worried))\b/;

/** A passive: "requested by", but not "spoke by phone". */
const DONE_BY = /^ (?!spoke)(?:also )?\p{L}+ by\b/u;

/**
 * What a place or a project may do too, so inside a paragraph it shows no one
 * speaking: "was opposed", "raised questions", "presented last year".
 */
const THING_DOES =
	/^ (?:also )?(?:supported|(?:is|was|were) (?:against|in favor|opposed|present)|raised|\p{L}+ (?:earlier|last|in [\p{Lu}\d]))/u;

/** An aside that gives a speaker's organisation, so they may be staff. */
const ASIDE_NAMES_BODY =
	/^,? (?:from|of|representing|with) (?:the )?\p{Lu}(?!.*(?:Street|St|Road|Rd|Avenue|Ave|Drive|Dr|Lane|Ln|Court|Ct)\b)|\b(?:[Cc]ity|[Cc]onsultant|[Cc]ontract\p{L}*|[Cc]ouncil|[Cc]ounty|[Dd]epartment|[Dd]istrict|[Ee]ngineering|[Oo]ffice|[Ss]taff|[Ss]tate|[Tt]own|[Tt]ownship|[Uu]tilit(?:y|ies))\b/u;

/** Two names read as one, as a heading and the speaker on the line below it. */
const TWO_NAMES =
	/\p{Lu}[\p{L}'’-]+ (?:.* )?\p{Lu}[\p{L}'’-]+\s*\n\s*\p{Lu}[\p{L}'’-]+ (?:.* )?\p{Lu}[\p{L}'’-]+/u;

/**
 * Whether `section` shows `name` speaking: opening an entry with an address, an
 * honorific, "Resident" or a verb of speaking, or before such a verb anywhere
 * else.
 */
function shownSpeaking(name: string, section: string): boolean {
	return placesOf(name, section).some((match) => {
		if (TWO_NAMES.test(match[0])) return false;
		const before = section.slice(0, match.index);
		const after = section
			.slice(match.index + match[0].length)
			.replace(/\s+/g, " ");
		const speaks = (rest: string) =>
			(ATTRIBUTION.test(rest) || SPEAKS.test(rest)) && !DONE_BY.test(rest);
		const verbNext = speaks(after.replace(BEFORE_VERB, ""));
		if (!opensEntry(before)) {
			return (
				(verbNext && !PLACE_BEFORE.test(before)) ||
				(CLAUSE_LEAD.test(before.replace(/\s+/g, " ")) &&
					speaksInProse(name, after))
			);
		}
		const lead = before.slice(before.lastIndexOf("\n") + 1);
		return (
			verbNext ||
			/\p{L}/u.test(lead) ||
			(ADDRESS_NEXT.test(after) &&
				!NOT_SPEAKER_ENDINGS.has(lastWordOf(name))) ||
			[after.replace(/^,/, ""), after.replace(ASIDE, "")].some(
				(rest) =>
					speaks(rest) || (ENTRY_SPEAKS.test(rest) && !DONE_BY.test(rest)),
			)
		);
	});
}

/**
 * Whether `after` shows `name`, which opens a clause inside a paragraph,
 * speaking: a verb only a person does, with or without an aside before it.
 */
function speaksInProse(name: string, after: string): boolean {
	if (NOT_SPEAKER_ENDINGS.has(lastWordOf(name))) return false;
	const aside = ASIDE.exec(after)?.[0] ?? "";
	if (aside === "," || ASIDE_NAMES_BODY.test(aside)) return false;
	const rest = after.slice(aside.length);
	return (
		(ATTRIBUTION.test(rest) || SPEAKS.test(rest) || ENTRY_SPEAKS.test(rest)) &&
		!DONE_BY.test(rest) &&
		!THING_DOES.test(rest)
	);
}

/**
 * Whether `asWritten` has a line where `name` in capitals labels a topic
 * ("ADA LOVELACE: flooding."). With a verb after the colon, the line may be
 * about what the label names ("KARST GREENWAY: a resident asked about it").
 */
function labelsTopicInCapitals(name: string, asWritten: string): boolean {
	if (NOT_SPEAKER_ENDINGS.has(lastWordOf(name))) return false;
	return new RegExp(
		String.raw`^[^\p{L}\n]*${escaped(name.toUpperCase())}: (?!.*\b(?:is|are|was|were|will|has|have|\p{L}+ed|said|spoke|told)\b)\p{Ll}`,
		"mu",
	).test(asWritten);
}

/** Titles a member of the public may have. The others are offices. */
const NOT_OFFICES: ReadonlySet<string> = new Set(
	"applicant coach contractor developer dr mr mrs ms owner petitioner representative resident rev reverend teacher".split(
		" ",
	),
);

/**
 * What stands before a name that opens a clause: the end of a sentence or
 * ", and", then perhaps "Later," another name and "and", or "Resident". A short
 * capitalised word with a full stop ("Pres.") may be a title, so it ends none.
 */
const CLAUSE_LEAD = new RegExp(
	String.raw`(?:(?<!(?<!\p{L})\p{Lu}\p{Ll}{1,4})\.["”)]? |[!?;]["”)]? |, (?:and|but) )(?:(?:[Aa]lso|[Ff]inally|[Ll]ater|[Nn]ext|[Tt]hen),? )?(?:(?:\p{Lu}[\p{L}.'’-]* ){1,3}(?:and|&) )?(?:(?:${[
		...NOT_OFFICES,
	]
		.flatMap((title) => [title, title.charAt(0).toUpperCase() + title.slice(1)])
		.join("|")})\.? )?$`,
	"u",
);

const OFFICE = `(?:${[...TITLES]
	.filter((title) => !NOT_OFFICES.has(title))
	.flatMap((title) => [title, title.charAt(0).toUpperCase() + title.slice(1)])
	.join("|")})`;

/**
 * Whether `section` writes an office beside `name` anywhere: "Board member Cal
 * Oldham", which gives "Oldham" one too, or "Cal Oldham, Board member,".
 */
function givenAnOffice(name: string, section: string): boolean {
	const written = escaped(name).replace(/ /g, String.raw`\s+`);
	return new RegExp(
		String.raw`(?<![\p{L}\d])(?:${OFFICE}(?:(?<=Capt|Cpl|Det|Lt|Sgt)\.)?\s+(?:\p{Lu}[\p{L}.'’-]*\s+){0,2}${written}(?![\p{L}\d])|${written},\s+(?:(?!(?:of|who)\b)[\p{L}'’-]+\s+){0,4}${OFFICE},)`,
		"u",
	).test(section);
}

function lastWordOf(name: string): string {
	return name.slice(name.lastIndexOf(" ") + 1).toLowerCase();
}

/** Each place `section` writes `name`, on one line or wrapped. */
function placesOf(name: string, section: string): RegExpExecArray[] {
	const written = new RegExp(
		String.raw`(?<![\p{L}\d])${escaped(name).replace(/ /g, String.raw`\s+`)}(?![\p{L}\d])`,
		"gu",
	);
	return [...section.matchAll(written)];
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

/** Capitalised words or numbers in a row: a street, a group, another name. */
const CAPITALISED = `${ADDRESS_WORD}(?: ${ADDRESS_WORD})*`;

/** "Jr." and the like after a name. */
const SUFFIX = String.raw`(?:,? (?:Jr|Sr|II|III|IV)(?![\p{L}\d])\.?)?`;

/** The rest of a town or a unit after an address, then a topic or nothing. */
const ENTRY_END = String.raw`\.?\)?(?:,? ${ADDRESS_WORD})*[,;]?(?:$| ?[-–—:] )`;

/**
 * What may part a name that opens an entry from its verb: where they live, whom
 * they came with, or an aside between commas or brackets.
 */
const ASIDE = new RegExp(
	String.raw`^${SUFFIX}(?:,? (?:and|&|at|from|of|representing|with) (?:the )?(?:(?:her|his|their) \p{Ll}+|${CAPITALISED})| from the public| on \d+ ${CAPITALISED}(?! (?:is|was|were) )|, ${CAPITALISED}(?= (?:and|&) )|, [^,:;]{1,60},| \([^)]{1,60}\))*,?(?: who)?`,
	"u",
);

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

/** Words a business or a topic ends with ("Hopper Plumbing", "Speed Bumps"). */
const THING_ENDINGS: ReadonlySet<string> = new Set([
	..."apartments auto bakery brewery cafe cemetery contracting daycare diner excavating hardware heating landscaping motors plumbing properties realty rentals restaurant roofing salon tavern towing".split(
		" ",
	),
	..."bumps cleanup complaint complaints concern concerns days demolition dispute drainage flooding issue issues lights noise parking paving permit potholes problem problems removal repair repairs request requests rezone rezoning sidewalk sidewalks sign signs trees variance violation violations weeds".split(
		" ",
	),
]);

/**
 * Words a place, a business or a topic ends with in a list ("Lantern Park"). A
 * speaker with such a surname is left as a name code cannot tell.
 */
const NOT_SPEAKER_ENDINGS: ReadonlySet<string> = new Set([
	...STREET_WORDS,
	...THING_ENDINGS,
	..."church garden gardens grove hall hollow manor meadow meadows park pavilion pond ridge square terrace".split(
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
	if (NOT_SPEAKER_ENDINGS.has(lastWordOf(name))) return false;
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
	const mayBeSpeaker = (name: string) =>
		speakers.some(
			(speaker) => namedIn(name, speaker) || namedIn(speaker, name),
		) || surnames.some((surname) => name.endsWith(` ${surname}`));
	return passagesOf(draft).flatMap((passage) => {
		const written = namesInPassage(passage);
		const mixed = inMixedCase(passage);
		const inCapitals = namesInPassage(mixed).filter(
			(name) => !written.includes(name) && mayBeSpeaker(name),
		);
		const names = [...written, ...inCapitals];
		const alone = surnamesAloneIn(passage, { names, commenters, surnames });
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
		.map((name) => name.slice(name.lastIndexOf(" ") + 1))
		.filter((surname) => !onOfficialsList(surname, officials));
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
			(left, name) =>
				left.replace(
					new RegExp(escaped(name).replace(/ /g, String.raw`\s+`), "giu"),
					" ",
				),
			passage,
		);
	return [...new Set(surnames)]
		.flatMap((surname) => [surname, surname.toUpperCase()])
		.filter((form) => !names.includes(form) && wholeWords(form).test(rest));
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
 * Every name A5's evidence blanks: the draft's flagged names, the meeting's
 * public commenters, and the first names that public comment or the draft
 * pairs with any of them.
 */
function namesToBlank(
	flagged: readonly string[],
	draft: WriteUp,
	ctx: CheckContext,
): readonly string[] {
	const names = [...flagged, ...publicCommenters(ctx)];
	const texts = [...commentSections(ctx), ...passagesOf(draft)];
	return [
		...names,
		...names.flatMap((name) =>
			firstNamesPairedIn({ name, texts, officials: ctx.officials }),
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
