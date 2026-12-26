import { useRef, useState } from "react";
import { money, type CreatedOrder, type FormData } from "./data";
import { checkOrder, estimate, type Line } from "./order";

export type Submit = (order: { customer: string; lines: { product: string; quantity: number }[]; clientRequestId: string }) => Promise<CreatedOrder>;

const emptyLine: Line = { product: "", quantity: "1" };

// Two stages on purpose: fill in, then review and press "Place order". Nothing is saved before that.
export function OrderForm({ data, submit }: { data: FormData; submit: Submit }) {
	const [customer, setCustomer] = useState("");
	const [lines, setLines] = useState<Line[]>([emptyLine]);
	const [reviewing, setReviewing] = useState<{ product: string; quantity: number }[] | null>(null);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const [created, setCreated] = useState<CreatedOrder | null>(null);
	// One ticket number per order, made at review time and kept for retries: the server then returns
	// the first order instead of making a second one (for example after a lost reply).
	const ticket = useRef("");

	// Any change clears the last warning, so it never stays after the field is fixed.
	const change = (index: number, patch: Partial<Line>) => {
		setProblem(null);
		setLines((all) => all.map((l, i) => (i === index ? { ...l, ...patch } : l)));
	};

	function review() {
		const checked = checkOrder(customer, lines);
		if ("problem" in checked) return setProblem(checked.problem);
		setProblem(null);
		ticket.current = crypto.randomUUID();
		setReviewing(checked.lines);
	}

	async function place() {
		if (!reviewing) return;
		setBusy(true);
		setProblem(null);
		try {
			setCreated(await submit({ customer, lines: reviewing, clientRequestId: ticket.current }));
		} catch (error) {
			setProblem((error as Error).message);
		} finally {
			setBusy(false);
		}
	}

	if (data.customers.length === 0 || data.products.length === 0) return <p>Your company has no customers or products to order yet.</p>;

	if (created) {
		return (
			<p role="status">
				{created.replayed ? "This order already existed: " : "Order placed: "}
				<strong>{created.orderNumber}</strong> for {created.customer}, {money(created.total)}.
			</p>
		);
	}

	if (reviewing) {
		return (
			<>
				<h1>Check the order for {customer}</h1>
				<ul>
					{reviewing.map((l) => (
						<li key={l.product}>{l.quantity} x {l.product}</li>
					))}
				</ul>
				<p>About {money(estimate(data.products, reviewing))} at today's list prices.</p>
				{problem && <p className="error" role="alert">{problem}</p>}
				<div className="row">
					<button type="button" onClick={place} disabled={busy}>{busy ? "Placing…" : "Place order"}</button>
					<button type="button" onClick={() => setReviewing(null)} disabled={busy}>Change it</button>
				</div>
			</>
		);
	}

	return (
		<form onSubmit={(event) => event.preventDefault()}>
			<h1>New order</h1>
			{data.truncated && <p className="muted">Only the first names are listed. Ask in the chat for any other.</p>}
			<div className="row">
				<label>
					Customer
					<select value={customer} onChange={(e) => { setProblem(null); setCustomer(e.target.value); }}>
						<option value="">Choose…</option>
						{data.customers.map((c) => (
							<option key={c.name} value={c.name}>{c.name} ({c.city})</option>
						))}
					</select>
				</label>
			</div>
			{lines.map((line, i) => (
				<div className="row" key={i}>
					<label>
						Product {i + 1}
						<select value={line.product} onChange={(e) => change(i, { product: e.target.value })}>
							<option value="">Choose…</option>
							{data.products.map((p) => (
								<option key={p.name} value={p.name}>{p.name} ({money(p.price)})</option>
							))}
						</select>
					</label>
					<label>
						Quantity
						<input type="number" min={1} max={1000} step={1} value={line.quantity} onChange={(e) => change(i, { quantity: e.target.value })} />
					</label>
					{lines.length > 1 && (
						<button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines((all) => all.filter((_, j) => j !== i))}>Remove</button>
					)}
				</div>
			))}
			{problem && <p className="error" role="alert">{problem}</p>}
			<div className="row">
				<button type="button" disabled={lines.length >= 20} onClick={() => setLines((all) => [...all, emptyLine])}>Add a product</button>
				{/* A plain button, not a form submit: some sandboxes block form submission. */}
				<button type="button" onClick={review}>Review order</button>
			</div>
		</form>
	);
}
