# Exploring_Voice_Agents
Voice demo: a LiveKit Agents (Node) worker plus a Next.js call page.

| dir | what | check |
|---|---|---|
| agent/ | worker: src/main.ts (session), prompt.ts, guards.ts, telemetry.ts (turn latency logs) | `npm test`, `npm run typecheck` |
| web/ | Next.js call page. Read web/AGENTS.md first: this Next.js differs from your training data | `npx tsc --noEmit` |
| docs/ | the human's brainstorm notes and reliability notes | - |

Full verify: `.work/verify` (the Stop hook runs it during a job). Run it live: `npm run dev` in agent/ and in web/.
Never read or print `.env.local`; `.env.example` lists the keys.

# Jobs
- Feature: `/plan-job <ID>` (Opus) → `/build-slice <ID> S0` (Sonnet) → `/review-slice <ID> S0` (new chat). Bug: `/fix-bug <ID> <text>` (Sonnet) → `/review-slice <ID>` (new chat). IDs: VA-1, VA-2 and so on.
- `.work/<ID>/` files are the memory, not the chat. In tasks.json change only `status` and `evidence`.
- In those command chats follow the command's steps; don't start Superpowers skills (brainstorming, TDD, debugging, plans).

# Rules
- Tests come from the approved test list and are written before the code. Never delete, skip or weaken a test to get green; if a test is wrong, stop and say so.
- Do only what the current task says. Anything else goes to progress.md as a follow-up.
- "Done" means the verify output tail, pasted. Same failure twice: mark the task blocked and stop.
- Merging, force push and --no-verify are the human's (hooks block them).
- Replies short: what changed, evidence, what you did not check.

# Gotchas
- (one line each time the human corrects the same thing twice)
