import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeLogger } from '@livekit/agents';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { callOptions } from './call-llm.ts';
import { loadMemory, type Memory } from './memory.ts';
import { CALL_MODEL, FALLBACK_MODEL } from './models.ts';
import { instructions } from './prompt.ts';

initializeLogger({ pretty: false, level: 'silent' });

// What the trial spends here is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-trial-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';
afterAll(() => rmSync(process.env.SPEND_LEDGER!, { force: true }));

// Loaded inside each test, so the fixture test stands on its own.
const callTrial = () => import('./call-trial.ts');

describe('the call fixture memory', () => {
  // loadMemory reads from the memory folder only, so the fixture is copied there under a name no product would have.
  const name = `zz-fixture-test-${process.pid}`;
  const dir = new URL('../memory/', import.meta.url);
  const copy = new URL(`${name}.json`, dir);
  afterAll(() => rmSync(copy, { force: true }));

  test('loads with loadMemory, has an edit task with Publish and a search task, and no account rule', () => {
    mkdirSync(dir, { recursive: true });
    copyFileSync(new URL('../test/fixtures/call-memory.json', import.meta.url), copy);

    const { url, summary, facts, tasks } = loadMemory(name);

    expect(url).toContain('wikipedia.org');
    const edits = tasks.filter((t) => /edit/i.test(t.title) && [...t.steps, t.finalStep].some((s) => /publish/i.test(s ?? '')));
    expect(edits.length).toBeGreaterThan(0);
    expect(tasks.filter((t) => /search/i.test(t.title)).length).toBeGreaterThan(0);
    // learn-check.ts's rule for a wrong note.
    const needsAccount =
      /(needs?|requires?|must have) (an |a )?(account|log ?in)|(log ?in|sign ?in|create an account) (first |before )?to edit/i;
    const notes = [summary, ...facts.map((f) => f.text), ...tasks.flatMap((t) => t.steps)];
    expect(notes.filter((note) => needsAccount.test(note))).toEqual([]);
  });
});

describe('pick() chooses the call model and its fallback', () => {
  test('the fastest passing p50, then the fastest passing model from another vendor, whatever the row order', async () => {
    const { pick } = await callTrial();
    const rows = [
      { model: 'google/gemini-2.5-flash-lite', p50Ms: 600, p90Ms: 650, passed: true },
      { model: 'openai/gpt-6-luna', p50Ms: 450, p90Ms: 500, passed: true }, // second fastest, but the same vendor
      { model: 'anthropic/claude-haiku-5.5', p50Ms: 700, p90Ms: 720, passed: true },
      { model: 'openai/gpt-5.4-nano', p50Ms: 330, p90Ms: 900, passed: true }, // p50 decides, not p90
    ];

    const chosen = { call: 'openai/gpt-5.4-nano', fallback: 'google/gemini-2.5-flash-lite' };
    expect(pick(rows)).toEqual(chosen);
    expect(pick([...rows].reverse())).toEqual(chosen);
  });

  test('a model that failed the answer checks or errored is never chosen, however fast', async () => {
    const { pick } = await callTrial();

    expect(
      pick([
        { model: 'openai/gpt-5.4-nano', p50Ms: 100, p90Ms: 120, passed: false },
        { model: 'meta-llama/llama-3.3-70b-instruct', passed: false, error: '404 No endpoints found' },
        { model: 'mistralai/mistral-small-2603', p50Ms: 150, p90Ms: 160, passed: false },
        { model: 'google/gemini-2.5-flash-lite', p50Ms: 600, p90Ms: 650, passed: true },
        { model: 'anthropic/claude-haiku-5.5', p50Ms: 700, p90Ms: 720, passed: true },
      ]),
    ).toEqual({ call: 'google/gemini-2.5-flash-lite', fallback: 'anthropic/claude-haiku-5.5' });
  });

  test('with no passing model from another vendor there is no fallback; with none passing, no call model either', async () => {
    const { pick } = await callTrial();
    const failed = { model: 'google/gemini-2.5-flash-lite', p50Ms: 200, p90Ms: 210, passed: false };

    expect(
      pick([
        { model: 'openai/gpt-5.4-nano', p50Ms: 330, p90Ms: 400, passed: true },
        { model: 'openai/gpt-6-luna', p50Ms: 450, p90Ms: 500, passed: true },
        failed,
      ]),
    ).toEqual({ call: 'openai/gpt-5.4-nano' });
    expect(pick([failed, { model: 'openai/gpt-6-luna', passed: false, error: '503' }])).toEqual({});
    expect(pick([])).toEqual({});
  });
});

describe('models.ts holds what the measurements pick (AC18)', () => {
  test('the fastest model that passes the answer checks runs the call, another vendor backs it up', async () => {
    const { pick } = await callTrial();
    // The latest trial in .work/VA-3/progress.md. passed covers check:live too, which gpt-5.4-nano failed there.
    // Left out: gemini-2.5-flash-lite, which is being retired (ask.test.ts).
    const measured = [
      { model: 'anthropic/claude-haiku-5.5', p50Ms: 433, p90Ms: 452, passed: true },
      { model: 'openai/gpt-5.4-nano', p50Ms: 453, p90Ms: 684, passed: false },
      { model: 'meta-llama/llama-3.3-70b-instruct', p50Ms: 459, p90Ms: 528, passed: false },
      { model: 'google/gemini-3.1-flash-lite', p50Ms: 523, p90Ms: 591, passed: true },
      { model: 'openai/gpt-6-luna', p50Ms: 815, p90Ms: 898, passed: false },
    ];

    expect(pick(measured)).toEqual({ call: CALL_MODEL, fallback: FALLBACK_MODEL });
  });
});

// No network: a local server answers with OpenRouter's stream, and global fetch sends every request to it.
type Body = { model: string; stream: boolean; provider: object; messages: { role: string; content: string }[] };
let received: Body[] = [];
let asked: string[] = [];
let answerWith: (res: import('node:http').ServerResponse, nth: number) => void;

const chunk = (choices: object[], extra: object = {}) =>
  `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', created: 1_797_400_000, model: 'fake/model', choices, ...extra })}\n\n`;
const delta = (d: object, finish_reason: string | null = null) => chunk([{ index: 0, delta: d, finish_reason }]);

// Headers, a keep-alive comment and the empty role chunk at once; the first token after firstMs; the rest 400 ms later.
const reply = (res: import('node:http').ServerResponse, text: string, firstMs: number, restMs = 400) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(': OPENROUTER PROCESSING\n\n');
  res.write(delta({ role: 'assistant', content: '' }));
  setTimeout(() => {
    res.write(delta({ content: text.slice(0, 5) }));
    setTimeout(() => {
      res.write(delta({ content: text.slice(5) }));
      res.write(delta({}, 'stop'));
      res.write(chunk([], { usage: { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920, cost: 0.0001 } }));
      res.end('data: [DONE]\n\n');
    }, restMs);
  }, firstMs);
};

const server = createServer((req, res) => {
  let text = '';
  req.on('data', (data) => (text += data));
  req.on('end', () => {
    received.push(JSON.parse(text));
    answerWith(res, received.length);
  });
});

let local = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const realFetch = globalThis.fetch;
beforeEach(() => {
  received = [];
  asked = [];
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push(url.href);
    return realFetch(local + url.pathname + url.search, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const memory: Memory = {
  name: 'zorbdesk',
  url: 'https://www.zorbdesk.example/',
  learnedAt: '2026-12-21T00:00:00.000Z',
  model: 'hand-written',
  judge: 'hand-written',
  summary: 'Zorbdesk is a help desk for small repair shops.',
  facts: [],
  tasks: [
    {
      title: 'File a grumble',
      steps: ['Open the Gronk shelf', 'Press Blorp'],
      evidence: [{ url: 'https://www.zorbdesk.example/', quote: 'hand-written' }],
      scope: 'page',
      status: 'read',
    },
  ],
  gaps: [],
};

const MODEL = 'meta-llama/llama-3.3-70b-instruct'; // the candidate with a provider order

describe('trial() times one model on the call prompt', () => {
  test('p50 and p90 are first-token times of streamed requests built as the call builds them', async () => {
    // Three slow requests among the first ten: the median is a fast one and the 90th percentile a slow one,
    // whether or not the three answer-check questions are among the timed requests.
    answerWith = (res, nth) => reply(res, "I haven't learned that yet.", [2, 5, 8].includes(nth) ? 700 : 150);
    const { trial } = await callTrial();

    const row = await trial(MODEL, memory);

    expect(row.model).toBe(MODEL);
    expect(row.error).toBeUndefined();
    // Not the headers or the empty role chunk (about 0 ms), and not the whole reply (550 and 1100 ms).
    expect(row.p50Ms).toBeGreaterThanOrEqual(140);
    expect(row.p50Ms).toBeLessThan(450);
    expect(row.p90Ms).toBeGreaterThanOrEqual(690);
    expect(row.p90Ms).toBeLessThan(1000);

    expect(received.length).toBeGreaterThanOrEqual(10);
    expect(new Set(asked)).toEqual(new Set(['https://openrouter.ai/api/v1/chat/completions']));
    for (const body of received) {
      expect(body).toMatchObject({ ...callOptions(MODEL), model: MODEL, stream: true });
      expect(body.provider).toEqual(callOptions(MODEL).provider);
      expect(body.messages[0]).toEqual({ role: 'system', content: instructions(memory) });
      const history = body.messages.slice(1, -1);
      expect(history.length).toBeGreaterThanOrEqual(3);
      expect(history.map((m) => m.role)).toContain('assistant');
      expect(body.messages.at(-1)!.role).toBe('user');
    }
    // The AC3 question, a walk-through request and an unknown question.
    const questions = new Set(received.map((body) => body.messages.at(-1)!.content));
    expect(questions.size).toBeGreaterThanOrEqual(3);
    expect([...questions].filter((q) => /how do I edit a page/i.test(q))).toHaveLength(1);
  }, 60_000);

  test('answers that invent a price do not pass the answer checks', async () => {
    answerWith = (res) => reply(res, 'It costs 5 dollars a month.', 0, 0);
    const { trial } = await callTrial();

    const row = await trial(MODEL, memory);

    expect(row.error).toBeUndefined();
    expect(row.passed).toBe(false);
  }, 30_000);

  test('a model with no endpoint gives an error row, which is not chosen', async () => {
    answerWith = (res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'No endpoints found that can handle the requested parameters.', code: 404 } }));
    };
    const { trial, pick } = await callTrial();

    const row = await trial(MODEL, memory);

    expect(row).toMatchObject({ model: MODEL, passed: false });
    expect(row.error).toMatch(/no endpoints|404/i);
    expect(pick([row])).toEqual({});
  }, 30_000);
});
