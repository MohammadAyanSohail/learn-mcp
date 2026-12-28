// Runs once in Node before the tests (and once after them). It gives this test run its own database
// on your dev branch, with every migration applied, and drops it at the end. The tests then hit real
// Postgres, so a wrong SQL statement fails a test, and your dev data is never touched.
import pg from "pg";
import { migrate } from "../scripts/migrate";

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: process.env.TEST_ADMIN_DATABASE_URL });
  client.on("error", (error) => console.error("Neon connection error", error));
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export default async function setup() {
  // Both names are chosen in vitest.config.ts (test_ plus random hex), so they are safe to quote.
  const databases = [
    { name: process.env.TEST_DATABASE_NAME!, url: process.env.TEST_DATABASE_URL! },
    { name: process.env.TEST_ENTERPRISE_DATABASE_NAME!, url: process.env.TEST_ENTERPRISE_DATABASE_URL! },
  ];
  for (const { name, url } of databases) {
    await admin(`CREATE DATABASE "${name}"`);
    await migrate(url, "db/migrations", () => {});
  }
  return async () => {
    for (const { name } of databases) await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  };
}
