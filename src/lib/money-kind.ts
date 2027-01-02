/**
 * What sort of money a fiscal decision is about, in the order readers meet
 * them. The codes are stored with each decision and never shown.
 */
export const MONEY_KINDS = [
	"spending",
	"added_to_budget",
	"moved",
	"borrowed",
	"coming_in",
	"returned",
	"other",
] as const;

export type MoneyKind = (typeof MONEY_KINDS)[number];

/** What residents see for each kind. */
export const MONEY_KIND_NAMES: Record<MoneyKind, string> = {
	spending: "Spending",
	added_to_budget: "Added to a budget",
	moved: "Moved",
	borrowed: "Borrowed",
	coming_in: "Coming in",
	returned: "Returned",
	other: "Other",
};

/** What a decision is labelled with. */
export type DecisionLabel = {
	moneyKind: MoneyKind;
	/** The figure is a price to multiply by a count, such as $30 per trip. */
	amountIsRate: boolean;
};

/** The numbers, counting from 1, of the decisions that have no label. */
export function unsortedRowNumbers(
	decisions: readonly { readonly label: DecisionLabel | null }[],
): number[] {
	return decisions.flatMap(({ label }, index) =>
		label === null ? [index + 1] : [],
	);
}
