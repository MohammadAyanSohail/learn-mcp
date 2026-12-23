import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authFor } from "../src/auth";
import { BASE, mcpPost, reply, RESOURCE, signUp } from "./helpers";

// The whole journey a client like Claude takes, using our real pages.

const REDIRECT_URI = "http://localhost:9999/callback";

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A tiny browser: remembers cookies and does not follow redirects by itself.
function browser() {
  const cookies = new Map<string, string>();
  return async (url: string, form?: Record<string, string>) => {
    const headers: Record<string, string> = { accept: "text/html" };
    if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (form) {
      headers.origin = BASE;
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    const response = await exports.default.fetch(new URL(url, BASE).toString(), {
      method: form ? "POST" : "GET",
      headers,
      body: form ? new URLSearchParams(form).toString() : undefined,
      redirect: "manual",
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };
}

// Stands in for the client's registration (Claude would send a metadata document URL instead).
async function registerClient(): Promise<string> {
  const { adapter } = await authFor(env).$context;
  const clientId = crypto.randomUUID();
  const now = new Date();
  await adapter.create({
    model: "oauthClient",
    data: {
      clientId,
      name: "Test client",
      redirectUris: [REDIRECT_URI],
      tokenEndpointAuthMethod: "none", // a public client: it proves itself with PKCE, not a secret
      applicationType: "native",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      createdAt: now,
      updatedAt: now,
    },
  });
  // Allow this client to ask for tokens for our /mcp.
  await adapter.create({ model: "oauthClientResource", data: { clientId, resourceId: RESOURCE, createdAt: now } });
  return clientId;
}

async function authorizeUrl(clientId: string, verifier: string) {
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return `/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access mcp:tools",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  })}`;
}

// Read the hidden field a page put in its form.
const hiddenQuery = (html: string) => /name="oauth_query" value="([^"]*)"/.exec(html)![1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

describe("OAuth flow through our pages", () => {
  it("signs in, consents, gets a token and calls a tool with it", async () => {
    const user = await signUp("flow-user@example.com");
    const clientId = await registerClient();
    const visit = browser();
    const verifier = "v".repeat(64);

    const start = await visit(await authorizeUrl(clientId, verifier));
    const signInUrl = start.headers.get("location")!;
    expect(signInUrl).toContain("/sign-in?");

    const signInPage = await visit(signInUrl);
    expect(signInPage.status).toBe(200);
    const signedIn = await visit("/sign-in", {
      oauth_query: hiddenQuery(await signInPage.text()),
      email: "flow-user@example.com",
      password: "a-long-test-password-1",
      action: "sign-in",
    });
    expect(signedIn.status).toBe(303);
    const consentUrl = signedIn.headers.get("location")!;
    expect(consentUrl).toContain("/consent?");

    const consentPage = await visit(consentUrl);
    const html = await consentPage.text();
    expect(html).toContain("localhost:9999");
    const allowed = await visit("/consent", { oauth_query: hiddenQuery(html), decision: "allow" });
    expect(allowed.status).toBe(303);
    const callback = new URL(allowed.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);

    const tokenResponse = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: RESOURCE,
      }).toString(),
    });
    const tokens = (await tokenResponse.json()) as { access_token: string };
    expect(tokenResponse.status, JSON.stringify(tokens)).toBe(200);

    const result = await reply(await mcpPost(tokens.access_token, "tools/call", { name: "whoami", arguments: {} }));
    expect(result.result.structuredContent).toEqual({ ...user, role: "admin" });
  });

  it("lets someone already signed in as the wrong account switch to another one, without clearing cookies", async () => {
    const first = await signUp("switch-first@example.com");
    const second = await signUp("switch-second@example.com");
    const clientId = await registerClient();
    const visit = browser();
    const verifier = "s".repeat(64);

    // Sign in as the first account and reach the consent page.
    const start = await visit(await authorizeUrl(clientId, verifier));
    const signInPage = await visit(start.headers.get("location")!);
    const signedIn = await visit("/sign-in", { oauth_query: hiddenQuery(await signInPage.text()), email: "switch-first@example.com", password: "a-long-test-password-1", action: "sign-in" });
    const consentPage = await visit(signedIn.headers.get("location")!);
    const html = await consentPage.text();
    expect(html).toContain("Use a different account");
    expect(html).toContain("switch-first@example.com");

    // The button signs out and returns to sign-in for the same app request.
    const switched = await visit("/switch-account", { oauth_query: hiddenQuery(html) });
    expect(switched.status).toBe(303);
    const again = switched.headers.get("location")!;
    expect(again).toContain("/sign-in?");
    const secondPage = await visit(again);
    expect(secondPage.status).toBe(200); // a sign-in form, not the consent page: the old session is gone

    const signedInAgain = await visit("/sign-in", { oauth_query: hiddenQuery(await secondPage.text()), email: "switch-second@example.com", password: "a-long-test-password-1", action: "sign-in" });
    const consentUrl = signedInAgain.headers.get("location")!;
    expect(consentUrl).toContain("/consent?");
    const html2 = await (await visit(consentUrl)).text();
    expect(html2).toContain("switch-second@example.com");
    const allowed = await visit("/consent", { oauth_query: hiddenQuery(html2), decision: "allow" });
    const callback = new URL(allowed.headers.get("location")!);
    const tokenResponse = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code")!, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE }).toString(),
    });
    const tokens = (await tokenResponse.json()) as { access_token: string };
    expect(tokenResponse.status, JSON.stringify(tokens)).toBe(200);
    const who = await reply(await mcpPost(tokens.access_token, "tools/call", { name: "whoami", arguments: {} }));
    expect(who.result.structuredContent.userId).toBe(second.userId);
    expect(who.result.structuredContent.userId).not.toBe(first.userId);
  });

  it("asks which company when the user has more than one", async () => {
    const user = await signUp("two-companies@example.com");
    const other = await signUp("other-owner@example.com");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), other.orgId, user.userId, new Date().toISOString())
      .run();
    const clientId = await registerClient();
    const visit = browser();

    const start = await visit(await authorizeUrl(clientId, "w".repeat(64)));
    const signInPage = await visit(start.headers.get("location")!);
    const signedIn = await visit("/sign-in", {
      oauth_query: hiddenQuery(await signInPage.text()),
      email: "two-companies@example.com",
      password: "a-long-test-password-1",
      action: "sign-in",
    });
    const selectUrl = signedIn.headers.get("location")!;
    expect(selectUrl).toContain("/select-organization?");

    const selectPage = await visit(selectUrl);
    const chosen = await visit("/select-organization", { oauth_query: hiddenQuery(await selectPage.text()), organizationId: other.orgId });
    expect(chosen.headers.get("location")).toContain("/consent?");
  });

  it("refuses a form posted from another website", async () => {
    const response = await exports.default.fetch(`${BASE}/sign-in`, {
      method: "POST",
      headers: { origin: "https://evil.example.com", "content-type": "application/x-www-form-urlencoded" },
      body: "email=a%40b.com&password=whatever123",
    });
    expect(response.status).toBe(403);
  });

  it("escapes what it puts into a page", async () => {
    const response = await exports.default.fetch(`${BASE}/sign-in?x="><script>alert(1)</script>`);
    expect(await response.text()).not.toContain("<script>");
  });
});
