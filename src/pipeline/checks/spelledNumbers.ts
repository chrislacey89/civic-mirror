/**
 * The values of the numbers `text` spells out, in cents: "five", "a million",
 * "twenty-one thousand".
 *
 * Number words said together are read whole or not at all. Each number must
 * be well formed from its first word to its last, so "twenty-one thousand"
 * gives no 20 and no 1,000, and a run whose size the words leave unclear
 * ("another hundred and fifty thousand", "half a million", "one fifty
 * thousand", "fifty or so thousand") gives nothing. A wrong value would let a wrong figure pass; a
 * missing one only holds a right figure.
 */
export function spelledValues(text: string): bigint[] {
	return text
		.replace(EVERYDAY_PHRASE, "|")
		.split(/\n\s*\n/)
		.flatMap(valuesOfParagraph)
		.map((value) => value * 100n);
}

/**
 * Whether a figure is only part of an amount stated with a fraction, given the
 * text on either side of it: "half of $5 million", "$2 and a half million".
 * The figure's own value is then not one the text states.
 */
export function isPartOfFraction(around: {
	before: string;
	after: string;
}): boolean {
	return (
		FRACTION_OF.test(around.before.slice(-FRACTION_REACH)) ||
		AND_FRACTION.test(around.after)
	);
}

/** The values of a paragraph's runs, leaving out a run a fraction takes part of. */
function valuesOfParagraph(paragraph: string): bigint[] {
	return [...paragraph.matchAll(NUMBER_RUN)].flatMap((match) => {
		const isPart = isPartOfFraction({
			before: paragraph.slice(0, match.index),
			after: paragraph.slice(match.index + match[0].length),
		});
		return isPart || match.groups?.digits !== undefined
			? []
			: valuesOfRun(match[0]);
	});
}

/** A number read from the words of a run, ending before the word at `end`. */
type SpelledNumber = {
	value: bigint;
	end: number;
	/** "thirty-first" states a place and counts nothing. */
	isOrdinal: boolean;
	/** The largest word it says: 0 under a hundred, 1 "hundred", 2 a scale. */
	size: 0 | 1 | 2;
};

/**
 * The values one run of number words states, or none when any part of it
 * cannot be read. Numbers under ten may follow one another ("one two three"),
 * but what `isUnclear` finds between two numbers empties the whole run.
 */
function valuesOfRun(run: string): bigint[] {
	const words = run.toLowerCase().match(/[a-z]+|,/g) ?? [];
	if (FRACTION.test(words.filter((word) => word !== ",").join(" "))) return [];
	const numbers: SpelledNumber[] = [];
	let next = 0;
	while (next < words.length) {
		if (isJoiner(words, next)) {
			next += 1;
			continue;
		}
		const number = numberAt(words, next);
		if (number === null || isLoose(words, number.end)) return [];
		const previous = numbers.at(-1);
		if (previous && isUnclear(words, { previous, number, start: next })) {
			return [];
		}
		numbers.push(number);
		next = number.end;
	}
	return withoutUnscaled(numbers).map(({ value }) => value);
}

/** A comma or a word that is part of no number, a lone "a" among them. */
function isJoiner(words: readonly string[], at: number): boolean {
	const word = words[at] ?? "";
	return JOINERS.has(word) || (word === "a" && !isMultiplier(words[at + 1]));
}

/**
 * Whether slang after a number leaves its size open: "fifty some", "thirty-odd",
 * "fifty, uh, grand". A comma keeps "some" apart: "five, some of them new".
 */
function isLoose(words: readonly string[], at: number): boolean {
	const rest = words
		.slice(at, at + 4)
		.filter((word) => !/^(?:uh|um)$/.test(word));
	const next = rest[0] === "," && rest[1] === "grand" ? rest[1] : rest[0];
	return /^(?:some|odd|grand)$/.test(next ?? "");
}

/**
 * Whether two numbers in a row may be one amount the words do not spell out:
 * "oh", "plus" or a hesitation between them ("one oh five thousand", "two
 * hundred uh fifty thousand"), a comma or a second joiner
 * between a bare "hundred" and a scaled number ("one hundred, fifty
 * thousand"), or nothing between them.
 */
function isUnclear(
	words: readonly string[],
	pair: { previous: SpelledNumber; number: SpelledNumber; start: number },
): boolean {
	const { previous, number, start } = pair;
	const between = words.slice(previous.end, start);
	if (between.length === 0) return isRunTogether(previous, number);
	if (!previous.isOrdinal && between.some((word) => SPLITTERS.has(word))) {
		return true;
	}
	const isAfterBareHundred = words[previous.end - 1] === "hundred";
	return (
		isAfterBareHundred &&
		number.size === 2 &&
		(between.includes(",") || between.length > 1)
	);
}

/**
 * Whether `number`, said straight after `previous`, can belong to it: either
 * one says "hundred" or a scale, or `number` is ten or more ("one fifty",
 * "six thirty"). An ordinal on either side keeps them apart.
 */
function isRunTogether(
	previous: SpelledNumber,
	number: SpelledNumber,
): boolean {
	return (
		!previous.isOrdinal &&
		!number.isOrdinal &&
		(previous.size > 0 || number.size > 0 || number.value >= 10n)
	);
}

/**
 * `numbers` without ordinals, and without each number that a larger kind
 * follows: in "two to three million" the two shares the million.
 */
function withoutUnscaled(numbers: readonly SpelledNumber[]): SpelledNumber[] {
	let largest = 0;
	return numbers
		.filter(({ isOrdinal }) => !isOrdinal)
		.reverse()
		.filter(({ size }) => {
			if (size < largest) return false;
			largest = size;
			return true;
		});
}

/**
 * The whole number that starts at `start`: groups under a scale word, largest
 * scale first, then what is left ("two million five hundred thousand ten").
 * Null when none starts there, as at a bare "hundred", and when a lone digit
 * follows a million, since "a million two" can mean 1.2 million.
 */
function numberAt(
	words: readonly string[],
	start: number,
): SpelledNumber | null {
	let value = 0n;
	let end = start;
	let smallest: bigint | null = null;
	let at = start;
	while (true) {
		const group = groupAt(words, at);
		if (group === null) break;
		const scaleWord = words[group.end] ?? "";
		const scale = group.isOrdinal ? undefined : SCALES.get(scaleWord);
		if (scale === undefined) {
			if (isMultiplier(scaleWord)) break;
			if (
				smallest !== null &&
				smallest >= 1_000_000n &&
				group.value < 10n &&
				at === end
			) {
				return null;
			}
			return {
				...group,
				value: value + group.value,
				size: smallest === null ? group.size : 2,
			};
		}
		if (smallest !== null && scale >= smallest) break;
		value += group.value * scale;
		smallest = scale;
		end = group.end + 1;
		at = words[end] === "," ? end + 1 : end;
		at = words[at] === "and" ? at + 1 : at;
	}
	return smallest === null ? null : { value, end, isOrdinal: false, size: 2 };
}

/** What one scale word multiplies: "five", "a", "two hundred and five". */
function groupAt(words: readonly string[], at: number): SpelledNumber | null {
	const small: SpelledNumber | null =
		words[at] === "a" && isMultiplier(words[at + 1])
			? { value: 1n, end: at + 1, isOrdinal: false, size: 0 }
			: underHundredAt(words, at);
	if (small === null || small.isOrdinal) return small;
	if (words[small.end] !== "hundred") return small;
	const end = small.end + 1;
	const rest = underHundredAt(words, words[end] === "and" ? end + 1 : end);
	const value = small.value * 100n;
	return rest === null || /^hundred/.test(words[rest.end] ?? "")
		? { value, end, isOrdinal: false, size: 1 }
		: { ...rest, value: value + rest.value, size: 1 };
}

/** "five", "seventeen", "twenty-one", or an ordinal under a hundred. */
function underHundredAt(
	words: readonly string[],
	at: number,
): SpelledNumber | null {
	const word = words[at] ?? "";
	const after = words[at + 1] ?? "";
	const tens = TENS.get(word);
	if (tens !== undefined) {
		const isOrdinal = UNIT_ORDINALS.has(after);
		const ones = ONES.get(after);
		const end = isOrdinal || ones !== undefined ? at + 2 : at + 1;
		return { value: tens + (ones ?? 0n), end, isOrdinal, size: 0 };
	}
	const isOrdinal = UNIT_ORDINALS.has(word) || HIGHER_ORDINALS.has(word);
	const value = isOrdinal ? 0n : (ONES.get(word) ?? TEENS.get(word));
	return value === undefined
		? null
		: { value, end: at + 1, isOrdinal, size: 0 };
}

/** "hundred" or a scale, or its ordinal: "two hundredth" is read as no number. */
function isMultiplier(word: string | undefined): boolean {
	return /^(?:hundred|thousand|million|billion)(?:th)?$/.test(word ?? "");
}

const ONES = wordValues(
	"one two three four five six seven eight nine",
	(i) => i + 1,
);

/** Numbers that take no digit after them. */
const TEENS: ReadonlyMap<string, bigint> = new Map([
	["zero", 0n],
	...wordValues(
		"ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
		(i) => i + 10,
	),
]);

const TENS = wordValues(
	"twenty thirty forty fifty sixty seventy eighty ninety",
	(i) => (i + 2) * 10,
);

function wordValues(
	words: string,
	valueAt: (index: number) => number,
): ReadonlyMap<string, bigint> {
	return new Map(
		words.split(" ").map((word, index) => [word, BigInt(valueAt(index))]),
	);
}

/** Words that multiply the group before them. */
const SCALES: ReadonlyMap<string, bigint> = new Map([
	["billion", 1_000_000_000n],
	["million", 1_000_000n],
	["thousand", 1_000n],
]);

/** The ordinals that can end a number after its tens: "thirty-first". */
const UNIT_ORDINALS: ReadonlySet<string> = new Set(
	"first second third fourth fifth sixth seventh eighth ninth".split(" "),
);

/** The other ordinals under a hundred: "a hundred and twelfth". */
const HIGHER_ORDINALS: ReadonlySet<string> = new Set(
	"tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth thirtieth fortieth fiftieth sixtieth seventieth eightieth ninetieth".split(
		" ",
	),
);

/** Words between two numbers that may leave them one amount. */
const SPLITTERS: ReadonlySet<string> = new Set("oh uh um plus".split(" "));

/** What a run goes on across: "and", and the fillers and slang of speech. */
const JOINERS: ReadonlySet<string> = new Set([
	...", and or to of an so some odd grand".split(" "),
	...SPLITTERS,
]);

/** A space, a line break, or a hyphen or dash that may end a line. */
const GAP = String.raw`(?:\s+|[-‐‑–]\s*)`;

/** What a number can be a part of: "a third", "two tenths", "a quarter of". */
const PART = `(?:quarter|third|fourth|fifth|sixth|seventh|eighth|ninth|${[...HIGHER_ORDINALS].join("|")}|hundredth|thousandth|millionth|billionth)`;

/**
 * "Point" or "half" where it is part of no number: "at this point five
 * residents spoke", "split in half two ways". Without "at", "some point five
 * million" is a decimal, and "in half a million" is still a half.
 */
const EVERYDAY_PHRASE = new RegExp(
	String.raw`\b(?:at\s+(?:this|that|which|some|any)\s+point|in\s+half(?!${GAP}(?:an?|of|hundred|${[...SCALES.keys()].join("|")})\b))\b`,
	"gi",
);

/**
 * What makes a run a fraction or a decimal. A singular part needs "a", "an" or
 * "one" before it, or "of" after it, so that "the third five-year plan" still
 * gives its five.
 */
const FRACTION = new RegExp(
	String.raw`\b(?:point|half|halves|${PART}s|(?:an?|one)${GAP}${PART}|${PART}${GAP}of)\b`,
	"i",
);

/** The words that can stand between "of" and the amount a fraction is of. */
const BEFORE_AMOUNT =
	"an?|the|about|almost|approximately|around|nearly|roughly|that|this|its|our|their";

/** How far before an amount its fraction is looked for, in characters. */
const FRACTION_REACH = 100;

/**
 * A fraction of what follows it: "half of the", "a quarter of", "half a",
 * "half of about our".
 */
const FRACTION_OF = new RegExp(
	String.raw`\b(?:half|halves|${PART}s|(?:an?|one)${GAP}${PART}|${PART}(?=${GAP}of\b))(?:${GAP}(?:an?|the)\b)*(?:${GAP}of\b(?:${GAP}(?:${BEFORE_AMOUNT})\b)*)?(?:${GAP})?$`,
	"i",
);

/** A fraction added to what precedes it: "and a half", "and three quarters". */
const AND_FRACTION = new RegExp(
	String.raw`^${GAP}and${GAP}(?:half|(?:an?|${[...ONES.keys()].join("|")})${GAP}(?:half|halves|${PART}s?))\b`,
	"i",
);

/**
 * Words that can state amounts, taken together as far as they go, with commas
 * between them. `digits` is set where the run goes on in digits ("one hundred
 * and 25th").
 */
const NUMBER_RUN = numberRunPattern();

function numberRunPattern(): RegExp {
	const word = String.raw`(?:${[
		...ONES.keys(),
		...TEENS.keys(),
		...TENS.keys(),
		...[...SCALES.keys(), "hundred"].map((scale) => `${scale}s?`),
		...UNIT_ORDINALS,
		...[...JOINERS].filter((joiner) => joiner !== ","),
		"a",
		"point",
		"half",
		"halves",
		`${PART}s?`,
	].join("|")})\b`;
	return new RegExp(
		String.raw`\b${word}(?:,?${GAP}${word})*(?<digits>(?:[ \t]+|[-‐‑–])\d)?`,
		"gi",
	);
}
