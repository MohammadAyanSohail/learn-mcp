import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { signUp, tokenFor } from "./helpers";

// Every call needs a real token now.
let token: string;
beforeAll(async () => {
  token = await tokenFor(await signUp("notes-user@example.com"));
});

type Reply = { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }; // any: each tool returns a different shape

// Call one tool through the Worker's /mcp endpoint, the way an MCP client would.
async function callTool(name: string, args: Record<string, unknown>): Promise<Reply["result"]> {
  const response = await exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: { host: "localhost:8787", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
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
    const response = await exports.default.fetch("http://localhost:8787/mcp", {
      method: "POST",
      headers: { host: "localhost:8787", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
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
    const response = await exports.default.fetch("http://localhost:8787/mcp", {
      method: "POST",
      headers: { host: "localhost:8787", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: { title: "", body: "x" } } }),
    });
    const text = await response.text();
    // The SDK reports it as a tool error (isError) whose message names the bad field.
    expect(text).toContain("title");
  });
});

// Send any MCP request (not only tools/call) and return the JSON-RPC reply.
async function rpc(method: string, params: Record<string, unknown> = {}): Promise<{ result?: any; error?: { message: string } }> { // any: each method returns a different shape
  const response = await exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: { host: "localhost:8787", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text);
}

describe("resources", () => {
  it("lists a new note as a resource, reads it, and stops listing it after delete", async () => {
    const created = await callTool("create_note", { title: "Lahore Traders", body: "Asked for 5% discount", category: "call" });
    const id: string = created.structuredContent.note.id;
    const uri = `note://${id}`;

    const listed = await rpc("resources/list");
    expect(listed.result.resources.some((r: { uri: string }) => r.uri === uri)).toBe(true);

    const read = await rpc("resources/read", { uri });
    expect(read.result.contents[0].text).toContain("Asked for 5% discount");

    await callTool("delete_note", { id });
    const after = await rpc("resources/list");
    expect(after.result.resources.some((r: { uri: string }) => r.uri === uri)).toBe(false);
  });

  it("offers the note template and rejects a bad or unknown address", async () => {
    const templates = await rpc("resources/templates/list");
    expect(templates.result.resourceTemplates[0].uriTemplate).toBe("note://{id}");

    const bad = await rpc("resources/read", { uri: "note://not-an-id" });
    expect(bad.error?.message).toContain("valid note address");

    const missing = await rpc("resources/read", { uri: "note://00000000-0000-4000-8000-000000000000" });
    expect(missing.error?.message).toContain("No note");
  });
});

describe("prompts", () => {
  it("lists summarize_notes and builds a message that names the tools", async () => {
    const listed = await rpc("prompts/list");
    expect(listed.result.prompts.map((p: { name: string }) => p.name)).toContain("summarize_notes");

    const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(all.result.messages[0].content.text).toContain("list_notes");

    const filtered = await rpc("prompts/get", { name: "summarize_notes", arguments: { category: "call" } });
    expect(filtered.result.messages[0].content.text).toContain('"call" category');
  });
});
