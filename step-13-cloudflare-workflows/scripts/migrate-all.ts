// Applies every pending migration to every tenant database, so no company's database falls behind.
//
//   npm run db:neon:migrate:all
//
// Add a line here when a company gets its own database. Each env file is git-ignored and holds that
// database's owner connection string.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { migrate } from "./migrate.ts";

const DATABASES = [
  { name: "development (step-13-dev branch)", envFile: ".dev.vars" },
  { name: "shared (step-13 branch)", envFile: ".env.step-13" },
  { name: "enterprise (its own project)", envFile: ".env.enterprise" },
];

let failed = false;
for (const { name, envFile } of DATABASES) {
  console.log(`\n${name}`);
  try {
    const url = parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL;
    if (!url) throw new Error(`DATABASE_URL is not set in ${envFile}.`);
    await migrate(url);
  } catch (error) {
    // Carry on with the others, but end with an error so the failure can't be missed.
    console.error((error as Error).message);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
