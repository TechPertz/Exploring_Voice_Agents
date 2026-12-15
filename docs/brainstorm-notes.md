# Voice agent brainstorm: where we left off (2026-12-14)

## Why this exists
Interview prep for River (rivergtm.com), Founding Backend Engineer, first round with Tarek and Sam Abillama on Tue Dec 15 or Wed Dec 16. The role owns the live-call runtime (voice + video + browser streaming in one loop, sub-second responses, infra, observability, Postgres/Redis), not the agent's reasoning. Goal: show runtime proficiency in voice, which Reet hasn't worked in before (background is document/image agents).

## What River's agent does (from rivergtm.com)
- "Liv": live video call with a face and voice, drives the customer's real product in a browser on a shared screen.
- "Deciding at every step what this buyer needs to see next", claims "under 1s".
- Never says it tells the buyer what's coming or how long the demo takes. /demo/ramp now 404s.

## The pain point Reet picked
Karumi's demo felt like a monologue: no idea what the demo would cover, how long it would take, or when it would end. "Clueless."

## The idea so far: a demo that never leaves the buyer lost
- Opening (~15 s): what you'll see, about how long, "what do you care about most?"
- During: a chapter rail beside the shared screen moves with the demo; time left.
- Interrupt ("wait"): voice and screen pause together, agent answers, resumes at the exact spot, and only remembers what the buyer actually heard (trim at word timestamps).
- Ending: clear recap and next step.
- Hidden panel for Sam: ms per stage (speech-to-text, first token, first audio byte, end-to-end turn), p50/p95.
- Optional if time allows: tap-or-say choice buttons; transcripts in Postgres.
- Skip the avatar/face: vendor plumbing, adds latency, shows nothing about runtime skill.

## Open decision
Which product the agent demos:
1. A tiny made-up CRM, 3-4 screens (recommended: full control, nothing breaks live).
2. Reet's Cadopilar CRM (real product, good story, but needs Clerk/DB setup).
3. A public website (realistic, but can change or break on the day).

After that: pick a build approach (stack, transport), write the design, then the plan.

