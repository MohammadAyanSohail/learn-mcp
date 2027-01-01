import { money, type ReportData } from "./data";

// What one report looks like at each moment. No buttons change anything: confirming and approving
// stay in the chat, where the person gives a clear yes.

const HEADLINES: Record<ReportData["status"], string> = {
	awaiting_confirmation: "Waiting for your yes",
	building: "Building the report",
	awaiting_approval: "Waiting for a company admin to approve it",
	published: "Report ready",
	expired: "Expired: nobody answered in time",
	refused: "Not published",
	failed: "The report could not be built",
	cancelled: "Cancelled",
};

// "adding up month 4 of 12" -> 4 and 12.
export function progressOf(step: string): { done: number; total: number } | null {
	const found = /month (\d+) of (\d+)/.exec(step);
	return found ? { done: Number(found[1]), total: Number(found[2]) } : null;
}

export function TaskStatus({ report, problem, onCheck }: { report: ReportData; problem: string | null; onCheck: () => void }) {
	const progress = report.status === "building" ? progressOf(report.currentStep) : null;
	const summary = report.summary;
	return (
		<section aria-label="Sales report">
			<h1>
				Sales report {report.toYear === report.year ? report.year : `${report.year} to ${report.toYear}`}
			</h1>
			<p role="status">{HEADLINES[report.status]}</p>
			{progress ? (
				<>
					<progress value={progress.done} max={progress.total} aria-label="Months added up" />
					<p className="muted">Month {progress.done} of {progress.total}</p>
				</>
			) : null}
			{report.reason ? <p className="muted">{report.reason}</p> : null}
			{summary ? (
				<>
					<p>
						{summary.orders} orders, {money(summary.revenue)} in total. Best month: {summary.bestMonth ?? "none"}.
					</p>
					{([["Top products", summary.topProducts], ["Top customers", summary.topCustomers]] as const).map(([title, rows]) => (
						<div className="scroll" key={title}>
							<table>
								<thead>
									<tr><th>{title}</th><th className="num">Sales</th></tr>
								</thead>
								<tbody>
									{rows.map((row) => (
										<tr key={row.name}><td>{row.name}</td><td className="num">{money(row.revenue)}</td></tr>
									))}
								</tbody>
							</table>
						</div>
					))}
				</>
			) : null}
			{problem ? <p className="error" role="alert">{problem}</p> : null}
			{report.finished ? null : <button type="button" onClick={onCheck}>Check now</button>}
		</section>
	);
}
