import type { Official } from "#/pipeline/officials/types.ts";
import { failOrPass, passagesOf, sentencesOf } from "./figures.ts";
import type { CheckContext, CodeCheck } from "./types.ts";

/**
 * A capitalised word, with its apostrophes and hyphens: "O'Brien",
 * "Smith-Jones". A word in capitals ("MVH", "III") is not one.
 */
const WORD = String.raw`\p{Lu}[\p{L}'’-]*\p{Ll}`;

/** Words a surname carries in lowercase: "Ada van Buren", "Ana de la Cruz". */
export const PARTICLES: ReadonlySet<string> = new Set(
	"al bin da das de del della den der des di dos du el la le ter van von".split(
		" ",
	),
);

/**
 * A run of capitalised words on one line and in one sentence. An honorific's
 * period and a middle initial do not end it: "Dr. Ada Clerk", "Ada B. Clerk".
 * A possessive does: in "Ada Clerk's Fire Department" the run is "Ada Clerk",
 * so what the possessive owns cannot hide the person.
 */
const CAPITALISED_RUN = capitalisedRun("");

/** The same run, read across a surname's particles. */
const RUN_WITH_PARTICLES = capitalisedRun(
	`(?:(?:${[...PARTICLES].join("|")}) )*`,
);

/** A capitalised run that may hold `between` before each word after the first. */
function capitalisedRun(between: string): RegExp {
	return new RegExp(
		String.raw`(?<![\p{L}\d'’-])(?:(?:Mr|Mrs|Ms|Dr|Sgt|Lt|Capt|Cpl|Det)\.? )?${WORD}(?:(?<!['’]s) (?:\p{Lu}\. )?${between}${WORD})*(?:['’]s)?(?![\p{L}\d])`,
		"gu",
	);
}

/**
 * Words that open a sentence and are no part of a name. A pronoun is here
 * so "He explained" names no one.
 */
const OPENERS: ReadonlySet<string> = new Set(
	"a about after also although an and as at attendees because before both but by despite during each everyone finally following for from further he her here him his however if in instead it its last later many meanwhile moreover next now of officials on once others our over per residents several she since some speakers staff than that the their them then there these they this those through to under until we when where while with within without yet you your".split(
		" ",
	),
);

/**
 * Words that open a date. Some are first names too, so one is dropped only
 * when a full name is left: "In May Ada Lovelace" but not "May Reed".
 */
const DATE_WORDS: ReadonlySet<string> = new Set(
	"january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday".split(
		" ",
	),
);

/** Words that put a date right after them: "In June", "Since May". */
const DATE_PREPOSITIONS: ReadonlySet<string> = new Set([
	"in",
	"on",
	"during",
	"since",
]);

/** A weekday is never a first name, so it is dropped wherever it ends a run. */
const WEEKDAYS: ReadonlySet<string> = new Set(
	"monday tuesday wednesday thursday friday saturday sunday".split(" "),
);

/** Written after a name, and no part of it: "Bo Reed Jr." is "Bo Reed". */
const SUFFIXES: ReadonlySet<string> = new Set(["jr", "sr"]);

/**
 * What follows a last name used alone in a sentence: the rubric's attribution
 * verbs and the ones the summaries use beside them. A capitalised word alone
 * may be anything, so it is read as a name only here or after a title.
 */
export const ATTRIBUTION =
	/^ (?:(?:also|then|later|again) )?(?:acknowledged|added|advised|agreed|announced|asked|clarified|confirmed|discussed|encouraged|explained|expressed|informed|introduced|mentioned|moved|noted|offered|presented|proposed|questioned|recommended|reminded|reported|requested|said|seconded|stated|suggested|thanked|told|voted|warned)\b/;

/**
 * What follows a speaker's name as minutes write it: an address, a colon or a
 * dash, or a verb of speaking.
 */
const SPEAKER_MARK =
	/^(?:[,:]| [-–—] | of \d| (?:also )?(?:spoke|addressed|inquired)\b)/;

/**
 * Words that end a job title or rank.
 */
export const TITLES: ReadonlySet<string> = new Set(
	"administrator applicant assistant attorney auditor capt captain chair chairman chairperson chairwoman chief clerk coach commissioner commissioners contractor coordinator councilman councilmember councilmembers councilmen councilor councilors councilperson councilpersons councilwoman councilwomen counsel cpl deputy det detective developer director dr engineer firefighter foreman inspector judge lieutenant lt manager marshal mayor member members mr mrs ms officer officers owner petitioner planner president principal prosecutor recorder representative resident reverend rev secretary senator sergeant sgt sheriff specialist superintendent supervisor surveyor teacher tech technician treasurer trustee vice".split(
		" ",
	),
);

/**
 * Words no person's name carries: places, organisations, documents, programs
 * and things. A run with one of them names no one, so "Pay Policy" and
 * "Medical Reimbursement Agreement" are left alone. Words that are also
 * surnames (Hall, Park, Lane) are not here, so a run ending in one is still
 * read as a name, and a place with one passes by being in a source.
 */
const NOT_A_PERSON: ReadonlySet<string> = new Set(
	"academy account acquisition act administrative agency agreement alley amendment annexation appeal appeals association authority ave avenue bank blvd board boulevard budget building bureau business center centre chamber circle city claims club code college comments commerce commission committee community company construction consulting contract contractors control cooperative corporation council county creek crossing crossings ct cumulative department design development dist district division drive easement economic edgewood education electric ellettsville emergency energy engineering equipment estates exchange exteriors fairgrounds farm farms federal fence festival finance fire floor foundation fund funds funeral garage general girls government group growth heritage highway homes hospital housing inc income indiana industrial institute insurance interlocal investigation legion library llc llp ltd lumber management manual map market matching medical memorial mitigation motor municipal national office old ordinance parkway partners paving pay petition phase plan planning plat plaza police policy program project public quarter ranch recreation redevelopment reimbursement reorganization report reports reserve residential resolution resources richland riverfront road roads roadways rural safety school schools senate services sewage sewer shelter site society solid specifications state station steering stormwater street streets subdivision system tax team tech tif town township trail transit treatment trust union unit united university update updates utilities utility vehicle vehicles village wastewater water week works year youth zoning".split(
		" ",
	),
);

/**
 * Words the records title money and motions with ("Accounts Payable Vouchers",
 * "Total Revenues"). They are trimmed from the ends of a run, and a run names
 * no one only when every word is one of them, so none can hide a person written
 * beside it: "Approve Ada Lovelace" still names Ada Lovelace. A word that is
 * also a first or last name (Bond, Grant, Price) does not belong here.
 */
export const RECORD_WORDS: ReadonlySet<string> = new Set(
	"accounts acknowledgement additional agenda appropriating appropriation appropriations approval approve approving asset assets award bid bids bonus capital certifications consent course date debt declaration disc disposal dumping employee establish expenses facilities financial financing global golf improvement improvements increase increases initial items labor lease list maintenance memorandum minutes one-time operating order outlay parcel parcels payable payment payments payroll projection projections projects proposed pumper purchase rate rates received replacement revenue revenues roof septic surplus sweeper table total training truck two updated updating voucher vouchers".split(
		" ",
	),
);

/**
 * First names, by which a run in capitals reads as a person's ("CY PALMER")
 * and not as an agency's letters ("US EPA").
 */
const FIRST_NAMES: ReadonlySet<string> = new Set(
	"aaron abby abe abel abigail abraham ada adam adele adrian agnes al alan albert alec alex alexander alexandra alexis alfred ali alice alicia alison allan allen allison alma alvin alyssa amanda amber amelia amy ana andre andrea andrew andy angel angela angie anita ann anna anne annette annie anthony antonio april ariel arlene arnold art arthur ashley aubrey audrey austin ava barb barbara barry beatrice becky belinda ben benjamin bernard bernice beth bethany betsy betty beverly bill billy blake bo bob bobby bonnie brad bradley brandi brandon brenda brent brett brian bridget brittany brooke bruce bryan bryce caleb cameron camille candace carl carla carlos carmen carol caroline carolyn carrie casey cassandra cathy cecil cecilia cedric chad charlene charles charlie charlotte chase chelsea cheryl chester chloe chris christian christina christine christopher cindy claire clara clarence clark claude claudia clay clayton clifford clint clinton clyde cody colin colleen connie connor cora corey courtney craig crystal curt curtis cy cynthia daisy dale damon dan dana daniel danielle danny darlene darrell darren daryl dave david dawn dean deb debbie deborah debra delores denise dennis derek derrick desiree devin diana diane dianne dick dominic don donald donna dora doreen doris dorothy doug douglas drew duane dustin dwayne dwight dylan earl ed eddie edgar edith edmund eduardo edward edwin eileen elaine eleanor elena eli elias elijah elizabeth ella ellen elmer eloise elsie emily emma eric erica erik erin ernest esther ethan ethel eugene eva evan eve evelyn faith faye felicia felix fernando florence floyd frances francis francisco frank franklin fred frederick gabriel gail garrett gary gavin gene geoffrey george gerald geraldine gil gilbert gina ginger gladys glen glenn gloria gordon grace grant greg gregory greta gus guy gwen hank hannah harold harriet harry harvey hazel heather hector heidi helen henry herbert herman holly homer hope horace horatio howard hubert hugh ian ida imogen ingrid ira irene iris irma isaac isabel isaiah ivan jack jackie jackson jacob jacqueline jake james jamie jan jane janet janice jared jasmine jason jay jean jeanne jeff jeffery jeffrey jen jenna jennifer jenny jeremiah jeremy jerome jerry jesse jessica jesus jill jim jimmy jo joan joann joanna joanne joe joel john johnny jon jonathan jordan jorge jose joseph josh joshua joy joyce juan juanita judith judy julia julian julie june justin kara karen karl kate katherine kathleen kathryn kathy katie kay kayla keith kelly ken kendra kenneth kenny kent kerry kevin kim kimberly kirk kris kristen kristin kristina kurt kyle lana lance larry laura lauren laurie lawrence leah lee lena leo leon leonard leroy leslie lester levi lewis liam lillian lily linda lindsay lindsey lisa liz lloyd logan lois lonnie lora loretta lori lorraine louis louise lucas lucille lucy luis luke luther lydia lyle lynn mabel mack madison mae maggie malcolm mandy manuel marc marcia marcus margaret maria marian marie marilyn mario marion marjorie mark marlene marsha marshall martha martin marty marvin mary mason matt matthew maureen maurice max maxine may megan melanie melinda melissa melvin mia micah michael micheal michele michelle miguel mike mildred milton mindy miranda misty mitch mitchell molly monica morgan myra myrtle nancy naomi natalie natasha nate nathan nathaniel neil nell nelson nicholas nick nicole nina noah noel nora norma norman olga oliver olivia omar opal ophelia oscar otis otto owen pam pamela pat patricia patrick patsy patti patty paul paula pauline pearl peg peggy penny percy perry pete peter phil philip phillip phyllis polly rachel ralph ramon randall randy raul ray raymond rebecca regina renee rex rhonda ricardo richard rick ricky rita rob robert roberta roberto robin rochelle rod rodney roger roland ron ronald ronnie rosa rosalind rose rosemary ross roxanne roy ruben ruby rudy russ russell rusty ruth ryan sabrina sadie sally sam samantha samuel sandra sandy sara sarah saul scott sean seth shane shannon sharon shaun shawn sheila shelby shelly sherri sherry sheryl shirley sid sidney simon sonia sophia sophie spencer stacey stacy stan stanley stella stephanie stephen steve steven stewart stuart sue susan suzanne sybil sylvia tabitha tamara tammy tanya tara tasha taylor ted terence teresa terrance terri terry thelma theodore theresa thomas tiffany tim timothy tina todd tom tommy toni tony tonya tracey traci tracy travis trent trevor tricia trisha troy ty tyler tyrone valerie vanessa velma vera verna vernon veronica vicki vickie vicky victor victoria vince vincent viola violet virgil virginia vivian wade wallace walter wanda warren wayne wendell wendy wes wesley whitney wilbur will willard william willie wilma winifred woodrow yolanda yvonne zach zachary zane zoe".split(
		" ",
	),
);

/** Last names as short as an agency's letters. */
const SHORT_LAST_NAMES: ReadonlySet<string> = new Set(
	"coe cox day dow fox fry gee ho hu kim lam law le lee li lin liu ly may ng nix orr ott poe ray roe roy rue shy tan wu yu".split(
		" ",
	),
);

/** First in a street's name ("South Ridge Lane"), never in a person's. */
const DIRECTIONS: ReadonlySet<string> = new Set([
	"north",
	"south",
	"east",
	"west",
]);

function wordOf(word: string): string {
	return word.replace(/\.$/, "").toLowerCase();
}

/**
 * The name in a capitalised run, as the run writes it, or null if it has none.
 * `after` is the text following the run. With `keepsSpeakerSurname`, a record
 * word ending a speaker's full name stays in it: it may be the surname.
 */
function nameIn({
	run,
	after,
	keepsSpeakerSurname,
}: {
	run: string;
	after: string;
	keepsSpeakerSurname: boolean;
}): string | null {
	const words = run.replace(/['’]s$/, "").split(" ");
	const lastTitle = words
		.map((word) =>
			wordOf(word)
				.split("-")
				.some((part) => TITLES.has(part)),
		)
		.lastIndexOf(true);
	let rest = words.slice(lastTitle + 1);
	if (lastTitle === -1) {
		let opened = false;
		while (rest[0] !== undefined && OPENERS.has(wordOf(rest[0]))) {
			opened = DATE_PREPOSITIONS.has(wordOf(rest[0]));
			rest = rest.slice(1);
		}
		// Only a date word right before a month signals a date: "In June Reed
		// spoke" drops June, "After June Reed spoke" keeps it.
		while (
			rest[0] !== undefined &&
			(WEEKDAYS.has(wordOf(rest[0])) ||
				(DATE_WORDS.has(wordOf(rest[0])) && (opened || rest.length > 2)))
		) {
			rest = rest.slice(1);
		}
	}
	// A particle with no first name before it is left off: "de Silva" is "Silva".
	while (PARTICLES.has(rest[0] ?? "")) {
		rest = rest.slice(1);
	}
	while (
		rest.length > 0 &&
		(WEEKDAYS.has(wordOf(rest.at(-1) ?? "")) ||
			SUFFIXES.has(wordOf(rest.at(-1) ?? "")))
	) {
		rest = rest.slice(0, -1);
	}
	if (DIRECTIONS.has(wordOf(rest[0] ?? "")) && rest.length > 1) return null;
	if (rest.some((word) => NOT_A_PERSON.has(wordOf(word)))) return null;
	const person = withoutRecordWords(rest);
	if (person.length === 0) return null;
	if (isFullName(person)) {
		const speaks = ATTRIBUTION.test(after) || SPEAKER_MARK.test(after);
		return keepsSpeakerSurname && speaks
			? rest.slice(rest.indexOf(person[0] ?? "")).join(" ")
			: person.join(" ");
	}
	const lastNameAlone =
		rest.length === 1 && (lastTitle !== -1 || ATTRIBUTION.test(after));
	// One word beside a record word may be a last name ("Reed Payments"), so
	// the run is kept as written.
	return isFullName(rest) || lastNameAlone ? rest.join(" ") : null;
}

/**
 * Whether `words` has a first and a last name; an initial is neither, nor is a
 * particle.
 */
function isFullName(words: readonly string[]): boolean {
	return (
		words.filter((word) => !/^\p{Lu}\.$/u.test(word) && !PARTICLES.has(word))
			.length >= 2
	);
}

/** `words` less the record words at either end. */
function withoutRecordWords(words: readonly string[]): readonly string[] {
	const kept = words.flatMap((word, i) =>
		RECORD_WORDS.has(wordOf(word)) ? [] : [i],
	);
	return words.slice(kept.at(0) ?? words.length, (kept.at(-1) ?? 0) + 1);
}

/**
 * The people `text` names, each once, as it writes them and without their
 * titles: a first and last name, or a last name after a title ("Mr. Oldham")
 * or before an attribution verb ("Oldham said"). Words in capitals are not
 * read, so "KEVIN PALMER" is not.
 */
export function extractNames(text: string): readonly string[] {
	return namesInRuns({
		text,
		runs: CAPITALISED_RUN,
		keepsSpeakerSurname: false,
	});
}

/**
 * `extractNames`, with a surname's particles kept in the name ("Ada van
 * Buren"), for reading the public commenters and the rows. A speaker's name
 * also keeps a record word that ends it ("Mary Ann Lease asked").
 */
export function extractNamesWithParticles(text: string): readonly string[] {
	return namesInRuns({
		text,
		runs: RUN_WITH_PARTICLES,
		keepsSpeakerSurname: true,
	});
}

function namesInRuns({
	text,
	runs,
	keepsSpeakerSurname,
}: {
	text: string;
	runs: RegExp;
	keepsSpeakerSurname: boolean;
}): readonly string[] {
	const names = [...text.matchAll(runs)].flatMap((match) => {
		const end = match.index + match[0].length;
		const name = nameIn({
			run: match[0],
			after: text.slice(end, end + 20),
			keepsSpeakerSurname,
		});
		return name === null ? [] : [name];
	});
	return [...new Set(names)];
}

/** A name a summary passage writes. */
export interface PassageName {
	readonly name: string;
	/** The passage as the name was read in it. */
	readonly passage: string;
	/**
	 * The words of `name` read only from capitals, or null when the passage
	 * writes the name in mixed case.
	 */
	readonly inCapitals: string | null;
}

/**
 * Every name a summary passage writes: as `extractNames` reads it, with a
 * surname's particles kept, and from words in capitals.
 */
export function namesInPassage(passage: string): readonly PassageName[] {
	const bothWays = (text: string) => [
		...new Set([...extractNames(text), ...extractNamesWithParticles(text)]),
	];
	const names = bothWays(passage);
	const mixed = inMixedCase(passage);
	return [
		...names.map((name) => ({ name, passage, inCapitals: null })),
		...bothWays(mixed)
			.filter((name) => !names.includes(name))
			.map((name) => ({
				name,
				passage: mixed,
				inCapitals: withoutNames(name, names),
			})),
	];
}

/**
 * `run` less any of `names` it holds, so "Ada Buren US EPA" leaves "US EPA" to
 * be read for itself.
 */
export function withoutNames(run: string, names: readonly string[]): string {
	return names
		.reduce((left, name) => left.replace(` ${name} `, " "), ` ${run} `)
		.trim();
}

/**
 * Whether `name`, read from words in capitals in `text`, is a person's and not
 * an agency's letters: no source writes the same capitals, and something shows
 * a person.
 */
export function isPersonInCapitals({
	name,
	text: writtenIn,
	ctx,
}: {
	name: string;
	text: string;
	ctx: CheckContext;
}): boolean {
	const afterHonorific = ["mr", "mrs", "ms", "dr"].some((honorific) =>
		namedIn(`${honorific} ${name}`, writtenIn),
	);
	return (
		name !== "" &&
		!writtenInCapitals(name, ctx) &&
		(afterHonorific ||
			looksLikePerson(name) ||
			ctx.input.sources.some(
				({ kind, text }) => kind === "documents" && text.includes(name),
			))
	);
}

/**
 * Whether the words of `name` show a person: a last name on its own, a first
 * name or a particle before another word, or long words at both ends ("HORATIA
 * PALMER"). Short words that are no first name may be an agency's letters.
 */
function looksLikePerson(name: string): boolean {
	const words = name
		.split(" ")
		.map(wordOf)
		.filter((word) => word.length > 1);
	const [first = "", ...rest] = words;
	const last = rest.at(-1);
	if (last === undefined) return true;
	const isFirstName = (word: string) =>
		PARTICLES.has(word) ||
		word.split("-").some((part) => FIRST_NAMES.has(part));
	const isNameWord = (word: string) =>
		isFirstName(word) || (word.length >= 6 && /[aeiouy]/.test(word));
	return (
		(isNameWord(first) && isNameWord(last)) ||
		rest.some((next, i) => {
			const word = words[i] ?? "";
			// "ADA" and "IRA" are letters too, so a short word must follow as a name.
			const followed =
				word.length > 3 ||
				next.length > 3 ||
				SHORT_LAST_NAMES.has(next) ||
				isFirstName(next);
			return isFirstName(word) && followed;
		})
	);
}

/**
 * Whether the sources write every word of `name` in capitals, as they write an
 * agency's letters.
 */
function writtenInCapitals(name: string, ctx: CheckContext): boolean {
	return name.split(" ").every((word) => {
		const capitals = new RegExp(
			String.raw`(?<![\p{L}\d])${word.toUpperCase().replace(/\./g, "\\.")}(?![\p{L}\d])`,
			"u",
		);
		return ctx.input.sources.some((source) => capitals.test(source.text));
	});
}

/** A word in capitals, two letters or more. */
const CAPITALS = String.raw`\p{Lu}[\p{Lu}'’-]*\p{Lu}`;

/**
 * Words in capitals as minutes may write a name: two or more on end, or an
 * honorific with its period and the word after it.
 */
const CAPITALS_RUN = new RegExp(
	String.raw`(?<![\p{L}\d'’-])(?:(?:MR|MRS|MS|DR)\. ${CAPITALS}|${CAPITALS}(?:\s+(?:\p{Lu}\. )?${CAPITALS})+)(?![\p{L}\d])`,
	"gu",
);

/**
 * `text` with each run of words in capitals written as a name is ("ADA
 * O'BRIEN" as "Ada O'Brien"). A word in capitals on its own, such as an
 * agency's, is left as it is.
 */
export function inMixedCase(text: string): string {
	return text.replace(CAPITALS_RUN, (run) =>
		run.replace(/(?<=\p{L}|['’](?=\p{L}(?!\p{L})))\p{Lu}/gu, (letter) =>
			letter.toLowerCase(),
		),
	);
}

/** Lowercased words, with punctuation and single letters gone. */
function wordsOf(text: string): string[] {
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

/**
 * Whether the list grounds `name`: a form of an official's name, or for a last
 * name alone, the last word of one.
 */
export function onOfficialsList(
	name: string,
	officials: readonly Official[],
): boolean {
	const wanted = wordsOf(name).join(" ");
	const forms = officials.flatMap((official) =>
		[official.name, ...official.variants].map(wordsOf),
	);
	return forms.some(
		(form) =>
			form.join(" ") === wanted ||
			(!wanted.includes(" ") && form.at(-1) === wanted),
	);
}

function isGrounded(name: string, ctx: CheckContext): boolean {
	return (
		onOfficialsList(name, ctx.officials) ||
		ctx.input.sources.some((source) => namedIn(name, source.text))
	);
}

/**
 * A1 for names. Everyone the headline, highlights and prose name must be
 * written in the meeting's documents or transcript, or be on the body's
 * officials list for the meeting's date.
 */
export const namesCheck: CodeCheck = {
	owns: ["A1"],
	run: (draft, ctx) => {
		const failures = passagesOf(draft).flatMap((passage) =>
			namesInPassage(passage)
				.filter(
					({ name, inCapitals }) =>
						!isGrounded(name, ctx) &&
						(inCapitals === null ||
							isPersonInCapitals({ name: inCapitals, text: passage, ctx })),
				)
				.map(({ name, passage: readIn }) => {
					const sentence =
						sentencesOf(readIn).find((s) => s.includes(name)) ?? readIn;
					const asWritten = (part: string) => {
						const at = readIn.indexOf(part);
						return passage.slice(at, at + part.length);
					};
					return `"${asWritten(name)}" is in no source: "${asWritten(sentence)}"`;
				}),
		);
		return { A1: failOrPass(failures) };
	},
};
