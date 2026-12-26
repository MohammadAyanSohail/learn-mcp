import { useEffect, useState } from "react";
import { isOrders, textOf, type OrdersData } from "./data";
import { mount, type Screen } from "./host";
import { OrdersTable } from "./OrdersTable";

function Orders({ app, data, args }: Screen<OrdersData>) {
	// Pages already fetched are kept, so "Previous" turns back without asking the server again.
	const [pages, setPages] = useState<OrdersData[]>([data]);
	const [index, setIndex] = useState(0);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const page = pages[index];
	const total = pages.find((p) => typeof p.totalOrders === "number")?.totalOrders;

	// The first result came without a total: ask the server for it, with the same filters.
	useEffect(() => {
		if (typeof data.totalOrders === "number") return;
		app
			.callServerTool({ name: "list_orders", arguments: args })
			.then((result) => {
				if (result.isError || !isOrders(result.structuredContent)) return;
				const { totalOrders } = result.structuredContent;
				setPages((all) => [{ ...all[0], totalOrders }, ...all.slice(1)]);
			})
			.catch(() => {}); // the table works without it
	}, []);

	// The host runs this call as the signed-in user, so the server checks the company exactly as it
	// does for the model. The widget holds no token and cannot name a company.
	async function next() {
		setProblem(null);
		if (index + 1 < pages.length) return setIndex(index + 1);
		if (!page.nextCursor) return;
		setBusy(true);
		try {
			const result = await app.callServerTool({ name: "list_orders", arguments: { ...args, cursor: page.nextCursor } });
			if (result.isError || !isOrders(result.structuredContent)) return setProblem(textOf(result));
			const fetched = result.structuredContent;
			setPages((all) => [...all, fetched]);
			setIndex(index + 1);
		} catch {
			setProblem("The next page could not be loaded. Try again.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<OrdersTable
			orders={page.orders}
			page={index + 1}
			// Every page but the last is as long as the first one.
			pageCount={total === undefined ? undefined : pages[0].nextCursor ? Math.ceil(total / pages[0].orders.length) : 1}
			first={pages.slice(0, index).reduce((count, p) => count + p.orders.length, 1)}
			total={total}
			hasNext={page.nextCursor !== null}
			busy={busy}
			problem={problem}
			onPrevious={() => { setProblem(null); setIndex(index - 1); }}
			onNext={next}
		/>
	);
}

mount("orders-table", isOrders, (screen) => <Orders {...screen} />);
