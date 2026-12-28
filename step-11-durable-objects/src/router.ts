import type { Tenant } from "./tenant";

// The tenant router: the one place that knows which database a company's data lives in.
// Shared-tier companies share one database, kept apart by row-level security. An enterprise company
// has its own database, with its own Hyperdrive binding and the same tables and policies.
//
//   tool ─▶ forTenant ─▶ databaseFor ─┬─▶ env.HYPERDRIVE             (shared tier)
//                                     └─▶ env.HYPERDRIVE_ENTERPRISE  (that company's own database)
//
// Tools never call this and never learn the tier: they just get a transaction for their company.
type Databases = Pick<Env, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE">;

export function databaseFor(dbs: Databases, tenant: Pick<Tenant, "tier" | "databaseBinding">): { connectionString: string } {
  if (tenant.tier === "shared") return dbs.HYPERDRIVE;
  // Only names listed here are accepted, and an unknown one is an error. Falling back to the shared
  // database would put an enterprise company's rows exactly where it paid not to have them.
  if (tenant.tier === "enterprise" && tenant.databaseBinding === "HYPERDRIVE_ENTERPRISE") return dbs.HYPERDRIVE_ENTERPRISE;
  throw new Error("This company's database is not configured.");
}
