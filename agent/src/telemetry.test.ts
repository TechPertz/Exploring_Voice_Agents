import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { type ChatMessage, Tagger, voice } from '@livekit/agents';
import { SLOW_TURN_MS, observeCall, percentile, turnLatency } from './telemetry.ts';

// Closing a call records what it spent: here to a throwaway ledger, never the real one.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-telemetry-${process.pid}.jsonl`);

const E = voice.AgentSessionEventTypes;
const msg = (role: string, metrics: Record<string, number>, interrupted = false) =>
  ({ type: 'message', role, metrics, interrupted }) as unknown as ChatMessage;

function setup() {
  const session = new EventEmitter();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const tagger = new Tagger();
  let t = 1_000;
  observeCall(session as unknown as voice.AgentSession, logger, tagger, () => t);
  return { session, logger, tagger, advance: (ms: number) => (t += ms) };
}
const summaryOf = (logger: ReturnType<typeof setup>['logger']) =>
  logger.info.mock.calls.find(([, m]) => m === 'call summary')?.[0];

test('reads the SDK-measured latency of an assistant reply, in ms', () => {
  const m = msg('assistant', { e2eLatency: 0.8123, llmNodeTtft: 0.25, ttsNodeTtfb: 0.12 });
  expect(turnLatency(m, 0.3)).toEqual({ e2eMs: 812, eouMs: 300, llmTtftMs: 250, ttsTtfbMs: 120 });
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

// As the SDK builds it: epoch seconds, and e2eLatency = reply.startedSpeakingAt - user.stoppedSpeakingAt.
const reply = (stoppedSpeakingAt: number, startedSpeakingAt: number) =>
  msg('assistant', { startedSpeakingAt, e2eLatency: startedSpeakingAt - stoppedSpeakingAt });

test("a reply's turn log carries the endOfTurnDelay of the user message before it", () => {
  const { session, logger } = setup();
  const stopped = 1_797_400_000_123 / 1000;
  session.emit(E.ConversationItemAdded, { item: msg('user', { stoppedSpeakingAt: stopped, endOfTurnDelay: 0.3 }) });
  session.emit(E.ConversationItemAdded, { item: reply(stopped, 1_797_400_000_523 / 1000) });

  expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ e2eMs: 400, eouMs: 300 }), 'turn');
});

test('a later user message without endOfTurnDelay does not reuse the earlier wait', () => {
  const { session, logger } = setup();
  const stopped = 1_797_400_000_123 / 1000;
  session.emit(E.ConversationItemAdded, { item: msg('user', { stoppedSpeakingAt: stopped, endOfTurnDelay: 0.3 }) });
  session.emit(E.ConversationItemAdded, { item: reply(stopped, 1_797_400_000_523 / 1000) });
  session.emit(E.ConversationItemAdded, { item: msg('user', {}) });
  session.emit(E.ConversationItemAdded, { item: reply(1_797_400_007_257 / 1000, 1_797_400_007_757 / 1000) });

  const turns = logger.info.mock.calls.filter(([, m]) => m === 'turn').map(([fields]) => fields);
  expect(turns).toHaveLength(2);
  expect(turns[1]).toMatchObject({ e2eMs: 500 });
  expect(turns[1].eouMs).toBeUndefined();
});

test.each<[string, Record<string, number>]>([
  ['with its own timing', { stoppedSpeakingAt: 1_797_400_003_641 / 1000, endOfTurnDelay: 1.1 }],
  ['with no timing', {}],
])("a newer user message %s, arriving before an older reply, does not replace that reply's wait", (_, newer) => {
  const { session, logger } = setup();
  const stopped = 1_797_400_000_123 / 1000;
  session.emit(E.ConversationItemAdded, { item: msg('user', { stoppedSpeakingAt: stopped, endOfTurnDelay: 0.3 }) });
  session.emit(E.ConversationItemAdded, { item: msg('user', newer) });
  session.emit(E.ConversationItemAdded, { item: reply(stopped, 1_797_400_002_833 / 1000) });

  const turns = logger.info.mock.calls.filter(([, m]) => m === 'turn').map(([fields]) => fields);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ e2eMs: 2710, eouMs: 300 });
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

test('close with participant_disconnected tags the call lk.success with that reason', () => {
  const { session, tagger } = setup();
  session.emit(E.Close, voice.createCloseEvent(voice.CloseReason.PARTICIPANT_DISCONNECTED));

  expect(tagger.tags).toEqual(new Set(['lk.success']));
  expect(tagger.outcomeReason).toBe('participant_disconnected');
});

// user_away and max_duration are the guard's own shutdown reasons; the others are the SDK's.
test.each<voice.ShutdownReason>(['user_away', 'max_duration', voice.CloseReason.ERROR, voice.CloseReason.JOB_SHUTDOWN])(
  'close with %s tags the call lk.fail with that reason',
  (reason) => {
    const { session, tagger } = setup();
    const error =
      reason === voice.CloseReason.ERROR
        ? ({ type: 'tts_error', label: 'cartesia', recoverable: false, error: new Error('down') } as unknown as voice.CloseEvent['error'])
        : null;
    session.emit(E.Close, voice.createCloseEvent(reason, error));

    expect(tagger.tags).toEqual(new Set(['lk.fail']));
    expect(tagger.outcomeReason).toBe(reason);
  },
);

test('a turn of exactly SLOW_TURN_MS adds no tag; one over it adds slow_turn', () => {
  const { session, tagger } = setup();
  session.emit(E.ConversationItemAdded, { item: msg('assistant', { e2eLatency: SLOW_TURN_MS / 1000 }) });
  expect(tagger.tags).toEqual(new Set());

  session.emit(E.ConversationItemAdded, { item: msg('assistant', { e2eLatency: (SLOW_TURN_MS + 1) / 1000 }) });
  expect(tagger.tags).toEqual(new Set(['slow_turn']));
});

test('a transcription timeout adds stt_no_text', () => {
  const { session, tagger } = setup();
  session.emit(E.UserTranscriptionTimeout, voice.createUserTranscriptionTimeoutEvent({ speechDuration: 800, vadSpeechStartedAt: 1_797_400_000_123 }));

  expect(tagger.tags).toEqual(new Set(['stt_no_text']));
});

test('a recovered provider error adds provider_error and the call is still lk.success', () => {
  const { session, tagger } = setup();
  session.emit(E.Error, voice.createErrorEvent({ type: 'llm_error', timestamp: 1_797_400_000_123, label: 'openai', error: new Error('429'), recoverable: true }));
  session.emit(E.Close, voice.createCloseEvent(voice.CloseReason.PARTICIPANT_DISCONNECTED));

  expect(tagger.tags).toEqual(new Set(['provider_error', 'lk.success']));
  expect(tagger.outcomeReason).toBe('participant_disconnected');
});

test('a clean call (one fast turn, then participant_disconnected) has exactly the tag lk.success', () => {
  const { session, tagger } = setup();
  session.emit(E.ConversationItemAdded, { item: msg('assistant', { e2eLatency: 0.4 }) });
  session.emit(E.Close, voice.createCloseEvent(voice.CloseReason.PARTICIPANT_DISCONNECTED));

  expect(tagger.tags).toEqual(new Set(['lk.success']));
});
