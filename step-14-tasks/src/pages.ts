import { authFor } from "./auth";
import { accept, invitationsFor } from "./members";

// The three screens of the OAuth flow, as plain server-rendered HTML (no JavaScript):
//   /sign-in             who are you?
//   /select-organization which company is this connection for? (only if there is a choice)
//   /consent             may this app act for you?
// and one more: /invitations, where an invited person accepts.
//
// Better Auth sends the browser here with a signed query string. Each form hands that string
// back unchanged ("oauth_query"), and Better Auth checks the signature before trusting it.

export const PAGE_PATHS = new Set(["/sign-in", "/select-organization", "/consent", "/invitations", "/switch-account"]);

export async function handlePage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "POST") {
    // CSRF protection: only accept forms sent from our own pages. Browsers always set Origin
    // on a form POST, and another website cannot fake it.
    if (request.headers.get("origin") !== new URL(env.BETTER_AUTH_URL).origin) {
      return page("Request refused", "<p>This form was not sent from this site.</p>", 403);
    }
    const form = await request.formData();
    if (url.pathname === "/sign-in") return signIn(request, env, form);
    if (url.pathname === "/select-organization") return selectOrganization(request, env, form);
    if (url.pathname === "/invitations") return acceptInvitation(request, env, form);
    if (url.pathname === "/switch-account") return switchAccount(request, env, form);
    return consent(request, env, form);
  }
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });

  const query = url.search.slice(1);
  if (url.pathname === "/sign-in") return signInForm(query);
  if (url.pathname === "/switch-account") return redirect(`/sign-in${url.search}`); // only a form POST switches

  const session = await authFor(env).api.getSession({ headers: request.headers });
  // With no OAuth request to continue, /sign-in just says "signed in"; the person then opens the link again.
  if (!session) return redirect(`/sign-in${url.search}`);

  if (url.pathname === "/invitations") {
    const { user } = session;
    const open = await invitationsFor(env, user.email);
    const who = `<p>Signed in as <b>${esc(user.email)}</b>.</p>`;
    if (!open.length) return page("Invitations", `${who}<p>You have no open invitations.</p>`);
    if (!user.emailVerified) return page("Invitations", `${who}<p>Your email address is not verified yet. Ask the person who runs this server to verify it, then open this page again.</p>`, 403);
    const list = open
      .map((i) => `<form method="post" action="/invitations"><input type="hidden" name="invitationId" value="${esc(i.id)}"><p><b>${esc(i.company)}</b> as ${i.role}</p><button>Accept</button></form>`)
      .join("");
    return page("Invitations", who + list);
  }

  if (url.pathname === "/select-organization") {
    const { results } = await env.AUTH_DB.prepare(
      "SELECT o.id, o.name FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ? ORDER BY m.createdAt",
    )
      .bind(session.user.id)
      .all<{ id: string; name: string }>();
    if (!results.length) return page("No company", "<p>Your account is not a member of any company. Ask an admin to invite you.</p>", 403);
    const options = results
      .map((org, i) => `<label><input type="radio" name="organizationId" value="${esc(org.id)}" ${i === 0 ? "checked" : ""}> ${esc(org.name)}</label>`)
      .join("");
    return page("Choose a company", form("/select-organization", query, `${options}<button>Continue</button>`) + switchLink(query));
  }

  const params = url.searchParams;
  const org = await env.AUTH_DB.prepare("SELECT name FROM organization WHERE id = ?")
    .bind((session.session as { activeOrganizationId?: string }).activeOrganizationId ?? "")
    .first<{ name: string }>();
  // An app's name is only its own claim, so we show the addresses, which it cannot fake.
  return page(
    "Allow access?",
    `<p>Signed in as <b>${esc(session.user.email)}</b>${org ? ` for <b>${esc(org.name)}</b>` : ""}.</p>
     <p>App: <b>${esc(hostOf(params.get("client_id")))}</b><br>
     It will send you back to: <b>${esc(hostOf(params.get("redirect_uri")))}</b><br>
     It asks for: ${esc(params.get("scope") ?? "")}</p>
     ${form("/consent", query, `<button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Deny</button>`)}
     ${switchLink(query)}`,
  );
}

async function signIn(request: Request, env: Env, data: FormData): Promise<Response> {
  const oauthQuery = text(data, "oauth_query");
  const creating = text(data, "action") === "sign-up";
  const email = text(data, "email");
  const response = await callAuth(request, env, creating ? "/sign-up/email" : "/sign-in/email", {
    email,
    password: text(data, "password"),
    ...(creating ? { name: text(data, "name") || email } : {}),
    ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
  });
  if (!response.ok && response.status !== 302) return signInForm(oauthQuery, await errorMessage(response));
  return next(response, "You are signed in. Go back to your app and connect.");
}

async function selectOrganization(request: Request, env: Env, data: FormData): Promise<Response> {
  const oauthQuery = text(data, "oauth_query");
  // Better Auth refuses a company the user does not belong to.
  const chosen = await callAuth(request, env, "/organization/set-active", { organizationId: text(data, "organizationId") });
  if (!chosen.ok) return page("Could not choose that company", `<p>${esc(await errorMessage(chosen))}</p>`, chosen.status);
  const response = await callAuth(request, env, "/oauth2/continue", { postLogin: true, oauth_query: oauthQuery });
  return next(response, "Company chosen.");
}

async function acceptInvitation(request: Request, env: Env, data: FormData): Promise<Response> {
  const session = await authFor(env).api.getSession({ headers: request.headers });
  if (!session) return redirect("/sign-in");
  const result = await accept(env, session.user, text(data, "invitationId"));
  if ("problem" in result) return page("Not accepted", `<p>${esc(result.problem)}</p>`, 403);
  return page("Invitation accepted", "<p>Connect from your app again and pick the company.</p>");
}

// Signs the browser out and sends it back to the sign-in page for the SAME app request, so a person who
// is already signed in as the wrong account (a shared browser, a second company) can pick another one
// without clearing cookies. The app's own request (oauth_query) is kept, so the connection continues.
async function switchAccount(request: Request, env: Env, data: FormData): Promise<Response> {
  const oauthQuery = text(data, "oauth_query");
  const response = await callAuth(request, env, "/sign-out", {});
  const result = redirect(oauthQuery ? `/sign-in?${oauthQuery}` : "/sign-in");
  for (const cookie of response.headers.getSetCookie()) result.headers.append("set-cookie", cookie);
  return result;
}

function switchLink(query: string): string {
  return `<p>Not the right account?</p>${form("/switch-account", query, `<button>Use a different account</button>`)}`;
}

async function consent(request: Request, env: Env, data: FormData): Promise<Response> {
  const response = await callAuth(request, env, "/oauth2/consent", {
    accept: text(data, "decision") === "allow",
    oauth_query: text(data, "oauth_query"),
  });
  return next(response, "Done.");
}

// Call one of Better Auth's own endpoints on behalf of the browser, passing its cookies along.
function callAuth(request: Request, env: Env, path: string, body: unknown): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  for (const name of ["cookie", "origin", "user-agent", "cf-connecting-ip"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return authFor(env).handler(
    new Request(new URL(`/api/auth${path}`, env.BETTER_AUTH_URL), { method: "POST", headers, body: JSON.stringify(body) }),
  );
}

// Better Auth answers "go to this URL next". Turn that into a real browser redirect,
// keeping any cookies it set.
async function next(response: Response, doneMessage: string): Promise<Response> {
  const body = (await response.clone().json().catch(() => null)) as { url?: string; redirect?: boolean } | null;
  const location = response.headers.get("location") ?? (body?.redirect ? body.url : undefined);
  if (!location && !response.ok) return page("Something went wrong", `<p>${esc(await errorMessage(response))}</p>`, response.status);
  const result = location ? redirect(location) : page("All set", `<p>${esc(doneMessage)}</p>`);
  for (const cookie of response.headers.getSetCookie()) result.headers.append("set-cookie", cookie);
  return result;
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { message?: string; error_description?: string } | null;
  return body?.message ?? body?.error_description ?? "The request failed. Start again from your app.";
}

function signInForm(query: string, error?: string): Response {
  const fields = `
    <label>Email <input type="email" name="email" required autocomplete="email"></label>
    <label>Password <input type="password" name="password" required minlength="8" autocomplete="current-password"></label>`;
  return page(
    "Sign in to Stockroom",
    `${error ? `<p role="alert"><b>${esc(error)}</b></p>` : ""}
     ${form("/sign-in", query, `${fields}<button name="action" value="sign-in">Sign in</button>`)}
     <h2>New here?</h2>
     ${form("/sign-in", query, `<label>Name <input name="name" required maxlength="100"></label>${fields}<button name="action" value="sign-up">Create account</button>`)}`,
    error ? 401 : 200,
  );
}

function form(action: string, oauthQuery: string, inner: string): string {
  return `<form method="post" action="${action}"><input type="hidden" name="oauth_query" value="${esc(oauthQuery)}">${inner}</form>`;
}

// Every value that did not come from our own source code goes through this before it enters HTML.
function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function text(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
}

function hostOf(value: string | null): string {
  try {
    const url = new URL(value ?? "");
    return url.host || url.protocol;
  } catch {
    return value ?? "unknown";
  }
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
}

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:.75rem 0}input:not([type=radio]):not([type=hidden]){display:block;width:100%;padding:.4rem}button{padding:.5rem 1rem;margin-top:.5rem}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // No scripts at all, and no other site may put these pages in a frame (clickjacking).
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
    },
  });
}
