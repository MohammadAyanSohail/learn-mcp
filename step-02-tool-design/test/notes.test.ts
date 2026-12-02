import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type Reply = { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }; // any: each tool returns a different shape

// Call one tool through the Worker's /mcp endpoint, the way an MCP client would.
async function callTool(name: string, args: Record<string, unknown>): Promise<Reply["result"]> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status, response.status === 200 ? "" : await response.clone().text()).toBe(200);
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return (JSON.parse(data ? data.slice("data: ".length) : text) as Reply).result;
}

describe("notes", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", { title: "Karachi Foods", body: "Wants price list on Friday", category: "follow-up" });
    const id: string = created.structuredContent.note.id;

    const fetched = await callTool("get_note", { id });
    expect(fetched.structuredContent.note.body).toBe("Wants price list on Friday");

    const listed = await callTool("list_notes", {});
    expect(listed.structuredContent.notes.some((n: { id: string }) => n.id === id)).toBe(true);

    await callTool("delete_note", { id });
    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
  });

  it("returns a recoverable error for an unknown id", async () => {
    const reply = await callTool("get_note", { id: "00000000-0000-4000-8000-000000000000" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("list_notes");
  });

  it("marks read tools read-only and delete_note destructive", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const text = await response.text();
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    const tools = (JSON.parse(data ? data.slice("data: ".length) : text) as { result: { tools: { name: string; annotations: Record<string, boolean> }[] } }).result.tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));

    expect(byName.list_notes.readOnlyHint).toBe(true);
    expect(byName.get_note.readOnlyHint).toBe(true);
    expect(byName.create_note.readOnlyHint).toBe(false);
    expect(byName.delete_note.destructiveHint).toBe(true);
  });

  it("explains invalid input so the model can fix it", async () => {
    // title is empty, which our schema rejects.
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: { title: "", body: "x" } } }),
    });
    const text = await response.text();
    // The SDK reports it as a tool error (isError) whose message names the bad field.
    expect(text).toContain("title");
  });
});
