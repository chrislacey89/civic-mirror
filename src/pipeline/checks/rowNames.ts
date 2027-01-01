import type { SummarizationOutput } from "#/pipeline/services/SummarizationService.ts";
import type { SourceDisagreement } from "#/pipeline/sources.ts";
import {
	extractNamesWithParticles,
	inMixedCase,
	namedIn,
	PARTICLES,
	RECORD_WORDS,
} from "./names.ts";
import { type RedactedEvidence, redactedEvidence } from "./prePublish.ts";
import {
	blankNames,
	firstNamesPairedIn,
	pairedFirstNames,
	publicCommenters,
	type Standing,
	standingOf,
	surnamesThatStandAlone,
	unsharedSurnames,
} from "./publicComment.ts";
import type { CheckContext } from "./types.ts";

/**
 * The rows a meeting page shows beside the summary. The pre-publish check
 * reads only the summary's text, and a held page still shows these, so a name
 * in one is dealt with here and never holds the page.
 */
export interface MeetingRows {
	readonly ledger: SummarizationOutput["fiscalDecisions"];
	readonly budgetDiscussions: SummarizationOutput["budgetDiscussions"];
	readonly sourceDisagreements: SourceDisagreement[];
}

type RowKind = "ledger row" | "budget discussion" | "source disagreement";

/** One field of one row. `number` counts from 1 in the order it was given. */
interface RowField {
	readonly kind: RowKind;
	readonly number: number;
	readonly field: string;
	/**
	 * The field's text as it was read, with each name in the row and each public
	 * commenter's blanked.
	 */
	readonly quote: RedactedEvidence;
}

/** What was done about a name in a field. The last two change nothing. */
export type RowAction =
	| "replaced"
	| "neutral-text"
	| "field-left-out"
	| "row-left-out"
	| "vendor-kept"
	| "unidentified-kept";

export interface RowNote extends RowField {
	readonly action: RowAction;
}

/** Who a stored row names, short of someone code can clear. */
export interface RowFinding extends RowField {
	readonly names: "resident" | "vendor" | "unidentified";
}

/** What every row of a meeting is read against. */
interface RowContext {
	readonly check: CheckContext;
	readonly commenters: readonly string[];
}

function rowContextOf(check: CheckContext): RowContext {
	return { check, commenters: publicCommenters(check) };
}

type LedgerRow = MeetingRows["ledger"][number];
type BudgetRow = MeetingRows["budgetDiscussions"][number];

const NEUTRAL_TITLE = "Item voted on";
const NEUTRAL_DESCRIPTION =
	"The description was left out because it named a resident.";

/**
 * A meeting's rows with no public commenter named in them, and a note of each
 * name found. A known commenter becomes "a resident". Someone code cannot
 * identify costs a budget discussion its notes, or the row when the topic
 * names them, and costs a source disagreement its row. A ledger row is a
 * public vote: it is never dropped, its amount never changes, and a name code
 * cannot identify stays in it and is noted.
 */
export function withoutResidentNames(
	rows: MeetingRows,
	check: CheckContext,
): { rows: MeetingRows; notes: RowNote[] } {
	const ctx = rowContextOf(check);
	const ledger = rows.ledger.map((row, i) => cleanedLedgerRow(row, i + 1, ctx));
	const discussions = rows.budgetDiscussions.map((row, i) =>
		cleanedDiscussion(row, i + 1, ctx),
	);
	const disagreements = rows.sourceDisagreements.map((row, i) =>
		cleanedDisagreement(row, i + 1, ctx),
	);
	return {
		rows: {
			ledger: ledger.map(({ row }) => row),
			budgetDiscussions: discussions.flatMap(({ row }) => row ?? []),
			sourceDisagreements: disagreements.flatMap(({ row }) => row ?? []),
		},
		notes: [...ledger, ...discussions, ...disagreements].flatMap(
			({ notes }) => notes,
		),
	};
}

/** Every field of `rows` that names someone code cannot clear. Changes nothing. */
export function namesInRows(
	rows: MeetingRows,
	check: CheckContext,
): RowFinding[] {
	const ctx = rowContextOf(check);
	const readings = [
		...rows.ledger.flatMap((row, i) =>
			readingsOf(readLedgerRow(row, i + 1, ctx)),
		),
		...rows.budgetDiscussions.flatMap((row, i) =>
			readingsOf(readDiscussion(row, i + 1, ctx)),
		),
		...rows.sourceDisagreements.flatMap((row, i) =>
			readingsOf(readDisagreement(row, i + 1, ctx)),
		),
	];
	return readings.flatMap(
		({ at, namesResident, namesVendor, unidentified }) => [
			...(namesResident ? [{ ...at, names: "resident" as const }] : []),
			...(namesVendor ? [{ ...at, names: "vendor" as const }] : []),
			...(unidentified ? [{ ...at, names: "unidentified" as const }] : []),
		],
	);
}

const ACTION_TEXT: Record<RowAction, string> = {
	replaced: 'a resident at public comment was replaced with "a resident"',
	"neutral-text":
		"part of a resident's name was left after replacing it, so neutral text was used",
	"field-left-out": "left out, since it names someone who may be a resident",
	"row-left-out":
		"the whole row was left out, since it names someone who may be a resident",
	"vendor-kept":
		"kept: a resident who spoke at public comment is this row's vendor",
	"unidentified-kept": "kept: code cannot tell who a name is",
};

/** One line on what was done about a name, with the name blanked. */
export function describeRowNote(note: RowNote): RedactedEvidence {
	return `${placeOf(note)}: ${ACTION_TEXT[note.action]}: "${note.quote}"` as RedactedEvidence;
}

const FINDING_TEXT: Record<RowFinding["names"], string> = {
	resident: "a resident at public comment is named",
	vendor: "a resident at public comment is named as the row's vendor",
	unidentified: "a name is on no officials list and code cannot tell who it is",
};

/** One line on a name found in a stored row, with the name blanked. */
export function describeRowFinding(finding: RowFinding): RedactedEvidence {
	return `${placeOf(finding)}: ${FINDING_TEXT[finding.names]}: "${finding.quote}"` as RedactedEvidence;
}

function placeOf({ kind, number, field }: RowField): string {
	return `${kind} ${number}, ${field}`;
}

/** A row after its names were dealt with; null when it was left out. */
interface Cleaned<Row> {
	readonly row: Row;
	readonly notes: readonly RowNote[];
}

function cleanedLedgerRow(
	row: LedgerRow,
	number: number,
	ctx: RowContext,
): Cleaned<LedgerRow> {
	const read = readLedgerRow(row, number, ctx);
	const { title, description, budgetCategory: category } = read;
	const cleaned: LedgerRow = {
		...row,
		title: title.residentLeft ? neutralTitle(category) : title.text,
		description: description.residentLeft
			? NEUTRAL_DESCRIPTION
			: description.text,
		...withoutLeftOut(read),
	};
	const notes = readingsOf(read).flatMap((reading) => {
		const required = reading === title || reading === description;
		return [
			...changeNotes(reading, required ? "neutral-text" : "field-left-out"),
			...(reading.namesVendor ? [noteOf(reading, "vendor-kept")] : []),
			...(reading.unidentified ? [noteOf(reading, "unidentified-kept")] : []),
		];
	});
	return { row: cleaned, notes };
}

/** A ledger row's category, unless it is blank or may name a resident too. */
function neutralTitle(category: Reading | undefined): string {
	return !category?.text.trim() || mayNameResident(category)
		? NEUTRAL_TITLE
		: category.text;
}

/** A ledger row's optional fields as cleaned, each undefined when left out. */
function withoutLeftOut(
	read: ReturnType<typeof readLedgerRow>,
): Pick<LedgerRow, (typeof OPTIONAL_LEDGER_FIELDS)[number]> {
	return Object.fromEntries(
		OPTIONAL_LEDGER_FIELDS.flatMap((key) => {
			const reading = read[key];
			if (reading === undefined) return [];
			return [[key, reading.residentLeft ? undefined : reading.text]];
		}),
	);
}

/** What a resident's name did to a ledger field: replaced, or `whenLeft`. */
function changeNotes(reading: Reading, whenLeft: RowAction): RowNote[] {
	if (reading.residentLeft) return [noteOf(reading, whenLeft)];
	return reading.namesResident ? [noteOf(reading, "replaced")] : [];
}

function cleanedDiscussion(
	row: BudgetRow,
	number: number,
	ctx: RowContext,
): Cleaned<BudgetRow | null> {
	const { topic, notes } = readDiscussion(row, number, ctx);
	if (mayNameResident(topic)) {
		return { row: null, notes: [noteOf(topic, "row-left-out")] };
	}
	const cleaned = { ...row, topic: topic.text };
	const topicNotes = changeNotes(topic, "row-left-out");
	if (notes === undefined) return { row: cleaned, notes: topicNotes };
	if (mayNameResident(notes)) {
		const { notes: _leftOut, ...withoutNotes } = cleaned;
		return {
			row: withoutNotes,
			notes: [...topicNotes, noteOf(notes, "field-left-out")],
		};
	}
	return {
		row: { ...cleaned, notes: notes.text },
		notes: [...topicNotes, ...changeNotes(notes, "field-left-out")],
	};
}

function cleanedDisagreement(
	row: SourceDisagreement,
	number: number,
	ctx: RowContext,
): Cleaned<SourceDisagreement | null> {
	const read = readDisagreement(row, number, ctx);
	const leaving = readingsOf(read).filter(mayNameResident);
	if (leaving.length > 0) {
		return {
			row: null,
			notes: leaving.map((reading) => noteOf(reading, "row-left-out")),
		};
	}
	return {
		row: {
			topic: read.topic.text,
			documentsSay: read.documentsSay.text,
			transcriptSays: read.transcriptSays.text,
		},
		notes: readingsOf(read).flatMap((reading) =>
			changeNotes(reading, "row-left-out"),
		),
	};
}

/** Whether a field still names someone who may be a public commenter. */
function mayNameResident(reading: Reading): boolean {
	return reading.residentLeft || reading.unidentified;
}

function noteOf(reading: Reading, action: RowAction): RowNote {
	return { ...reading.at, action };
}

/** What one field says about people, and its text with residents replaced. */
interface Reading {
	readonly at: RowField;
	readonly text: string;
	readonly namesResident: boolean;
	/** Part of a resident's name is still in `text`. */
	readonly residentLeft: boolean;
	/** The resident it names is the row's vendor, and stays named. */
	readonly namesVendor: boolean;
	readonly unidentified: boolean;
}

const OPTIONAL_LEDGER_FIELDS = [
	"fundingSource",
	"budgetCategory",
	"ordinanceNumber",
] as const;

function readLedgerRow(row: LedgerRow, number: number, ctx: RowContext) {
	const read = fieldReader({
		at: { kind: "ledger row", number },
		texts: [
			row.title,
			row.description,
			row.vendor,
			...OPTIONAL_LEDGER_FIELDS.map((key) => row[key]),
		],
		vendor: row.vendor,
		ctx,
	});
	return {
		title: read("title", row.title),
		description: read("description", row.description),
		vendor: whenPresent(row.vendor, (text) => read("vendor", text)),
		fundingSource: whenPresent(row.fundingSource, (text) =>
			read("funding source", text),
		),
		budgetCategory: whenPresent(row.budgetCategory, (text) =>
			read("budget category", text),
		),
		ordinanceNumber: whenPresent(row.ordinanceNumber, (text) =>
			read("ordinance number", text),
		),
	};
}

function readDiscussion(row: BudgetRow, number: number, ctx: RowContext) {
	const read = fieldReader({
		at: { kind: "budget discussion", number },
		texts: [row.topic, row.notes],
		ctx,
	});
	return {
		topic: read("topic", row.topic),
		notes: whenPresent(row.notes, (text) => read("notes", text)),
	};
}

function readDisagreement(
	row: SourceDisagreement,
	number: number,
	ctx: RowContext,
) {
	const read = fieldReader({
		at: { kind: "source disagreement", number },
		texts: [row.topic, row.documentsSay, row.transcriptSays],
		ctx,
	});
	return {
		topic: read("topic", row.topic),
		documentsSay: read("documents' side", row.documentsSay),
		transcriptSays: read("transcript's side", row.transcriptSays),
	};
}

function whenPresent<A>(
	text: string | undefined,
	read: (text: string) => A,
): A | undefined {
	return text === undefined ? undefined : read(text);
}

function readingsOf(
	row: Readonly<Record<string, Reading | undefined>>,
): Reading[] {
	return Object.values(row).filter((reading) => reading !== undefined);
}

/**
 * Reads the fields of one row together, so a resident one field names in full
 * is looked for by surname in the others.
 */
function fieldReader({
	at,
	texts,
	vendor: writtenVendor,
	ctx,
}: {
	at: Pick<RowField, "kind" | "number">;
	texts: readonly (string | undefined)[];
	vendor?: string | undefined;
	ctx: RowContext;
}): (field: string, text: string) => Reading {
	// A blank vendor names nobody, and as a name to strip it would match between
	// every character.
	const vendor = writtenVendor?.trim() ? writtenVendor : undefined;
	const standings = new Map(
		texts
			.flatMap((text) => (text === undefined ? [] : peopleIn(text, ctx)))
			.map((name): [string, Standing] => [name, standingInRow(name, ctx)]),
	);
	const uncleared = [...standings.keys()].filter(
		(name) => standings.get(name) !== "resolved",
	);
	const residents = uncleared.filter(
		(name) => standings.get(name) === "resident",
	);
	const vendors = residents.filter(
		(name) =>
			vendor !== undefined && (namedIn(name, vendor) || namedIn(vendor, name)),
	);
	const replaceable = residents.filter((name) => !vendors.includes(name));
	// A first name paired with a resident's is part of a resident's name too.
	const pairedWith = (names: readonly string[]) =>
		names.flatMap((name) => pairedFirstNames(name, ctx.check));
	const toLeaveNone = [...replaceable, ...pairedWith(replaceable)];
	// What is printed blanks more: the first names paired with anyone uncleared,
	// by public comment or by the row itself.
	const rowTexts = texts.flatMap((text) =>
		text === undefined ? [] : [inMixedCase(text)],
	);
	const toBlank = [
		...uncleared,
		...ctx.commenters,
		...pairedWith(uncleared),
		...uncleared.flatMap((name) =>
			firstNamesPairedIn({
				name,
				texts: rowTexts,
				officials: ctx.check.officials,
			}).filter((first) => readsAsFirstName(first, name)),
		),
	];

	// The vendor is a matter of record, so its name is not a resident's name left
	// behind. An unidentified name with a resident's surname may be that resident.
	const notResidents = [
		...(vendor === undefined ? [] : [vendor]),
		...[...standings].flatMap(([name, standing]) =>
			replaceable.includes(name) ||
			(standing === "unresolved" && sharesSurname(name, toLeaveNone))
				? []
				: [name],
		),
	];

	const surnames = surnamesAlone(vendor, ctx);
	const fullNames = [
		...(vendor === undefined ? [] : [vendor]),
		...[...standings.keys()].filter((name) => name.includes(" ")),
	];

	return (field, text) => {
		const names = peopleIn(text, ctx);
		const replaced = replaceResidents(text, {
			residents: replaceable,
			others: [...standings.keys()].filter(
				(name) => !replaceable.includes(name),
			),
		});
		const residentLeft = namesPartOf(replaced, {
			residents: toLeaveNone,
			others: notResidents,
		});
		return {
			at: {
				...at,
				field,
				quote: quoteOf(text, toBlank),
			},
			text: replaced,
			namesResident: replaced !== text,
			residentLeft,
			namesVendor: names.some((name) => vendors.includes(name)),
			unidentified:
				names.some((name) => standings.get(name) === "unresolved") ||
				(!residentLeft &&
					namesPartOf(replaced, { residents: surnames, others: fullNames })),
		};
	};
}

/**
 * Each public commenter's surname that stands alone and that the row's vendor
 * does not share. Written alone, it is a name code cannot identify.
 */
function surnamesAlone(
	vendor: string | undefined,
	{ check, commenters }: RowContext,
): string[] {
	return surnamesThatStandAlone(commenters, check).filter(
		(surname) => !(vendor !== undefined && namedIn(surname, vendor)),
	);
}

/**
 * A name's standing as a row writes it. A resident is someone public comment
 * writes as a speaker; code cannot tell who any other name there is.
 */
function standingInRow(
	name: string,
	{ check, commenters }: RowContext,
): Standing {
	const standing = standingOf(name, check);
	if (standing !== "resident") return standing;
	const speaks = commenters.some(
		(speaker) => namedIn(name, speaker) || namedIn(speaker, name),
	);
	return speaks ? "resident" : "unresolved";
}

/**
 * The people `text` names. A run of capitalised words can hold a commenter
 * beside another word ("Paid Ada Lovelace"), so the names public comment gives
 * are looked for as written, and a run that holds one gives way to it.
 */
function peopleIn(text: string, ctx: RowContext): string[] {
	const writtenIn = (name: string, within: string) =>
		new RegExp(
			String.raw`(?<![\p{L}\d])${namePattern(name)}(?![\p{L}\d])`,
			"u",
		).test(within);
	const known = ctx.commenters.filter(
		(name) =>
			name.includes(" ") &&
			(writtenIn(name, text) || writtenIn(name.toUpperCase(), text)),
	);
	const others = extractNamesWithParticles(text, ctx.check.officials).filter(
		(run) => !known.some((name) => writtenIn(name, run)),
	);
	const capitals = namesInCapitals(text, ctx).filter(
		(run) => !known.some((name) => namedIn(name, run)),
	);
	return [...known, ...others, ...capitals];
}

/**
 * The names `text` writes only in capitals that name a public commenter or hold
 * the surname of one. Any other capitals are not read.
 */
function namesInCapitals(
	text: string,
	{ check, commenters }: RowContext,
): string[] {
	const written = extractNamesWithParticles(text, check.officials);
	const surnames = unsharedSurnames(commenters, check.officials);
	const mixed = inMixedCase(text);
	return extractNamesWithParticles(mixed, check.officials).filter(
		(name) =>
			!written.includes(name) &&
			(commenters.some(
				(speaker) => namedIn(name, speaker) || namedIn(speaker, name),
			) ||
				surnames.some((surname) => namedIn(surname, name))),
	);
}

/** A field's text with the names blanked, as text that may be printed. */
function quoteOf(text: string, names: readonly string[]): RedactedEvidence {
	const [quote] = redactedEvidence([
		{
			id: "A5",
			outcome: "fail",
			evidence: blankNames(text, names),
			judged: false,
		},
	]);
	return quote as RedactedEvidence;
}

/** The people a row names: those to look for, and the rest, who are left be. */
interface People {
	readonly residents: readonly string[];
	readonly others: readonly string[];
}

/**
 * An article, "resident", an honorific and initials, which "a resident" stands
 * in for.
 */
const BEFORE_NAME = String.raw`(?:(?:an?|the)\s+)?(?:resident\s+)?(?:(?:mr|mrs|ms|dr|rev)\.?\s+)?(?<initials>(?:\p{L}\.\s*)*)`;
const AFTER_NAME = String.raw`(?:,?\s+(?:jr|sr)\b\.?|\s+(?:ii|iii|iv)\b)?`;
/**
 * Text up to the last abbreviation that is no one's initial: a lowercase one,
 * the time of day after a number, or a street's compass point.
 */
const UP_TO_ABBREVIATION =
	/^.*(?:\p{Ll}\.|(?<=\d\s*)[AP]\.\s*M\.|(?<=\b(?:St|Street|Ave|Avenue|Rd|Road)\.?\s+)[NS]\.\s*[EW]\.)\s*/su;

/**
 * `text` with each resident written as "a resident". Every name is matched in
 * one pass, longest first, so "Lovelace" is not replaced inside the "Dan
 * Lovelace" of someone else.
 */
function replaceResidents(text: string, { residents, others }: People): string {
	if (residents.length === 0) return text;
	const names = [...residents, ...others]
		.sort((a, b) => b.length - a.length)
		.map(namePattern);
	const pattern = new RegExp(
		String.raw`(?<![\p{L}\d])${BEFORE_NAME}(?<name>${names.join("|")})(?![\p{L}\d])${AFTER_NAME}`,
		"giu",
	);
	return text.replace(pattern, (match, ...rest) => {
		const written = String(rest.at(-1).name).replace(/\s+/g, " ");
		const isResident = residents.some((name) =>
			name.includes(" ")
				? name.toLowerCase() === written.toLowerCase()
				: name === written || name.toUpperCase() === written,
		);
		if (!isResident) return match;
		const start = Number(rest.at(-3));
		const upToName = text.slice(0, start) + String(rest.at(-1).initials);
		// What of the initials is an abbreviation stays.
		const kept = upToName.match(UP_TO_ABBREVIATION)?.[0].slice(start) ?? "";
		const before = text.slice(0, start) + kept;
		const opens = /(?:^|[.!?]\s+)["“(]?$/.test(before);
		return `${kept}${opens ? "A resident" : "a resident"}`;
	});
}

/** Whether `text` writes a word of a resident's name outside anyone else's. */
function namesPartOf(text: string, { residents, others }: People): boolean {
	const parts = residents
		.flatMap((name) => name.split(/[ -]/))
		.filter(
			(word) => word.replace(/\.$/, "").length > 1 && !PARTICLES.has(word),
		)
		.flatMap((word) => [word, word.toUpperCase()]);
	if (parts.length === 0) return false;
	const rest = others.reduce(
		(left, name) => left.replace(wholeWords(namePattern(name), "gu"), " "),
		text,
	);
	return wholeWords(parts.map(namePattern).join("|"), "u").test(rest);
}

/** A pattern for `source` where no letter or digit runs on from either end. */
function wholeWords(source: string, flags: string): RegExp {
	return new RegExp(
		String.raw`(?<![\p{L}\d])(?:${source})(?![\p{L}\d])`,
		flags,
	);
}

function sharesSurname(name: string, residents: readonly string[]): boolean {
	const surname = surnameOf(name);
	return residents.some((resident) => surnameOf(resident) === surname);
}

/**
 * Whether `word` can be a first name beside the surname of `name`: a title, a
 * record word or a word such as "Town" cannot.
 */
function readsAsFirstName(word: string, name: string): boolean {
	const full = `${word} ${surnameOf(name)}`;
	return (
		!RECORD_WORDS.has(word.toLowerCase()) &&
		extractNamesWithParticles(full).includes(full)
	);
}

/** The last word of `name`. */
function surnameOf(name: string): string {
	return name.slice(name.lastIndexOf(" ") + 1);
}

/** A regular expression's source for `name`, whatever space parts its words. */
function namePattern(name: string): string {
	return name
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replace(/ /g, String.raw`\s+`);
}
