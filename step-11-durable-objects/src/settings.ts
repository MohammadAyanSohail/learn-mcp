import type { Client } from "pg";
import { z } from "zod";
import { tenantKey, type Tenant } from "./tenant";

// A company's own settings. Neon is the source of truth (under row-level security); KV holds a copy
// for a few minutes, because settings are read often and change rarely.

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.number().min(0).max(1_000_000_000),
});
export type Settings = z.infer<typeof settingsSchema>;

// What a company has until an admin changes something. July starts Pakistan's fiscal year.
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 100_000 };

const CACHE_SECONDS = 300;

export async function readSettings(client: Client, orgId: string): Promise<Settings> {
  const { rows } = await client.query(
    `SELECT currency, fiscal_year_start_month AS "fiscalYearStartMonth", sales_threshold::float8 AS "salesThreshold"
       FROM company_settings WHERE org_id = $1`,
    [orgId],
  );
  return rows[0] ? settingsSchema.parse(rows[0]) : DEFAULT_SETTINGS;
}

export async function saveSettings(client: Client, orgId: string, changes: Partial<Settings>): Promise<Settings> {
  // Lock out another admin's update of the same company until this transaction ends, so two
  // changes to different fields can't overwrite each other.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`settings:${orgId}`]);
  const next = { ...(await readSettings(client, orgId)), ...changes };
  await client.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_threshold = EXCLUDED.sales_threshold, updated_at = now()`,
    [orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold],
  );
  return next;
}

export async function cachedSettings(cache: KVNamespace, tenant: Tenant, load: () => Promise<Settings>): Promise<Settings> {
  const key = tenantKey(tenant, "settings");
  const hit = settingsSchema.safeParse(await cache.get(key, "json"));
  if (hit.success) return hit.data;
  const settings = await load();
  await cache.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return settings;
}

export async function clearCachedSettings(cache: KVNamespace, tenant: Tenant): Promise<void> {
  await cache.delete(tenantKey(tenant, "settings"));
}
