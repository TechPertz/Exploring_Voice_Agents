import { type Tagger, voice } from '@livekit/agents';
import { GOODBYE, STILL_THERE } from './prompt.ts';

const E = voice.AgentSessionEventTypes;

// The SDK fires 'away' once and stays 'away' until the user speaks, so the second silence is our own timer:
// the check-in question plays, then about 15 s of silence.
export const CHECK_IN_WAIT_MS = 20_000;

// Ends calls nobody is on and calls that run too long, politely and exactly once.
// The SDK marks the user 'away' after 15 s of mutual silence (userAwayTimeout).
export function guardCall(session: voice.AgentSession, maxCallMs: number, tagger: Tagger): void {
  let awayTimer: ReturnType<typeof setTimeout> | undefined;
  let done = false;

  const end = async (reason: keyof typeof GOODBYE) => {
    if (done) return;
    done = true;
    // Set before the goodbye: a buyer who closes the page during it must not turn this into a success.
    tagger.fail(reason);
    clearTimeout(timer);
    clearTimeout(awayTimer);
    try {
      await session.say(GOODBYE[reason], { allowInterruptions: false }).waitForPlayout();
    } catch {
      // A goodbye that cannot be spoken (TTS down, session closing) must not keep the call open.
    }
    session.shutdown({ reason });
  };

  const timer = setTimeout(() => void end('max_duration'), maxCallMs);
  session.on(E.Close, () => {
    done = true;
    clearTimeout(timer);
    clearTimeout(awayTimer);
  });
  session.on(E.UserStateChanged, ({ newState }) => {
    if (newState !== 'away') {
      // Any sign of the user (speaking, or back to listening via a transcript) cancels the check-in.
      clearTimeout(awayTimer);
      awayTimer = undefined;
      return;
    }
    if (done || awayTimer) return;
    session.generateReply({ instructions: STILL_THERE });
    awayTimer = setTimeout(() => void end('user_away'), CHECK_IN_WAIT_MS);
  });
}
