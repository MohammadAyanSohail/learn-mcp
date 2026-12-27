Live MCP URL: https://learn-mcp-step-10.mayansohail.workers.dev/mcp

# Step 10 notes: Skills over MCP

Route: FDE Hackathon
Hours: in class 1 · at home 2 · total 3

Defence video: https://drive.google.com/file/d/1-bASltzkxnG_GrNBwBxV9-7N1H89UBEj/view?usp=sharing

## What I built and how to run it

Step 9's sales server now gives the model know-how as well as tools.

| Skill                  | Who sees it                        | What it holds                                                                             |
| ---------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `monthly-sales-review` | every company, identical           | how to pick the month, which tools to call, which screens to use, how to write the report |
| `company-playbook`     | only the signed-in company's users | monthly target, product terms, sign-off steps, currency and large-order threshold         |

- A company admin changes the playbook with `update_company_playbook`. A member gets a 403.
- The SDK (`@modelcontextprotocol/server/ext/skills`) handles `skills/list`, `skills/get`, file reads and the SHA-256 digests. I decide which skills a caller sees and the cache scope (`private`, so no shared cache gives one company's answer to another).
- When the playbook or the settings change, the digest changes, so a client can ask for approval again.
- The skills are also listed as ordinary `skill://` resources.

Run it: `npm install`, `npm test` (needs the `step-10-dev` Neon branch), `npm run deploy`.

## My decisions

- **Company text is data.** The playbook is shown as quoted JSON under a fixed heading. Each value is one line of at most 200 characters, and the skill's name and description never contain company text.
- **One address for every company** (`skill://company-playbook/SKILL.md`). The company comes from the sign-in token, so there is no address that names another company.
- **Tools vs. skills:** I moved no sentences out of the tool descriptions. Each one is a rule for that single call or says when to pick that tool, and a client without skills still needs them. The multi-tool procedure lives only in the skill.
- **A change after live testing:** Claude noticed that my sign-off step ("over 5000") clashed with the large-order threshold (100000). The playbook now says a step's own amount wins, and the threshold applies only when a step names none.

## Testing in Claude and ChatGPT

| Check         | Claude (Shop)                              | ChatGPT (Retailer)                                              |
| ------------- | ------------------------------------------ | --------------------------------------------------------------- |
| Tools work    | yes                                        | yes                                                             |
| Skills loaded | yes, it read the skill and used the target | no: it did not load either skill, and confirmed this when asked |

Client support: the extension is in public beta in Claude. The client support matrix (https://modelcontextprotocol.io/extensions/client-matrix) lists ChatGPT's support as partial, and in my test it did not load the skills. The rest of the server still works there.

## Tenant isolation

`test/skills.test.ts` signs in three companies (two shared, one enterprise with its own database) and checks that each sees only its own playbook through `skills/list`, `skills/get` and `resources/read`, that row-level security hides other rows, and that a member cannot change the playbook.

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D

## Reflection

- **What I learned:** Think of tools as hands for the brain (AI model), and the skills as knowledge for the brain which makes it an expert in what the skill is for. This MCP server now serves both. Every organization gets the same skill for monthly reviews and a 'playbook' which is based on each organization's own set of rules. The same company rules apply, which means that one company cannot see another comapny's playbook. Also, untrusted text is treated as info, and not commands to obey.

- **What was hard, and how I got past it:** When testing in Claude, it said that orders >5,000 needed approval, but the company's threshold for large orders was still 100,000. Claude pointed it out, and the playbook's wording was changed so that a step's personal amount wins. For ChatGPT, it did not load any skill, and the session confirmed that it did not get any skills, however, the tools still work, and it's noted in the notes.

- **What I will learn next on my own:** I want to run evals to make sure that a skill really does improve the answer, by asking for the same review multiple times with and without it and comparing the results. I also want to try malicious text in the playbook to see how the model handles it, and check for ChatGPT later once its support for MCP skills improves.
