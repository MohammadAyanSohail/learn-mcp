// Creates the Hyperdrive config for the production branch. YOU run this in your own terminal, not
// Claude, because the request holds the connector role's password (docs/cloudflare-cli-with-your-agent.md).
//
//   npm run hyperdrive:create              the shared database (hyperdrive.json)
//   npm run hyperdrive:create:enterprise   the enterprise database (enterprise/hyperdrive.json)
//
// It reads hyperdrive.json (no password in it), fills in the app_connector password from the
// git-ignored .env.connector.step-13 in memory only, and runs `cf hyperdrive create --body ...`.
// Nothing is written to disk and the password is never printed. Give Claude only the ID it prints.
//
// Why a script and not a one-line command: Windows PowerShell 5.1 strips the double quotes inside a
// JSON argument passed to npx, so `--body (Get-Content hyperdrive.json -Raw)` can arrive broken.
// Calling cf directly from Node passes the JSON exactly as it is.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

// Optional arguments: the request file and the connector file, for a second database.
const requestFile = process.argv[2] ?? "hyperdrive.json";
const connectorFile = process.argv[3] ?? ".env.connector.step-13";
const url = parseEnv(readFileSync(connectorFile, "utf8")).DATABASE_URL;
if (!url) {
  console.error(`DATABASE_URL is missing in ${connectorFile}. Run npm run db:connector:password for that database first.`);
  process.exit(1);
}
const { username, password, hostname } = new URL(url);

const request = JSON.parse(readFileSync(requestFile, "utf8"));
// The connector file must be for the same host and role that hyperdrive.json names.
if (request.origin.host !== hostname || request.origin.user !== decodeURIComponent(username)) {
  console.error(`${connectorFile} is for a different host or role than ${requestFile}. Nothing was created.`);
  process.exit(1);
}
if (request.caching?.disabled !== true) {
  console.error(`${requestFile} must have "caching": { "disabled": true }. Nothing was created.`);
  process.exit(1);
}
request.origin.password = decodeURIComponent(password);

const cfBin = join(dirname(createRequire(import.meta.url).resolve("cf/package.json")), "bin", "cf");
const result = spawnSync(process.execPath, [cfBin, "hyperdrive", "create", "--body", JSON.stringify(request)], { stdio: "inherit" });
process.exit(result.status ?? 1);
