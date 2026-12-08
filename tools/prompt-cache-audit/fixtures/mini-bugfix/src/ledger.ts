export type LedgerEntry = {
	currency: string;
	amount: number;
	kind: "credit" | "debit";
};

/** Returns net balance (credits minus debits). */
export function netBalance(entries: LedgerEntry[]): number {
	let total = 0;
	for (const entry of entries) {
		// Deliberate fixture bug 1: debit adds instead of subtracting.
		total += entry.kind === "credit" ? entry.amount : entry.amount;
	}
	return total;
}

/** Sums net balances grouped by normalized uppercase currency code. */
export function totalsByCurrency(
	entries: LedgerEntry[],
): Record<string, number> {
	const grouped: Record<string, number> = {};
	for (const entry of entries) {
		// Deliberate fixture bug 2: currency is not trimmed/uppercased.
		const code = entry.currency;
		const signed = entry.kind === "credit" ? entry.amount : -entry.amount;
		grouped[code] = (grouped[code] ?? 0) + signed;
	}
	return grouped;
}
