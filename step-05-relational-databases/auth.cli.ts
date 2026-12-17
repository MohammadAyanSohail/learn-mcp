// Only used by `npm run auth:generate`, which reads the plugin list to write the database schema.
// It never touches real data: an empty in-memory SQLite database stands in for D1, and the
// secret is a placeholder.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

export const auth = createAuth({
  db: new DatabaseSync(":memory:") as unknown as D1Database, // stand-in for D1, used only to read the schema
  secret: "schema-generation-only-not-a-real-secret",
  baseURL: "http://localhost:8787",
});
