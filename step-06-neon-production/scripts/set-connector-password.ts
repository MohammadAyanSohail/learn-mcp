// Gives the app_connector role (db/migrations/0005_connector_role.sql) a new random password, and
// writes the connector's connection string to a git-ignored file. Nothing secret is printed.
//
//   npm run db:connector:password                                  dev branch: .dev.vars -> .env.connector.step-06-dev
//   npm run db:connector:password -- --env-file .env.step-06 --branch step-06
//
// It connects with the OWNER connection string (DATABASE_URL in the env file), because only the
// owner may change a role's password. Run it again at any time to rotate the password; then update
// wherever the old one was used (for example the Hyperdrive config).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import pg from "pg";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

const envFile = arg("--env-file", ".dev.vars");
const branch = arg("--branch", "step-06-dev");
if (!/^[a-z0-9-]+$/.test(branch)) {
  console.error("--branch must be a branch name such as step-06-dev (lowercase letters, digits and dashes).");
  process.exit(1);
}
const outFile = `.env.connector.${branch}`; // matches .env.* in .gitignore, so it is never committed

process.loadEnvFile(envFile);
const ownerUrl = process.env.DATABASE_URL;
if (!ownerUrl) {
  console.error(`DATABASE_URL is not set in ${envFile}.`);
  process.exit(1);
}

// 32 random bytes as hex: strong, and only the characters 0-9 and a-f, so it is safe in a URL.
const password = randomBytes(32).toString("hex");

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error("Neon connection error", error.message));
await client.connect();
try {
  const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_connector'");
  if (!rowCount) throw new Error("app_connector does not exist yet. Run npm run db:neon:migrate first.");
  // ALTER ROLE can't take a $1 parameter, so quote the value with the driver's own escaping.
  await client.query(`ALTER ROLE app_connector WITH PASSWORD ${client.escapeLiteral(password)}`);
} catch (error) {
  // Only the message: an error object could carry the statement, and with it the password.
  console.error((error as Error).message.replaceAll(password, "***"));
  process.exit(1);
} finally {
  await client.end();
}

// Same host, database and options as the owner's string; only the user and password change.
const connectorUrl = new URL(ownerUrl);
connectorUrl.username = "app_connector";
connectorUrl.password = password;
writeFileSync(outFile, `# app_connector on Neon branch ${branch}. Never commit or paste this.\nDATABASE_URL=${connectorUrl.toString()}\n`, { mode: 0o600 });
console.log(`Set a new app_connector password on ${branch} and wrote its connection string to ${outFile}.`);
