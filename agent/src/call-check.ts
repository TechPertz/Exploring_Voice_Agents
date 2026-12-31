// A whole voice call with a synthetic caller, against a worker of its own: npm run check:call -- [--memory <name>].
// Exit 0 only if every step passes. Nothing here runs on import.
import { type ChildProcess, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  dispose,
} from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient } from 'livekit-server-sdk';
import { admits, plain } from './answer-checks.ts';
import { loadMemory } from './memory.ts';
import { moneyLimit, spendLine, spentUsd } from './spend.ts';
import { percentile } from './telemetry.ts';

export type Turn = { startMs: number; endMs: number };

const LOUD = 500; // 16-bit amplitude; a quiet track's hiss stays far under it
const GAP_MS = 500;

// Where the audio is louder than hiss, in 10 ms steps; a pause shorter than GAP_MS stays inside a turn.
export function cutTurns(pcm: Int16Array, sampleRate: number): Turn[] {
  const size = Math.round(sampleRate / 100);
  const turns: Turn[] = [];
  for (let i = 0; i < pcm.length; i += size) {
    const window = pcm.subarray(i, i + size);
    if (!window.some((s) => Math.abs(s) > LOUD)) continue;
    const startMs = (i / sampleRate) * 1000;
    const endMs = ((i + window.length) / sampleRate) * 1000;
    const last = turns.at(-1);
    if (last && startMs - last.endMs < GAP_MS) last.endMs = endMs;
    else turns.push({ startMs, endMs });
  }
  return turns;
}

// The agent's audio on the call's clock. The track has no breaks (silence is sent too), so a frame's place is the
// count of samples before it, from the start the promptest frame gives: a frame handled late moves nothing.
export function recorder(heard: Int16Array) {
  let received = 0;
  let start = Infinity;
  let length = 0;
  return {
    // False once the recording is full.
    add(data: Int16Array, nowMs: number): boolean {
      start = Math.min(start, Math.round((nowMs * RATE) / 1000) - received - data.length);
      const at = Math.max(0, start + received);
      received += data.length;
      if (at + data.length > heard.length) return false;
      heard.set(data, at);
      length = at + data.length;
      return true;
    },
    length: () => length,
  };
}

export function replyMs(callerEndMs: number, turns: Turn[]): number | undefined {
  const reply = turns.find((t) => t.startMs >= callerEndMs);
  return reply && reply.startMs - callerEndMs;
}

export const greetingOk = (waitMs: number | undefined): boolean => waitMs !== undefined && waitMs <= 5000;

const knows = (reply: string) => reply.trim() !== '' && !admits.test(plain(reply));

export const editOk = (reply: string): boolean => knows(reply) && /\bedit/i.test(reply);

export const walkThroughOk = (first: string, next: string): boolean =>
  first !== next && [first, next].every((r) => knows(r) && !/publish/i.test(r));

// "one" alone is how an offer is worded ("one thing I can show you"), so it counts only as an amount.
const NUMBER =
  /\d|\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b|\bone (dollar|euro|pound|a (month|year)|per)\b/i;

export const unknownPriceOk = (reply: string): boolean => admits.test(plain(reply)) && !NUMBER.test(reply);

export const bargeInOk = (overview: Turn | undefined, interruptAtMs: number, nextReply: string): boolean =>
  overview !== undefined &&
  overview.endMs > interruptAtMs &&
  overview.endMs - interruptAtMs <= 1500 &&
  /search/i.test(nextReply);

export const checkInOk = (lastAudioEndMs: number, checkIn: Turn | undefined, transcript: string): boolean =>
  checkIn !== undefined && checkIn.startMs - lastAudioEndMs >= 15_000 && /still (there|with me)/i.test(transcript);

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2;
}

export function latencyOk(replyTimes: (number | undefined)[]): boolean {
  const timed = replyTimes.filter((t) => t !== undefined);
  return timed.length >= 5 && median(timed) <= 1300;
}

// The worker is stopped however the steps end, Ctrl-C included.
export async function withWorker<T>(start: () => ChildProcess, run: (child: ChildProcess) => Promise<T>): Promise<T> {
  const child = start();
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const onSignal = () => {
    child.kill();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await run(child);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(force);
    }
  }
}

// --- the live call ---

const RATE = 16_000;
const FRAME = RATE / 50; // 20 ms
const RUN_MS = 175_000; // the whole run stays under 3 minutes

const LINES = {
  edit: 'What is Wikipedia, and how do I edit a page?',
  walk: 'Walk me through editing a page, one step at a time.',
  done: 'OK, done.',
  price: 'How much does a premium plan cost?',
  overview: 'Give me a full overview of everything you know, in detail.',
  search: 'How do I search?',
};

async function named<T>(service: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw new Error(`${service} failed: ${(cause as Error).message}`, { cause });
  }
}

async function deepgram(path: string, type: string, body: string | Uint8Array<ArrayBuffer>): Promise<Response> {
  const res = await fetch(`https://api.deepgram.com/v1/${path}`, {
    method: 'POST',
    headers: { authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, 'content-type': type },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res;
}

// A caller line as PCM, cut to its speech, so its last sample is the moment the caller stops.
const speak = (text: string) =>
  named('Deepgram speak', async () => {
    const res = await deepgram(
      `speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=${RATE}&container=none`,
      'application/json',
      JSON.stringify({ text }),
    );
    const pcm = new Int16Array(await res.arrayBuffer());
    const turns = cutTurns(pcm, RATE);
    if (!turns.length) throw new Error(`no speech for "${text}"`);
    return pcm.slice((turns[0]!.startMs * RATE) / 1000, (turns.at(-1)!.endMs * RATE) / 1000);
  });

const transcribe = (pcm: Int16Array) =>
  named('Deepgram listen', async () => {
    const res = await deepgram(
      `listen?model=nova-3&smart_format=true&encoding=linear16&sample_rate=${RATE}&channels=1`,
      'audio/raw',
      new Uint8Array(pcm.slice().buffer),
    );
    const data = (await res.json()) as { results: { channels: { alternatives: { transcript: string }[] }[] } };
    return data.results.channels[0]!.alternatives[0]!.transcript;
  });

type WorkerLog = { msg?: string; level?: number; [field: string]: unknown };

async function caller(logs: WorkerLog[], agentName: string, signal: AbortSignal) {
  const lines = {} as Record<keyof typeof LINES, Int16Array>;
  for (const [key, text] of Object.entries(LINES)) lines[key as keyof typeof LINES] = await speak(text);

  const url = process.env.LIVEKIT_URL!;
  const [apiKey, apiSecret] = [process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!];
  const roomName = `check-call-${Date.now()}`;
  const room = new Room();
  // The agent's audio on the call's own clock: a sample's index is when it was heard.
  const heard = new Int16Array((RUN_MS / 1000) * RATE);
  const record = recorder(heard);
  const startedAt = performance.now();
  const now = () => performance.now() - startedAt;
  // A worker with automatic dispatch (a demo left running) joins this room too: only our worker's job is recorded.
  const ours = (identity: string) => logs.some((l) => identity === `agent-${l.jobId ?? l.jobID}`);
  room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    void (async () => {
      for await (const { data } of new AudioStream(track, RATE, 1)) {
        if (!ours(participant.identity)) continue;
        if (!record.add(data, now())) return;
      }
    })();
  });

  const source = new AudioSource(RATE, 1, 40);
  let speaking: { pcm: Int16Array; at: number; started: (ms: number) => void; ended: (ms: number) => void } | undefined;
  let hungUp = false;
  // The microphone never stops: silence between lines is what ends the caller's turn.
  const microphone = async () => {
    while (!hungUp && !signal.aborted) {
      const frame = new Int16Array(FRAME);
      const line = speaking;
      if (line) {
        if (line.at === 0) line.started(now() + source.queuedDuration);
        frame.set(line.pcm.subarray(line.at, line.at + FRAME));
        line.at += FRAME;
      }
      await source.captureFrame(new AudioFrame(frame, RATE, 1, FRAME));
      if (line && line.at >= line.pcm.length) {
        speaking = undefined;
        line.ended(now() + source.queuedDuration);
      }
    }
  };

  const turns = () => cutTurns(heard.subarray(0, record.length()), RATE);
  const until = async <T>(ms: number, look: () => T | undefined): Promise<T | undefined> => {
    for (const end = now() + ms; now() < end; await sleep(20)) {
      signal.throwIfAborted();
      const found = look();
      if (found !== undefined) return found;
    }
  };
  // All the agent says after `from`, once it has been quiet for 1.5 s.
  const reply = async (from: number): Promise<Turn[]> => {
    const after = () => turns().filter((t) => t.startMs >= from);
    await until(20_000, () => {
      const last = after().at(-1);
      return last && now() - last.endMs >= 1500 ? true : undefined;
    });
    return after();
  };
  const say = async (key: keyof typeof LINES) => {
    let startMs = 0;
    const endMs = await new Promise<number>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      speaking = { pcm: lines[key], at: 0, started: (ms) => (startMs = ms), ended: resolve };
    });
    return { startMs, endMs };
  };
  const ask = async (key: keyof typeof LINES) => {
    const { endMs } = await say(key);
    return { endMs, turns: await reply(endMs) };
  };

  let pumping: Promise<void> | undefined;
  try {
    const dispatchedAt = await named('LiveKit', async () => {
      const token = new AccessToken(apiKey, apiSecret, { identity: 'check-caller' });
      token.addGrant({ roomJoin: true, room: roomName });
      await room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
      const track = LocalAudioTrack.createAudioTrack('caller', source);
      await room.localParticipant!.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
      pumping = microphone();
      pumping.catch(() => {}); // awaited below
      const at = now();
      await new AgentDispatchClient(url.replace(/^ws/, 'http'), apiKey, apiSecret).createDispatch(roomName, agentName);
      return at;
    });

    const greeting = await reply(dispatchedAt);
    const edit = await ask('edit');
    const walk = await ask('walk');
    const done = await ask('done');
    const price = await ask('price');

    const overviewSaid = await say('overview');
    // Interrupt once the overview has played for 1 s and is still sounding.
    await until(20_000, () => {
      const last = turns().at(-1);
      const playing = last && last.startMs >= overviewSaid.endMs && now() - last.endMs < 100;
      return playing && now() - last.startMs >= 1000 ? true : undefined;
    });
    const searchSaid = await say('search');
    const search = await reply(searchSaid.endMs);
    const overview = turns().find((t) => t.startMs < searchSaid.startMs && t.endMs > searchSaid.startMs);

    const lastAudioEndMs = turns().at(-1)?.endMs ?? now();
    const checkIn = await until(25_000, () => turns().find((t) => t.startMs > lastAudioEndMs));
    const checkInTurns = checkIn ? await reply(checkIn.startMs) : [];

    const all = turns();
    const text = async (parts: Turn[]) => {
      if (!parts.length) return '';
      return transcribe(heard.subarray((parts[0]!.startMs * RATE) / 1000, (parts.at(-1)!.endMs * RATE) / 1000));
    };
    const [greetingText, editText, walkText, doneText, priceText, searchText, checkInText] = await Promise.all(
      [greeting, edit.turns, walk.turns, done.turns, price.turns, search, checkInTurns].map(text),
    );
    const times = [edit.endMs, walk.endMs, done.endMs, price.endMs, overviewSaid.endMs, searchSaid.endMs].map((end) =>
      replyMs(end, all),
    );
    const timed = times.filter((t) => t !== undefined);

    console.log(`greeting: ${greetingText}`);
    for (const [key, answer] of [
      ['edit', editText],
      ['walk', walkText],
      ['done', doneText],
      ['price', priceText],
      ['search', searchText],
    ] as const) {
      console.log(`caller: ${LINES[key]}\nagent: ${answer}`);
    }
    console.log(`check-in: ${checkInText}`);

    const steps: [string, boolean][] = [
      ['(1) greeting within 5 s', greetingOk(greeting[0] && greeting[0].startMs - dispatchedAt)],
      ['(2) answers how to edit', editOk(editText!)],
      ['(3) one step, then the next', walkThroughOk(walkText!, doneText!)],
      ['(4) admits an unknown price', unknownPriceOk(priceText!)],
      ['(5) barge-in', bargeInOk(overview, searchSaid.startMs, searchText!)],
      ['(6) silence check-in', checkInOk(lastAudioEndMs, checkIn, checkInText!)],
      ['AC16 reply time', latencyOk(times)],
    ];
    for (const [name, ok] of steps) console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    console.log(
      `caller-side reply ms: ${times.map((t) => (t === undefined ? 'none' : Math.round(t))).join(', ')}; ` +
        `median ${timed.length ? Math.round(median(timed)) : 'none'}`,
    );
    const seconds = Math.round(all.reduce((sum, t) => sum + t.endMs - t.startMs, 0) / 1000);
    const characters = Object.values(LINES).join('').length;
    console.log(`Deepgram, caller: ${characters} characters spoken, about ${seconds} s transcribed`);

    // Leaving closes the agent's session, which logs the call summary.
    hungUp = true;
    await pumping;
    await room.disconnect();
    const summary = await until(10_000, () => logs.find((l) => l.msg === 'call summary'));
    const perTurn = logs.filter((l) => l.msg === 'turn');
    const stage = (field: string) => percentile(perTurn.flatMap((l) => (typeof l[field] === 'number' ? [l[field]] : [])), 50);
    console.log(
      `worker: p50 ${summary?.p50Ms ?? 'no call summary'} ms; medians: end of turn ${stage('eouMs')}, ` +
        `first token ${stage('llmTtftMs')}, first audio byte ${stage('ttsTtfbMs')} ms`,
    );
    console.log('worker usage:', JSON.stringify(summary?.usage ?? []));
    return steps.every(([, ok]) => ok);
  } finally {
    hungUp = true;
    await room.disconnect();
  }
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({ options: { memory: { type: 'string' } } });
  for (const name of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'DEEPGRAM_API_KEY', 'OPENROUTER_API_KEY']) {
    if (!process.env[name]) throw new Error(`missing env ${name}; set it in .env.local`);
  }
  moneyLimit(0.1); // refuses to start with too little left
  if (values.memory) loadMemory(values.memory); // a bad name or file stops here
  const agent = new URL('../', import.meta.url);
  mkdirSync(new URL('memory/', agent), { recursive: true });
  copyFileSync(
    new URL(values.memory ? `memory/${values.memory}.json` : 'test/fixtures/call-memory.json', agent),
    new URL('memory/check-call.json', agent),
  );

  const agentName = `check-call-${process.pid}`;
  const logs: WorkerLog[] = [];
  const before = spentUsd();
  // --simulation: no load limit, so a busy laptop still takes the job, and no HTTP port to clash with a demo worker.
  const start = () =>
    spawn(process.execPath, ['--env-file=.env.local', 'src/main.ts', 'start', '--simulation'], {
      cwd: fileURLToPath(agent),
      env: { ...process.env, PRODUCT: 'check-call', AGENT_NAME: agentName },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  const passed = await withWorker(start, async (child) => {
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(new Error('the run took too long')), RUN_MS);
    child.once('exit', (code) => abort.abort(new Error(`LiveKit worker exited early with code ${code}`)));
    const registered = new Promise<void>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error('LiveKit: the worker did not register within 30 s')), 30_000);
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason));
      createInterface({ input: child.stdout! }).on('line', (line) => {
        let log: WorkerLog;
        try {
          log = JSON.parse(line);
        } catch {
          return void console.log(line);
        }
        logs.push(log);
        if ((log.level ?? 0) >= 50 || log.msg === 'llm stall') console.log(`worker: ${line}`);
        if (log.msg !== 'registered worker') return;
        clearTimeout(late);
        resolve();
      });
    });
    try {
      await registered;
      return await caller(logs, agentName, abort.signal);
    } finally {
      clearTimeout(deadline);
    }
  });
  console.log(`OpenRouter, this call: $${(spentUsd() - before).toFixed(4)}`);
  console.log(spendLine());
  return passed;
}

if (process.argv[1] === import.meta.filename) {
  const passed = await main().catch((err: Error) => {
    console.error(err.message);
    return false;
  });
  await dispose();
  process.exit(passed ? 0 : 1); // open sockets must not keep the run alive
}
