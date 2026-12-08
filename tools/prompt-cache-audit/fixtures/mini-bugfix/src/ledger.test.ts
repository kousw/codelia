import { expect, test } from "bun:test";
import { netBalance, totalsByCurrency } from "./ledger";

test("netBalance subtracts debits from credits", () => {
	expect(
		netBalance([
			{ currency: "USD", amount: 100, kind: "credit" },
			{ currency: "USD", amount: 35, kind: "debit" },
			{ currency: "USD", amount: 10, kind: "credit" },
		]),
	).toBe(75);
});

test("totalsByCurrency normalizes whitespace and case", () => {
	expect(
		totalsByCurrency([
			{ currency: " usd ", amount: 50, kind: "credit" },
			{ currency: "USD", amount: 20, kind: "debit" },
			{ currency: "jpy", amount: 500, kind: "credit" },
		]),
	).toEqual({ USD: 30, JPY: 500 });
});
