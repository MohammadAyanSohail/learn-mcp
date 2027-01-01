import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useEffect, useState } from "react";
import { isReport, isReportHandle, textOf, type ReportData, type ReportHandle } from "./data";
import { mount } from "./host";
import { TaskStatus } from "./TaskStatus";

// Follows one report until it is finished, by calling get_report_status. That works in every app
// that can draw this card, with or without MCP Tasks (a task ID and a report ID are the same).

const MAX_CHECKS = 120; // then it waits for "Check now", so a forgotten chat stops asking

function Follow({ app, first }: { app: App; first: ReportData | ReportHandle }) {
	const reportId = "reportId" in first ? first.reportId : first.taskId;
	const [report, setReport] = useState<ReportData | null>(isReport(first) ? first : null);
	const [problem, setProblem] = useState<string | null>(null);
	const [checks, setChecks] = useState(0);

	const check = useCallback(async () => {
		try {
			const result = await app.callServerTool({ name: "get_report_status", arguments: { reportId } });
			if (result.isError) setProblem(textOf(result));
			else if (isReport(result.structuredContent)) {
				setReport(result.structuredContent);
				setProblem(null);
			}
		} catch {
			setProblem("This app could not check the report. Ask in the chat for its status.");
		}
		setChecks((n) => n + 1);
	}, [app, reportId]);

	useEffect(() => {
		if (report?.finished || checks >= MAX_CHECKS) return;
		// Quick while it is being built; slower while it waits for a person.
		const delay = report === null ? 0 : report.status === "building" ? 3_000 : 15_000;
		const timer = setTimeout(check, delay);
		return () => clearTimeout(timer);
	}, [report, checks, check]);

	if (report) return <TaskStatus report={report} problem={problem} onCheck={check} />;
	return <p className={problem ? "error" : "muted"} role="status">{problem ?? "Starting the report…"}</p>;
}

mount(
	"report-status",
	(value: unknown): value is ReportData | ReportHandle => isReport(value) || isReportHandle(value),
	({ app, data }) => <Follow app={app} first={data} />,
);
