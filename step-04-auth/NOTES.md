Live MCP URL: https://learn-mcp-step-04.mayansohail.workers.dev/mcp
Defence video: https://www.loom.com/share/c0ebb1710efc4282b6127ef9af5fd14d

## Practice answers

Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _
(YOU: answer the ten questions in the README without AI and without the code open)

## What I built

Sign-in with Better Auth on D1, companies and roles (member/admin), /mcp protected by
token verification, notes stored per company and user, and an admin-only
list_company_members tool. Deployed as learn-mcp-step-04 and tested in Claude and ChatGPT.

## Security review: fixed

- Rate limit on sign-in (5 tries a minute per address)
- Users can no longer register their own OAuth app through the API
- Tokens without the mcp:tools permission are refused
- Trailing-dot hostnames ("localhost.") no longer bypass the address check

## Security review: not fixed (fine for the bootcamp, fix before a real client)

- Anyone can create an account, with no email check
- The metadata fetcher can't pin DNS on Workers, so it is weaker than the usual protection
- Note changes send a "list changed" signal to other connected clients

## Reflection

(YOU: three lines in your own words)
What I learned: I learned how to secure MCP servers with Better Auth and learned to add Cloudflare D1.
What was hard and how I got past it: It was hard to ensure that everything was stable for the most part.
What I will learn next on my own: In step 05, I will learn about Relational DBs.


