import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { fail } from "./results";
import { tenantObjectName, tenantOf, type Tenant } from "./tenant";
import { WRITE_LIMIT, type UserState } from "./user-state";

// The only way to reach a UserState object. The name comes from the verified token (company and user),
// never from tool input: a userId argument would let the model, or anyone who can steer it, open
// another person's draft. The company is in the name too, so a person who belongs to two companies
// has two separate drafts and two separate limits.
export function userStateFor(tenant: Pick<Tenant, "orgId" | "userId">) {
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  return namespace.get(namespace.idFromName(tenantObjectName(tenant)));
}

export const userState = (ctx: ServerContext) => userStateFor(tenantOf(ctx));

// Put in front of every write tool's handler. Over the limit, the handler never runs.
export function rateLimited<A, R>(handler: (args: A, ctx: ServerContext) => Promise<R>) {
  return async (args: A, ctx: ServerContext): Promise<R | ReturnType<typeof fail>> => {
    const slot = await userState(ctx).takeWriteSlot();
    if (slot.allowed) return handler(args, ctx);
    return fail(
      `RATE_LIMITED: you have made ${WRITE_LIMIT} changes in the last minute, the most allowed. Nothing was changed. ` +
        `Wait ${slot.retryAfterSeconds} second(s), then try this same call once. Retrying sooner will not work. ` +
        "Tell the user you are waiting.",
    );
  };
}
