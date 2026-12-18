// A small migration runner: applies db/migrations/NNNN_name.sql files in number order and records
// each one in the schema_migrations table, so every file runs exactly once per database.
//
//   npm run db:neon:migrate                              uses DATABASE_URL from .dev.vars (your dev branch)
//   npm run db:neon:migrate -- --env-file .env.step-05   uses the step-05 branch, before a deploy
//
// It runs in Node, not in the Worker. Both env files are git-ignored: they hold a connection string.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export async function migrate(connectionString: string, dir = "db/migrations", log = console.log): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => FILE_NAME.test(f)).sort();
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Neon connection error", error));
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      file_name  text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ file_name: string; checksum: string }>("SELECT file_name, checksum FROM schema_migrations");
    const done = new Map(rows.map((r) => [r.file_name, r.checksum]));

    for (const file of files) {
      const sql = readFileSync(join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (done.has(file)) {
        // Editing a file that already ran would leave databases that disagree. Add a new file instead.
        if (done.get(file) !== checksum) throw new Error(`${file} was changed after it was applied. Undo the edit and add a new migration instead.`);
        continue;
      }
      // One transaction per file: it applies completely or not at all, and is recorded in the same step.
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (file_name, checksum) VALUES ($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
      }
      applied.push(file);
      log(`applied ${file}`);
    }
    log(applied.length ? `${applied.length} migration(s) applied.` : "Already up to date.");
    return applied;
  } finally {
    await client.end();
  }
}

// Run from the command line (not when the tests import this file).
if (import.meta.main) {
  const flag = process.argv.indexOf("--env-file");
  const envFile = flag === -1 ? ".dev.vars" : process.argv[flag + 1];
  process.loadEnvFile(envFile);
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(`DATABASE_URL is not set in ${envFile}. Paste the branch's connection string there (never into a chat).`);
    process.exit(1);
  }
  try {
    await migrate(url);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
