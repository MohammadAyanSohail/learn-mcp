// The one network door Better Auth uses to fetch a client's metadata document (CIMD).
// The client chooses that URL, so we must never let it point at our own network.
//
// Better Auth asks for a transport that pins the DNS answer. A Worker cannot do that, but a
// Worker's fetch() only ever leaves through Cloudflare's edge to the public internet, never to
// a private network. So here we reject what we can see (non-HTTPS, IP literals, local names),
// refuse redirects, and allow only GET and HEAD. This is weaker than DNS pinning: say so in NOTES.md.

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|lan|home|corp)$/i;

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

export async function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") throw new Error("Client metadata must be fetched over HTTPS.");
  if (url.username || url.password) throw new Error("Client metadata URLs cannot contain credentials.");
  const host = url.hostname.replace(/\.+$/, ""); // "localhost." is the same place as "localhost"
  if (isIpLiteral(host) || BLOCKED_NAMES.test(host)) {
    throw new Error("Client metadata URLs must use a public host name.");
  }
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") throw new Error("Only GET and HEAD are allowed.");

  // Never follow a redirect. Workers do not support redirect: "error" (the fetch throws), so we
  // ask for the redirect response itself and turn it into a failure.
  const response = await fetch(url, { ...init, method, redirect: "manual" });
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    throw new Error("Client metadata URLs must not redirect.");
  }
  return response;
}
