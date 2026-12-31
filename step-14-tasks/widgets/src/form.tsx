import { isCreated, isForm, textOf } from "./data";
import { mount } from "./host";
import { OrderForm, type Submit } from "./OrderForm";

mount("order-form", isForm, ({ app, data }) => {
	const submit: Submit = async (order) => {
		// create_order runs on the server with the caller's own company and checks, the same as when
		// the model calls it.
		const result = await app.callServerTool({ name: "create_order", arguments: order });
		if (result.isError || !isCreated(result.structuredContent)) throw new Error(textOf(result));
		// Tell the model, quietly, so it knows the order exists and does not create it again. Not every
		// host supports this, and the order is saved either way.
		app
			.updateModelContext({ content: [{ type: "text", text: `The user placed order ${result.structuredContent.orderNumber} with the order form. Do not create it again.` }] })
			.catch(() => {});
		return result.structuredContent;
	};
	return <OrderForm data={data} submit={submit} />;
});
