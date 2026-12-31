# Reliability, latency and visibility

How the M1 agent fails, what the buyer experiences, what handles it, and how we see it.
Rule: use the SDK's built-in behavior where it exists, and spend our own code on what it doesn't cover: seeing what happened, and the call lifecycle.

## Failure modes

| What breaks | Buyer experiences | Handled by | How we see it |
|---|---|---|---|
| LLM provider slow or down | silence after they speak | `callChain`: `llm.FallbackAdapter`, OpenRouter model → OpenRouter model. No first token in 2 s moves the turn to the fallback; a 4 s gap mid-reply cuts the reply off | `llm stall` log (mid-reply); `error` log with `recoverable`, source |
| STT/TTS provider down | silence / no voice | LiveKit Inference gateway's default server-side fallback | `error` log; session closes after 3 unrecoverable errors (SDK default) |
| Speech heard but STT returns nothing | agent ignores them | — (counted, so a broken STT shows up as a number, not a vibe) | `transcriptionTimeouts` in call summary |
| "uh-huh" / cough while agent talks | agent stops mid-sentence | SDK default: adaptive interruption + backchannel suppression; resumes after a false interruption | `falseInterruptions` in summary |
| Real barge-in | agent must stop fast | SDK default | `interrupted` turns in summary |
| Buyer goes quiet / walks away | call runs forever, costs money | `guardCall`: after 15 s silence ask "still there?"; no reply within 20 s says goodbye and closes the session | `closeReason: user_away` |
| Call never ends | cost, stuck job | `guardCall`: 15 min cap, wraps up politely | `closeReason: max_duration` |
| Agent worker down / at capacity | "waiting for agent…" forever | web: 15 s join timeout → "No agent available, try again" | page error |
| Session dies mid-call (3 unrecoverable provider errors, crash) | dead air, UI still says "listening" | agent: any session close ends the job so the agent leaves the room; web: agent left → "The agent ended the call" | `session closed with error` log; `closeReason` in summary |
| Network blip | audio drops | livekit-client auto-reconnect | page shows "reconnecting…" |
| Mic blocked / bad keys / server down | nothing happens | web error messages | page error |

## Latency

- **Budget:** River says "under 1s". We log every turn's end-to-end (user stopped speaking → agent audio starts, measured by the SDK) with its stage breakdown, and warn on any turn over 1500 ms so slow turns are findable, not averaged away.
- **Already on:** preemptive generation (LLM and TTS start on the final transcript before end-of-turn is decided), VAD loaded before the call, streaming TTS, fixed greeting via `say()`, non-reasoning LLM, ≤2-sentence replies.
- **Tune only against a baseline, one knob at a time:** endpointing `minDelay` (default 500 ms is the largest fixed cost) or `mode: 'dynamic'`; STT `deepgram/flux-general-en` (built-in end-of-turn); LLM choice; worker region next to the LiveKit Cloud region.

## Visibility

One structured JSON log line per notable event (turn, slow turn, error, false interruption, STT timeout), and one `call summary` line per call:
turns, p50/p95/max e2e, slow turns, interruptions, false interruptions, STT timeouts, errors, close reason, duration, model usage (tokens, characters, audio seconds → cost per call).

The summary line is the shape of the future Postgres `calls` row.

## Not built yet (next, in order)

1. Persist call summaries to Postgres; dashboards on p95 and error rate.
2. OpenTelemetry export (`enableOtelLogging` exists in the SDK) and LiveKit Cloud agent observability.
3. Alerting: p95 over budget, error rate, `user_away` rate (prompt problem), STT timeouts (provider problem).
4. Load test: N concurrent simulated callers; watch worker CPU, `loadThreshold`, job memory.
5. Token route auth before any public deploy.
