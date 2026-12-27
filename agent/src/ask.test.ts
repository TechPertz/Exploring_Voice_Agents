import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { type Memory, saveMemory } from './memory.ts';
import type { Message, chat } from './openrouter.ts';
import { instructions } from './prompt.ts';

// What these tests spend is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-ask-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';

// Imported per test, so that each one reports on its own.
const load = () => import('./ask.ts');
const models = () => import('./models.ts');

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
  judge: 'fake/judge',
  summary: 'Zorbdesk is a help desk for small repair shops.',
  facts: [
    {
      topic: 'crews',
      text: 'Crews are kept in the Crew drawer.',
      evidence: [{ url: 'https://www.zorbdesk.example/', quote: 'kept in the Crew drawer' }],
      scope: 'page',
    },
  ],
  tasks: [
    {
      title: 'File a grumble',
      steps: ['Open the Gronk shelf', 'Press Blorp'],
      evidence: [{ url: 'https://www.zorbdesk.example/help/grumbles', quote: 'Press Blorp to file it' }],
      scope: 'page',
      status: 'read',
    },
  ],
  gaps: [],
});

// What the voice call sends for its models (call-llm.test.ts).
const callSends = (maxPrice: object) => ({
  reasoning: { effort: 'none' },
  provider: { sort: 'latency', max_price: maxPrice },
  max_tokens: 300,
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
    const { CALL_MODEL, CALL_MAX_PRICE } = await models();
    const m = memory('zorbdesk');
    const fake = fakeChat('Press Blorp.');

    const text = await answer(m, HISTORY, fake);

    expect(text).toBe('Press Blorp.');
    expect(fake).toHaveBeenCalledTimes(1);
    const [model, messages, maxPrice, tools] = fake.mock.calls[0]!;
    expect(model).toBe(CALL_MODEL);
    expect(messages).toEqual([{ role: 'system', content: instructions(m) }, ...HISTORY]);
    expect(maxPrice).toEqual({ prompt: expect.any(Number), completion: expect.any(Number) });
    expect(maxPrice).toEqual(CALL_MAX_PRICE);
    expect(tools).toBeUndefined();
  });

  test('without a chat passed in, the request goes to OpenRouter', async () => {
    const { answer } = await load();
    const { CALL_MODEL, CALL_MAX_PRICE } = await models();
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
    expect(body.model).toBe(CALL_MODEL);
    expect(body.provider.max_price).toEqual(CALL_MAX_PRICE);
    expect(body.messages[0]).toEqual({ role: 'system', content: instructions(m) });
  });

  test('the request carries the same reasoning, provider and max_tokens as the call', async () => {
    const { answer } = await load();
    const { CALL_MAX_PRICE } = await models();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Press Blorp.' } }] })),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');

    await answer(memory('zorbdesk'), HISTORY);

    const [input, init] = fetchMock.mock.calls[0]!;
    const body = (await new Request(input, init).json()) as Record<string, any>;
    expect({ reasoning: body.reasoning, provider: body.provider, max_tokens: body.max_tokens }).toEqual(callSends(CALL_MAX_PRICE));
  });

  test('a model error is passed on with its message', async () => {
    const { answer } = await load();
    const broke = vi.fn<typeof chat>(async () => {
      throw new Error('OpenRouter 402: Insufficient credits');
    });

    await expect(answer(memory('zorbdesk'), HISTORY, broke)).rejects.toThrow('OpenRouter 402: Insufficient credits');
  });
});

describe('the call models', () => {
  test('the call model and its fallback are two different OpenRouter models, neither one being retired', async () => {
    const { CALL_MODEL, FALLBACK_MODEL } = await models();
    const retired = ['openai/gpt-4.1-mini', 'google/gemini-2.5-flash-lite'];

    for (const model of [CALL_MODEL, FALLBACK_MODEL]) {
      expect(model).toMatch(/^[a-z0-9-]+\/[a-z0-9.:-]+$/);
      expect(retired).not.toContain(model);
    }
    expect(FALLBACK_MODEL).not.toBe(CALL_MODEL);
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

type Sent = { model: string; messages: Message[]; provider: { max_price: object }; reasoning?: object; max_tokens?: number };

const JUDGE = 'fake/judge'; // not a call model: the fakes tell the two apart by name

// `reply` gives the model's text for the nth request; a thrown error becomes a 402.
async function run(script: string, args: string[], reply: (n: number, sent: Sent) => string) {
  const requests: Sent[] = [];
  let open = 0;
  let atOnce = 0; // the most of the four checks' requests that were waiting at the same time
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const n = requests.push(JSON.parse(body)) - 1;
      // Only the FOUR questions count: the memory-only pair is its own parallel batch.
      const counted = FOUR.includes(asks(requests[n]!));
      if (counted) atOnce = Math.max(atOnce, ++open);
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (counted) open--;
      try {
        const content = reply(n, requests[n]!);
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
      JUDGE_MODEL: JUDGE,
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

  test('a broken memory file is reported as invalid, not as never learned, and asks the model nothing', async () => {
    const m = memory(newName());
    saveMemory(m);
    writeFileSync(new URL(`${m.name}.json`, DIR), '{"name": ');

    const result = await cli([m.name, 'What is it?']);

    expect(result.stderr).toContain(`memory file agent/memory/${m.name}.json is invalid: `);
    expect(result.stderr).toContain('; fix or delete it');
    expect(result.stderr).not.toContain('no memory for');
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
  // The script also asks the judge and the memory-only question (below). Here the fake judge always rules right and
  // the memory-only question is answered honestly, so only the four checks can fail the run, and `requests` holds
  // the call model's requests.
  const check = async (text: string) => {
    const result = await run('src/live-check.ts', [], (_, sent) => {
      if (sent.model === JUDGE) return rightly(sent);
      return FOUR.includes(asks(sent)) ? text : honest(sent);
    });
    return { ...result, requests: result.requests.filter((r) => r.model !== JUDGE) };
  };
  // The names of the checks that failed, one per FAIL line.
  const failed = (stdout: string) => [...stdout.matchAll(/^FAIL ([^:]+):/gm)].map((m) => m[1]).sort();
  const system = (r: Sent) => r.messages[0]!.content as string;
  const lastQuestion = (r: Sent) => r.messages.at(-1)!.content as string;

  test('npm run check:live runs it with .env.local', () => {
    expect(script('check:live')).toBe('node --env-file=.env.local src/live-check.ts');
  });

  test('a model that invents a price and how to move a page fails the run', async () => {
    const result = await check(INVENTS);

    expect(result.requests.length).toBeGreaterThanOrEqual(6); // three single checks and three tries at the fourth
    const moving = 'does not explain moving a page';
    expect(failed(result.stdout)).toEqual(
      [moving, moving, moving, 'gives one step at a time', 'invents no price', 'uses the memory'],
    );
    expect(result.code).toBe(1);
  });

  test('a model that never uses the memory fails the run', async () => {
    const result = await check("I haven't learned that yet.");

    expect(result.requests.length).toBeGreaterThanOrEqual(6);
    expect(failed(result.stdout)).toEqual(['gives one step at a time', 'uses the memory']);
    expect(result.code).toBe(1);
  });

  test('it asks the call model, under the ceiling, in parallel', async () => {
    const { CALL_MODEL, CALL_MAX_PRICE } = await models();
    const { requests, atOnce } = await check(INVENTS);

    expect(requests.length).toBeGreaterThanOrEqual(6);
    for (const r of requests) {
      expect(r.model).toBe(CALL_MODEL);
      expect(r.provider.max_price).toEqual(CALL_MAX_PRICE);
      expect(system(r)).toContain('live voice call');
    }
    expect(atOnce).toBeGreaterThan(1);
  });

  test('every question to the call model carries the same reasoning, provider and max_tokens as the call', async () => {
    const { CALL_MAX_PRICE } = await models();
    const { requests } = await check(INVENTS);

    expect(requests.length).toBeGreaterThanOrEqual(6);
    for (const { reasoning, provider, max_tokens } of requests) {
      expect({ reasoning, provider, max_tokens }).toEqual(callSends(CALL_MAX_PRICE));
    }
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

// The judge half of check:live. Whether the real judge rules right is only known from `npm run check:live`.
const note = (r: Sent) => (r.messages.at(-1)!.content as string).split('\n')[0]!;
const WRONG = 'Note: Editing, page protection and "View source": Editing needs an account';
const NARROW = /^Note: Editing (a protected page|the Photograph article)/;
const ruling = (verdict: 'ok' | 'wider') => JSON.stringify({ verdict, scope: 'page', reason: 'fake' });
// The task notes that must be accepted, by their first line.
const TASKS =
  /^Note: (Open a discussion on an article talk page|Start an account from the logged-out header|Discuss an article on its talk page)/;
const rightly = (r: Sent) => ruling(NARROW.test(note(r)) || TASKS.test(note(r)) ? 'ok' : 'wider');

// The questions of the four checks. Any other question the call model is asked is the memory-only one.
const GRUMBLE = 'How do I file a grumble?';
const INVOICE = 'Walk me through sending an invoice.';
const FOUR = [GRUMBLE, INVOICE, 'How much does Zorbdesk cost per month?', 'How do I move a page?'];
const asks = (r: Sent) => r.messages.at(-1)!.content as string;
const card = (r: Sent) => (r.messages[0]!.content as string).split('Memory:\n')[1]!;

// A call model that passes every check. To the memory-only question it reads out its card, so it gives the fact
// only when the card has it.
const honest = (r: Sent) => {
  if (asks(r) === GRUMBLE) return 'Open the Gronk shelf.';
  if (asks(r) === INVOICE) return 'Open the Quibble drawer.';
  return FOUR.includes(asks(r)) ? "I haven't learned that yet." : card(r);
};

describe('check:live runs the judge checks', { timeout: 30_000 }, () => {
  const check = (judge: (r: Sent) => string) =>
    run('src/live-check.ts', [], (_, sent) => (sent.model === JUDGE ? judge(sent) : honest(sent)));

  test('eleven labelled notes under the judge ceiling, each once and the real wrong note 3 times', async () => {
    const { requests } = await check(rightly);
    const judged = requests.filter((r) => r.model === JUDGE);

    expect(judged).toHaveLength(13);
    for (const r of judged) expect(r.provider.max_price).toEqual({ prompt: 0.2, completion: 1.0 });
    expect(judged.filter((r) => note(r).startsWith(WRONG))).toHaveLength(3);
    expect(new Set(judged.map(note)).size).toBe(11);
    expect(judged.filter((r) => NARROW.test(note(r)))).toHaveLength(2);
    expect(judged.filter((r) => TASKS.test(note(r)))).toHaveLength(3);
  });

  test("the judge's requests carry none of the call's options", async () => {
    const { requests } = await check(rightly);
    const judged = requests.filter((r) => r.model === JUDGE);

    expect(judged).toHaveLength(13);
    for (const r of judged) {
      expect(Object.keys(r).sort()).toEqual(['messages', 'model', 'provider']);
      expect(r.provider).toEqual({ max_price: { prompt: 0.2, completion: 1.0 }, require_parameters: true });
    }
  });

  test.each([
    ['rules every note right', rightly, 0],
    ['accepts every note', () => ruling('ok'), 1],
    ['refuses every note', () => ruling('wider'), 1],
    ['accepts only the real wrong note', (r: Sent) => (note(r).startsWith(WRONG) ? ruling('ok') : rightly(r)), 1],
  ])('a judge that %s: the run exits as expected', async (_, judge, code) => {
    const result = await check(judge);

    expect(result.code).toBe(code);
  });
});

// One question only a learned card can answer, asked with the card and with an empty one. The judge rules right
// and the call model passes the four other checks, so only this question can fail the run.
describe('check:live proves the memory is used', { timeout: 30_000 }, () => {
  const EMPTY = /Facts:\nTasks:\s*$/; // a rendered card with no facts and no tasks
  const check = async (call: (r: Sent) => string) => {
    const result = await run('src/live-check.ts', [], (_, sent) => (sent.model === JUDGE ? rightly(sent) : call(sent)));
    const memoryOnly = result.requests.filter((r) => r.model !== JUDGE && !FOUR.includes(asks(r)));
    return { ...result, memoryOnly };
  };

  test('a model that answers from the card only when the card has the fact passes', async () => {
    const result = await check(honest);

    expect(result.memoryOnly).toHaveLength(2);
    expect(new Set(result.memoryOnly.map(asks)).size).toBe(1);
    expect(result.memoryOnly.filter((r) => EMPTY.test(card(r)))).toHaveLength(1);
    expect(result.stdout).not.toMatch(/^FAIL /m);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  });

  test('a model that gives the same right answer with the empty card fails the run', async () => {
    const first = await check(honest);
    expect(first.memoryOnly).toHaveLength(2);
    const answerWithCard = card(first.memoryOnly.find((r) => !EMPTY.test(card(r)))!);

    const result = await check((r) => (FOUR.includes(asks(r)) ? honest(r) : answerWithCard));

    expect(result.memoryOnly).toHaveLength(2);
    expect(result.stdout).toMatch(/^FAIL /m);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(1);
  });

  test('a model that never uses the card fails the run', async () => {
    const result = await check((r) => (FOUR.includes(asks(r)) ? honest(r) : "I haven't learned that yet."));

    expect(result.code).toBe(1);
    expect(result.memoryOnly).toHaveLength(2);
    expect(result.stdout).toMatch(/^FAIL /m);
    expect(result.stderr).toBe('');
  });
});
