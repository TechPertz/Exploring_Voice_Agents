import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Tagger, voice } from '@livekit/agents';
import { CHECK_IN_WAIT_MS, guardCall } from './guards.ts';
import { GOODBYE, STILL_THERE } from './prompt.ts';
import { observeCall } from './telemetry.ts';

const E = voice.AgentSessionEventTypes;
const MAX_MS = 60_000;

function setup() {
  const session = Object.assign(new EventEmitter(), {
    say: vi.fn(() => ({ waitForPlayout: () => Promise.resolve() })),
    generateReply: vi.fn(),
    shutdown: vi.fn(),
  });
  const tagger = new Tagger();
  guardCall(session as unknown as voice.AgentSession, MAX_MS, tagger);
  const user = (newState: string) => session.emit(E.UserStateChanged, { newState });
  const ended = () => session.shutdown.mock.calls.map(([o]) => o.reason);
  return { session, tagger, ended, user };
}

// A goodbye that never finishes playing, so the call stays in the window before shutdown().
const keepGoodbyePlaying = (session: ReturnType<typeof setup>['session']) =>
  session.say.mockImplementation(() => ({ waitForPlayout: () => new Promise<void>(() => {}) }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('first silence: asks if they are still there; does not end the call', () => {
  const { session, ended, user } = setup();
  user('away');
  expect(session.generateReply).toHaveBeenCalledWith({ instructions: STILL_THERE });
  expect(ended()).toEqual([]);
});

test('silence after the check-in: says goodbye, then closes the session as user_away', async () => {
  const { session, ended, user } = setup();
  user('away'); // the SDK does not fire 'away' again while the user stays away
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);
  expect(session.say).toHaveBeenCalledWith(GOODBYE.user_away, { allowInterruptions: false });
  expect(ended()).toEqual(['user_away']);
});

test('speaking after a check-in resets it', async () => {
  const { session, ended, user } = setup();
  user('away'); user('speaking'); user('listening');
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);
  user('away');
  expect(session.generateReply).toHaveBeenCalledTimes(2);
  expect(ended()).toEqual([]);
});

test('returning via a transcript alone (away -> listening) also resets the check-in', async () => {
  const { session, ended, user } = setup();
  user('away'); user('listening'); user('away');
  expect(session.generateReply).toHaveBeenCalledTimes(2);
  expect(ended()).toEqual([]);
});

test('max duration: wraps up and ends the call once, even if silence also fires', async () => {
  const { session, ended, user } = setup();
  await vi.advanceTimersByTimeAsync(MAX_MS);
  user('away');
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);
  expect(session.say).toHaveBeenCalledTimes(1);
  expect(ended()).toEqual(['max_duration']);
});

test('still ends the call if the goodbye cannot be spoken (TTS down)', async () => {
  const { session, ended, user } = setup();
  session.say.mockImplementation(() => ({ waitForPlayout: () => Promise.reject(new Error('tts down')) }));
  user('away');
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);
  expect(ended()).toEqual(['user_away']);
});

test('once the session closes for any reason, the guards stand down', async () => {
  const { session, ended, user } = setup();
  session.emit(E.Close, { reason: 'participant_disconnected' });
  user('away');
  await vi.advanceTimersByTimeAsync(MAX_MS);
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(ended()).toEqual([]);
});

test('still ends the call if say() throws because the session is already closing', async () => {
  const { session, ended, user } = setup();
  session.say.mockImplementation(() => { throw new Error('session closing'); });
  user('away');
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);
  expect(ended()).toEqual(['user_away']);
});

test('at the duration cap the call is already lk.fail max_duration while the goodbye is still playing', async () => {
  const { session, tagger, ended } = setup();
  keepGoodbyePlaying(session);
  await vi.advanceTimersByTimeAsync(MAX_MS - 1);
  expect(tagger.tags).toEqual(new Set());
  await vi.advanceTimersByTimeAsync(1);

  expect(session.say).toHaveBeenCalledWith(GOODBYE.max_duration, { allowInterruptions: false });
  expect(ended()).toEqual([]);
  expect(tagger.tags).toEqual(new Set(['lk.fail']));
  expect(tagger.outcomeReason).toBe('max_duration');
});

test('after silence the call is already lk.fail user_away while the goodbye is still playing', async () => {
  const { session, tagger, ended, user } = setup();
  keepGoodbyePlaying(session);
  user('away');
  expect(tagger.tags).toEqual(new Set()); // the check-in alone is not a failure
  await vi.advanceTimersByTimeAsync(CHECK_IN_WAIT_MS);

  expect(session.say).toHaveBeenCalledWith(GOODBYE.user_away, { allowInterruptions: false });
  expect(ended()).toEqual([]);
  expect(tagger.tags).toEqual(new Set(['lk.fail']));
  expect(tagger.outcomeReason).toBe('user_away');
});

test('with observeCall and guardCall on one session, the buyer closing the page during the cap goodbye leaves it lk.fail max_duration', async () => {
  const { session, tagger, ended } = setup();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  observeCall(session as unknown as voice.AgentSession, logger, tagger);
  keepGoodbyePlaying(session);
  await vi.advanceTimersByTimeAsync(MAX_MS);
  expect(session.say).toHaveBeenCalledWith(GOODBYE.max_duration, { allowInterruptions: false });
  expect(ended()).toEqual([]);
  session.emit(E.Close, voice.createCloseEvent(voice.CloseReason.PARTICIPANT_DISCONNECTED));

  expect(tagger.tags).toEqual(new Set(['lk.fail']));
  expect(tagger.outcomeReason).toBe('max_duration');
});
