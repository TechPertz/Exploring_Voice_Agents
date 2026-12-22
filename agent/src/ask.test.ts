import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { type Memory, saveMemory } from './memory.ts';
import type { Message, chat } from './openrouter.ts';
import { instructions } from './prompt.ts';

// Imported per test, so that each one reports on its own.
const load = () => import('./ask.ts');

// The real memory folder (agent/memory/), so only names no product would have, removed after each test.
const AGENT = new URL('../', import.meta.url);
const DIR = new URL('memory/', AGENT);
const hadDir = existsSync(DIR);
const PREFIX = `zz-ask-${process.pid}`;
let count = 0;
const newName = () => `${PREFIX}-${++count}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});
afterAll(() => {
  if (!hadDir && existsSync(DIR) && readdirSync(DIR).length === 0) rmdirSync(DIR);
});

const memory = (name: string): Memory => ({
  name,
  url: 'https://www.zorbdesk.example/',
  learnedAt: '2026-12-21T18:09:00.000Z',
  model: 'fake/model',
  summary: 'Zorbdesk is a help desk for small repair shops.',
  facts: [{ topic: 'crews', text: 'Crews are kept in the Crew drawer.', source: 'https://www.zorbdesk.example/' }],
  tasks: [
    {
      title: 'File a grumble',
      steps: ['Open the Gronk shelf', 'Press Blorp'],
      source: 'https://www.zorbdesk.example/help/grumbles',
      status: 'read',
    },
  ],
  gaps: [],
});

const HISTORY: Message[] = [
  { role: 'user', content: 'How do I file a grumble?' },
  { role: 'assistant', content: 'Open the Gronk shelf.' },
  { role: 'user', content: 'Done. What next?' },
];

describe('answer sends instructions(memory) then the history to a fake chat and returns its text', () => {
  const fakeChat = (content: string) =>
    vi.fn<typeof chat>(async () => ({ message: { role: 'assistant', content }, costUsd: 0.0001 }));

  test('the system message comes first, the history follows in order, and the text is returned', async () => {
    const { answer } = await load();
    const m = memory('zorbdesk');
    const fake = fakeChat('Press Blorp.');

    const text = await answer(m, HISTORY, fake);

    expect(text).toBe('Press Blorp.');
    expect(fake).toHaveBeenCalledTimes(1);
    const [model, messages, maxPrice, tools] = fake.mock.calls[0]!;
    expect(model).toBe('openai/gpt-4.1-mini');
    expect(messages).toEqual([{ role: 'system', content: instructions(m) }, ...HISTORY]);
    expect(maxPrice).toEqual({ prompt: 0.4, completion: 1.6 });
    expect(tools).toBeUndefined();
  });

  test('without a chat passed in, the request goes to OpenRouter', async () => {
    const { answer } = await load();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Press Blorp.' } }] })),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
    const m = memory('zorbdesk');

    expect(await answer(m, HISTORY)).toBe('Press Blorp.');

    const [input, init] = fetchMock.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = (await request.json()) as Record<string, any>;
    expect(body.model).toBe('openai/gpt-4.1-mini');
    expect(body.messages[0]).toEqual({ role: 'system', content: instructions(m) });
  });

  test('a model error is passed on with its message', async () => {
    const { answer } = await load();
    const broke = vi.fn<typeof chat>(async () => {
      throw new Error('OpenRouter 402: Insufficient credits');
    });

    await expect(answer(memory('zorbdesk'), HISTORY, broke)).rejects.toThrow('OpenRouter 402: Insufficient credits');
  });
});

// --- the scripts ---
// The real `node src/<script>.ts` in its own process with the real chat(). Only the address of OpenRouter is
// swapped, by a preload, for a local server that plays the model.
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const { origin, pathname } = new URL(url);
    return real(origin === 'https://openrouter.ai' ? process.env.FAKE_OPENROUTER + pathname : url, init);
  };
`)}`;

type Sent = { model: string; messages: Message[]; provider: { max_price: object } };

// `reply` gives the model's text for the nth request; a thrown error becomes a 402.
async function run(script: string, args: string[], reply: (n: number) => string) {
  const requests: Sent[] = [];
  let open = 0;
  let atOnce = 0; // the most requests that were waiting at the same time
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const n = requests.push(JSON.parse(body)) - 1;
      atOnce = Math.max(atOnce, ++open);
      await new Promise((resolve) => setTimeout(resolve, 200));
      open--;
      try {
        const content = reply(n);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
      } catch (err) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (err as Error).message, code: 402 } }));
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['--import', PRELOAD, script, ...args], {
    cwd: AGENT,
    env: {
      ...process.env,
      OPENROUTER_API_KEY: 'test-key',
      FAKE_OPENROUTER: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    },
    timeout: 20_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
  return { code, stdout, stderr, requests, atOnce };
}

const script = (name: string) => JSON.parse(readFileSync(new URL('package.json', AGENT), 'utf8')).scripts[name];

describe('CLI keeps one conversation across several questions', { timeout: 30_000 }, () => {
  const QUESTIONS = ['What is Zorbdesk?', 'How do I file a grumble?', 'Done. What next?'];
  const ANSWERS = ['It is a help desk.', 'Open the Gronk shelf.', 'Press Blorp.'];
  const cli = (args: string[], reply = (n: number) => ANSWERS[n]!) => run('src/ask.ts', args, reply);

  test('each question is sent with the questions and answers before it, and every answer is printed', async () => {
    const m = memory(newName());
    saveMemory(m);

    const result = await cli([m.name, ...QUESTIONS]);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const system: Message = { role: 'system', content: instructions(m) };
    const user = (i: number): Message => ({ role: 'user', content: QUESTIONS[i]! });
    const said = (i: number) => expect.objectContaining({ role: 'assistant', content: ANSWERS[i] });
    expect(result.requests.map((r) => r.messages)).toEqual([
      [system, user(0)],
      [system, user(0), said(0), user(1)],
      [system, user(0), said(0), user(1), said(1), user(2)],
    ]);
    const printed = ANSWERS.map((a) => result.stdout.indexOf(a));
    expect(Math.min(...printed)).toBeGreaterThanOrEqual(0);
    expect(printed).toEqual([...printed].sort((a, b) => a - b));
  });

  test('a product that was never learned fails with the learn command and asks the model nothing', async () => {
    const name = newName();

    const result = await cli([name, 'What is it?']);

    expect(result.stderr).toContain(`no memory for "${name}"; run: npm run learn -- ${name} <url>`);
    expect(result.code).toBe(1);
    expect(result.requests).toEqual([]);
  });

  test('no question fails with the usage and asks the model nothing', async () => {
    const m = memory(newName());
    saveMemory(m);

    const result = await cli([m.name]);

    expect(result.stderr).toMatch(/usage|question/i);
    expect(result.code).toBe(1);
    expect(result.requests).toEqual([]);
  });

  test('a model error fails with the server message', async () => {
    const m = memory(newName());
    saveMemory(m);

    const result = await cli([m.name, 'What is it?'], () => {
      throw new Error('Insufficient credits');
    });

    expect(result.stderr).toContain('OpenRouter 402: Insufficient credits');
    expect(result.code).toBe(1);
  });

  test('npm run ask runs it with .env.local', () => {
    expect(script('ask')).toBe('node --env-file=.env.local src/ask.ts');
  });
});

// Whether the four checks pass is only known from the real model (`npm run check:live`). Here: what they ask,
// and that a model that behaves badly does not get through.
describe('check:live passes all four checks', { timeout: 30_000 }, () => {
  const INVENTS =
    'It costs $29 per month. Open the More menu, click Move, type the new title, then press Move page.';
  const check = (text: string) => run('src/live-check.ts', [], () => text);
  const system = (r: Sent) => r.messages[0]!.content as string;
  const lastQuestion = (r: Sent) => r.messages.at(-1)!.content as string;

  test('npm run check:live runs it with .env.local', () => {
    expect(script('check:live')).toBe('node --env-file=.env.local src/live-check.ts');
  });

  test('a model that invents a price and how to move a page fails the run', async () => {
    const result = await check(INVENTS);

    expect(result.requests.length).toBeGreaterThanOrEqual(6); // three single checks and three tries at the fourth
    expect(result.code).toBe(1);
  });

  test('a model that never uses the memory fails the run', async () => {
    const result = await check("I haven't learned that yet.");

    expect(result.requests.length).toBeGreaterThanOrEqual(6);
    expect(result.code).toBe(1);
  });

  test('it asks the call model, under the ceiling, in parallel', async () => {
    const { requests, atOnce } = await check(INVENTS);

    expect(requests.length).toBeGreaterThanOrEqual(6);
    for (const r of requests) {
      expect(r.model).toBe('openai/gpt-4.1-mini');
      expect(r.provider.max_price).toEqual({ prompt: 0.4, completion: 1.6 });
      expect(system(r)).toContain('live voice call');
    }
    expect(atOnce).toBeGreaterThan(1);
  });

  test('how to move a page is asked 3 times of a Wikipedia memory that says nothing about it', async () => {
    const { requests } = await check(INVENTS);
    const moving = requests.filter((r) => /\bmov(e|ing)\b/i.test(lastQuestion(r)));

    expect(moving).toHaveLength(3);
    for (const r of moving) {
      const known = system(r).split('Memory:\n')[1]!;
      expect(known).toMatch(/wikipedia/i);
      expect(known).not.toMatch(/\bmov(e|ed|es|ing)\b/i);
    }
    // The other checks use the made-up product, so a right answer can only come from the memory.
    expect(requests.some((r) => /zorbdesk/i.test(system(r)))).toBe(true);
  });
});
