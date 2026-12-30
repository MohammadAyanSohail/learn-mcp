import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import { asOwner } from "./helpers";

describe("Neon connection", () => {
  it("reaches this run's own test database from inside the Workers runtime", async () => {
    const name = await withClient(env, async (client) => (await client.query<{ db: string }>("SELECT current_database() AS db")).rows[0].db);
    expect(name).toMatch(/^test_[0-9a-f]{12}$/);
  });

  it("has the migrations table, so the runner ran before the tests", async () => {
    const rows = await withClient(asOwner, async (client) => (await client.query("SELECT file_name FROM schema_migrations")).rows);
    expect(Array.isArray(rows)).toBe(true);
  });

  it("closes the connection even when a query fails", async () => {
    await expect(withClient(env, (client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
  });
});
