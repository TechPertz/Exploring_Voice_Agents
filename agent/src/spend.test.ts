import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type Memory, saveMemory } from './memory.ts';
import { CALL_MODEL } from './models.ts';

// Imported per test, so that each one reports on its own.
const load = () => import('./spend.ts');

// No test touches the real ledger: SPEND_LEDGER points every one, and every script it starts, at its own file.
let dir = '';
let ledger = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zz-spend-'));
  ledger = join(dir, 'spend.jsonl');
  vi.stubEnv('SPEND_LEDGER', ledger);
  vi.stubEnv('SPEND_CAP_USD', undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const entry = (costUsd: unknown) =>
  JSON.stringify({ at: '2026-12-26T09:00:00.000Z', script: 'learn.ts', model: 'fake/model', costUsd });
const seed = (...lines: string[]) => writeFileSync(ledger, lines.map((l) => `${l}\n`).join(''));
const lines = () =>
  readFileSync(ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { at: string; script: string; model: string; costUsd: number });

describe('the ledger', () => {
  test('recordSpend appends one line with the time, creating the folder', async () => {
    const { recordSpend } = await load();
    const path = join(dir, 'not', 'yet', 'spend.jsonl');
    vi.stubEnv('SPEND_LEDGER', path);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T10:00:00.000Z'));

    recordSpend({ script: 'ask.ts', model: 'fake/model', costUsd: 0.000123 });
    recordSpend({ script: 'learn.ts', model: 'fake/judge', costUsd: 0.5 });

    const written = readFileSync(path, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    expect(written).toEqual([
      { at: expect.any(String), script: 'ask.ts', model: 'fake/model', costUsd: 0.000123 },
      { at: expect.any(String), script: 'learn.ts', model: 'fake/judge', costUsd: 0.5 },
    ]);
    expect(written.map((w) => Date.parse(w.at))).toEqual(Array(2).fill(Date.parse('2026-12-26T10:00:00.000Z')));
  });

  test('a missing ledger is $0 spent, with the whole $3 left', async () => {
    const { spentUsd, spendLeft } = await load();

    expect(spentUsd()).toBe(0);
    expect(spendLeft()).toBe(3);
  });

  test('the cost of every line is added up and taken from SPEND_CAP_USD', async () => {
    const { spentUsd, spendLeft } = await load();
    seed(entry(1), entry(0.25), entry(0));

    expect(spentUsd()).toBeCloseTo(1.25, 10);
    expect(spendLeft()).toBeCloseTo(1.75, 10);
    vi.stubEnv('SPEND_CAP_USD', '5');
    expect(spendLeft()).toBeCloseTo(3.75, 10);
  });

  test.each<[string, string]>([
    ['cut off mid-write', '{"at":"2026-12-26T09:00:00.000Z","script":"learn.ts","costUsd":'],
    ['without a cost', JSON.stringify({ at: '2026-12-26T09:00:00.000Z', script: 'learn.ts', model: 'fake/model' })],
    ['with a cost that is not a number', entry('0.5')],
  ])('a line %s throws, so nothing is spent on an unknown total', async (_, bad) => {
    const { spentUsd, spendLeft, moneyLimit } = await load();
    seed(entry(0.1), bad, entry(0.2));

    expect(() => spentUsd()).toThrow(/spend|ledger/i);
    expect(() => spendLeft()).toThrow(/spend|ledger/i);
    expect(() => moneyLimit(0.5)).toThrow(/spend|ledger/i);
  });
});

describe("a script's money limit", () => {
  test('is its own while that much is left, else what is left', async () => {
    const { moneyLimit } = await load();
    seed(entry(2.9));

    expect(moneyLimit(0.05)).toBe(0.05);
    expect(moneyLimit(0.5)).toBeCloseTo(0.1, 10);
  });

  test('$0.05 left is still enough', async () => {
    const { moneyLimit } = await load();
    vi.stubEnv('SPEND_CAP_USD', '0.05');

    expect(moneyLimit(0.5)).toBe(0.05);
  });

  test.each<[string, number]>([
    ['$0.04 left', 2.96],
    ['the cap already passed', 3.2],
  ])('with %s it refuses', async (_, spent) => {
    const { moneyLimit } = await load();
    seed(entry(spent));

    expect(() => moneyLimit(0.5)).toThrow(/spend|left|cap|\$/i);
  });
});

describe('spendLine', () => {
  test('gives the total against the $3 cap, to the cent', async () => {
    const { spendLine } = await load();

    expect(spendLine()).toBe('OpenRouter this revision: $0.00 of $3.00');
    seed(entry(1.2), entry(0.034));
    expect(spendLine()).toBe('OpenRouter this revision: $1.23 of $3.00');
  });

  test('names the cap in use', async () => {
    const { spendLine } = await load();
    vi.stubEnv('SPEND_CAP_USD', '5');
    seed(entry(4));

    expect(spendLine()).toBe('OpenRouter this revision: $4.00 of $5.00');
  });
});

// --- the paid scripts ---
// The real `node src/<script>.ts` in its own process. OpenRouter's address is swapped for a local server, which also
// plays the product site for learn.ts. For check:learn, learn.ts is swapped too (as in learn-check.test.ts), so that
// nothing opens a browser on the real site.
const AGENT = new URL('../', import.meta.url);
const FAKE_LEARN = `
  export async function learnCommand() {
    const res = await fetch(process.env.FAKE_SERVER + '/learn', { method: 'POST', body: '{}' });
    throw new Error((await res.json()).error.message);
  }
`;
// learn-check.ts deletes the run files in memory/ next to it, so it runs from a throwaway copy of agent/.
const APP = pathToFileURL(`${realpathSync(mkdtempSync(join(tmpdir(), 'zz-spend-app-')))}/`);
cpSync(new URL('src/', AGENT), new URL('src/', APP), { recursive: true });
cpSync(new URL('package.json', AGENT), new URL('package.json', APP));
symlinkSync(fileURLToPath(new URL('node_modules', AGENT)), fileURLToPath(new URL('node_modules', APP)));
afterAll(() => rmSync(APP, { recursive: true, force: true }));
const preload = (fakeLearn: boolean) =>
  `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    if (${fakeLearn}) registerHooks({
      load(url, context, nextLoad) {
        if (url !== ${JSON.stringify(new URL('src/learn.ts', APP).href)}) return nextLoad(url, context);
        return { format: 'module', source: ${JSON.stringify(FAKE_LEARN)}, shortCircuit: true };
      },
    });
    const real = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const { origin, pathname } = new URL(url);
      return real(origin === 'https://openrouter.ai' ? process.env.FAKE_SERVER + pathname : url, init);
    };
  `)}`;

const DIR = new URL('memory/', AGENT);
const hadDir = existsSync(DIR);
const PREFIX = `zz-spend-${process.pid}`;
let count = 0;
const newName = () => `${PREFIX}-${++count}`;
afterEach(() => {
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
  facts: [],
  tasks: [],
  gaps: [],
});

const PAGE = `<!doctype html><title>Zorbdesk</title><h1>Zorbdesk</h1><p>${'Zorbdesk is a help desk for small repair shops. '.repeat(8)}</p>`;

type Sent = { model: string; messages: { content: string }[] };
type Reply = { status: number; body: object };
const answers = (content: string, cost: number): Reply => ({
  status: 200,
  body: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { cost } },
});
const refuses: Reply = { status: 400, body: { error: { code: 400, message: 'Invalid request parameters' } } };

async function run(script: string, args: (site: string) => string[], reply: Reply = answers('A help desk.', 0.001)) {
  const requests: Sent[] = []; // everything that would cost money, a learn run of check:learn included
  const pages: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      pages.push(req.url!);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return void res.end(PAGE);
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { LEARN_MODEL: _, JUDGE_MODEL: _j, ...inherited } = process.env;
  const child = spawn(
    process.execPath,
    ['--import', preload(script === 'learn-check.ts'), `src/${script}`, ...args(`${origin}/`)],
    { cwd: script === 'learn-check.ts' ? APP : AGENT, env: { ...inherited, OPENROUTER_API_KEY: 'test-key', FAKE_SERVER: origin }, timeout: 45_000 },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  return { code, output, requests, pages };
}

// What each paid script is started with. ask.ts needs a saved memory and learn.ts a site.
const SCRIPTS: [string, () => (site: string) => string[]][] = [
  ['learn.ts', () => {
    const name = newName();
    return (site) => [name, site];
  }],
  ['ask.ts', () => {
    const name = newName();
    saveMemory(memory(name));
    return () => [name, 'What is it?'];
  }],
  ['live-check.ts', () => () => []],
  ['learn-check.ts', () => () => ['1']],
];

describe('the paid scripts', { timeout: 60_000 }, () => {
  test.each(SCRIPTS)('%s refuses to start with under $0.05 left, and pays for nothing', async (script, args) => {
    seed(entry(2.96));

    const result = await run(script, args());

    expect({ code: result.code, requests: result.requests.length, pages: result.pages }).toEqual({
      code: 1,
      requests: 0,
      pages: [],
    });
    expect(result.output).toMatch(/spend|ledger|left|\$3/i);
  });

  test.each(SCRIPTS)('%s stops on a malformed ledger line, and pays for nothing', async (script, args) => {
    seed(entry(0.1), '{"costUsd":');

    const result = await run(script, args());

    expect({ code: result.code, requests: result.requests.length }).toEqual({ code: 1, requests: 0 });
    expect(result.output).toMatch(/spend|ledger/i);
  });

  test.each(SCRIPTS)('%s prints the spend line when it fails too', async (script, args) => {
    seed(entry(1));

    const result = await run(script, args(), refuses);

    expect(result.output).toContain('OpenRouter this revision: $1.00 of $3.00');
    expect(result.code).toBe(1);
  });

  test("ask.ts logs each reply under its own name and prints a total that includes them", async () => {
    const name = newName();
    saveMemory(memory(name));
    seed(entry(1));

    const result = await run('ask.ts', () => [name, 'What is it?', 'Who is it for?'], answers('A help desk.', 0.5));

    expect(result.code).toBe(0);
    expect(lines().slice(1)).toEqual(
      Array(2).fill({ at: expect.any(String), script: 'ask.ts', model: CALL_MODEL, costUsd: 0.5 }),
    );
    expect(result.output).toContain('OpenRouter this revision: $2.00 of $3.00');
  });

  test("learn.ts gives its run only what is left when that is under its own $0.50", async () => {
    const name = newName();
    seed(entry(2.9));

    const result = await run('learn.ts', (site) => [name, site], refuses);

    // The money used and allowed is in the status line the model is sent with every step.
    expect(result.requests[0]?.messages.at(-1)?.content).toContain('$0.00 of $0.10');
  });
});
