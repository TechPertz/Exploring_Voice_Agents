import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { type JobContext, Tagger, initializeLogger, voice } from '@livekit/agents';
import { type Memory, renderMemory, saveMemory } from './memory.ts';
import { instructions } from './prompt.ts';

// The real session would dial LiveKit; this one records what the call was started with. The Agent is the real one.
const sessions = vi.hoisted(() => [] as { agent?: { instructions: unknown } }[]);
vi.mock('@livekit/agents', async (importOriginal) => {
  const real = await importOriginal<typeof import('@livekit/agents')>();
  const { EventEmitter } = await import('node:events');
  class FakeSession extends EventEmitter {
    agent?: { instructions: unknown };
    constructor() {
      super();
      sessions.push(this);
    }
    async start({ agent }: { agent: { instructions: unknown } }) {
      this.agent = agent;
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
// and no OpenRouter key.
async function startWorker(product: string | undefined) {
  const { PRODUCT: _p, OPENROUTER_API_KEY: _k, ...inherited } = process.env;
  const child = spawn(process.execPath, ['src/main.ts', 'dev'], {
    cwd: new URL('../', import.meta.url),
    env: {
      ...inherited,
      LIVEKIT_URL: 'ws://127.0.0.1:9',
      LIVEKIT_API_KEY: 'test-key',
      LIVEKIT_API_SECRET: 'test-secret',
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

describe('each call loads the memory for PRODUCT', () => {
  initializeLogger({ pretty: false, level: 'silent' });

  async function call() {
    const { default: agent } = await import('./main.ts');
    const ctx = { room: { name: 'test-room' }, tagger: new Tagger(), shutdown() {}, async connect() {} };
    await agent.entry(ctx as unknown as JobContext);
    const session = sessions.at(-1)!;
    // Ends the call, which clears the guard's timers.
    (session as unknown as EventEmitter).emit(voice.AgentSessionEventTypes.Close, { reason: 'user_initiated' });
    return session.agent!.instructions;
  }

  const env = (product: string) => {
    vi.stubEnv('PRODUCT', product);
    vi.stubEnv('LIVEKIT_API_KEY', 'test-key');
    vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret');
  };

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
