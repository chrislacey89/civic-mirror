/**
 * The values of the numbers `text` spells out, in cents: "five", "a million",
 * "twenty-one thousand". Each is read whole, so "twenty-one thousand" gives
 * no 20 and no 1,000. Numbers said one after another ("one two three") stay
 * apart. A lone "a" is no number. "This point" and "in half" are set aside as
 * everyday phrases, and nothing else is read from a fraction or a
 * decimal ("half-a-million", "two and a half", "two point five million"): the
 * whole run of words that states one is dropped before any number is read.
 * Nothing is read either from an amount that opens on "hundred" or a scale
 * ("another hundred and fifty thousand"), whose size is not said, or from
 * the words "or" joins to one ("another hundred or fifty thousand"), or from
 * one clipped to a digit after "million" or "billion" ("a million two"),
 * which can mean 1.2 million, or from an ordinal ("thirty-first", "a hundred
 * and twentieth"), which counts nothing.
 *
 * After its last scale a number goes on only with hundreds, so "five
 * thousand and two members" gives 5,000 and 2.
 */
export function spelledValues(text: string): bigint[] {
	const readable = text
		.replace(EVERYDAY_PHRASE, "|")
		.replace(NUMBER_WORDS, (run) =>
			FRACTION.test(run) || CLIPPED.test(run) || ORDINAL.test(run) ? "|" : run,
		)
		.replace(HEADLESS_AMOUNT, "|");
	return [...readable.matchAll(SPELLED_NUMBER)].map(
		([number]) => numberIn(number) * 100n,
	);
}

/**
 * Whether the figure written at `start` to `end` of `text` is only part of an
 * amount stated with a fraction: "half of $5 million", "$2 and a half
 * million". The figure's own value is then not one the text states.
 */
export function isPartOfFraction(
	text: string,
	start: number,
	end: number,
): boolean {
	return (
		FRACTION_OF.test(text.slice(0, start)) || AND_FRACTION.test(text.slice(end))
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

/** The ordinals that can end a number after its tens: "thirty-first". */
const UNIT_ORDINAL =
	"(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)";

/** The other ordinals under a hundred: "a hundred and twelfth". */
const HIGHER_ORDINAL =
	"(?:tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth|fortieth|fiftieth|sixtieth|seventieth|eightieth|ninetieth)";

/** The ordinals any number can multiply: "two hundredth". */
const SCALE_ORDINAL = `(?:${["hundred", ...SCALES.keys()].join("|")})th`;

/**
 * "Point" or "half" where it is part of no number: "at this point five
 * residents spoke", "split in half two ways". A bare "point five million" is
 * still a decimal, and "in half a million" or "in half-a-million" still a half.
 */
const EVERYDAY_PHRASE = new RegExp(
	String.raw`\b(?:(?:this|that|which|some|any)\s+point|in\s+half(?!${GAP}(?:an?|of|hundred|${[...SCALES.keys()].join("|")})\b))\b`,
	"gi",
);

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

/** A fraction of what follows it: "half of the", "a quarter of", "half a". */
const FRACTION_OF = new RegExp(
	String.raw`\b(?:half|halves|${PART}s|(?:an?|one)${GAP}${PART}|${PART}(?=${GAP}of\b))(?:${GAP}(?:of|an?|the)\b)*(?:${GAP})?$`,
	"i",
);

/** A fraction added to what precedes it: "and a half", "and three quarters". */
const AND_FRACTION = new RegExp(
	String.raw`^${GAP}and${GAP}(?:half|(?:an?|${[...ONES.keys()].join("|")})${GAP}(?:half|halves|${PART}s?))\b`,
	"i",
);

/**
 * What makes a run end in an ordinal. A small number takes no ordinal under a
 * hundred after it, so "two first responders" still gives its two.
 */
const ORDINAL = ordinalPattern();

/** A lone digit straight after "million" or "billion", with nothing after. */
const CLIPPED = new RegExp(
	String.raw`\b(?:million|billion)${GAP}(?:${[...ONES.keys()].join("|")})\b(?!${GAP}(?:hundred|${[...SCALES.keys()].join("|")})\b)`,
	"i",
);

/**
 * "hundred" or a scale with no number before it, and every number word after
 * it, commas included, since all of them belong to the one amount. So do the
 * number words on either side of an "or" that joins them to it: in "fifty or
 * hundred thousand" the fifty shares the thousand.
 */
const HEADLESS_AMOUNT = headlessAmountPattern();

function ordinalPattern(): RegExp {
	const tens = `(?:${[...TENS.keys()].join("|")})`;
	const scale = `(?:hundred|${[...SCALES.keys()].join("|")})`;
	const number = `(?:${[...SMALL_NUMBERS.keys()].join("|")}|${scale})`;
	return new RegExp(
		String.raw`\b(?:${tens}${GAP}${UNIT_ORDINAL}|${number}${GAP}${SCALE_ORDINAL}|${scale}${GAP}(?:and${GAP})?(?:${UNIT_ORDINAL}|${HIGHER_ORDINAL}))\b`,
		"i",
	);
}

function headlessAmountPattern(): RegExp {
	const scale = `(?:hundred|${[...SCALES.keys()].join("|")})`;
	const before = `(?:${[...SMALL_NUMBERS.keys()].join("|")}|${scale})`;
	const word = numberWord();
	const or = `,?${GAP}or`;
	return new RegExp(
		String.raw`(?:\b(?:${word},?${GAP})+or,?${GAP})?(?<!\b${before}${GAP})\b${scale}\b(?:(?:${or}\b)?,?${GAP}${word})*`,
		"gi",
	);
}

/**
 * One word of a run: a number, an ordinal, part of a fraction, or a word that
 * joins them.
 */
function numberWord(): string {
	return String.raw`(?:${[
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
		UNIT_ORDINAL,
		HIGHER_ORDINAL,
		SCALE_ORDINAL,
	].join("|")})\b`;
}

function numberWordsPattern(): RegExp {
	const word = numberWord();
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
		return String.raw`(?:${group}|a\b)${GAP}${largest}\b${smaller}(?:,?${and}${hundreds})?`;
	});
	const goesOn = String.raw`${GAP}(?:hundred|${scales.join("|")})\b`;
	return new RegExp(
		String.raw`\b(?:${scaled.join("|")}|${group})(?!${goesOn})`,
		"gi",
	);
}
