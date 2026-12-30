/**
 * The values of the numbers `text` spells out, in cents: "five", "a million",
 * "twenty-one thousand". Each is read whole, so "twenty-one thousand" gives
 * no 20 and no 1,000. Numbers said one after another ("one two three") stay
 * apart. A lone "a" is no number, and nothing is read from a fraction or a
 * decimal ("half-a-million", "two and a half", "two point five million"): the
 * whole run of words that states one is dropped before any number is read.
 */
export function spelledValues(text: string): bigint[] {
	const withoutFractions = text.replace(NUMBER_WORDS, (run) =>
		FRACTION.test(run) ? "|" : run,
	);
	return [...withoutFractions.matchAll(SPELLED_NUMBER)].map(
		([number]) => numberIn(number) * 100n,
	);
}

/**
 * The value of one spelled number: "two hundred five thousand ten" is (2 ×
 * 100 + 5) × 1,000 + 10. Words that carry no value ("and") are skipped.
 */
function numberIn(number: string): bigint {
	const { total, group } = number
		.toLowerCase()
		.split(/[^a-z]+/)
		.reduce(
			({ total, group }, word) => {
				const scale = SCALES.get(word);
				if (scale !== undefined) {
					return { total: total + group * scale, group: 0n };
				}
				return {
					total,
					group:
						word === "hundred"
							? group * 100n
							: group + (SMALL_NUMBERS.get(word) ?? 0n),
				};
			},
			{ total: 0n, group: 0n },
		);
	return total + group;
}

const ONES: ReadonlyMap<string, bigint> = new Map([
	["one", 1n],
	["two", 2n],
	["three", 3n],
	["four", 4n],
	["five", 5n],
	["six", 6n],
	["seven", 7n],
	["eight", 8n],
	["nine", 9n],
]);

/** Numbers that take no digit after them. */
const TEENS: ReadonlyMap<string, bigint> = new Map([
	["zero", 0n],
	["ten", 10n],
	["eleven", 11n],
	["twelve", 12n],
	["thirteen", 13n],
	["fourteen", 14n],
	["fifteen", 15n],
	["sixteen", 16n],
	["seventeen", 17n],
	["eighteen", 18n],
	["nineteen", 19n],
]);

const TENS: ReadonlyMap<string, bigint> = new Map([
	["twenty", 20n],
	["thirty", 30n],
	["forty", 40n],
	["fifty", 50n],
	["sixty", 60n],
	["seventy", 70n],
	["eighty", 80n],
	["ninety", 90n],
]);

/** "a" is one only before "hundred" or a scale, which the pattern requires. */
const SMALL_NUMBERS: ReadonlyMap<string, bigint> = new Map([
	["a", 1n],
	...ONES,
	...TEENS,
	...TENS,
]);

/** Largest first, the order a number says them in. */
const SCALES: ReadonlyMap<string, bigint> = new Map([
	["billion", 1_000_000_000n],
	["million", 1_000_000n],
	["thousand", 1_000n],
]);

/** A space, a line break, or a hyphen that may end a line. */
const GAP = String.raw`(?:\s+|[-‐‑]\s*)`;

/** What a number can be a part of: "a third", "two tenths", "a quarter of". */
const PART =
	"(?:quarter|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|sixteenth|twentieth|hundredth|thousandth)";

/**
 * A run of words that can state one amount, taken as far as it goes: number
 * words, fraction words, and the words that join them.
 */
const NUMBER_WORDS = numberWordsPattern();

/**
 * What makes a run a fraction or a decimal. A singular part needs "a", "an" or
 * "one" before it, or "of" after it, so that "the third five-year plan" still
 * gives its five.
 */
const FRACTION = new RegExp(
	String.raw`\b(?:point|half|halves|${PART}s|(?:an?|one)${GAP}${PART}|${PART}${GAP}of)\b`,
	"i",
);

function numberWordsPattern(): RegExp {
	const word = String.raw`(?:${[
		...SMALL_NUMBERS.keys(),
		...SCALES.keys(),
		"hundred",
		"an",
		"and",
		"of",
		"oh",
		"point",
		"half",
		"halves",
		`${PART}s?`,
	].join("|")})\b`;
	return new RegExp(String.raw`\b${word}(?:${GAP}${word})*`, "gi");
}

const SPELLED_NUMBER = spelledNumberPattern();

function spelledNumberPattern(): RegExp {
	const anyOf = (words: ReadonlyMap<string, bigint>) =>
		String.raw`(?:${[...words.keys()].join("|")})\b`;
	const and = `${GAP}(?:and${GAP})?`;
	const underHundred = `(?:${anyOf(TENS)}(?:${GAP}${anyOf(ONES)})?|${anyOf(TEENS)}|${anyOf(ONES)})`;
	const hundreds = String.raw`(?:a\b|${underHundred})${GAP}hundred\b(?:${and}${underHundred})?`;
	const group = `(?:${hundreds}|${underHundred})`;
	const scales = [...SCALES.keys()];
	// One alternative per largest scale, each with the smaller ones after it.
	const scaled = scales.map((largest, index) => {
		const smaller = scales
			.slice(index + 1)
			.map((scale) => String.raw`(?:,?${and}${group}${GAP}${scale}\b)?`)
			.join("");
		return String.raw`(?:${group}|a\b)${GAP}${largest}\b${smaller}(?:,?${and}${group})?`;
	});
	const goesOn = String.raw`${GAP}(?:hundred|${scales.join("|")})\b`;
	return new RegExp(
		String.raw`\b(?:${scaled.join("|")}|${group})(?!${goesOn})`,
		"gi",
	);
}
