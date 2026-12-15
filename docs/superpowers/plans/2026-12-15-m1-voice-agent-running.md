# M1: Voice Agent Running — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open a web page, click Start, talk to an agent by voice, interrupt it mid-sentence, and see the latency of every turn in the agent log.

**Architecture:** There are two small apps. `agent/` is a Node worker that uses LiveKit Agents. It joins every new LiveKit room and runs a voice pipeline: speech-to-text, LLM, text-to-speech, with voice detection and barge-in handled by the framework. `web/` is a Next.js page with one API route that mints a LiveKit room token, and a client that joins the room and plays the agent's audio. Media goes over WebRTC through LiveKit Cloud. STT, LLM and TTS are called through LiveKit Inference, so one key pair covers all three.

**Tech Stack:** TypeScript on Node 25 (the SDK needs ≥22), `@livekit/agents` 1.12.1, `livekit-server-sdk` 2.20, Next.js 16, `@livekit/components-react` 2.9, `livekit-client` 2.26, vitest. Models: `deepgram/nova-3` STT, `openai/gpt-4.1-mini` LLM, `cartesia/sonic-3` TTS.

**Spec:** `docs/brainstorm-notes.md` (this is milestone 1 of the "demo that never leaves the buyer lost" idea).

## Why this stack

- **TypeScript, Node, Next.js:** River's job post lists "Next.js, Node, Postgres, Redis" and TypeScript. The demo should look like code that could go into their repo.
- **LiveKit Agents (JS):** this is the standard WebRTC runtime for voice agents, and it has a first-party TypeScript SDK. It already handles voice detection, turn-taking, barge-in, and per-stage timing (`eou_metrics`, `llm_metrics.ttftMs`, `tts_metrics.ttfbMs`). Building WebRTC and turn detection by hand would take more than the 1–2 days available and would not show anything River needs. Later milestones (pausing voice and screen together, a chapter rail, trimming the transcript at word timestamps) are built on top of these primitives.
- **LiveKit Inference model strings, not separate vendor plugins:** one `LIVEKIT_API_KEY` instead of three vendor keys. A model is changed by editing one string.
- **`gpt-4.1-mini`:** it doesn't do reasoning, so the first token comes back faster. Reasoning models (gpt-5.x) add time before the first token, and that time sits directly on the turn's latency.
- **No avatar, Postgres or Redis in M1:** none of them is needed to have a voice agent running. Postgres for transcripts and Redis for session state come in a later milestone.

## Global Constraints

- Node ≥22, ESM only (`"type": "module"`). The agent runs `.ts` directly with Node's built-in type stripping, so use only erasable syntax (no `enum`, no constructor parameter properties) and put `.ts` extensions on relative imports.
- Secrets live only in `agent/.env.local` and `web/.env.local`. Both are gitignored, and `.env.example` files contain key names only.
- Required env (both apps): `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`.
- Commits: one commit for the whole milestone, after `/code-review` and `/thermo-nuclear-code-quality-review`. No AI co-author trailer.
- The agent is not given an explicit name, so it uses LiveKit's automatic dispatch: it joins every new room in the project.

## Prerequisite (Reet, ~5 min)

Create a free LiveKit Cloud project at cloud.livekit.io → Settings → API Keys. Copy the URL, key and secret. The free plan includes LiveKit Inference credits, which are enough for testing.

## File Structure

```
Exploring_Voice_Agents/
  .gitignore                 node_modules, .env.local, .next, .DS_Store
  agent/
    package.json             scripts: dev, start, test, typecheck
    tsconfig.json            noEmit, allowImportingTsExtensions, erasableSyntaxOnly, strict
    .env.example
    src/main.ts              worker entry: env check, session wiring, latency logging
    src/prompt.ts            INSTRUCTIONS + GREETING (what the agent says and is)
    src/latency.ts           joins per-stage metrics into one number per turn; p50/p95
    src/latency.test.ts
  web/                       create-next-app output, trimmed
    .env.example
    app/api/token/route.ts   GET → { serverUrl, token } for a fresh room
    app/page.tsx             Start button, room, agent state text, audio
    app/call.tsx             client component inside the room
```

`latency.ts` is the only part with real logic, so it is the only part with unit tests. The rest is framework wiring and is checked by the manual call in Task 4.

## Review Focus

1. **The user talks over the agent.** The agent stops speaking within about 300 ms. This is the framework's default and is checked in the Task 4 call.
2. **A turn has missing stages.** The fixed greeting comes from `say()` and has no end-of-speech or LLM stage, and an interrupted turn may never get first audio. The tracker must not print a fake total, and it must not keep growing during a long call. Tested in Task 1.
3. **An env var is missing.** The agent and the token route both fail right away and name the missing variable, instead of failing later with a WebRTC error. Tested in Tasks 2 and 3.
4. **Microphone permission is denied.** The page says the microphone is blocked instead of sitting there silently. Checked in Task 4.
5. **The agent worker isn't running.** After the user joins, the page shows "waiting for agent", which tells you the worker is down. Checked in Task 4.

---

### Task 1: Turn latency tracker

**Files:**
- Create: `agent/package.json`, `agent/tsconfig.json`, `.gitignore`
- Create: `agent/src/latency.ts`
- Test: `agent/src/latency.test.ts`

**Interfaces:**
- Consumes: the `AgentMetrics` union exported by `@livekit/agents` (`eou_metrics`, `llm_metrics`, `tts_metrics`, each with an optional `speechId`).
- Produces:
  - `type TurnLatency = { speechId: string; eouMs: number; llmTtftMs: number; ttsTtfbMs: number; totalMs: number }`
  - `class TurnLatencyTracker { add(m: AgentMetrics): TurnLatency | undefined; summary(): { turns: number; p50Ms: number; p95Ms: number } }`
  - `function percentile(values: number[], p: number): number`: nearest-rank, returns `0` for an empty list.

- [ ] **Step 1: Scaffold the package.** `pnpm init` in `agent/`, set `"type": "module"`, and install `@livekit/agents@1.12.1 @livekit/rtc-node zod` plus dev dependencies `typescript vitest @types/node`. Scripts: `"dev": "node --env-file=.env.local src/main.ts dev"`, `"start": "node --env-file=.env.local src/main.ts start"`, `"test": "vitest run"`, `"typecheck": "tsc --noEmit"`. Node's `--env-file` loads the env, so no dotenv.

- [ ] **Step 2: Write the failing tests**

```ts
// agent/src/latency.test.ts
import { expect, test } from 'vitest';
import type { AgentMetrics } from '@livekit/agents';
import { TurnLatencyTracker, percentile } from './latency.ts';
const eou = (id: string, ms: number) => ({ type: 'eou_metrics', speechId: id, endOfUtteranceDelayMs: ms, transcriptionDelayMs: 0, onUserTurnCompletedDelayMs: 0, lastSpeakingTimeMs: 0, timestamp: 0 }) as AgentMetrics;
const llm = (id: string, ms: number) => ({ type: 'llm_metrics', speechId: id, ttftMs: ms }) as unknown as AgentMetrics;
const tts = (id: string, ms: number) => ({ type: 'tts_metrics', speechId: id, ttfbMs: ms }) as unknown as AgentMetrics;

test('emits one total once eou, llm and tts for a speechId have all arrived, in any order', () => {
  const t = new TurnLatencyTracker();
  expect(t.add(tts('a', 120))).toBeUndefined();
  expect(t.add(eou('a', 300))).toBeUndefined();
  expect(t.add(llm('a', 250))).toEqual({ speechId: 'a', eouMs: 300, llmTtftMs: 250, ttsTtfbMs: 120, totalMs: 670 });
});
test('ignores metrics without speechId and unrelated metric types', () => {
  const t = new TurnLatencyTracker();
  expect(t.add({ ...eou('x', 1), speechId: undefined } as AgentMetrics)).toBeUndefined();
  expect(t.add({ type: 'vad_metrics' } as unknown as AgentMetrics)).toBeUndefined();
});
test('a say() turn with only tts never emits a total', () => {
  const t = new TurnLatencyTracker();
  expect(t.add(tts('greet', 90))).toBeUndefined();
  expect(t.summary().turns).toBe(0);
});
test('keeps at most 50 incomplete turns (drops oldest)', () => {
  const t = new TurnLatencyTracker();
  for (let i = 0; i < 60; i++) t.add(tts(`s${i}`, 1));
  t.add(eou('s0', 1)); t.add(llm('s0', 1));          // s0 was evicted, so no total
  expect(t.summary().turns).toBe(0);
  t.add(eou('s59', 1)); expect(t.add(llm('s59', 1))?.totalMs).toBe(3);
});
test('percentile is nearest-rank', () => {
  const v = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  expect(percentile(v, 50)).toBe(500);
  expect(percentile(v, 95)).toBe(1000);
  expect(percentile([], 50)).toBe(0);
});
test('summary reports turns, p50, p95 over completed turns', () => {
  const t = new TurnLatencyTracker();
  for (const [id, ms] of [['a', 100], ['b', 200], ['c', 900]] as const) { t.add(eou(id, ms)); t.add(llm(id, 0)); t.add(tts(id, 0)); }
  expect(t.summary()).toEqual({ turns: 3, p50Ms: 200, p95Ms: 900 });
});
```

- [ ] **Step 3: Run the tests to make sure they fail.** Run `cd agent && pnpm test`. Expected: FAIL, because `TurnLatencyTracker` and `percentile` are not defined.

- [ ] **Step 4: Implement `latency.ts`.** Keep a `Map<speechId, Partial<TurnLatency>>` of pending turns. Since a `Map` keeps insertion order, when its size goes over 50, delete the first key; mark this with `// shortcut: cap 50 pending turns, fine for one call; revisit if one worker process serves long multi-call sessions`. When a turn completes, remove it from the map and push `totalMs` onto a `number[]` that `summary()` reads. Percentile is nearest-rank: sort a copy, then take index `ceil(p/100 * n) - 1`.

- [ ] **Step 5: Run the tests to make sure they pass.** Run `pnpm test && pnpm typecheck`. Expected: 6 passed, no type errors.

---

### Task 2: Agent worker

**Files:**
- Create: `agent/src/prompt.ts`, `agent/src/main.ts`, `agent/.env.example`

**Interfaces:**
- Consumes: `TurnLatencyTracker` from Task 1.
- Produces: a running worker that registers with LiveKit Cloud and joins every new room in the project. `prompt.ts` exports `INSTRUCTIONS: string` and `GREETING: string`. M2 replaces these with the demo agenda.

- [ ] **Step 1: Write `prompt.ts`.** `INSTRUCTIONS`: "You are a product demo guide on a live voice call. Speak in short sentences, at most two per reply. No markdown, lists or emoji; everything you say is spoken aloud. If the user interrupts, answer what they asked and stop." `GREETING`: "Hi, I'm your demo guide. I can walk you through the product in about five minutes. What do you care about most?" The greeting is fixed text spoken with `say()`, so it plays instantly and is the same every call. That matters in M2, where the agenda is spoken first.

- [ ] **Step 2: Write `main.ts`** following the SDK's own pattern:
  - At the top, for each of `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`: if it is missing, `throw new Error(\`missing env ${name}; copy .env.example to .env.local\`)`.
  - `export default defineAgent({ entry: async (ctx: JobContext) => { … } })` containing:
    - `const session = new voice.AgentSession({ stt: 'deepgram/nova-3', llm: 'openai/gpt-4.1-mini', tts: 'cartesia/sonic-3' })`. Leave VAD and turn handling at the defaults (Silero is auto-provisioned).
    - `const tracker = new TurnLatencyTracker()`, then `session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => { const t = tracker.add(ev.metrics); if (t) console.log(\`turn ${t.speechId} eou=${t.eouMs} llm=${t.llmTtftMs} tts=${t.ttsTtfbMs} total=${t.totalMs}ms\`) })`.
    - `ctx.addShutdownCallback(async () => console.log('latency summary', tracker.summary()))`.
    - `await session.start({ agent: new voice.Agent({ instructions: INSTRUCTIONS }), room: ctx.room })`, then `await ctx.connect()`, then `session.say(GREETING)`.
  - At the bottom: `cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }))`.

- [ ] **Step 3: Check that it fails fast with no env.** Run `cd agent && node src/main.ts dev` with no `.env.local`. Expected: it exits with `missing env LIVEKIT_URL; copy .env.example to .env.local`.

- [ ] **Step 4: Check that it registers.** Copy `.env.example` to `.env.local` with the real values, then run `pnpm dev`. Expected: the log shows the worker registered, with no errors. If the worker's child process fails to load the `.ts` file, add `tsx` as a dev dependency and run `tsx src/main.ts dev` instead. Make that change only if the error actually happens.

- [ ] **Step 5: Run typecheck and tests.** Run `pnpm typecheck && pnpm test`. Expected: clean.

---

### Task 3: Web page

**Files:**
- Create: `web/` via `pnpm create next-app@16 web --ts --app --eslint --no-tailwind --no-src-dir --import-alias "@/*"`. Delete the template's demo content.
- Create: `web/app/api/token/route.ts`, `web/app/call.tsx`, `web/.env.example`
- Modify: `web/app/page.tsx`

**Interfaces:**
- Consumes: the env vars, and the agent auto-joining every new room (Task 2).
- Produces: `GET /api/token` → `200 { serverUrl: string, token: string }` for room `demo-<random>`, identity `user-<random>`, with a 10-minute TTL. If env is missing it returns `500 { error: "missing env <NAME>" }`.

- [ ] **Step 1: Write the token route.** Install `livekit-server-sdk livekit-client @livekit/components-react`. In the route: check env the same way as the agent, then `new AccessToken(key, secret, { identity, ttl: '10m' })`, then `addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true })`, then `await toJwt()`. Add `export const dynamic = 'force-dynamic'` so every request gets a new room. Mark it `// shortcut: unauthenticated token minting, fine on localhost; add auth before any public deploy`.

- [ ] **Step 2: Check the route.** Run `pnpm dev`, then `curl -s localhost:3000/api/token | head -c 120`. Expected: JSON with `serverUrl` and a `token` that starts with `eyJ`. With `.env.local` renamed, expected: 500 with `missing env LIVEKIT_URL`.

- [ ] **Step 3: Build the page.** `page.tsx` (client) shows a Start button. On click it fetches `/api/token` and renders `<LiveKitRoom serverUrl token connect audio video={false} onDisconnected={reset} onMediaDeviceFailure={() => setError('Microphone blocked — allow it in the browser and retry')}>` with `<Call />` and `<RoomAudioRenderer />` inside. `call.tsx` uses `useVoiceAssistant()` and shows its `state` as text. The state values are `connecting`, `initializing`, `listening`, `thinking` and `speaking`. Map `connecting` and `disconnected` to "waiting for agent…". It also has a Hang up button that disconnects the room. Plain CSS, no styling work in M1.

- [ ] **Step 4: Run the build.** Run `pnpm build`. Expected: compiles with no type or lint errors.

---

### Task 4: End-to-end call check and commit

**Files:** none new. This is verification. Fix anything it turns up in the file it belongs to.

- [ ] **Step 1: Run both apps.** Run `agent: pnpm dev` and `web: pnpm dev`, then open localhost:3000 in Chrome and click Start.
- [ ] **Step 2: Call checklist.** Each line passes or fails:
  - The greeting plays within about 2 s of the state going to `listening`.
  - Ask "what can you show me?" and get a spoken reply of at most two sentences.
  - **Barge-in:** while the agent is talking, say "wait, stop". It stops within about 300 ms and answers the interruption.
  - The agent terminal prints one `turn … total=…ms` line per reply turn and none for the greeting. If no turn lines ever appear, the three metrics are not sharing a `speechId`. In that case, log the raw `ev.metrics` to see which field links them, and fix `latency.ts` and its tests.
  - Hang up, and the agent log prints `latency summary { turns, p50Ms, p95Ms }`.
  - Stop the agent worker, click Start again, and the page shows "waiting for agent…".
  - Block the microphone in Chrome site settings, click Start, and the page shows the "Microphone blocked" message.
- [ ] **Step 3: Record the numbers.** Write the p50 and p95 from three short calls into `docs/brainstorm-notes.md` under a new "M1 results" heading. These are the baseline that the M2 work is measured against.
- [ ] **Step 4: Review, then make one commit.** Run `/code-review`, then `/thermo-nuclear-code-quality-review`, and fix what they find. Then:

```bash
git add .gitignore agent web docs
git commit -m "M1: voice agent running end to end (LiveKit Agents + Next.js), per-turn latency logging"
```

---

## Out of scope for M1 (named so nobody adds them)

Avatar or face, screen share or browser control, agenda and chapter rail, pause-on-interrupt for the screen, transcript trimming at word timestamps, Postgres transcripts, Redis, a UI latency panel, the LiveKit turn-detector model, deployment, auth. Those are M2 and later, once the demo product is chosen (open decision in `brainstorm-notes.md`).
