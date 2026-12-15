import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { type ChatMessage, voice } from '@livekit/agents';
import { SLOW_TURN_MS, observeCall, percentile, turnLatency } from './telemetry.ts';

const E = voice.AgentSessionEventTypes;
const msg = (role: string, metrics: Record<string, number>, interrupted = false) =>
  ({ type: 'message', role, metrics, interrupted }) as unknown as ChatMessage;

function setup() {
  const session = new EventEmitter();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let t = 1_000;
  observeCall(session as unknown as voice.AgentSession, logger, () => t);
  return { session, logger, advance: (ms: number) => (t += ms) };
}
const summaryOf = (logger: ReturnType<typeof setup>['logger']) =>
  logger.info.mock.calls.find(([, m]) => m === 'call summary')?.[0];

test('reads the SDK-measured latency of an assistant reply, in ms', () => {
  const m = msg('assistant', { e2eLatency: 0.8123, endOfTurnDelay: 0.3, llmNodeTtft: 0.25, ttsNodeTtfb: 0.12 });
  expect(turnLatency(m)).toEqual({ e2eMs: 812, eouMs: 300, llmTtftMs: 250, ttsTtfbMs: 120 });
});

test('ignores user messages, handoffs and replies with no e2e latency (the say() greeting)', () => {
  expect(turnLatency(msg('user', { e2eLatency: 1 }))).toBeUndefined();
  expect(turnLatency(msg('assistant', { ttsNodeTtfb: 0.1 }))).toBeUndefined();
  expect(turnLatency({ type: 'agent_handoff' } as unknown as ChatMessage)).toBeUndefined();
});

test('percentile is nearest-rank', () => {
  const v = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  expect(percentile(v, 50)).toBe(500);
  expect(percentile(v, 95)).toBe(1000);
  expect(percentile([], 50)).toBe(0);
});

test('logs each turn, warns on slow turns, and summarizes the call on close', () => {
  const { session, logger, advance } = setup();
  session.emit(E.ConversationItemAdded, { item: msg('assistant', { e2eLatency: 0.4 }) });
  session.emit(E.ConversationItemAdded, { item: msg('assistant', { e2eLatency: (SLOW_TURN_MS + 100) / 1000 }, true) });
  session.emit(E.ConversationItemAdded, { item: msg('assistant', {}, true) }); // interrupted say(), no latency
  session.emit(E.AgentFalseInterruption, { resumed: true });
  session.emit(E.UserTranscriptionTimeout, { speechDuration: 800 });
  session.emit(E.Error, { error: { type: 'llm_error', label: 'openai', recoverable: true, error: new Error('429') } });
  session.emit(E.SessionUsageUpdated, { usage: { modelUsage: [{ type: 'tts_usage', charactersCount: 42 }] } });
  advance(65_000);
  session.emit(E.Close, { reason: 'participant_disconnected', error: null });

  expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ e2eMs: 400 }), 'turn');
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ e2eMs: SLOW_TURN_MS + 100 }), 'slow turn');
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ source: 'llm_error', recoverable: true, err: '429' }), 'provider error');
  expect(summaryOf(logger)).toEqual({
    turns: 2, p50Ms: 400, p95Ms: SLOW_TURN_MS + 100, maxMs: SLOW_TURN_MS + 100, slowTurns: 1,
    interrupted: 2, falseInterruptions: 1, transcriptionTimeouts: 1, errors: 1,
    closeReason: 'participant_disconnected', durationS: 65,
    usage: [{ type: 'tts_usage', charactersCount: 42 }],
  });
});

test('an unrecoverable error and an error close are logged as errors', () => {
  const { session, logger } = setup();
  const error = { type: 'tts_error', label: 'cartesia', recoverable: false, error: new Error('down') };
  session.emit(E.Error, { error });
  session.emit(E.Close, { reason: 'error', error });
  expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ source: 'tts_error', recoverable: false }), 'provider error');
  expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ reason: 'error', err: 'down' }), 'session closed with error');
  expect(summaryOf(logger)).toMatchObject({ turns: 0, errors: 1, closeReason: 'error' });
});
