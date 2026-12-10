import { requireMcpAuth } from "@better-auth/mcp";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { authFor, ORG_CLAIM } from "./auth";
import { currentRole, type Identity } from "./identity";

// The gate in front of /mcp. A request reaches the MCP handler only if it carries a token that
// we signed, for this server, that has not expired, from someone still in that company.
export function protectMcp(request: Request, env: Env, mcpHandler: StatelessMcpHandler): Response | Promise<Response> {
  if (!/^(Bearer|DPoP)\s+\S/i.test(request.headers.get("authorization") ?? "")) return missingToken(env);

  const resource = new URL("/mcp", env.BETTER_AUTH_URL).toString();

  // requireMcpAuth checks the signature, issuer, expiry and audience. A bad token gets a 401
  // that points the client at our discovery document.
  return requireMcpAuth(
    authFor(env),
    async (verifiedRequest, claims) => {
      const orgId = claims[ORG_CLAIM];
      if (!claims.sub || typeof orgId !== "string") return forbidden("This token is not tied to a user and a company.");

      // Asked on every request, so removing or demoting someone works on their very next call.
      const role = await currentRole(env.AUTH_DB, claims.sub, orgId);
      if (!role) return forbidden("You are no longer a member of this company.");

      const identity: Identity = { userId: claims.sub, orgId, role };
      return mcpHandler.fetch(verifiedRequest, {
        authInfo: {
          token: verifiedRequest.headers.get("authorization")!.replace(/^\S+\s+/, ""),
          clientId: String(claims.azp ?? claims.client_id ?? ""),
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          extra: { identity },
        },
      });
    },
    // resource: the audience the token must name, this server's own /mcp.
    // requiredScopes: the user must have agreed to let the app use the tools.
    { resource, requiredScopes: ["mcp:tools"] },
  )(request);
}

// 401 means "I don't know who you are". The header tells the client where to sign in.
function missingToken(env: Env): Response {
  const metadata = new URL("/.well-known/oauth-protected-resource/mcp", env.BETTER_AUTH_URL).toString();
  return Response.json(
    { error: "Request failed", reason: "Missing token" },
    { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"` } },
  );
}

// 403 means "I know who you are, and the answer is no". Signing in again would not help.
function forbidden(reason: string): Response {
  return Response.json({ error: "Request failed", reason }, { status: 403 });
}
