import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, mcpPost, reply, RESOURCE, signUp, tokenFor } from "./helpers";

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("security", () => {
  it("rejects an unsigned token (alg none)", async () => {
    const encode = (value: object) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const [, claims] = (await tokenFor(await signUp("sec-none@example.com"))).split(".");
    const response = await mcpPost(`${encode({ alg: "none", typ: "JWT" })}.${claims}.`, "tools/list");
    expect(response.status).toBe(401);
  });

  it("refuses a token that was not granted the tools scope", async () => {
    const token = await tokenFor(await signUp("sec-scope@example.com"), { scope: "openid" });
    expect((await mcpPost(token, "tools/list")).status).toBe(403);
  });

  it("offers no tool that takes a company or user as input", async () => {
    const token = await tokenFor(await signUp("sec-tools@example.com"));
    const { result } = await reply(await mcpPost(token, "tools/list"));
    const inputs = result.tools.flatMap((t: { inputSchema?: { properties?: object } }) => Object.keys(t.inputSchema?.properties ?? {}));
    expect(inputs.filter((name: string) => /org|company|user|tenant/i.test(name))).toEqual([]);
  });

  it("does not let a signed-in user create their own OAuth app", async () => {
    const signIn = await post("/api/auth/sign-up/email", { name: "m", email: "sec-app@example.com", password: "a-long-test-password-1" });
    const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const response = await post("/api/auth/oauth2/create-client", { redirect_uris: ["https://evil.example.com/cb"] }, { cookie });
    expect(response.status).toBe(401);
  });

  it("does not allow anonymous client registration", async () => {
    const response = await post("/api/auth/oauth2/register", { redirect_uris: ["https://evil.example.com/cb"] });
    expect(response.ok).toBe(false);
  });

  it("never redirects to an address an unknown app supplies", async () => {
    const response = await exports.default.fetch(
      `${BASE}/api/auth/oauth2/authorize?response_type=code&client_id=nobody&redirect_uri=https%3A%2F%2Fevil.example.com&resource=${encodeURIComponent(RESOURCE)}`,
      { redirect: "manual", headers: { accept: "text/html", "sec-fetch-mode": "navigate" } },
    );
    expect(response.headers.get("location") ?? "").not.toMatch(/^https:\/\/evil/);
  });

  it("slows down password guessing from one address, through the API and the sign-in page", async () => {
    const guess = () => post("/api/auth/sign-in/email", { email: "victim@example.com", password: "wrong-guess-123" }, { "cf-connecting-ip": "203.0.113.7" });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await guess()).status);
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses.slice(5)).toEqual([429, 429]);

    const page = await exports.default.fetch(`${BASE}/sign-in`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" },
      body: "email=victim%40example.com&password=wrong-guess-123&action=sign-in",
    });
    expect(await page.text()).toContain("Too many requests");
  });
});
