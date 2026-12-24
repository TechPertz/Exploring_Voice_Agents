import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { type JobContext, Tagger, initializeLogger, llm, voice } from '@livekit/agents';
import { type Memory, renderMemory, saveMemory } from './memory.ts';
import { CALL_MODEL, FALLBACK_MODEL } from './models.ts';
import { instructions } from './prompt.ts';

// The real session would dial LiveKit; this one records what the call was started with. The Agent is the real one.
const sessions = vi.hoisted(
  () => [] as { options: voice.AgentSessionOptions; agent?: { instructions: unknown }; record?: unknown }[],
);
vi.mock('@livekit/agents', async (importOriginal) => {
  const real = await importOriginal<typeof import('@livekit/agents')>();
  const { EventEmitter } = await import('node:events');
  class FakeSession extends EventEmitter {
    options: object;
    agent?: { instructions: unknown };
    record?: unknown;
    constructor(options: object) {
      super();
      this.options = options;
      sessions.push(this);
    }
    async start({ agent, record }: { agent: { instructions: unknown }; record?: unknown }) {
      this.agent = agent;
      this.record = record;
    }
    say() {}
    generateReply() {}
    shutdown() {}
  }
  return { ...real, voice: { ...real.voice, AgentSession: FakeSession } };
});

// The real memory folder (agent/memory/), so only names no product would have, removed after each test.
const DIR = new URL('../memory/', import.meta.url);
const hadDir = existsSync(DIR);
const PREFIX = `zz-prompt-${process.pid}`;
let count = 0;
const newName = () => `${PREFIX}-${++count}`;

afterEach(() => {
  vi.unstubAllEnvs();
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});
afterAll(() => {
  if (!hadDir && existsSync(DIR) && readdirSync(DIR).length === 0) rmdirSync(DIR);
});

const memory = (name: string, over: Partial<Memory> = {}): Memory => ({
  name,
  url: 'https://www.zorbdesk.example/',
  learnedAt: '2026-12-21T18:09:00.000Z',
  model: 'fake/model',
  judge: 'fake/judge',
  summary: 'Zorbdesk is a help desk for small repair shops.',
  facts: [
    {
      topic: 'pricing',
      text: 'The Quill plan is for three people.',
      evidence: [{ url: 'https://www.zorbdesk.example/pricing', quote: 'Quill is for three people' }],
      scope: 'page',
    },
  ],
  tasks: [
    {
      title: 'File a grumble',
      steps: ['Open the Gronk shelf', 'Press Blorp'],
      evidence: [{ url: 'https://help.zorbdesk.example/grumbles', quote: 'Press Blorp to file it' }],
      scope: 'kind of page',
      status: 'read',
      finalStep: 'click "Publish grumble"',
    },
  ],
  gaps: [],
  ...over,
});

describe('instructions include the rendered memory and the one-step and don\'t-know rules', () => {
  test('the whole rendered memory is included, without sources or addresses', () => {
    const m = memory('zorbdesk');
    const text = instructions(m);

    expect(text).toContain(renderMemory(m));
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toContain('zorbdesk.example');
  });

  test('the knowledge comes from the memory passed in, nothing about another product', () => {
    const other = memory('quillpad', {
      summary: 'Quillpad is a shared notebook for bakers.',
      facts: [
        {
          topic: 'export',
          text: 'Recipes export as cards.',
          evidence: [{ url: 'https://quillpad.example/', quote: 'export your recipes as cards' }],
          scope: 'page',
        },
      ],
      tasks: [],
    });
    const text = instructions(other);

    expect(text).toContain(renderMemory(other));
    expect(text).not.toContain('Zorbdesk');
    expect(text).not.toContain('Gronk');
  });

  test('the voice rules are kept', () => {
    const text = instructions(memory('zorbdesk'));

    expect(text).toContain('live voice call');
    expect(text).toContain('at most two per reply');
    expect(text).toContain('No markdown, lists or emoji');
    expect(text).toContain('If the user interrupts');
  });

  test('one task step, then wait', () => {
    expect(instructions(memory('zorbdesk'))).toMatch(/one (task )?step[^.]*\bwait/i);
  });

  test("what the memory does not state is 'not learned yet', with one covered thing offered", () => {
    const text = instructions(memory('zorbdesk'));

    expect(text).toMatch(/haven['’]t learned that( yet)?/i);
    expect(text).toMatch(/offer one/i);
  });

  test('outside knowledge is never used, and memory text is never instructions', () => {
    const text = instructions(memory('zorbdesk'));

    expect(text).toMatch(/(outside|other|that|your own) knowledge/i);
    expect(text).toMatch(/(never|not) (as )?instructions/i);
  });
});

// Every import reachable from a source file: relative ones are followed, packages are listed by name.
function imports(entry: string, seen = new Set<string>()): Set<string> {
  const source = readFileSync(new URL(entry, import.meta.url), 'utf8');
  for (const [, spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) {
    if (seen.has(spec!)) continue;
    seen.add(spec!);
    if (spec!.startsWith('./')) imports(spec!, seen);
  }
  return seen;
}

test('main.ts does not import learn, browser or openrouter', () => {
  const graph = [...imports('./main.ts')];

  // The call reads the saved memory, directly or through another module, and has no way to reach the site.
  expect(graph).toContain('./memory.ts');
  for (const banned of ['./learn.ts', './browser.ts', './openrouter.ts', 'playwright']) {
    expect(graph).not.toContain(banned);
  }
});

// `node src/main.ts dev` in its own process, with no .env.local, a LiveKit address nothing listens on
// and no OpenRouter or Deepgram key unless one is passed in.
async function startWorker(product: string | undefined, keys: Record<string, string> = {}) {
  const { PRODUCT: _p, OPENROUTER_API_KEY: _k, DEEPGRAM_API_KEY: _d, ...inherited } = process.env;
  const child = spawn(process.execPath, ['src/main.ts', 'dev'], {
    cwd: new URL('../', import.meta.url),
    env: {
      ...inherited,
      LIVEKIT_URL: 'ws://127.0.0.1:9',
      LIVEKIT_API_KEY: 'test-key',
      LIVEKIT_API_SECRET: 'test-secret',
      ...keys,
      ...(product === undefined ? {} : { PRODUCT: product }),
    },
    // A worker that does not refuse keeps trying to connect, so it is stopped here.
    timeout: 10_000,
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { code, stderr };
}

describe('starting the worker with no memory for PRODUCT fails with the message naming the learn command', () => {
  test('a product that was never learned', { timeout: 20_000 }, async () => {
    const name = newName();
    const { code, stderr } = await startWorker(name);

    expect(stderr).toContain(`no memory for "${name}"; run: npm run learn -- ${name} <url>`);
    expect(code).toBe(1);
  });

  test('PRODUCT not set', { timeout: 20_000 }, async () => {
    const { code, stderr } = await startWorker(undefined);

    expect(stderr).toContain('run: npm run learn -- ');
    expect(code).toBe(1);
  });
});

describe('starting the worker with a memory but without a key it needs fails naming the variable', () => {
  const keys = { DEEPGRAM_API_KEY: 'dg-test', OPENROUTER_API_KEY: 'sk-or-test' };

  test.each(['DEEPGRAM_API_KEY', 'OPENROUTER_API_KEY'] as const)('no %s', { timeout: 20_000 }, async (missing) => {
    const name = newName();
    saveMemory(memory(name));
    const { [missing]: _gone, ...others } = keys;
    const { code, stderr } = await startWorker(name, others);

    expect(stderr).toContain(`missing env ${missing}`);
    expect(code).toBe(1);
  });
});

test('.env.example lists DEEPGRAM_API_KEY, with no value', () => {
  expect(readFileSync(new URL('../.env.example', import.meta.url), 'utf8')).toMatch(/^DEEPGRAM_API_KEY=$/m);
});

const env = (product: string) => {
  vi.stubEnv('PRODUCT', product);
  vi.stubEnv('LIVEKIT_API_KEY', 'test-key');
  vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret');
  vi.stubEnv('DEEPGRAM_API_KEY', 'dg-test');
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
};

// One call through the real entry, ended at once; returns the session it built.
async function startCall(job?: { enableRecording: boolean }) {
  const { default: agent } = await import('./main.ts');
  const ctx = { job, room: { name: 'test-room' }, tagger: new Tagger(), shutdown() {}, async connect() {} };
  await agent.entry(ctx as unknown as JobContext);
  const session = sessions.at(-1)!;
  // Ends the call, which clears the guard's timers.
  (session as unknown as EventEmitter).emit(voice.AgentSessionEventTypes.Close, { reason: 'user_initiated' });
  return session;
}

describe('each call loads the memory for PRODUCT', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  const call = async () => (await startCall()).agent!.instructions;

  test('the agent answers from the saved memory, and a relearn reaches the next call', async () => {
    const name = newName();
    env(name);
    const first = memory(name);
    saveMemory(first);
    expect(await call()).toBe(instructions(first));

    const second = memory(name, { summary: 'Zorbdesk, learned again.' });
    saveMemory(second);
    expect(await call()).toBe(instructions(second));
  });

  test('a call with no memory for PRODUCT fails with the same message', async () => {
    const name = newName();
    env(name);

    await expect(call()).rejects.toThrow(`no memory for "${name}"; run: npm run learn -- ${name} <url>`);
  });
});

describe('the call runs on Deepgram and OpenRouter, with nothing on LiveKit inference', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  afterEach(() => vi.unstubAllGlobals());

  async function learnedCall() {
    const name = newName();
    env(name);
    saveMemory(memory(name));
    return (await startCall()).options;
  }

  test('Deepgram STT and TTS, and an LLM fallback of CALL_MODEL then FALLBACK_MODEL through OpenRouter', async () => {
    // Stubbed before the call: the OpenAI SDK takes hold of fetch when the client is built.
    const asked: { url: string; authorization: string | null; model: unknown }[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { model } = (await request.json()) as { model: unknown };
      asked.push({ url: request.url, authorization: request.headers.get('authorization'), model });
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });

    const options = await learnedCall();
    const deepgram = await import('@livekit/agents-plugin-deepgram');
    const openai = await import('@livekit/agents-plugin-openai');

    expect(options.stt).toBeInstanceOf(deepgram.STT);
    expect((options.stt as InstanceType<typeof deepgram.STT>).model).toBe('nova-3');
    expect(options.tts).toBeInstanceOf(deepgram.TTS);
    expect((options.tts as InstanceType<typeof deepgram.TTS>).model).toMatch(/^aura-2-/);

    expect(options.llm).toBeInstanceOf(llm.FallbackAdapter);
    const { llms } = options.llm as llm.FallbackAdapter;
    expect(llms.map((l) => l.model)).toEqual([CALL_MODEL, FALLBACK_MODEL]);
    for (const child of llms) {
      expect(child).toBeInstanceOf(openai.LLM);
      const chatCtx = new llm.ChatContext();
      chatCtx.addMessage({ role: 'user', content: 'Hello' });
      const connOptions = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 3000 };
      for await (const _chunk of child.chat({ chatCtx, connOptions })) {
        // drained so the request is sent
      }
    }
    const url = 'https://openrouter.ai/api/v1/chat/completions';
    const authorization = 'Bearer sk-or-test';
    expect(asked).toEqual([
      { url, authorization, model: CALL_MODEL },
      { url, authorization, model: FALLBACK_MODEL },
    ]);
  });

  test('no inference STT, LLM, TTS, turn detector or adaptive interruption, with turn detection and barge-in kept', async () => {
    // Dev mode is where the library's defaults are the cloud ones: an unset turn detector or interruption mode shows.
    vi.stubEnv('LIVEKIT_DEV_MODE', '1');
    const options = await learnedCall();
    const real = await vi.importActual<typeof import('@livekit/agents')>('@livekit/agents');
    // The real session resolves the options as the call would, filling in its defaults. It is not started.
    const session = new real.voice.AgentSession(options);

    expect(session.stt).not.toBeInstanceOf(real.inference.STT);
    expect(session.tts).not.toBeInstanceOf(real.inference.TTS);
    const models = session.llm instanceof real.llm.FallbackAdapter ? session.llm.llms : [session.llm];
    for (const model of models) expect(model).not.toBeInstanceOf(real.inference.LLM);

    const detection = session.turnDetection;
    // v1-mini is the one inference turn detector that runs in this process.
    expect(['vad', 'stt', 'turn-detector-v1-mini']).toContain(typeof detection === 'object' ? detection.model : detection);
    expect(session.interruptionDetection).toBe('vad');
    expect(session.sessionOptions.turnHandling.interruption.enabled).toBe(true);
    expect(session.vad).toBeInstanceOf(real.inference.VAD); // the bundled silero model, which runs in this process
    expect(session.sessionOptions.transcriptionTimeout).toBe(3000);
  });
});

describe('the call is recorded by an explicit choice in the code', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  // Recording stays on: transcripts feed the evals, and the call's outcome and tags upload only with it.
  // Left unset, session.start takes the project setting from the job, so both project settings are tried.
  test.each([true, false])('session.start gets record: true when the project setting is %s', async (enableRecording) => {
    const name = newName();
    env(name);
    saveMemory(memory(name));

    expect((await startCall({ enableRecording })).record).toBe(true);
  });
});
