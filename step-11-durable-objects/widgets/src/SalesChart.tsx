import { money, type SummaryData } from "./data";

// A bar chart drawn as a table: the bars are for the eye, and every number is also written out, so it
// works with a screen reader and needs no chart library.
export function SalesChart({ data }: { data: SummaryData }) {
	const { groupBy, groups, totals, truncated } = data;
	if (groups.length === 0) return <p>No sales in this range.</p>;
	const largest = Math.max(1, ...groups.map((g) => Number(g.revenue)));
	const heading = groupBy[0].toUpperCase() + groupBy.slice(1);
	return (
		<>
			<h1>Sales by {groupBy}</h1>
			<p className="muted">{totals.orders} orders, {money(totals.revenue)} in total</p>
			<table>
				<thead>
					<tr>
						<th scope="col">{heading}</th>
						<th scope="col" className="track"><span className="muted">Share of largest</span></th>
						<th scope="col" className="num">Revenue</th>
					</tr>
				</thead>
				<tbody>
					{groups.map((g, i) => (
						<tr key={i}>
							<th scope="row">{g[groupBy]}</th>
							<td className="track" aria-hidden="true">
								<div className="bar" style={{ width: `${(Number(g.revenue) / largest) * 100}%` }} />
							</td>
							<td className="num">{money(Number(g.revenue))}</td>
						</tr>
					))}
				</tbody>
			</table>
			{truncated && <p className="muted">Only {groups.length} groups are shown; the total covers all of them.</p>}
		</>
	);
}
