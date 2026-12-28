import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { currentRole } from "./identity";

// Everything Better Auth needs from the outside world. In the Worker these come from the
// AUTH_DB binding and .dev.vars; the schema script passes placeholders (it never connects).
export type AuthConfig = {
  db: D1Database;
  secret: string;
  baseURL: string; // where this Worker is reachable, e.g. http://localhost:8787
  allowDynamicClientRegistration?: boolean;
};

// Claim name that carries the company the user chose when they connected.
// A namespaced name keeps it from clashing with standard claims.
export const ORG_CLAIM = "https://stockroom.example/org";

// The Worker's own configuration, in one place.
export function authFor(env: Env) {
  return createAuth({
    db: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    allowDynamicClientRegistration: String(env.ENABLE_DCR) === "true",
  });
}

// Built per request (it needs the D1 binding, which only exists once a request arrives).
export function createAuth(config: AuthConfig) {
  const resource = new URL("/mcp", config.baseURL).toString(); // the id access tokens are issued for

  const auth = betterAuth({
    database: config.db, // Better Auth talks to D1 directly
    secret: config.secret,
    baseURL: config.baseURL,
    emailAndPassword: { enabled: true }, // the simplest sign-in for the bootcamp; add social login later

    // The JWT plugin's own /token route would mint session JWTs with the same key as access
    // tokens, so we switch it off (Better Auth docs for the MCP plugin).
    disabledPaths: ["/token"],

    // Slow down password guessing. Better Auth only switches this on by itself under Node's
    // "production" mode, so we say it out loud. Counts live in D1, because each copy of a Worker
    // has its own memory and an attacker would otherwise get a fresh allowance from each one.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
      },
    },
    // The header Cloudflare sets with the caller's real address; a caller cannot fake it.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    plugins: [
      jwt({ disableSettingJwtHeader: true }),

      // Companies and roles. Every user is in at least one company; role is member or admin.
      // The built-in "owner" role exists but we never assign it.
      organization({ creatorRole: "admin" }),

      // mcp() IS the OAuth server (do not add oauthProvider() too).
      mcp({
        resource, // access tokens are bound to this URL, and /mcp checks it
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access", "mcp:tools"],

        // Without this, any signed-in user could create their own OAuth apps through the API,
        // which is Dynamic Client Registration by another door. Nobody here needs it.
        clientPrivileges: () => false,

        // After sign-in, make sure a company is chosen, and remember it with the consent.
        postLogin: {
          page: "/select-organization",
          // Ask when the current choice is not one of their companies, or when they have several.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const active = session.activeOrganizationId as string | null | undefined;
            if (!active || !(await currentRole(config.db, user.id, active))) return true;
            if (isContinuation) return false; // they just chose
            const row = await config.db.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?").bind(user.id).first<{ n: number }>();
            return (row?.n ?? 0) > 1;
          },
          consentReferenceId: ({ session }) => (session.activeOrganizationId as string | undefined) ?? undefined,
        },
        // Put that chosen company inside the access token, so /mcp reads it from the verified token.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),

        // Dynamic Client Registration lets anyone register a client, so it is off unless switched on.
        ...(config.allowDynamicClientRegistration
          ? {
              allowDynamicClientRegistration: true,
              allowUnauthenticatedClientRegistration: true,
              clientRegistrationDefaultScopes: ["openid", "profile", "email", "mcp:tools"],
              clientRegistrationDefaultApplicationType: "infer" as const,
            }
          : {}),
      }),

      // Preferred way for clients to identify themselves: their client_id is a URL to a document.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],

    databaseHooks: {
      user: {
        create: {
          // First sign-in: give the user a personal company they administer.
          after: async (user) => {
            const company = await auth.api.createOrganization({
              body: { name: `${user.name || user.email}'s company`, slug: `personal-${user.id.toLowerCase()}`, userId: user.id },
            });
            // The sign-up session may already exist (it can be created before this hook finishes),
            // so point it at the new company too. The session hook below covers sessions made later.
            await config.db
              .prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ? AND activeOrganizationId IS NULL")
              .bind(company.id, user.id)
              .run();
          },
        },
      },
      session: {
        create: {
          // Start each session in the user's first company, so a one-company user is never asked to pick.
          before: async (session) => {
            const first = await config.db
              .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
              .bind(session.userId)
              .first<{ organizationId: string }>();
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },
  });
  return auth;
}
