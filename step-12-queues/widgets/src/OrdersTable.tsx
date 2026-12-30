import { money, type Order } from "./data";

// Names come from the database, so they are drawn as text: React never turns them into HTML.
export function OrdersTable(props: {
	orders: Order[]; // this page only
	page: number; // 1 is the newest page
	pageCount?: number; // unknown until the total is
	first: number; // position of this page's first order among all matching orders
	total?: number;
	hasNext: boolean;
	busy: boolean;
	problem: string | null;
	onPrevious: () => void;
	onNext: () => void;
}) {
	const { orders, page, pageCount, first, total, hasNext, busy, problem, onPrevious, onNext } = props;
	if (orders.length === 0) return <p>No orders match these filters.</p>;
	return (
		<>
			<h1>
				Orders {first} to {first + orders.length - 1}
				{total !== undefined && ` of ${total}`}
			</h1>
			<div className="scroll">
				<table>
					<thead>
						<tr>
							<th scope="col">Order</th>
							<th scope="col">Date</th>
							<th scope="col">Customer</th>
							<th scope="col">City</th>
							<th scope="col" className="num">Lines</th>
							<th scope="col" className="num">Total</th>
						</tr>
					</thead>
					<tbody>
						{orders.map((o) => (
							<tr key={o.orderNumber}>
								<th scope="row">{o.orderNumber}</th>
								<td>{o.orderDate}</td>
								<td>{o.customer}</td>
								<td>{o.city}</td>
								<td className="num">{o.lines}</td>
								<td className="num">{money(o.total)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{problem && <p className="error" role="alert">{problem}</p>}
			{(page > 1 || hasNext) && (
				<nav className="row pager" aria-label="Pages">
					<button type="button" onClick={onPrevious} disabled={busy || page === 1}>Previous</button>
					<span role="status">{busy ? "Loading…" : `Page ${page}${pageCount === undefined ? "" : ` of ${pageCount}`}`}</span>
					<button type="button" onClick={onNext} disabled={busy || !hasNext}>Next</button>
				</nav>
			)}
		</>
	);
}
