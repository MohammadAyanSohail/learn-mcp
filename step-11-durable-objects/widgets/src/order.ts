import type { FormData } from "./data";

// The order form's rules, kept apart from the screen so they can be tested on their own.

export type Line = { product: string; quantity: string };

// Returns the lines to send, or a sentence saying what to fix. The server checks all of this again.
export function checkOrder(customer: string, lines: Line[]): { lines: { product: string; quantity: number }[] } | { problem: string } {
	if (!customer) return { problem: "Choose a customer." };
	if (lines.some((l) => !l.product)) return { problem: "Choose a product on every line." };
	const checked = lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) }));
	if (checked.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 1000)) {
		return { problem: "Each quantity must be a whole number from 1 to 1000." };
	}
	if (new Set(checked.map((l) => l.product)).size !== checked.length) return { problem: "Put each product on one line only." };
	return { lines: checked };
}

// An estimate at today's list prices. The server's total is the one that counts.
export function estimate(products: FormData["products"], lines: { product: string; quantity: number }[]): number {
	return lines.reduce((sum, l) => sum + (products.find((p) => p.name === l.product)?.price ?? 0) * l.quantity, 0);
}
