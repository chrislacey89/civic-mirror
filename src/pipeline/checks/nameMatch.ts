/**
 * What follows a last name used alone in a sentence: the rubric's attribution
 * verbs and the ones the summaries use beside them. A capitalised word alone
 * may be anything, so it is read as a name only here or after a title.
 */
export const ATTRIBUTION =
	/^ (?:(?:also|then|later|again) )?(?:acknowledged|added|advised|agreed|announced|asked|clarified|confirmed|discussed|encouraged|explained|expressed|informed|introduced|mentioned|moved|noted|offered|presented|proposed|questioned|recommended|reminded|reported|requested|said|seconded|stated|suggested|thanked|told|voted|warned)\b/;

/** Verbs of speaking that are not among the attribution verbs. */
const SPEAKS = /^ (?:also )?(?:spoke|addressed|inquired)\b/;

/** A regular expression's source for the verbs only a person does. */
export const PERSON_VERBS = String.raw`(?:[Aa]sked|[Ss]aid|[Ss]tated|[Ss]poke|[Ii]nquired|[Ee]xpressed|[Tt]hanked|[Tt]old)\b`;

/** Whether `after`, the text following a name, opens with a verb of speaking. */
export function opensWithSpeaking(after: string): boolean {
	return ATTRIBUTION.test(after) || SPEAKS.test(after);
}

/** Lowercased words, with punctuation and single letters gone. */
export function wordsOf(text: string): string[] {
	return text
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/'s\b/g, "")
		.split(/[^\p{L}\d'-]+/u)
		.filter((word) => word.length > 1);
}

/** Whether `name`'s words stand next to each other in `text`, in order. */
export function namedIn(name: string, text: string): boolean {
	const phrase = wordsOf(name).join(" ");
	return ` ${wordsOf(text).join(" ")} `.includes(` ${phrase} `);
}

/** Whether `name` is, holds or is part of one of `people`. */
export function matchesAny(name: string, people: readonly string[]): boolean {
	return people.some(
		(person) => namedIn(name, person) || namedIn(person, name),
	);
}

/** The last word of `name`. */
export function surnameOf(name: string): string {
	return name.slice(name.lastIndexOf(" ") + 1);
}

/** A regular expression's source for `text` exactly as written. */
export function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A regular expression's source for `name`, whatever space parts its words. */
export function namePattern(name: string): string {
	return escaped(name).replace(/ /g, String.raw`\s+`);
}

/**
 * A pattern for `source` as whole words, where no letter or digit runs on from
 * either end: "Reed" is not in "Reedsville" or "Headdy".
 */
export function wholeWords(source: string, flags: string): RegExp {
	return new RegExp(
		String.raw`(?<![\p{L}\d])(?:${source})(?![\p{L}\d])`,
		flags,
	);
}
