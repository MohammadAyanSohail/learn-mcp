import { applyDocumentTheme, applyHostFonts, applyHostStyleVariables, useApp, type App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { textOf } from "./data";
import "./styles.css";

// The one place a widget talks to the host (Claude, ChatGPT or any MCP Apps host). Only standard
// @modelcontextprotocol/ext-apps calls, so there is nothing client-specific anywhere.

export type Screen<T> = { app: App; data: T; args: Record<string, unknown> };

type State<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; data: T };

// The host says whether the chat is light or dark, and may pass its own colours, fonts and safe
// areas. A change message holds only what changed, so each part is applied only when present.
function applyContext(context: McpUiHostContext, setInsets: (insets: NonNullable<McpUiHostContext["safeAreaInsets"]>) => void) {
	if (context.theme) applyDocumentTheme(context.theme);
	if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
	if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
	if (context.safeAreaInsets) setInsets(context.safeAreaInsets);
}

function Widget<T>({ name, accepts, render }: { name: string; accepts: (value: unknown) => value is T; render: (screen: Screen<T>) => ReactNode }) {
	const [state, setState] = useState<State<T>>({ status: "loading" });
	const [args, setArgs] = useState<Record<string, unknown>>({});
	const [insets, setInsets] = useState({ top: 0, right: 0, bottom: 0, left: 0 });

	const { app, error } = useApp({
		appInfo: { name, version: "1.0.0" },
		capabilities: {},
		// Listeners go on before the app connects, or the first result could be missed.
		onAppCreated: (created) => {
			created.addEventListener("toolinput", (input) => setArgs(input.arguments ?? {}));
			created.addEventListener("toolresult", (result) => {
				if (result.isError) setState({ status: "error", message: textOf(result) });
				else {
					// A task handle has no structuredContent: its fields sit on the result itself.
					const value: unknown = result.structuredContent ?? result;
					if (accepts(value)) setState({ status: "ready", data: value });
				else setState({ status: "error", message: "This screen could not read the answer. The text reply above has it." });
				}
			});
			created.addEventListener("toolcancelled", () => setState({ status: "error", message: "The request was cancelled." }));
			created.addEventListener("hostcontextchanged", (context) => applyContext(context, setInsets));
		},
	});
	// What the host said when the app connected.
	useEffect(() => {
		const context = app?.getHostContext();
		if (context) applyContext(context, setInsets);
	}, [app]);

	return (
		<div style={{ paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left }}>
			<main>
				{error ? (
					<p className="error" role="alert">This screen could not connect to the chat: {error.message}</p>
				) : state.status === "error" ? (
					<p className="error" role="alert">{state.message}</p>
				) : state.status === "ready" && app ? (
					render({ app, data: state.data, args })
				) : (
					<p className="muted" role="status">Loading…</p>
				)}
			</main>
		</div>
	);
}

export function mount<T>(name: string, accepts: (value: unknown) => value is T, render: (screen: Screen<T>) => ReactNode): void {
	createRoot(document.getElementById("root")!).render(
		<StrictMode>
			<Widget name={name} accepts={accepts} render={render} />
		</StrictMode>,
	);
}
