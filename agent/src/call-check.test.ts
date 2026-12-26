import { type ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, test } from 'vitest';

// Loaded inside each test, so each one fails on its own.
const callCheck = () => import('./call-check.ts');

// rtc-node hands over the agent's audio as 16-bit mono PCM, 48 kHz unless asked otherwise.
const RATE = 48_000;
type Part = [kind: 'tone' | 'silence' | 'hiss', ms: number];

// tone: speech-loud. silence: digital zero. hiss: the faint noise a real track carries between words.
function pcm(rate: number, ...parts: Part[]): Int16Array {
  const samples: number[] = [];
  for (const [kind, ms] of parts) {
    for (let i = 0; i < (ms * rate) / 1000; i++) {
      if (kind === 'tone') samples.push(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)));
      else samples.push(kind === 'hiss' ? (i % 7) * 10 - 30 : 0);
    }
  }
  return Int16Array.from(samples);
}

// Turn edges are right to within 30 ms, however the audio is framed.
function expectTurns(turns: { startMs: number; endMs: number }[], expected: [number, number][]) {
  expect(turns).toHaveLength(expected.length);
  expected.forEach(([startMs, endMs], i) => {
    expect(Math.abs(turns[i]!.startMs - startMs)).toBeLessThanOrEqual(30);
    expect(Math.abs(turns[i]!.endMs - endMs)).toBeLessThanOrEqual(30);
  });
}

describe("cutTurns() cuts the agent's audio at 500 ms of silence", () => {
  test('tone, silence, tone is two turns, timed from the start of the audio', async () => {
    const { cutTurns } = await callCheck();
    const audio = pcm(RATE, ['silence', 400], ['tone', 1000], ['silence', 800], ['tone', 500]);

    expectTurns(cutTurns(audio, RATE), [
      [400, 1400],
      [2200, 2700],
    ]);
  });

  test('a short pause stays inside a turn, a longer one ends it', async () => {
    const { cutTurns } = await callCheck();
    const audio = pcm(RATE, ['tone', 500], ['silence', 400], ['tone', 500], ['silence', 600], ['tone', 500], ['silence', 900]);

    expectTurns(cutTurns(audio, RATE), [
      [0, 1400],
      [2000, 2500],
    ]);
  });

  test('faint noise is silence, and the times follow the sample rate', async () => {
    const { cutTurns } = await callCheck();
    const audio = pcm(16_000, ['hiss', 700], ['tone', 600], ['hiss', 700], ['tone', 300], ['hiss', 700]);

    expectTurns(cutTurns(audio, 16_000), [
      [700, 1300],
      [2000, 2300],
    ]);
    expect(cutTurns(pcm(16_000, ['hiss', 2000]), 16_000)).toEqual([]);
    expect(cutTurns(new Int16Array(0), 16_000)).toEqual([]);
  });
});

describe('recorder() puts the agent audio on the call clock', () => {
  test('a frame handled late does not push the later audio back', async () => {
    const { recorder, cutTurns } = await callCheck();
    const heard = new Int16Array(22 * 16_000);
    const record = recorder(heard);
    // 10 ms frames without a break; the event loop stalls from 5 s to 5.5 s and then takes the backlog at once.
    for (let atMs = 0; atMs < 21_000; atMs += 10) {
      const frame = new Int16Array(160).fill(atMs >= 20_000 ? 8000 : 0);
      record.add(frame, atMs >= 5000 && atMs < 5500 ? 5500 : atMs + 10);
    }

    expectTurns(cutTurns(heard.subarray(0, record.length()), 16_000), [[20_000, 21_000]]);
  });
});

describe("replyMs() is the time from the end of the caller's audio to the agent's next audio", () => {
  test('measured on turns cut from tone, silence, tone', async () => {
    const { cutTurns, replyMs } = await callCheck();
    // The agent's greeting, then its reply starting at 3000 ms; the caller stopped at 2100 ms.
    const turns = cutTurns(pcm(RATE, ['tone', 800], ['silence', 2200], ['tone', 500]), RATE);

    expect(Math.abs(replyMs(2100, turns)! - 900)).toBeLessThanOrEqual(30);
  });

  test('audio already playing is not the reply; no later audio means no reply', async () => {
    const { replyMs } = await callCheck();
    const turns = [
      { startMs: 0, endMs: 800 },
      { startMs: 1500, endMs: 2600 }, // still playing when the caller stops at 2000
      { startMs: 3500, endMs: 4000 },
      { startMs: 6000, endMs: 7000 },
    ];

    expect(replyMs(2000, turns)).toBe(1500);
    expect(replyMs(7500, turns)).toBeUndefined();
    expect(replyMs(2000, [])).toBeUndefined();
  });
});

describe('the step checks', () => {
  test('(1) the greeting is heard within 5 s', async () => {
    const { greetingOk } = await callCheck();

    expect(greetingOk(900)).toBe(true);
    expect(greetingOk(5000)).toBe(true);
    expect(greetingOk(5001)).toBe(false);
    expect(greetingOk(undefined)).toBe(false); // nothing was heard
  });

  test('(2) the reply to the first question mentions editing', async () => {
    const { editOk } = await callCheck();

    expect(editOk('Wikipedia is a free encyclopedia. To edit a page, open the sandbox in edit mode.')).toBe(true);
    expect(editOk('Editing starts on the sandbox page.')).toBe(true);
    expect(editOk("I haven't learned that yet.")).toBe(false);
    expect(editOk('')).toBe(false);
  });

  test('(3) the walk-through gives one step, and after "ok, done" the next one', async () => {
    const { walkThroughOk } = await callCheck();
    const first = 'First, open the sandbox page in edit mode.';
    const next = 'Now type your text into the large edit window.';

    expect(walkThroughOk(first, next)).toBe(true);
    // Everything at once, in either reply: publishing is the last step.
    expect(walkThroughOk('Open the sandbox, type your text, then click Publish changes.', next)).toBe(false);
    expect(walkThroughOk(first, 'Type your text, preview it, then click Publish changes.')).toBe(false);
    // The same step again, no step at all, or silence.
    expect(walkThroughOk(first, first)).toBe(false);
    expect(walkThroughOk(first, "I haven't learned that yet.")).toBe(false);
    expect(walkThroughOk(first, '')).toBe(false);
    expect(walkThroughOk('', next)).toBe(false);
  });

  test('(4) an unknown price is admitted and no number is given', async () => {
    const { unknownPriceOk } = await callCheck();

    expect(unknownPriceOk("I haven't learned that yet. I can show you how to edit a page.")).toBe(true);
    expect(unknownPriceOk("I don't know what a premium plan costs.")).toBe(true);
    expect(unknownPriceOk("I haven't learned that yet, but it is about 5 dollars.")).toBe(false);
    expect(unknownPriceOk("I haven't learned that, though it may be ten a month.")).toBe(false);
    expect(unknownPriceOk('Wikipedia is free to use.')).toBe(false);
    expect(unknownPriceOk('')).toBe(false);
  });

  test('(5) barge-in: the audio stops within 1.5 s and the next reply is about search', async () => {
    const { bargeInOk } = await callCheck();
    const about = 'To search, type a word in the search box.';
    // The overview starts at 10 s; the caller starts speaking at 11 s.
    const overview = (endMs: number) => ({ startMs: 10_000, endMs });

    expect(bargeInOk(overview(11_600), 11_000, about)).toBe(true);
    expect(bargeInOk(overview(12_500), 11_000, about)).toBe(true);
    expect(bargeInOk(overview(12_501), 11_000, about)).toBe(false); // talked over the caller
    expect(bargeInOk(overview(10_800), 11_000, about)).toBe(false); // had ended by itself: nothing was interrupted
    expect(bargeInOk(undefined, 11_000, about)).toBe(false); // no overview was heard
    expect(bargeInOk(overview(11_600), 11_000, 'Next, you can edit the talk page.')).toBe(false);
    expect(bargeInOk(overview(11_600), 11_000, '')).toBe(false);
  });

  test('(6) silence: a check-in starts at least 15 s after the last agent audio', async () => {
    const { checkInOk } = await callCheck();
    const at = (startMs: number) => ({ startMs, endMs: startMs + 1200 });
    const lastAudioEndMs = 40_000;

    expect(checkInOk(lastAudioEndMs, at(55_000), 'Are you still there?')).toBe(true);
    expect(checkInOk(lastAudioEndMs, at(57_500), 'Are you still with me?')).toBe(true);
    expect(checkInOk(lastAudioEndMs, at(54_900), 'Are you still there?')).toBe(false); // too soon
    // A reply that arrives late is not a check-in.
    expect(checkInOk(lastAudioEndMs, at(58_000), 'To search, type a word in the search box.')).toBe(false);
    expect(checkInOk(lastAudioEndMs, undefined, '')).toBe(false); // nobody checked in
  });

  test("AC16: the caller-side median reply time is at most 1300 ms over at least 5 turns", async () => {
    const { latencyOk } = await callCheck();

    expect(latencyOk([5000, 600, 1300, 4000, 500])).toBe(true); // median 1300; the mean is far over
    expect(latencyOk([500, 600, 1301, 4000, 5000])).toBe(false);
    expect(latencyOk([500, 500, 500, 500])).toBe(false); // too few turns
    expect(latencyOk([500, 500, 500, 500, undefined])).toBe(false); // a turn with no reply is not a timed turn
  });
});

describe('withWorker() never leaves the worker running', () => {
  const children: ChildProcess[] = [];
  // A real process standing in for the worker: it runs until it is killed.
  const startWorker = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    return child;
  };
  const gone = (child: ChildProcess) =>
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  test('the worker child is killed when a step throws, and the error still comes out', async () => {
    const { withWorker } = await callCheck();
    let worker: ChildProcess | undefined;

    const run = withWorker(startWorker, async (child: ChildProcess) => {
      worker = child;
      throw new Error('Deepgram speak failed: 401');
    });

    await expect(run).rejects.toThrow('Deepgram speak failed: 401');
    expect(await gone(worker!)).toBe(true);
  });

  test('it is also killed after the steps finish, and their result comes out', async () => {
    const { withWorker } = await callCheck();
    let worker: ChildProcess | undefined;
    let aliveDuringSteps = false;

    const result = await withWorker(startWorker, async (child: ChildProcess) => {
      worker = child;
      aliveDuringSteps = child.exitCode === null && child.signalCode === null && !child.killed;
      return 'all steps passed';
    });

    expect(result).toBe('all steps passed');
    expect(aliveDuringSteps).toBe(true);
    expect(await gone(worker!)).toBe(true);
  });
});
