import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { openBrowser } from './browser.ts';
import { type Memory, loadMemory, saveMemory } from './memory.ts';
import type { Message, Tool, chat } from './openrouter.ts';
import { tryTask } from './try.ts';

// A scripted fake model drives the real browser over a made-up local site, Zorbdesk.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

// --- the site ---
let hits: { method: string; path: string }[] = [];
let port = 0;
const at = (path = '/') => `http://www.zorbdesk.localhost:${port}${path}`;

const PAGES: Record<string, string> = {
  '/': `<h1>Zorbdesk home</h1><p>Press Write a grumble to start one.</p><a href="/new">Write a grumble</a>`,
  '/new': `<h1>New grumble</h1>
    <p>Type your grumble into the Grumble text box.</p>
    <p>Read it over with Preview grumble before filing.</p>
    <p>Pick a shelf sends it to the Gronk shelf.</p>
    <p>Mark urgent moves it to the front.</p>
    <input aria-label="Grumble text">
    <button onclick="fetch('/clicked?b=preview')">Preview grumble</button>
    <button onclick="fetch('/clicked?b=shelf')">Pick a shelf</button>
    <button onclick="fetch('/clicked?b=urgent')">Mark urgent</button>
    <button onclick="fetch('/publish', {method: 'POST', body: 'x'}).catch(() => {})">Go live</button>
    <button onclick="document.querySelector('form').remove()">Close editor</button>
    <form method="post" action="/publish"><button>Publish grumble</button></form>`,
  '/busy': `<h1>Busy desk</h1><p id="out">Shelves are hidden.</p>
    <button onclick="fetch('/ping', {method: 'POST'}).catch(() => {}); document.getElementById('out').textContent = 'Shelves are shown.'">Show shelves</button>
    <script>fetch('/ping', {method: 'POST'}).catch(() => {})</script>`,
  '/draft': `<h1>Draft</h1><form method="post" action="/save"
    onsubmit="document.querySelector('h1').textContent = 'Saving'"><button>Check draft</button></form>`,
  '/help': `<h1>Filing a grumble</h1><p>Open the Gronk shelf, then press Blorp.</p>`,
  '/autosave': `<h1>Shelf desk</h1><p id="out">Shelves are hidden.</p>
    <button onclick="fetch('/shelves', {method: 'POST', body: 'x'}).catch(() => {}); document.getElementById('out').textContent = 'Shelves are shown.'">Show shelves</button>
    <input aria-label="Shelf name" oninput="fetch('/shelf-name', {method: 'PUT', body: this.value}).catch(() => {})">`,
  '/counted': `<h1>Counted desk</h1><script>fetch('/count', {method: 'POST', body: 'x'}).catch(() => {})</script>`,
};

const server = createServer((req, res) => {
  const path = req.url ?? '/';
  hits.push({ method: req.method ?? '', path });
  res.writeHead(path === '/gone' ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><title>Zorbdesk</title>${PAGES[path.split('?')[0]!] ?? '<p>ok</p>'}`);
});
const paths = () => hits.map((h) => h.path);
const writes = () => hits.filter((h) => !['GET', 'HEAD', 'OPTIONS'].includes(h.method));

// --- the fake model: the same signature as openrouter's chat, replies in its Message shape ---
type Turn = (messages: Message[]) => Message;

let callId = 0;
const call =
  (name: string, args: object = {}): Turn =>
  () => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id: `call_${++callId}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });
const times = (n: number, turn: Turn) => Array.from({ length: n }, () => turn);

const textOf = (m: Message): string => {
  const content = m.content as string | null | { type: string; text?: string }[];
  if (typeof content === 'string' || content === null) return content ?? '';
  return content.map((part) => part.text ?? '').join('\n');
};
// What our code told the model: tool results and notes, not the model's own words or the standing prompt.
const fromCode = (messages: Message[]) =>
  messages.filter((m) => m.role === 'tool' || m.role === 'user').map(textOf).join('\n');

// The ref on the newest snapshot line that carries `label`.
const refOf = (messages: Message[], label: string) => {
  const line = fromCode(messages)
    .split('\n')
    .findLast((l) => l.includes(label) && l.includes('[ref='));
  if (!line) throw new Error(`test: no ref for ${label} in:\n${fromCode(messages)}`);
  return line.match(/\[ref=(\w+)\]/)![1]!;
};
const open = (path = '/'): Turn => (messages) => call('open', { url: at(path) })(messages);
const click =
  (label: string): Turn =>
  (messages) =>
    call('click', { ref: refOf(messages, label) })(messages);
const type =
  (label: string, text: string): Turn =>
  (messages) =>
    call('type', { ref: refOf(messages, label), text })(messages);

// Actions are logged one per line with their number first, as in `3. click {"ref":"e5"}: done`.
// Gives the number of the `i`th (from 0) logged action of that tool.
const nth = (messages: Message[], tool: 'click' | 'type', i: number) => {
  const line = new RegExp(`^[^\\d\\n]{0,12}(\\d+)[^\\d\\n]{0,8}\\b${tool}\\b[^\\d\\n]{0,4}\\{`, 'gm');
  const numbers = [...new Set([...fromCode(messages).matchAll(line)].map((m) => Number(m[1])))];
  if (numbers[i] === undefined) throw new Error(`test: no numbered ${tool} action ${i} in:\n${fromCode(messages)}`);
  return numbers[i]!;
};

type Verdict = { verdict: 'ok' | 'wider' | 'unsupported'; scope: 'page' | 'kind of page' | 'product'; reason: string };
const OK: Verdict = { verdict: 'ok', scope: 'page', reason: 'The quotes say the same as the note.' };
type Request = { model: string; messages: Message[]; tools: Tool[] };

function script(turns: Turn[], { costUsd = 0.001, judge = (): Verdict => OK, judgeCost = 0 } = {}) {
  const requests: Request[] = []; // the trying model's
  const judged: Request[] = [];
  const trace: object[] = [];
  const fake: typeof chat = async (model, messages, _maxPrice, tools = []) => {
    const sent = structuredClone({ model, messages, tools });
    // judge() asks without tools; the trying model always has them.
    if (!tools.length) {
      judged.push(sent);
      return { message: { role: 'assistant', content: JSON.stringify(judge()) }, costUsd: judgeCost };
    }
    requests.push(sent);
    const turn = turns[requests.length - 1];
    if (!turn) throw new Error('test: more model calls than the script has turns');
    return { message: turn(sent.messages), costUsd };
  };
  return { fake, requests, judged, trace };
}
const lastResult = (model: ReturnType<typeof script>, i: number) => textOf(model.requests[i]!.messages.at(-1)!);

// --- the walk through the task ---
const QUOTES = {
  write: 'Press Write a grumble to start one.',
  type: 'Type your grumble into the Grumble text box.',
  preview: 'Read it over with Preview grumble before filing.',
  shelf: 'Pick a shelf sends it to the Gronk shelf.',
  urgent: 'Mark urgent moves it to the front.',
};
const STEPS = ['Press Write a grumble', 'Type the grumble into Grumble text', 'Press Preview grumble'];

type Result = {
  worked: boolean;
  steps: { text: string; action: number | null; quote: string }[];
  stopped_before: string | null;
};
const good = (messages: Message[]): Result => ({
  worked: true,
  steps: [
    { text: STEPS[0]!, action: nth(messages, 'click', 0), quote: QUOTES.write },
    { text: STEPS[1]!, action: nth(messages, 'type', 0), quote: QUOTES.type },
    { text: STEPS[2]!, action: nth(messages, 'click', 1), quote: QUOTES.preview },
  ],
  stopped_before: refOf(messages, 'button "Publish grumble"'),
});
// task_result: the good one, with whatever `change` does to it.
const done =
  (change: (r: Result, messages: Message[]) => Result = (r) => r): Turn =>
  (messages) =>
    call('task_result', change(good(messages), messages))(messages);
const withStep = (i: number, over: Partial<Result['steps'][number]>) => (r: Result) => ({
  ...r,
  steps: r.steps.with(i, { ...r.steps[i]!, ...over }),
});

const WALK = () => [
  open(),
  click('link "Write a grumble"'),
  type('textbox "Grumble text"', 'The shelf wobbles'),
  click('button "Preview grumble"'),
];

// The task as learn() saves it: read from a help page, not tried.
const readTask = (): Memory['tasks'][number] => ({
  title: 'File a grumble',
  steps: ['Open the Gronk shelf', 'Press Blorp'],
  evidence: [{ url: at('/help'), quote: 'Open the Gronk shelf, then press Blorp.' }],
  scope: 'page',
  status: 'read',
});

const triedTask = (): Memory['tasks'][number] => ({
  title: 'File a grumble',
  steps: STEPS,
  evidence: [
    { url: at('/'), quote: QUOTES.write },
    { url: at('/new'), quote: QUOTES.type },
    { url: at('/new'), quote: QUOTES.preview },
  ],
  scope: 'page',
  status: 'tried',
  finalStep: 'click "Publish grumble"',
});

// --- one try ---
let browser: Awaited<ReturnType<typeof openBrowser>>;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const DIR = new URL('../memory/', import.meta.url);
const PREFIX = `zz-try-test-${process.pid}`;

beforeEach(async () => {
  hits = [];
  browser = await openBrowser(at('/'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await browser?.close();
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});

const run = (model: ReturnType<typeof script>, over: { maxCost?: number; maxMs?: number } = {}) =>
  tryTask(readTask(), {
    chat: model.fake,
    browser,
    model: 'fake/model',
    judge: 'fake/judge',
    url: at('/'),
    maxCost: 0.5,
    maxMs: 15 * 60_000,
    trace: (line: object) => void model.trace.push(line),
    ...over,
  });

describe("a task is 'tried' only when every step has its own successful action and the final control is on the page", () => {
  test('the corrected steps, one quote per step and the name of the final control as finalStep', async () => {
    const model = script([...WALK(), done()], { judgeCost: 0.01 });

    const { task, costUsd } = await run(model);

    expect(task).toEqual(triedTask());
    expect(costUsd).toBeCloseTo(0.015, 10); // 5 turns and 1 check
    expect(model.requests.map((r) => r.model)).toEqual(Array(5).fill('fake/model'));
    expect(model.judged.map((r) => r.model)).toEqual(['fake/judge']);
    const asked = model.judged[0]!.messages.filter((m) => m.role !== 'system').map(textOf).join('\n');
    for (const part of ['File a grumble', ...STEPS, ...Object.values(QUOTES).slice(0, 3)]) expect(asked).toContain(part);
    // The final control was on the screen and was never pressed.
    expect(paths()).toContain('/clicked?b=preview');
    expect(paths()).not.toContain('/publish');
    expect(writes()).toEqual([]);
    expect(browser.blocked()).toEqual([]);
  });

  test('a task with no final control is tried without a finalStep', async () => {
    const model = script([...WALK(), done((r) => ({ ...r, stopped_before: null }))]);

    const { task } = await run(model);

    const { finalStep: _, ...expected } = triedTask();
    expect(task).toEqual(expected);
    expect(task).not.toHaveProperty('finalStep');
  });

  test("a judge scope 'product' with quotes from two pages is kept", async () => {
    const model = script([...WALK(), done()], { judge: () => ({ ...OK, scope: 'product' }) });

    const { task } = await run(model);

    expect(task).toEqual({ ...triedTask(), scope: 'product' });
  });

  test('a tried task with 5 step quotes saves and loads', async () => {
    const model = script([
      ...WALK(),
      click('button "Pick a shelf"'),
      click('button "Mark urgent"'),
      done((r, messages) => ({
        ...r,
        steps: [
          ...r.steps,
          { text: 'Press Pick a shelf', action: nth(messages, 'click', 2), quote: QUOTES.shelf },
          { text: 'Press Mark urgent', action: nth(messages, 'click', 3), quote: QUOTES.urgent },
        ],
      })),
    ]);

    const { task } = await run(model);

    expect(task.status).toBe('tried');
    expect(task.steps).toEqual([...STEPS, 'Press Pick a shelf', 'Press Mark urgent']);
    expect(task.evidence.map((e) => e.quote)).toEqual(Object.values(QUOTES));
    const memory: Memory = {
      name: `${PREFIX}-five`,
      url: at('/'),
      learnedAt: new Date().toISOString(),
      model: 'fake/model',
      judge: 'fake/judge',
      summary: 'A help desk.',
      facts: [],
      tasks: [task],
      gaps: [],
    };
    saveMemory(memory);
    expect(loadMemory(memory.name)).toEqual(memory);
  });
});

describe("a step reusing an action, naming a failed action, or with a quote not on a read page keeps status 'read'", () => {
  test.each<[string, (r: Result, messages: Message[]) => Result]>([
    ['two steps naming the same action', (r) => withStep(2, { action: r.steps[0]!.action })(r)],
    ['a step with no action', withStep(2, { action: null })],
    ['an action number that was never logged', withStep(2, { action: 99 })],
    ['a quote on no page', withStep(2, { quote: 'The Newt plan is free forever.' })],
    ['a quote from a page not read in this try', withStep(2, { quote: 'Open the Gronk shelf, then press Blorp.' })],
    ['a quote of one word', withStep(2, { quote: 'Preview' })],
    ['no steps at all', (r) => ({ ...r, steps: [] })],
    ['worked false', (r) => ({ ...r, worked: false })],
    ['a final control that is not on the page', (r) => ({ ...r, stopped_before: 'e999' })],
  ])('%s', async (_, change) => {
    const model = script([...WALK(), done(change)]);

    const { task, costUsd } = await run(model);

    expect(task).toEqual(readTask());
    expect(model.requests).toHaveLength(5);
    expect(costUsd).toBeGreaterThanOrEqual(0.005);
  });

  const FAILED = () => [
    open(),
    click('link "Write a grumble"'),
    type('textbox "Grumble text"', 'The shelf wobbles'),
    call('click', { ref: 'e999' }),
    click('button "Preview grumble"'),
  ];

  test.each([
    ['the failed click', 1, 'read'],
    ['the click that worked after it', 2, 'tried'],
  ] as const)('a step naming %s', async (_, i, status) => {
    const model = script([...FAILED(), done((r, m) => withStep(2, { action: nth(m, 'click', i) })(r))]);

    const { task } = await run(model);

    expect(lastResult(model, 4)).toContain('no control e999');
    expect(task).toEqual(status === 'read' ? readTask() : triedTask());
  });

  test('a step naming a click whose write was blocked', async () => {
    const model = script([
      ...WALK(),
      click('button "Go live"'),
      done((r, m) => withStep(2, { action: nth(m, 'click', 2) })(r)),
    ]);

    const { task } = await run(model);

    expect(lastResult(model, 5)).toContain(`blocked: POST ${at('/publish')}`);
    expect(writes()).toEqual([]);
    expect(task).toEqual(readTask());
  });

  // The page of /busy POSTs as it loads, and its button's own click handler POSTs too.
  test.each([
    ['an open counts although a background POST was blocked', 1, 'tried'],
    ['a click that changes the page does not count when its own handler sends the POST', 2, 'read'],
  ] as const)('a step naming %s', async (_, action, status) => {
    const model = script([open('/busy'), click('button "Show shelves"'), ...WALK(), done((r) => withStep(0, { action })(r))]);

    const { task } = await run(model);

    expect(browser.blocked()).toEqual([`POST ${at('/ping')}`, `POST ${at('/ping')}`]);
    expect(writes()).toEqual([]);
    expect(task).toEqual(status === 'read' ? readTask() : triedTask());
  });

  test('a form submit that was blocked fails the click, even when the page changed', async () => {
    const model = script([open('/draft'), click('button "Check draft"'), ...WALK(), done((r) => withStep(0, { action: 2 })(r))]);

    const { task } = await run(model);

    expect(lastResult(model, 2)).toContain(`blocked: POST ${at('/save')}`);
    expect(task).toEqual(readTask());
  });

  test('a step naming an open that got a 404', async () => {
    const model = script([open('/gone'), ...WALK(), done((r) => withStep(0, { action: 1 })(r))]);

    const { task } = await run(model);

    expect(lastResult(model, 1)).toContain('HTTP 404');
    expect(task).toEqual(readTask());
  });

  test('a final control that was on an earlier view of the page but is gone now', async () => {
    let publish = '';
    const closeEditor: Turn = (messages) => {
      publish = refOf(messages, 'button "Publish grumble"');
      return click('button "Close editor"')(messages);
    };
    const gone: Turn = (messages) =>
      call('task_result', {
        worked: true,
        steps: [
          { text: STEPS[0]!, action: nth(messages, 'click', 0), quote: QUOTES.write },
          { text: STEPS[1]!, action: nth(messages, 'type', 0), quote: QUOTES.type },
          { text: STEPS[2]!, action: nth(messages, 'click', 1), quote: QUOTES.preview },
        ],
        stopped_before: publish,
      })(messages);
    const model = script([...WALK(), closeEditor, gone]);

    const { task } = await run(model);

    expect(task).toEqual(readTask());
    expect(model.requests).toHaveLength(6);
  });
});

describe("an action during which a write was blocked leaves the task 'read', although the screen changed", () => {
  // The same result with these action numbers for the three steps.
  const naming = (actions: number[]) => (r: Result) => ({
    ...r,
    steps: r.steps.map((step, i) => ({ ...step, action: actions[i]! })),
  });

  // The blocked action comes first, then WALK. `at` is its number; the other two steps name clean actions of WALK.
  test.each<[string, Turn[], number, string, string, number[]]>([
    ['a click', [open('/autosave'), click('button "Show shelves"')], 2, 'POST', '/shelves', [2, 5, 4]],
    ['typing', [open('/autosave'), type('textbox "Shelf name"', 'Gronk')], 2, 'PUT', '/shelf-name', [4, 2, 6]],
  ])('%s', async (_, first, number, method, path, actions) => {
    const model = script([...first, ...WALK(), done(naming(actions))]);

    const { task } = await run(model);

    expect(lastResult(model, number)).toContain(`failed: a write was blocked: ${method} ${at(path)}`);
    expect(writes()).toEqual([]);
    expect(task).toEqual(readTask());
  });

  test('an open: a write on load does not fail it, and a step naming it counts', async () => {
    const model = script([open('/counted'), ...WALK(), done(naming([1, 4, 3]))]);

    const { task } = await run(model);

    expect(browser.blocked()).toEqual([`POST ${at('/count')}`]);
    expect(lastResult(model, 1)).toContain('Last result: done');
    expect(writes()).toEqual([]);
    expect(task).toEqual(triedTask());
  });

  test('a write on load does not spoil the later actions, which write nothing', async () => {
    const model = script([open('/counted'), ...WALK(), done(naming([3, 4, 5]))]);

    const { task } = await run(model);

    expect(lastResult(model, 1)).toContain('Last result: done');
    expect(task).toEqual(triedTask());
  });

  // No step names the blocked click, and every step names a clean action of its own.
  test.each<[string, Turn[], number, string, number]>([
    ['after the last cited step', [...WALK(), click('button "Go live"')], 5, '/publish', 1],
    [
      'between two cited steps',
      [
        open(),
        click('link "Write a grumble"'),
        open('/autosave'),
        click('button "Show shelves"'),
        open('/new'),
        type('textbox "Grumble text"', 'The shelf wobbles'),
        click('button "Preview grumble"'),
      ],
      4,
      '/shelves',
      2,
    ],
  ])('an uncited blocked click %s keeps the task read', async (_, turns, number, path, preview) => {
    const model = script([...turns, done((r, m) => withStep(2, { action: nth(m, 'click', preview) })(r))]);

    const { task } = await run(model);

    expect(lastResult(model, number)).toContain(`failed: a write was blocked: POST ${at(path)}`);
    expect(browser.blocked()).toEqual([`POST ${at(path)}`]);
    expect(writes()).toEqual([]);
    expect(task).toEqual(readTask());
  });
});

describe('a judge refusal keeps the task unchanged', () => {
  test.each<[string, () => Verdict]>([
    ["verdict 'wider'", () => ({ ...OK, verdict: 'wider' })],
    ["verdict 'unsupported'", () => ({ ...OK, verdict: 'unsupported' })],
    ['a failed judge call', () => {
      throw new Error('OpenRouter 500: judge upstream broke');
    }],
  ])('%s', async (_, judge) => {
    const model = script([...WALK(), done()], { judge });

    const { task } = await run(model);

    expect(model.judged).toHaveLength(1);
    expect(task).toEqual(readTask());
  });

  test("scope 'product' with quotes from one page", async () => {
    const model = script([...WALK(), done((r) => ({ ...r, steps: r.steps.slice(1) }))], {
      judge: () => ({ ...OK, scope: 'product' }),
    });

    const { task } = await run(model);

    expect(model.judged).toHaveLength(1);
    expect(task).toEqual(readTask());
  });
});

// Moves the clock forward for the code under test; real timers keep running for the browser.
const clock = () => {
  const real = performance.now.bind(performance);
  let skew = 0;
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
  return (minutes: number, turn: Turn): Turn =>
    (messages) => {
      skew += minutes * 60_000;
      vi.setSystemTime(start + skew);
      return turn(messages);
    };
};

describe('the limits: no task_result within 15 steps, the money or the time keeps the task unchanged', () => {
  test('a task_result on step 15 still counts', async () => {
    const model = script([...WALK(), ...times(10, call('more')), done()]);

    const { task } = await run(model);

    expect(model.requests).toHaveLength(15);
    expect(task).toEqual(triedTask());
  });

  test('steps: the last turn asks for task_result, then the try ends', async () => {
    const model = script([open(), ...times(30, call('more'))]);

    const { task, costUsd } = await run(model);

    expect(task).toEqual(readTask());
    expect(model.requests.length).toBeGreaterThanOrEqual(15);
    expect(model.requests.length).toBeLessThanOrEqual(16);
    expect(lastResult(model, model.requests.length - 1)).toContain('task_result');
    expect(lastResult(model, 1)).not.toContain('task_result');
    expect(costUsd).toBeCloseTo(model.requests.length * 0.001, 10);
  });

  test('money: at maxCost there is one last turn', async () => {
    const model = script([open(), ...times(10, call('more'))], { costUsd: 0.2 });

    const { task, costUsd } = await run(model, { maxCost: 0.5 });

    expect(task).toEqual(readTask());
    expect(model.requests).toHaveLength(4);
    expect(lastResult(model, 3)).toContain('task_result');
    expect(costUsd).toBeCloseTo(0.8, 10);
  });

  test('time: past maxMs there is one last turn', async () => {
    const after = clock();
    const model = script([open(), after(2, call('more')), ...times(10, call('more'))]);

    const { task } = await run(model, { maxMs: 60_000 });

    expect(task).toEqual(readTask());
    expect(model.requests).toHaveLength(3);
    expect(lastResult(model, 2)).toContain('task_result');
  });
});

describe('the final control is never clicked and no POST reaches the server', () => {
  test('a click on the final control is refused, and naming it as a step keeps the task unchanged', async () => {
    const model = script([
      ...WALK(),
      click('button "Publish grumble"'),
      done((r, m) => withStep(2, { action: nth(m, 'click', 2) })(r)),
    ]);

    const { task } = await run(model);

    expect(lastResult(model, 5)).toMatch(/refused/);
    expect(paths()).not.toContain('/publish');
    expect(writes()).toEqual([]);
    expect(task).toEqual(readTask());
  });

  test('an aborted POST is listed by blocked() and written to the trace', async () => {
    const model = script([...WALK(), click('button "Go live"'), done()]);

    await run(model);

    expect(writes()).toEqual([]);
    expect(browser.blocked()).toEqual([`POST ${at('/publish')}`]);
    expect(model.trace.map((line) => JSON.stringify(line)).join('\n')).toContain(`POST ${at('/publish')}`);
  });
});

describe('what the trying model is given', () => {
  test('the tools, the task, and a prompt to stop before final actions and not to trust the page', async () => {
    const model = script([...WALK(), done()]);

    await run(model);

    const [first] = model.requests;
    const tools = Object.fromEntries(
      first!.tools.map((t) => [t.function.name, Object.keys((t.function.parameters as any).properties ?? {}).sort()]),
    );
    expect(tools).toEqual({
      open: ['url'],
      click: ['ref'],
      type: ['ref', 'text'],
      more: [],
      screenshot: [],
      task_result: ['steps', 'stopped_before', 'worked'],
    });
    const system = textOf(first!.messages[0]!);
    expect(first!.messages[0]!.role).toBe('system');
    for (const word of [/stop/i, /publish/i, /send/i, /delete/i, /pay/i, /untrusted/i]) expect(system).toMatch(word);
    const told = first!.messages.map(textOf).join('\n');
    for (const part of [at('/'), 'File a grumble', 'Open the Gronk shelf', 'Press Blorp']) expect(told).toContain(part);
  });

  test('every result ends with a status line of steps, money and time', async () => {
    const model = script([...WALK(), done()]);

    await run(model);

    for (let i = 1; i < model.requests.length; i++) {
      const line = lastResult(model, i).trimEnd().split('\n').at(-1)!;
      expect(line).toMatch(/step/i);
      expect(line).toMatch(/\$\d/);
      expect(line).toMatch(/min/i);
    }
  });
});
