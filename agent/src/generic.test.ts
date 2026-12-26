import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadMemory } from './memory.ts';
import type { Message } from './openrouter.ts';

// What these tests spend is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-generic-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';

// AC6: nothing in the code is about one product; any name and URL is learned the same way.
vi.setConfig({ testTimeout: 90_000 });

// The live checks, and the answer checks they share, name the product they grade; nothing the product runs on may.
const LIVE_CHECKS = ['live-check.ts', 'learn-check.ts', 'answer-checks.ts', 'call-check.ts'];

describe('no product-specific text in agent/src outside tests and live-check.ts', () => {
  test("no source file mentions 'wikipedia', in any case", () => {
    const src = new URL('./', import.meta.url);
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !LIVE_CHECKS.includes(f),
    );
    const mentions = files.flatMap((f) =>
      readFileSync(new URL(f, src), 'utf8')
        .split('\n')
        .flatMap((line, i) => (/wikipedia/i.test(f) || /wikipedia/i.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : [])),
    );

    // The scan really looked at the code.
    expect(files).toEqual(expect.arrayContaining(['learn.ts', 'browser.ts', 'memory.ts', 'prompt.ts', 'ask.ts', 'main.ts']));
    expect(mentions).toEqual([]);
  });
});

// Two made-up products that share nothing: host, start path, words.
const PRODUCTS = [
  {
    slug: 'fernwick',
    host: 'www.fernwick.localhost',
    start: '/',
    guide: '/help/hives',
    about: `Fernwick is a record book for beekeepers. Every hive has its own card, every visit is noted on the card,
      and the Smoke list shows which hives are due for a look this week so that none is left out over the summer.`,
    fact: 'A record book for beekeepers.',
    quote: 'a record book for beekeepers', // copied from `about`
    task: 'Add a hive card',
    steps: ['Open the Smoke list', 'Press New card'],
  },
  {
    slug: 'quillmere',
    host: 'app.quillmere.localhost',
    start: '/welcome',
    guide: '/docs/bookings',
    about: `Quillmere takes bookings for village halls. Caretakers mark the rooms and the hours that are free, clubs pick
      a slot from the Lantern board, and the hall diary then shows who holds the key on each evening of the month.`,
    fact: 'Takes bookings for village halls.',
    quote: 'takes bookings for village halls',
    task: 'Book a room',
    steps: ['Open the Lantern board', 'Pick a free slot'],
  },
];
type Product = (typeof PRODUCTS)[number];

let port = 0;
const at = (p: Product, path = p.start) => `http://${p.host}:${port}${path}`;

const site = createServer((req, res) => {
  const p = PRODUCTS.find((x) => req.headers.host?.startsWith(x.host));
  if (!p) return void res.writeHead(404).end();
  const body = req.url === p.guide ? `<h1>${p.task}</h1><p>${p.steps.join(', then ')}.</p>` : `<h1>${p.slug}</h1>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><title>${p.slug}</title>${body}<p>${p.about}</p>`);
});

// --- the real CLI, with only OpenRouter's address swapped for a local scripted model ---
type Sent = { model: string; messages: Message[]; tools: unknown[]; provider: { max_price: unknown } };

const AGENT = new URL('../', import.meta.url);
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const { origin, pathname } = new URL(url);
    return real(origin === 'https://openrouter.ai' ? process.env.FAKE_OPENROUTER + pathname : url, init);
  };
`)}`;

async function learnCli(name: string, url: string, calls: [string, object][]) {
  const requests: Sent[] = []; // the learner's
  const judged: Sent[] = [];
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const sent = JSON.parse(body);
      // The judge asks without tools; it passes every note here.
      if (!sent.tools) {
        judged.push(sent);
        const content = JSON.stringify({ verdict: 'ok', scope: 'page', reason: 'The quote says it.' });
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { cost: 0.0001 } }),
        );
      }
      requests.push(sent);
      const next = calls[requests.length - 1];
      if (!next) {
        res.writeHead(402, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify({ error: { message: 'test: more model calls than the script has turns' } }));
      }
      const [tool, args] = next;
      const call = { id: `call_${requests.length}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }],
          usage: { cost: 0.001, prompt_tokens: 1000, completion_tokens: 100 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const { LEARN_MODEL: _, JUDGE_MODEL: _j, ...inherited } = process.env;
  const child = spawn(process.execPath, ['--import', PRELOAD, 'src/learn.ts', name, url], {
    cwd: AGENT,
    env: {
      ...inherited,
      OPENROUTER_API_KEY: 'test-key',
      FAKE_OPENROUTER: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    },
    timeout: 40_000,
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
  return { code, stderr, requests, judged };
}

// The real memory folder, so only names no product would have.
const DIR = new URL('../memory/', import.meta.url);
const PREFIX = `zz-generic-test-${process.pid}`;

beforeAll(async () => {
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  port = (site.address() as AddressInfo).port;
});
afterAll(async () => {
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});

describe('a different name and URL produces a memory the same way', () => {
  test('two unrelated sites get the same instructions and tools, and each its own memory', async () => {
    const learnProduct = async (p: Product) => {
      const name = `${PREFIX}-${p.slug}`;
      const guide = `${p.steps.join(', then ')}.`; // as the guide page words it
      const result = await learnCli(name, at(p), [
        ['save_fact', { topic: 'what it is', text: p.fact, quotes: [p.quote] }],
        ['open', { url: at(p, p.guide) }],
        ['save_task', { title: p.task, steps: p.steps, quotes: [guide] }],
        ['finish', { summary: p.fact, main_tasks: [p.task] }],
      ]);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(loadMemory(name)).toEqual({
        name,
        url: at(p),
        learnedAt: expect.any(String),
        model: 'deepseek/deepseek-v4.1-flash-1214',
        judge: 'anthropic/claude-haiku-5.5',
        summary: p.fact,
        facts: [{ topic: 'what it is', text: p.fact, evidence: [{ url: at(p), quote: p.quote }], scope: 'page' }],
        tasks: [
          { title: p.task, steps: p.steps, evidence: [{ url: at(p, p.guide), quote: guide }], scope: 'page', status: 'read' },
        ],
        gaps: [],
      });
      expect(result.judged.map((r) => r.model)).toEqual(Array(2).fill('anthropic/claude-haiku-5.5'));
      return { name, requests: result.requests };
    };
    const [one, two] = PRODUCTS as [Product, Product];

    const first = await learnProduct(one);
    const firstFile = readFileSync(new URL(`${first.name}.json`, DIR), 'utf8');
    const second = await learnProduct(two);

    // What the model is told differs by the address and nothing else.
    const told = (sent: Sent, p: Product) => ({
      model: sent.model,
      maxPrice: sent.provider.max_price,
      tools: sent.tools,
      system: String(sent.messages[0]!.content).replaceAll(at(p), '<url>'),
    });
    expect(told(second.requests[0]!, two)).toEqual(told(first.requests[0]!, one));
    expect(told(first.requests[0]!, one).system).toContain('<url>');
    expect(readFileSync(new URL(`${first.name}.json`, DIR), 'utf8')).toBe(firstFile);
  });
});
