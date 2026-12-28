import { embed } from "../src/embed";
import { splitRules, toVectorLiteral } from "../src/passages";
import { inTenant } from "../src/tenant";
import type { asOwner } from "./helpers";

// The tests run inside the Workers runtime, which has no file system, so Vite reads the policy files.
// @ts-expect-error import.meta.glob is Vite's; the tests are bundled by Vite
export const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

// What `npm run embed` does, with the test embedder: a company's policies and product descriptions.
export async function load(database: typeof asOwner, orgId: string, set: string) {
  await inTenant(database, orgId, async (db) => {
    for (const [path, text] of Object.entries(files).filter(([p]) => p.includes(`/${set}/`))) {
      const id = path.split("/").pop()!.replace(".md", "");
      const passages = splitRules(text);
      const vectors = await embed(passages.map((p) => p.content));
      await db.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, id, text.split("\n")[0].replace(/^#\s*/, "")]);
      for (const [i, p] of passages.entries()) {
        await db.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
          [orgId, id, p.line, p.content, toVectorLiteral(vectors[i])]);
      }
    }
    const { rows } = await db.query<{ product_id: number; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1", [orgId]);
    const descriptions: Record<string, string> = {
      "Cooking Oil 5L": "Refined cooking oil in a 5 litre bottle for frying and everyday kitchen use.",
      "Mineral Water 1.5L x 6": "A pack of six 1.5 litre bottles of drinking water for shops, offices and events.",
    };
    for (const row of rows.filter((r) => descriptions[r.name])) {
      const [v] = await embed([descriptions[row.name]]);
      await db.query("UPDATE products SET description = $1, description_embedding = $2::vector WHERE org_id = $3 AND product_id = $4",
        [descriptions[row.name], toVectorLiteral(v), orgId, row.product_id]);
    }
  });
}

