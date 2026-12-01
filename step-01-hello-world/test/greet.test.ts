import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type GreetReply = { id: number; result: { structuredContent: { greeting: string } } };

// Send one tools/call request to the Worker, the way an MCP client would.
async function callGreet(id: number, name: string): Promise<GreetReply> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    // A real client always sends Host. A request built inside a test does not, so add it:
    // the handler refuses requests without one.
    headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "greet", arguments: { name } } }),
  });
  expect(response.status, response.status === 200 ? "" : await response.clone().text()).toBe(200);

  // The reply arrives either as plain JSON or as an event stream with a "data:" line.
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as GreetReply;
}

describe("greet", () => {
  it("gives each of 20 concurrent requests its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i}`);

    // map() starts all 20 calls without waiting; Promise.all waits for them together.
    const replies = await Promise.all(names.map((name, i) => callGreet(i, name)));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i);
      expect(reply.result.structuredContent.greeting).toBe(`Hello, Person-${i}! Nice to meet you.`);
    });
  });
});
