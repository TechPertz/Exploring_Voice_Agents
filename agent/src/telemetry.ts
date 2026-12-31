import { type AgentHandoffItem, type AgentSessionUsage, type ChatMessage, type Tagger, voice } from '@livekit/agents';
import { CALL_MAX_PRICE } from './models.ts';
import { recordSpend } from './spend.ts';

export type TurnLatency = { e2eMs: number; eouMs?: number; llmTtftMs?: number; ttsTtfbMs?: number };
type LogFn = (obj: object, msg: string) => void;
export type Logger = { info: LogFn; warn: LogFn; error: LogFn };

// River promises "under 1s"; anything past this is worth a look, not an average.
export const SLOW_TURN_MS = 1500;

const E = voice.AgentSessionEventTypes;
// Most SDK errors wrap the cause in `.error`; interruption-detection errors are the Error itself.
const message = (e: voice.ErrorEvent['error']) => ('error' in e ? e.error.message : e.message);
const ms = (s: number | undefined) => (s === undefined ? undefined : Math.round(s * 1000));

// The SDK measures the end-of-turn wait on the user's message and the rest on the reply. e2e = user stopped speaking → agent audio started.
// Stages overlap (preemptive generation starts the LLM before end-of-turn), so they don't sum to e2e.
export function turnLatency(item: ChatMessage | AgentHandoffItem, eouDelayS?: number): TurnLatency | undefined {
  if (item.type !== 'message' || item.role !== 'assistant') return;
  const m = item.metrics;
  if (m.e2eLatency === undefined) return;
  return { e2eMs: Math.round(m.e2eLatency * 1000), eouMs: ms(eouDelayS), llmTtftMs: ms(m.llmNodeTtft), ttsTtfbMs: ms(m.ttsNodeTtfb) };
}

// Nearest-rank percentile; 0 for an empty list.
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

// One structured log line per notable event, and one `call summary` line when the session closes.
export function observeCall(session: voice.AgentSession, logger: Logger, tagger: Tagger, now = Date.now): void {
  const startedAt = now();
  const e2eMs: number[] = [];
  const counts = { interrupted: 0, falseInterruptions: 0, transcriptionTimeouts: 0, errors: 0 };
  let usage: AgentSessionUsage['modelUsage'] = [];
  // Keyed by when the user stopped speaking: a newer user message can arrive before an older reply.
  const eouByStop = new Map<number, number | undefined>();

  session.on(E.ConversationItemAdded, ({ item }) => {
    if (item.type === 'message' && item.role === 'assistant' && item.interrupted) counts.interrupted++;
    const m = item.type === 'message' ? item.metrics : undefined;
    if (item.type === 'message' && item.role === 'user' && m?.stoppedSpeakingAt !== undefined) eouByStop.set(m.stoppedSpeakingAt, m.endOfTurnDelay);
    // The SDK computes e2eLatency as reply start minus user stop, so this gives back that exact stop time.
    const stoppedAt = m?.startedSpeakingAt !== undefined && m.e2eLatency !== undefined ? m.startedSpeakingAt - m.e2eLatency : undefined;
    const t = turnLatency(item, stoppedAt === undefined ? undefined : eouByStop.get(stoppedAt));
    if (!t) return;
    e2eMs.push(t.e2eMs);
    logger.info(t, 'turn');
    if (t.e2eMs > SLOW_TURN_MS) {
      logger.warn(t, 'slow turn');
      tagger.add('slow_turn');
    }
  });
  session.on(E.AgentFalseInterruption, ({ resumed }) => {
    counts.falseInterruptions++;
    logger.info({ resumed }, 'false interruption');
  });
  session.on(E.UserTranscriptionTimeout, ({ speechDuration }) => {
    counts.transcriptionTimeouts++;
    tagger.add('stt_no_text');
    logger.warn({ speechDuration }, 'heard speech but STT returned no transcript');
  });
  session.on(E.Error, ({ error }) => {
    counts.errors++;
    tagger.add('provider_error');
    const fields = { source: error.type, label: error.label, recoverable: error.recoverable, err: message(error) };
    logger[error.recoverable ? 'warn' : 'error'](fields, 'provider error');
  });
  session.on(E.SessionUsageUpdated, (ev) => (usage = ev.usage.modelUsage));
  session.on(E.Close, ({ reason, error }) => {
    if (error) logger.error({ reason, err: message(error) }, 'session closed with error');
    // A guard that hung up has already set the outcome; keep its reason.
    if (!tagger.outcomeReason) tagger[reason === voice.CloseReason.PARTICIPANT_DISCONNECTED ? 'success' : 'fail'](reason);
    logger.info(
      {
        turns: e2eMs.length,
        p50Ms: percentile(e2eMs, 50),
        p95Ms: percentile(e2eMs, 95),
        maxMs: Math.max(0, ...e2eMs),
        slowTurns: e2eMs.filter((v) => v > SLOW_TURN_MS).length,
        ...counts,
        closeReason: reason,
        durationS: Math.round((now() - startedAt) / 1000),
        usage,
      },
      'call summary',
    );
    // The call's OpenRouter cost for the spend ledger. The SDK counts tokens and no cost, so it is the ceiling price.
    const llmUsage = usage.flatMap((u) => (u.type === 'llm_usage' ? [u] : []));
    if (llmUsage.length) {
      const costUsd = llmUsage.reduce(
        (sum, u) => sum + ((u.inputTokens ?? 0) * CALL_MAX_PRICE.prompt + (u.outputTokens ?? 0) * CALL_MAX_PRICE.completion) / 1e6,
        0,
      );
      recordSpend({ script: 'main.ts', model: llmUsage.map((u) => u.model).join(', '), costUsd });
    }
  });
}
