/**
 * The values of the numbers `text` spells out, in cents: "five", "a million",
 * "twenty-one thousand". Each is read whole, so "twenty-one thousand" gives
 * no 20 and no 1,000. Numbers said one after another ("one two three") stay
 * apart. A lone "a" is no number, and nothing is read from a fraction ("half
 * a million", "two point five million").
 */
export function spelledValues(text: string): bigint[] {
	return [...text.matchAll(SPELLED_NUMBER)].map(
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

const SPELLED_NUMBER = spelledNumberPattern();

function spelledNumberPattern(): RegExp {
	const anyOf = (words: ReadonlyMap<string, bigint>) =>
		String.raw`(?:${[...words.keys()].join("|")})\b`;
	// A space, a line break, or a hyphen that may end a line.
	const gap = String.raw`(?:\s+|[-‐‑]\s*)`;
	const and = `${gap}(?:and${gap})?`;
	const underHundred = `(?:${anyOf(TENS)}(?:${gap}${anyOf(ONES)})?|${anyOf(TEENS)}|${anyOf(ONES)})`;
	const hundreds = String.raw`(?:a\b|${underHundred})${gap}hundred\b(?:${and}${underHundred})?`;
	const group = `(?:${hundreds}|${underHundred})`;
	const scales = [...SCALES.keys()];
	// One alternative per largest scale, each with the smaller ones after it.
	const scaled = scales.map((largest, index) => {
		const smaller = scales
			.slice(index + 1)
			.map((scale) => String.raw`(?:,?${and}${group}${gap}${scale}\b)?`)
			.join("");
		return String.raw`(?:${group}|a\b)${gap}${largest}\b${smaller}(?:,?${and}${group})?`;
	});
	const insideFraction = String.raw`\b(?:half(?:\s+of)?|(?:quarters?|thirds?)\s+of|point)\s+`;
	const goesOn = String.raw`${gap}(?:hundred|${scales.join("|")}|point|and\s+a\s+(?:half|quarter))\b`;
	return new RegExp(
		String.raw`(?<!${insideFraction})\b(?:${scaled.join("|")}|${group})(?!${goesOn})`,
		"gi",
	);
}
