import type { ServerContext } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import reviewSkill from "./skills/v1/monthly-sales-review/SKILL.md?raw";
import reportFormat from "./skills/v1/monthly-sales-review/references/report-format.md?raw";
import { readPlaybook, renderPlaybook } from "./playbook";
import { readSettings } from "./settings";
import { forTenant } from "./tenant";

// Skills over MCP (book lessons 20.11 and 20.12). The SDK handles the protocol: skills/list,
// skills/get, reading skill files with resources/read, and the SHA-256 digest of every file.
// We decide two things: what each caller may see, and who may cache the answer.
//
// - monthly-sales-review is the same files for everyone, and holds no company's data.
// - company-playbook is built on each request from the caller's own company in Neon. Every company
//   has the same address for it, so there is no address that names another company's playbook.

const SHARED = {
  "monthly-sales-review": { "SKILL.md": reviewSkill, "references/report-format.md": reportFormat },
} as const;

// The caller's company comes from the verified token (forTenant), never from the address asked for.
async function playbookFiles(ctx: ServerContext): Promise<Record<string, string>> {
  const markdown = await forTenant(ctx, async (client, orgId) =>
    renderPlaybook(await readPlaybook(client, orgId), await readSettings(client, orgId)),
  );
  return { "SKILL.md": markdown };
}

// The files of the skill an address belongs to, and the file's path inside it.
async function locate(uri: string, ctx: ServerContext) {
  const [, name, path] = /^skill:\/\/([a-z0-9-]+)\/(.+)$/.exec(uri) ?? [];
  if (name === "company-playbook") return { name, path, files: await playbookFiles(ctx) };
  if (name && Object.hasOwn(SHARED, name)) return { name, path, files: SHARED[name as keyof typeof SHARED] as Record<string, string> };
  return undefined;
}

const source: SkillSource = {
  async list(_params, ctx) {
    const skills = await Promise.all([
      ...Object.entries(SHARED).map(([name, files]) => skillEntry(name, files)),
      playbookFiles(ctx).then((files) => skillEntry("company-playbook", files)),
    ]);
    return { skills };
  },
  async get(uri, ctx) {
    const found = await locate(uri, ctx);
    return found && found.path === "SKILL.md" ? skillEntry(found.name, found.files) : undefined;
  },
  async read(uri, ctx) {
    const found = await locate(uri, ctx);
    if (!found || !Object.hasOwn(found.files, found.path)) return undefined;
    return { text: found.files[found.path], mimeType: "text/markdown" };
  },
  // Also listed as ordinary resources, so a client without the extension can still open them.
  // These names and descriptions are the same for every company.
  async listResources() {
    return [...Object.keys(SHARED), "company-playbook"].map((name) => ({
      uri: `skill://${name}/SKILL.md`,
      name,
      mimeType: "text/markdown",
    }));
  },
};

// "private": the answer depends on who asked, so no shared cache may hand it to someone else.
// ttlMs 0: an admin's change must be seen on the next request.
export const skills = new SkillsExtension({ source, cacheHint: { cacheScope: "private", ttlMs: 0 } });
