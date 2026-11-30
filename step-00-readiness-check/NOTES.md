# Step 00: Readiness Check Results

Recorded on 2026-11-30, from a quiz with Claude in a Claude project thread.

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | 24.22.3 |
| npm | 11.19.1 (repaired after an update) |
| git | 2.55.0 |
| Wrangler | 4.169.1 |

## The seven checks

"What I read" lists reading actually done. "Still to read" lists what is left.

| Check | Passed? | What I read | Still to read |
| --- | --- | --- | --- |
| 1. Git and GitHub | Yes: the `step-00: readiness check` commit and the `step-00-done` tag are on my fork | Nothing yet | 15.1, 15.2 only if the commit, tag and push give me trouble |
| 2. The terminal | Yes | Nothing yet | None |
| 3. Reading TypeScript | Not yet: new to TypeScript, with Python basics to build on. I understand types and compile-time errors. Gaps: `async` and Promises, optional values (`string \| undefined`) | Nothing yet | 13.1, 13.3, 13.6, 14.2, 14.4, 14.5, 14.8, 14.9 |
| 4. HTTP, JSON and APIs | Not yet: I know status codes and what JSON holds. Gaps: request and response, GET vs POST, JSON syntax | Nothing yet | 14.7 |
| 5. SQL basics | Partly: I can read `SELECT` and `WHERE` and know rows, columns and primary keys. `JOIN`, `GROUP BY` and foreign keys were not tested. Other gaps: `INSERT` syntax, `DELETE` vs `DROP` | Nothing yet | 19.2, 19.3 |
| 6. Keeping secrets safe | Yes | Nothing yet | None |
| 7. Working with Claude in a Claude project | Yes: I ran the `build-mcp-server` skill, which recommended a remote server over HTTP (no files edited), asked Claude what permissions, folders and accounts it could use, and compared that list with my settings. I can explain approvals and why an instruction is not a permission | Nothing yet | None |

## Things to remember

- A variable set with `$env:NAME = "value"` lasts only for that PowerShell window. To keep it, save it as a user environment variable. `PATH` is a different thing: it is the list of folders the terminal searches for programs.
- To tag in GitHub Desktop: **History** tab, right-click the commit, **Create Tag…**.
- **Push origin** sends my local commits and new tags to my fork.
