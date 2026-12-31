import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { openBrowser } from './browser.ts';
import { learn, learnCommand } from './learn.ts';
import { loadMemory, saveMemory, type Memory } from './memory.ts';
import { CALL_MAX_PRICE } from './models.ts';
import type { Message, Tool, chat } from './openrouter.ts';

// What these tests spend is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-learn-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';

// A scripted fake model drives the real browser over a made-up local site, Zorbdesk.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

// --- the site ---
let hits: string[] = [];
let port = 0;
const at = (path = '/', host = 'www.zorbdesk.localhost') => `http://${host}:${port}${path}`;

const FOOTER = `<p>Zorbdesk is a help desk for small repair shops. Grumbles are kept on the Gronk shelf, crews are
  kept in the Crew drawer, and every Wobble is written down so that nothing a customer says goes missing.</p>`;
const PAGES: Record<string, string> = {
  '/': `<h1>Zorbdesk home</h1>
    <a href="/help/grumbles">Grumble guide</a>
    <input aria-label="Search help" oninput="fetch('/typed?v=' + encodeURIComponent(this.value))">`,
  '/help/grumbles': `<h1>Filing a grumble</h1><p>Open the Gronk shelf, then press Blorp.</p>
    <button onclick="fetch('/clicked?b=blorp')">Press Blorp</button>`,
  '/pricing': `<h1>Pricing</h1><p>The Quill plan is for three people.</p>`,
  '/view/1': `<h1>MARKER-ALPHA</h1>`,
  '/view/2': `<h1>MARKER-BRAVO</h1>`,
  '/view/3': `<h1>MARKER-CHARLIE</h1>`,
  '/labels': `<h1>Ledger</h1><p>Press the <a href="/pricing">Gronk lever</a> to close it.</p>
    <p>The keeper’s Wobble list is checked on Fridays.</p>`,
  // The limit is stated next to the claim; the two far markers are well over 400 characters away from it.
  '/limits': `<h1>Telephones</h1><p>FAR-BEFORE: the Newt room is painted green.</p>
    ${'<p>The Gronk shelf is dusted every single morning.</p>'.repeat(20)}
    <p>On the Wombat plan only.</p><p>Grumbles can be filed by telephone.</p>
    ${'<p>The Crew drawer is oiled every single evening.</p>'.repeat(20)}
    <p>FAR-AFTER: the Wobble room is painted blue.</p>`,
  '/words': `<h1>Words</h1><p>Wobblecounting happens monthly.</p><p>${Array.from({ length: 40 }, (_, i) => `shelf ${i} holds grumbles`).join(' and ')}</p>`,
  '/long': `<h1>Long page</h1>${Array.from({ length: 900 }, (_, i) => `<p>Grumble number ${i} is on the shelf.</p>`).join('')}`,
};

// The long paragraph of /words, to cut quotes of an exact length from.
const LONG = Array.from({ length: 40 }, (_, i) => `shelf ${i} holds grumbles`).join(' and ');
const TITLES: Record<string, string> = { '/limits': 'Wombat ledger handbook' };

// Start pages with nothing to learn from: they are sent without the footer.
const BARE: Record<string, string> = {
  '/short': '<p>Coming soon.</p>',
  '/challenge': `<h1>Just a moment...</h1><p>Checking your browser before accessing www.zorbdesk.localhost.</p>
    <p>Verify you are human by completing the action below. www.zorbdesk.localhost needs to review the security
    of your connection before proceeding. This process is automatic. Your browser will redirect to your requested
    content shortly. Please allow up to 5 seconds. Performance and security by Cloudflare.</p>`,
};

const server = createServer((req, res) => {
  const path = req.url ?? '/';
  hits.push(path);
  const route = path.split('?')[0]!;
  // A page load that fails: the connection drops with no reply.
  if (route.startsWith('/broken/')) return req.socket.destroy();
  if (BARE[route]) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><title>Just a moment...</title>${BARE[route]}`);
  }
  // Pages that load but answer with an error status. Each missing one links to the next.
  const gone = /^\/gone\/(\d+)$/.exec(route);
  if (gone || route === '/boom') {
    res.writeHead(gone ? 404 : 500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    const next = gone ? `<a href="/gone/${Number(gone[1]) + 1}">Next gone</a>` : '';
    return res.end(`<!doctype html><title>Zorbdesk</title><h1>Nothing here</h1>${next}`);
  }
  if (route === '/old-pricing') {
    res.writeHead(302, { location: '/pricing' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><title>${TITLES[route] ?? 'Zorbdesk'}</title>${PAGES[route] ?? '<p>ok</p>'}${FOOTER}`);
});

// --- the fake model: the same signature as openrouter's chat, replies in its Message shape ---
type Turn = (messages: Message[]) => Message;

let callId = 0;
const toolCall = (name: string, args: object | string = {}) => ({
  id: `call_${++callId}`,
  type: 'function' as const,
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});
const call =
  (name: string, args: object | string = {}): Turn =>
  () => ({ role: 'assistant', content: null, tool_calls: [toolCall(name, args)] });
const say =
  (content: string): Turn =>
  () => ({ role: 'assistant', content });

const open = (path: string) => call('open', { url: at(path) });
// In the footer, so on every page but the bare and failing ones.
const QUOTE = 'a help desk for small repair shops';
const fact = (topic: string, text: string, quotes = [QUOTE]) => call('save_fact', { topic, text, quotes });
const task = (title: string, steps = ['Open the Gronk shelf', 'Press Blorp'], quotes = [QUOTE]) =>
  call('save_task', { title, steps, quotes });
const finish = (summary = 'A help desk for repair shops.', main_tasks = ['File a grumble']) =>
  call('finish', { summary, main_tasks });
const NOTES = [fact('what it is', 'A help desk.'), task('File a grumble')];
const times = (n: number, turn: Turn) => Array.from({ length: n }, () => turn);

const textOf = (m: Message): string => {
  const content = m.content as string | null | { type: string; text?: string }[];
  if (typeof content === 'string' || content === null) return content ?? '';
  return content.map((part) => part.text ?? '').join('\n');
};
const everything = (messages: Message[]) => messages.map((m) => JSON.stringify(m)).join('\n');
// What our code told the model: tool results and notes, not the model's own words or the standing prompt.
const fromCode = (messages: Message[]) =>
  messages.filter((m) => m.role === 'tool' || m.role === 'user').map(textOf).join('\n');
// The lines that are in request `after` and were not in request `before`.
const news = (before: Message[], after: Message[]) => {
  const old = fromCode(before).split('\n');
  return fromCode(after)
    .split('\n')
    .filter((line) => {
      const i = old.indexOf(line);
      if (i >= 0) old.splice(i, 1);
      return i < 0;
    })
    .join('\n');
};

// The ref on the newest snapshot line that carries `label`, e.g. `- link "Grumble guide" [ref=e3]`.
const click =
  (label: string): Turn =>
  (messages) => {
    const lines = fromCode(messages).split('\n');
    const line = lines.findLast((l) => l.includes(label) && l.includes('[ref='));
    if (!line) throw new Error(`test: no ref for ${label} in:\n${lines.join('\n')}`);
    return call('click', { ref: line.match(/\[ref=(\w+)\]/)![1] })(messages);
  };
const typeInto =
  (label: string, text: string): Turn =>
  (messages) => {
    const { ref } = JSON.parse((click(label)(messages) as any).tool_calls[0].function.arguments);
    return call('type', { ref, text })(messages);
  };

// The API refuses a history where a tool call and its result do not pair up, so the fake does too.
function checkHistory(messages: Message[]) {
  let waiting: string[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const i = waiting.indexOf(m.tool_call_id);
      if (i < 0) throw new Error(`OpenRouter 400: tool result ${m.tool_call_id} has no tool call before it`);
      waiting.splice(i, 1);
      continue;
    }
    if (waiting.length) throw new Error(`OpenRouter 400: no tool result for ${waiting.join(', ')}`);
    if (m.role === 'assistant') waiting = (m.tool_calls ?? []).map((c) => c.id);
  }
  if (waiting.length) throw new Error(`OpenRouter 400: no tool result for ${waiting.join(', ')}`);
}

type Request = { model: string; messages: Message[]; maxPrice: Parameters<typeof chat>[2]; tools: Tool[] };

// What learn() hands to its trace dependency, once per step.
type Line = {
  step: number;
  tool: string;
  args: string;
  result: string;
  costUsd: number;
  judge?: { verdict: string; reason: string };
};

// What the fake judge answers to what it was asked. A string is sent as it is; a throw is a failed call.
type Verdict = { verdict: 'ok' | 'wider' | 'unsupported'; scope: 'page' | 'kind of page' | 'product'; reason: string };
type Judge = (asked: string, n: number) => Verdict | string;
const OK: Verdict = { verdict: 'ok', scope: 'page', reason: 'The quotes say the same as the note.' };
const down: Judge = () => {
  throw new Error('OpenRouter 500: judge upstream broke');
};

// The try and self-check stage that learnCommand runs after learning. Its calls are told apart by what is in them and
// kept out of the learner's. With nothing scripted its first call fails, and so the stage does.
type Stage = {
  tries?: Turn[]; // the trying model's turns, over all tasks in order
  check?: (kind: 'questions' | 'answer' | 'grade', sent: Request) => string; // a throw is a failed call
  tryCost?: number;
  checkCost?: number;
};

function script(turns: Turn[], costUsd = 0.001, { judge = (() => OK) as Judge, judgeCost = 0, stage = {} as Stage } = {}) {
  const requests: Request[] = []; // the learner's
  const tried: Request[] = []; // the trying model's
  const checked: Request[] = []; // the self-check's questions, answers and gradings
  const judged: Request[] = [];
  const trace: Line[] = [];
  const fake: typeof chat = async (model, messages, maxPrice, tools = []) => {
    const sent = structuredClone({ model, messages, maxPrice, tools });
    if (tools.some((t) => t.function.name === 'task_result')) {
      tried.push(sent);
      const turn = stage.tries?.[tried.length - 1];
      if (!turn) throw new Error('test: no try turn scripted');
      return { message: turn(sent.messages), costUsd: stage.tryCost ?? 0.001 };
    }
    // A note's judge and the self-check ask without tools; the learner always has them.
    if (!tools.length && !asked(sent).startsWith('Note: ')) {
      checked.push(sent);
      if (!stage.check) throw new Error('test: no self-check scripted');
      // An answer is told by the call's price ceiling: the call model can also be the judge's model.
      const kind = sent.maxPrice?.completion === CALL_MAX_PRICE.completion ? 'answer' : asked(sent).startsWith('Summary: ') ? 'questions' : 'grade';
      return { message: { role: 'assistant', content: stage.check(kind, sent) }, costUsd: stage.checkCost ?? 0.001 };
    }
    if (!tools.length) {
      judged.push(sent);
      const reply = judge(asked(sent), judged.length - 1);
      const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
      return { message: { role: 'assistant', content }, costUsd: judgeCost };
    }
    requests.push(sent);
    checkHistory(sent.messages);
    const turn = turns[requests.length - 1];
    if (!turn) throw new Error('test: more model calls than the script has turns');
    return { message: turn(sent.messages), costUsd };
  };
  return { fake, requests, judged, tried, checked, trace };
}

// What the judge was given to check, without its standing prompt.
const asked = (r: Request) => r.messages.filter((m) => m.role !== 'system').map(textOf).join('\n');

// --- one run ---
// The real memory folder, so only names no product would have, removed after each test.
const DIR = new URL('../memory/', import.meta.url);
const PREFIX = `zz-learn-test-${process.pid}`;
let count = 0;
let browser: Awaited<ReturnType<typeof openBrowser>>;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(async () => {
  hits = [];
  browser = await openBrowser(at('/'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await browser?.close();
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});

const run = (model: ReturnType<typeof script>, name = `${PREFIX}-${++count}`) =>
  learn(name, at('/'), {
    chat: model.fake,
    browser,
    model: 'fake/model',
    trace: (line: Line) => void model.trace.push(line),
  });

describe('scripted fake model, local made-up site Zorbdesk: follows tool calls and saves notes with the real page as source', () => {
  test('open, type and click reach the site; source and status come from the code, not the model', async () => {
    const name = `${PREFIX}-${++count}`;
    const model = script([
      open('/'),
      call('save_fact', {
        topic: 'what it is',
        text: 'A help desk.',
        quotes: [QUOTE],
        evidence: [{ url: 'https://made-up.example/', quote: 'made up' }],
        scope: 'product',
      }),
      typeInto('textbox "Search help"', 'grumble'),
      click('link "Grumble guide"'),
      call('save_task', {
        title: 'File a grumble',
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        quotes: ['Open the Gronk shelf, then press Blorp.'],
        source: 'https://made-up.example/',
        status: 'tried',
        finalStep: 'click "Publish"',
      }),
      // Redirects to /pricing: the evidence url is where the browser ended up, not what was asked for.
      open('/old-pricing'),
      fact('pricing', 'The Quill plan is for three people.', ['The Quill plan is for three people.']),
      finish(),
    ], 0.001, { judge: (text) => ({ ...OK, scope: text.includes('Quill') ? 'kind of page' : 'page' }) });
    vi.stubEnv('JUDGE_MODEL', undefined);
    const before = Date.now();

    const result = await run(model, name);

    expect(result.memory).toEqual({
      name,
      url: at('/'),
      learnedAt: expect.any(String),
      model: 'fake/model',
      judge: 'anthropic/claude-haiku-5.5',
      summary: 'A help desk for repair shops.',
      facts: [
        { topic: 'what it is', text: 'A help desk.', evidence: [{ url: at('/'), quote: QUOTE }], scope: 'page' },
        {
          topic: 'pricing',
          text: 'The Quill plan is for three people.',
          evidence: [{ url: at('/pricing'), quote: 'The Quill plan is for three people.' }],
          scope: 'kind of page',
        },
      ],
      tasks: [
        {
          title: 'File a grumble',
          steps: ['Open the Gronk shelf', 'Press Blorp'],
          evidence: [{ url: at('/help/grumbles'), quote: 'Open the Gronk shelf, then press Blorp.' }],
          scope: 'page',
          status: 'read',
        },
      ],
      gaps: [],
    });
    expect(Date.parse(result.memory.learnedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(result.memory.learnedAt)).toBeLessThanOrEqual(Date.now());
    expect(result.steps).toBe(8);
    expect(result.pages).toBe(3); // home, the guide, pricing
    expect(result.costUsd).toBeCloseTo(0.008, 10);
    expect(hits).toContain('/typed?v=grumble');
    // What it returns passes the schema the voice agent loads with.
    saveMemory(result.memory);
    expect(loadMemory(name)).toEqual(result.memory);
  });

  test('the model gets the tools, the price ceiling, the goal and an untrusted-page warning', async () => {
    const model = script([...NOTES, finish()]);

    await run(model);

    const [first] = model.requests;
    expect(first!.model).toBe('fake/model');
    expect(first!.maxPrice).toEqual({ prompt: 0.2, completion: 0.8 });
    const tools = Object.fromEntries(
      first!.tools.map((t) => [t.function.name, Object.keys((t.function.parameters as any).properties ?? {}).sort()]),
    );
    expect(tools).toEqual({
      open: ['url'],
      click: ['ref'],
      type: ['ref', 'text'],
      more: [],
      screenshot: [],
      save_fact: ['quotes', 'text', 'topic'],
      save_task: ['quotes', 'steps', 'title'],
      forget: ['title'],
      finish: ['main_tasks', 'summary'],
    });
    expect(everything(first!.messages)).toContain(at('/'));
    expect(first!.messages[0]!.role).toBe('system');
    expect(textOf(first!.messages[0]!)).toMatch(/untrusted/i);
    expect(textOf(first!.messages[0]!)).toMatch(/quote/i);
  });

  test('more shows the next part of a long page', async () => {
    const model = script([open('/long'), call('more'), ...NOTES, finish()]);

    await run(model);

    expect(fromCode(model.requests[1]!.messages)).not.toContain('Grumble number 899 ');
    const second = news(model.requests[1]!.messages, model.requests[2]!.messages);
    const numbers = [...second.matchAll(/Grumble number (\d+) /g)].map((m) => Number(m[1]));
    expect(Math.max(...numbers)).toBeGreaterThan(400);
  });

  test('a screenshot reaches the model as a JPEG, ten per run at most', async () => {
    const shots = vi.spyOn(browser, 'screenshot');
    const model = script([open('/'), ...times(11, call('screenshot')), ...NOTES, finish()]);

    await run(model);

    const parts = model.requests[2]!.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as any[]) : []));
    const image = parts.find((p) => p.type === 'image_url');
    expect(image?.image_url.url).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(shots).toHaveBeenCalledTimes(10);
    // Request 13 follows the eleventh screenshot.
    expect(news(model.requests[11]!.messages, model.requests[12]!.messages)).toMatch(/10|limit|no more|max/i);
  });

  test('only the last two page views are kept, and saved notes stay', async () => {
    const model = script([
      open('/view/1'),
      fact('first page', 'NOTE-FROM-ALPHA'),
      open('/view/2'),
      open('/view/3'),
      task('File a grumble'),
      finish(),
    ]);

    await run(model);

    const seen = everything(model.requests[4]!.messages);
    expect(seen).toContain('MARKER-BRAVO');
    expect(seen).toContain('MARKER-CHARLIE');
    expect(seen).not.toContain('MARKER-ALPHA');
    expect(seen).toContain('NOTE-FROM-ALPHA');
  });

  test('the same topic or title replaces, and forget removes a fact or a task', async () => {
    const model = script([
      fact('pricing', 'Old price.'),
      fact('pricing', 'New price.'),
      fact('phone app', 'There is one.'),
      task('File a grumble', ['Old step', 'Older step']),
      task('File a grumble'),
      task('Invite a teammate'),
      call('forget', { title: 'phone app' }),
      call('forget', { title: 'Invite a teammate' }),
      finish(),
    ]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => [f.topic, f.text])).toEqual([['pricing', 'New price.']]);
    expect(memory.tasks.map((t) => [t.title, t.steps])).toEqual([
      ['File a grumble', ['Open the Gronk shelf', 'Press Blorp']],
    ]);
  });

  test('notes over 12,000 characters are refused until something is shortened or forgotten', async () => {
    const big = 'x'.repeat(7000);
    const model = script([
      fact('alpha', big),
      fact('bravo', big),
      fact('charlie', 'Small enough.'),
      task('File a grumble'),
      finish(),
    ]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['alpha', 'charlie']);
    expect(news(model.requests[1]!.messages, model.requests[2]!.messages)).toMatch(/shorten|forget/i);
  });

  test('only one tool call is carried out per turn', async () => {
    const both: Turn = () => ({
      role: 'assistant',
      content: null,
      tool_calls: [
        toolCall('save_fact', { topic: 'first', text: 'Kept.', quotes: [QUOTE] }),
        toolCall('save_fact', { topic: 'second', text: 'Not yet.', quotes: [QUOTE] }),
      ],
    });
    const model = script([both, task('File a grumble'), finish()]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['first']);
  });
});

describe('refuses a too-early finish', () => {
  test('with no facts', async () => {
    const model = script([task('File a grumble'), finish('Too early.'), fact('what it is', 'A help desk.'), finish('Done.')]);

    const { memory, steps } = await run(model);

    expect(memory.summary).toBe('Done.');
    expect(steps).toBe(4);
    expect(news(model.requests[1]!.messages, model.requests[2]!.messages)).toMatch(/fact/i);
  });

  test('when a main task has no saved task, which it names', async () => {
    const main = ['File a grumble', 'Invite a teammate'];
    const model = script([...NOTES, finish('Too early.', main), task('Invite a teammate'), finish('Done.', main)]);

    const { memory } = await run(model);

    expect(memory.summary).toBe('Done.');
    expect(memory.tasks.map((t) => t.title)).toEqual(main);
    expect(news(model.requests[2]!.messages, model.requests[3]!.messages)).toContain('Invite a teammate');
  });

  test('when a main task has only one step', async () => {
    const model = script([
      fact('what it is', 'A help desk.'),
      task('File a grumble', ['Press Blorp']),
      finish('Too early.'),
      task('File a grumble'),
      finish('Done.'),
    ]);

    const { memory } = await run(model);

    expect(memory.summary).toBe('Done.');
    expect(memory.tasks[0]!.steps).toEqual(['Open the Gronk shelf', 'Press Blorp']);
    expect(news(model.requests[2]!.messages, model.requests[3]!.messages)).toMatch(/2 or more steps/i);
  });
});

describe('survives a bad ref', () => {
  test('the error goes back to the model as text and the next click works', async () => {
    const model = script([open('/help/grumbles'), call('click', { ref: 'e999' }), click('button "Press Blorp"'), ...NOTES, finish()]);

    await run(model);

    expect(news(model.requests[1]!.messages, model.requests[2]!.messages)).toContain('no control e999');
    expect(hits).toContain('/clicked?b=blorp');
  });

  test('so do a refused address, unreadable arguments and an unknown tool', async () => {
    const model = script([
      open('/'),
      call('open', { url: at('/pricing', 'evil.localhost') }),
      call('save_fact', '{"topic": '),
      call('publish_everything'),
      ...NOTES,
      finish(),
    ]);

    const { memory } = await run(model);

    expect(news(model.requests[1]!.messages, model.requests[2]!.messages)).toMatch(/refused/i);
    expect(memory.facts.map((f) => [f.topic, f.evidence[0]!.url])).toEqual([['what it is', at('/')]]);
    expect(model.requests).toHaveLength(7);
  });

  test('two turns without a tool call are forgiven each time', async () => {
    const idle = say('Let me think.');
    const model = script([idle, idle, NOTES[0]!, idle, idle, NOTES[1]!, finish()]);

    const { memory } = await run(model);

    expect(memory.summary).toBe('A help desk for repair shops.');
    expect(model.requests).toHaveLength(7);
  });

  test('three turns in a row without a tool call end the run', async () => {
    const model = script([...NOTES, ...times(3, say('Let me think.')), finish()]);

    await expect(run(model)).rejects.toThrow(/tool/i);
    expect(model.requests).toHaveLength(5);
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

// A save that counts but changes nothing.
const FORGET = call('forget', { title: 'nothing saved' });

describe('stops at the step, save, time and money limits', () => {
  test('after 60 browsing steps there is one last turn, saves not counted, and a good finish there is kept', async () => {
    const model = script([...NOTES, ...times(59, call('more')), fact('step 59', 'Still working.'), call('more'), finish()]);

    const { memory, steps } = await run(model);

    expect(model.requests).toHaveLength(64);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'step 59']);
    expect(steps).toBe(64);
    expect(lastResult(model, 62)).not.toMatch(/limit is reached/i);
    expect(lastResult(model, 63)).toMatch(/step limit is reached/i);
    expect(lastResult(model, 63)).toContain('Step 60 of 60 | saves 3 of 50 |');
  });

  test('a model that never finishes fails after the last turn', async () => {
    const model = script([...NOTES, ...times(100, call('more'))]);

    await expect(run(model)).rejects.toThrow(/step limit/i);
    expect(model.requests).toHaveLength(63); // 2 saves, 60 browsing steps and the last turn
  });

  // 2 accepted, then 12 each of: accepted, refused, forget and unreadable.
  const FIFTY = () => [
    ...NOTES,
    ...times(12, fact('again', 'Same.')),
    ...times(12, fact('nowhere', 'Unread.', ['never written on this site'])),
    ...times(12, FORGET),
    ...times(12, call('save_fact', '{"topic": ')),
  ];

  test('50 saves reaches the limit, refused saves and forgets counted, and a finish on the last turn is kept', async () => {
    const model = script([...FIFTY(), finish()]);

    const { memory } = await run(model);

    expect(model.requests).toHaveLength(51);
    expect(memory.summary).toBe('A help desk for repair shops.');
    expect(lastResult(model, 49)).not.toMatch(/limit is reached/i);
    expect(lastResult(model, 50)).toMatch(/saves? limit is reached/i);
    expect(lastResult(model, 50)).toContain('Step 0 of 60 | saves 50 of 50 |');
  });

  test('saves: anything but a finish on the last turn fails the run', async () => {
    const model = script([...FIFTY(), fact('late', 'Too late.'), finish()]);

    await expect(run(model)).rejects.toThrow(/saves? limit/i);
    expect(model.requests).toHaveLength(51);
  });

  test('saves: at 49 the run goes on, and the 50th is still carried out', async () => {
    const model = script([...NOTES, ...times(47, FORGET), call('more'), fact('later', 'Still working.'), finish()]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'later']);
    expect(lastResult(model, 50)).not.toMatch(/limit is reached/i);
    expect(lastResult(model, 50)).toContain('| saves 49 of 50 |');
    expect(lastResult(model, 51)).toContain('| saves 50 of 50 |');
  });

  test('money: at $0.50 there is one last turn to finish', async () => {
    // $0.20 a turn: the third turn passes the limit.
    const model = script([...NOTES, call('more'), finish()], 0.2);

    const { costUsd, memory } = await run(model);

    expect(model.requests).toHaveLength(4);
    expect(costUsd).toBeCloseTo(0.8, 10);
    expect(memory.summary).toBe('A help desk for repair shops.');
  });

  test('money: under $0.50 the run goes on', async () => {
    const model = script([...NOTES, call('more'), fact('later', 'Still working.'), finish()], 0.1);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'later']);
  });

  test('money: anything but a finish on the last turn fails the run', async () => {
    const model = script([...NOTES, call('more'), fact('late', 'Too late.'), finish()], 0.2);

    await expect(run(model)).rejects.toThrow(/cost|money|\$|limit/i);
    expect(model.requests).toHaveLength(4);
  });

  test('a finish that is refused on the last turn fails the run', async () => {
    const model = script([NOTES[0]!, call('more'), call('more'), finish(), task('File a grumble'), finish()], 0.2);

    await expect(run(model)).rejects.toThrow(/task|step|limit/i);
    expect(model.requests).toHaveLength(4);
  });

  test('time: after 15 minutes there is one last turn to finish', async () => {
    const after = clock();
    const model = script([...NOTES, after(16, call('more')), finish()]);

    const { memory } = await run(model);

    expect(model.requests).toHaveLength(4);
    expect(memory.summary).toBe('A help desk for repair shops.');
  });

  test('time: anything but a finish on the last turn fails the run', async () => {
    const after = clock();
    const model = script([...NOTES, after(16, call('more')), fact('late', 'Too late.'), finish()]);

    await expect(run(model)).rejects.toThrow(/time|minute|limit/i);
    expect(model.requests).toHaveLength(4);
  });

  test('time: at 14 minutes the run goes on', async () => {
    const after = clock();
    const model = script([...NOTES, after(14, call('more')), fact('later', 'Still working.'), finish()]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'later']);
  });
});

describe('reports a model error with its message', () => {
  const broke: Turn = () => {
    throw new Error('OpenRouter 402: Insufficient credits');
  };

  test('on the first turn', async () => {
    const model = script([broke]);

    await expect(run(model)).rejects.toThrow('OpenRouter 402: Insufficient credits');
    expect(model.requests).toHaveLength(1);
  });

  test('in the middle of a run, without trying again', async () => {
    const model = script([...NOTES, broke, finish()]);

    await expect(run(model)).rejects.toThrow('OpenRouter 402: Insufficient credits');
    expect(model.requests).toHaveLength(3);
  });
});

// --- checked notes ---
// The result of the turn before request `i`.
const lastResult = (model: ReturnType<typeof script>, i: number) => textOf(model.requests[i]!.messages.at(-1)!);
const texts = (memory: Memory) => memory.facts.map((f) => [f.topic, f.text]);
const QUILL = 'The Quill plan is for three people.';
const BLORP = 'Open the Gronk shelf, then press Blorp.';
const PHONED = 'Grumbles can be filed by telephone.';
const notOnAPage = (quote: string) => `"${quote}" is not on any page you read`;

describe('a save whose quote is not on any read page is refused', () => {
  test('until the page with the quote has been read; a refused quote is not sent to the judge', async () => {
    const save = fact('pricing', 'Quill is for three.', [QUILL]);
    const model = script([save, ...NOTES, open('/pricing'), save, finish()]);

    const { memory } = await run(model);

    expect(lastResult(model, 1)).toContain(notOnAPage(QUILL));
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'pricing']);
    expect(memory.facts[1]!.evidence).toEqual([{ url: at('/pricing'), quote: QUILL }]);
    expect(model.judged).toHaveLength(3); // the two NOTES and the accepted pricing fact
  });

  test('when only one of its quotes is missing, which it names', async () => {
    const missing = 'The Newt plan is free forever.';
    const model = script([task('Invite a teammate', ['One', 'Two'], [QUOTE, missing]), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(lastResult(model, 1)).toContain(notOnAPage(missing));
    expect(memory.tasks.map((t) => t.title)).toEqual(['File a grumble']);
  });
});

describe('a quoted label matches the snapshot line it came from', () => {
  test('as plain text, across the markup of an inline link', async () => {
    const quote = 'Press the Gronk lever to close it';
    const model = script([open('/labels'), fact('lever', 'The lever closes it.', [quote]), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(memory.facts[0]!.evidence).toEqual([{ url: at('/labels'), quote }]);
  });

  test('ignoring case, extra spaces and curly quote marks', async () => {
    const quote = "the keeper's   WOBBLE list\nis checked";
    const model = script([open('/labels'), fact('list', 'Checked weekly.', [quote]), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['list', 'what it is']);
    expect(memory.facts[0]!.evidence.map((e) => e.url)).toEqual([at('/labels')]);
  });

  test('but the markup itself is not page text', async () => {
    let quote = '';
    const copyMarkup: Turn = (messages) => {
      quote = fromCode(messages).match(/"Gronk lever" (\[ref=\w+\] \[cursor=pointer\])/)![1]!;
      return fact('markup', 'Not a fact.', [quote])(messages);
    };
    const model = script([open('/labels'), copyMarkup, ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(lastResult(model, 2)).toContain(notOnAPage(quote));
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is']);
  });
});

describe("a quote with '...' or of one word is refused", () => {
  // Apart from the cut one, every quote here is on a page that was read, so only the rule can refuse it.
  test.each<[string, string[], RegExp]>([
    ["a quote cut with '...'", ['The Quill plan ... three people.'], /copy without cutting/i],
    ['one word', ['Wobblecounting'], /quote|word/i],
    ['under 10 characters', ['help desk'], /give 1 to 3 quotes/i],
    ['over 300 characters', [LONG.slice(0, 320)], /give 1 to 3 quotes/i],
    ['no quote at all', [], /quote/i],
    ['four quotes', [QUOTE, QUOTE, QUOTE, QUOTE], /quote/i],
  ])('%s', async (_, quotes, reason) => {
    const model = script([open('/pricing'), open('/words'), fact('bad', 'Refused.', quotes), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(lastResult(model, 3)).toMatch(reason);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is']);
    expect(model.judged).toHaveLength(2);
  });

  test('a task follows the same rule', async () => {
    const model = script([open('/words'), task('Count stock', ['One', 'Two'], ['Wobblecounting']), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(memory.tasks.map((t) => t.title)).toEqual(['File a grumble']);
  });

  test('10 characters in two words, 300 characters and three quotes are accepted', async () => {
    const quotes = ['Quill plan', LONG.slice(0, 300), QUOTE];
    const model = script([open('/pricing'), open('/words'), fact('edges', 'Kept.', quotes), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(memory.facts[0]!.evidence).toEqual([
      { url: at('/pricing'), quote: quotes[0] },
      { url: at('/words'), quote: quotes[1] },
      { url: at('/words'), quote: quotes[2] },
      { url: at('/pricing'), quote: quotes[2] },
      { url: at('/'), quote: quotes[2] },
    ]);
  });
});

describe('a task takes up to 8 quotes, about one per step, and a fact up to 3', () => {
  // All on /words, each different.
  const PER_STEP = Array.from({ length: 9 }, (_, i) => `shelf ${i} holds grumbles`);
  const STEPS = Array.from({ length: 8 }, (_, i) => `Count shelf ${i}`);

  test('a task with 8 quotes is saved with all of them, each checked by the judge', async () => {
    const quotes = PER_STEP.slice(0, 8);
    const model = script([
      open('/words'),
      task('Count stock', STEPS, quotes),
      fact('what it is', 'A help desk.'),
      task('File a grumble'),
      finish(),
    ]);

    const { memory } = await run(model);

    expect(lastResult(model, 2)).toMatch(/\bsaved\b/);
    const saved = memory.tasks.find((t) => t.title === 'Count stock');
    expect(saved?.steps).toEqual(STEPS);
    expect(saved?.evidence).toEqual(quotes.map((quote) => ({ url: at('/words'), quote })));
    for (const quote of quotes) expect(asked(model.judged[0]!)).toContain(`"${quote}"`);
  });

  test('a task with 9 quotes is refused, and a fact still with 4, before the judge is asked', async () => {
    const model = script([
      open('/words'),
      task('Count stock', STEPS, PER_STEP),
      fact('shelves', 'They hold grumbles.', PER_STEP.slice(0, 4)),
      ...NOTES,
      finish(),
    ]);

    const { memory } = await run(model);

    expect(lastResult(model, 2)).toContain('refused: give 1 to 8 quotes');
    expect(lastResult(model, 3)).toContain('refused: give 1 to 3 quotes');
    expect(memory.tasks.map((t) => t.title)).toEqual(['File a grumble']);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is']);
    expect(model.judged).toHaveLength(2);
  });

  test('each save tool tells the model its own number of quotes', async () => {
    const model = script([...NOTES, finish()]);

    await run(model);

    const about = (name: string): string =>
      (model.requests[0]!.tools.find((t) => t.function.name === name)!.function.parameters as any).properties.quotes
        .description;
    expect(about('save_task')).toMatch(/\b8\b/);
    expect(about('save_fact')).toMatch(/\b3\b/);
    expect(about('save_fact')).not.toMatch(/\b8\b/);
  });
});

describe("a judge scope 'product' with quotes from one url is refused and with two urls is saved", () => {
  const judge: Judge = (text) => (text.includes('Every plan') ? { ...OK, scope: 'product' } : OK);
  const RULE = 'a rule for the whole product needs quotes from 2 different pages';

  test.each([
    ['one quote', [QUILL]],
    ['two quotes from the same page', [QUILL, 'Quill plan']],
  ])('%s is refused', async (_, quotes) => {
    const model = script([open('/pricing'), fact('plans', 'Every plan is for three.', quotes), ...NOTES, finish()], 0.001, { judge });

    const { memory } = await run(model);

    expect(lastResult(model, 2)).toContain(RULE);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is']);
  });

  test('quotes from two pages are saved', async () => {
    const model = script(
      [open('/pricing'), open('/help/grumbles'), fact('plans', 'Every plan is for three.', [QUILL, BLORP]), ...NOTES, finish()],
      0.001,
      { judge },
    );

    const { memory } = await run(model);

    expect(memory.facts[0]).toEqual({
      topic: 'plans',
      text: 'Every plan is for three.',
      evidence: [
        { url: at('/pricing'), quote: QUILL },
        { url: at('/help/grumbles'), quote: BLORP },
      ],
      scope: 'product',
    });
  });

  test("a narrower scope needs only one page", async () => {
    const model = script([...NOTES, finish()], 0.001, { judge: () => ({ ...OK, scope: 'kind of page' }) });

    const { memory } = await run(model);

    expect([...memory.facts, ...memory.tasks].map((n) => n.scope)).toEqual(['kind of page', 'kind of page']);
  });
});

test('a refused replacement keeps the old note', async () => {
  const judge: Judge = (text, n) => {
    if (/Too wide|Wider step/.test(text)) return { ...OK, verdict: 'wider' };
    if (text.includes('Judge down')) return down(text, n);
    if (text.includes('Whole product')) return { ...OK, scope: 'product' };
    return OK;
  };
  const model = script(
    [
      fact('pricing', 'Old price.'),
      task('File a grumble'),
      fact('pricing', 'Too wide.'),
      task('File a grumble', ['Wider step', 'Another']),
      fact('pricing', 'Unread.', ['never written on this site']),
      fact('pricing', 'Judge down.'),
      fact('pricing', 'Whole product.'),
      finish(),
    ],
    0.001,
    { judge },
  );

  const { memory } = await run(model);

  expect(texts(memory)).toEqual([['pricing', 'Old price.']]);
  expect(memory.tasks.map((t) => [t.title, t.steps])).toEqual([['File a grumble', ['Open the Gronk shelf', 'Press Blorp']]]);
});

describe('3 judge errors in a row end the run and a single judge error refuses the save', () => {
  test.each<[string, Judge]>([
    ['a failed call', down],
    ['a reply that is not JSON', () => 'Looks fine to me.'],
  ])('%s refuses the save and the run goes on', async (_, broken) => {
    const judge: Judge = (text, n) => (n === 0 ? broken(text, n) : OK);
    const model = script([fact('flaky', 'First try.'), ...NOTES, finish()], 0.001, { judge });

    const { memory } = await run(model);

    expect(lastResult(model, 1)).toContain('the check failed, try again');
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is']);
  });

  test('the third in a row ends the run', async () => {
    const model = script([fact('a', 'One.'), task('File a grumble'), fact('b', 'Three.'), finish()], 0.001, { judge: down });

    await expect(run(model)).rejects.toThrow('judge unavailable');
    expect(model.requests).toHaveLength(3);
  });

  test('errors with a good reply between them do not add up', async () => {
    const judge: Judge = (text, n) => (n === 2 || n > 4 ? OK : down(text, n));
    const saves = ['a', 'b', 'c', 'd', 'e', 'f'].map((topic) => fact(topic, 'Some fact.'));
    const model = script([...saves, task('File a grumble'), finish()], 0.001, { judge });

    const { memory } = await run(model);

    expect(memory.facts.map((f) => f.topic)).toEqual(['c', 'f']);
  });
});

describe('a quote from a page read 5 views ago is accepted and its url is that page', () => {
  test('after the view itself has left the context', async () => {
    const views = ['/view/1', '/view/2', '/view/3', '/words', '/labels'].map(open);
    const model = script([open('/pricing'), ...views, fact('pricing', 'For three.', [QUILL]), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(everything(model.requests[6]!.messages)).not.toContain(QUILL);
    expect(memory.facts[0]!.evidence).toEqual([{ url: at('/pricing'), quote: QUILL }]);
  });

  test('when the current page lacks the quote, every page that had it is kept, the latest first', async () => {
    const model = script([open('/view/1'), open('/view/2'), open('/short'), ...NOTES, finish()]);

    const { memory } = await run(model);

    expect(memory.facts[0]!.evidence).toEqual(['/view/2', '/view/1', '/'].map((p) => ({ url: at(p), quote: QUOTE })));
  });

  test('a later part of a long page counts once shown, and not before', async () => {
    const shown = 'Grumble number 450 is on the shelf.';
    const unshown = 'Grumble number 899 is on the shelf.';
    const model = script([
      open('/long'),
      call('more'),
      open('/view/1'),
      fact('unshown', 'Never read.', [unshown]),
      fact('shown', 'Read.', [shown]),
      ...NOTES,
      finish(),
    ]);

    const { memory } = await run(model);

    expect(lastResult(model, 4)).toContain(notOnAPage(unshown));
    expect(memory.facts[0]!.evidence).toEqual([{ url: at('/long'), quote: shown }]);
    expect(memory.facts.map((f) => f.topic)).toEqual(['shown', 'what it is']);
  });
});

describe("a 'wider' verdict refuses with the judge's reason and a narrower note can then be saved", () => {
  const REASON = 'The page limits telephoning to the Wombat plan.';
  const phone = (text: string) => fact('phone', text, [PHONED]);

  test.each(['wider', 'unsupported'] as const)("verdict '%s'", async (verdict) => {
    const judge: Judge = (text) => (text.includes('every plan') ? { verdict, scope: 'page', reason: REASON } : OK);
    const model = script(
      [open('/limits'), phone('Any grumble can be phoned in on every plan.'), phone('Phoning is on Wombat.'), task('File a grumble'), finish()],
      0.001,
      { judge },
    );

    const { memory } = await run(model);

    expect(lastResult(model, 2)).toContain(REASON);
    expect(texts(memory)).toEqual([['phone', 'Phoning is on Wombat.']]);
  });

  test('the judge gets the note, and each quote with its url, the page title and the text around it', async () => {
    vi.stubEnv('JUDGE_MODEL', undefined);
    const model = script([open('/limits'), phone('Grumbles can be phoned in.'), open('/view/1'), task('File a grumble'), finish()]);

    await run(model);

    const [first, second] = model.judged;
    expect(first!.model).toBe('anthropic/claude-haiku-5.5');
    expect(first!.maxPrice).toEqual({ prompt: 0.2, completion: 1.0 });
    const text = asked(first!);
    expect(text).toContain('Grumbles can be phoned in.');
    expect(text).toContain(PHONED);
    expect(text).toContain(at('/limits'));
    expect(text).toContain('Wombat ledger handbook'); // the title, which is nowhere in the page's body
    expect(text).toMatch(/on the wombat plan only/i);
    expect(text).not.toMatch(/far-before|far-after/i);
    for (const part of ['File a grumble', 'Open the Gronk shelf', 'Press Blorp', QUOTE]) expect(asked(second!)).toContain(part);
  });
});

describe('judge cost counts toward the money limit and the printed cost', () => {
  const judge: Judge = (text) => (text.includes('Refused') ? { ...OK, verdict: 'wider' } : OK);
  const SAVES = [fact('what it is', 'A help desk.'), task('File a grumble'), fact('extra', 'Refused.')];
  // $0.20 a check and nothing a turn: the third check passes $0.50, and a judge call is not a step.
  const paid = (turns: Turn[]) => script(turns, 0, { judge, judgeCost: 0.2 });

  test('at $0.50 there is one last turn, refused checks being paid for too', async () => {
    const model = paid([...SAVES, finish()]);

    const { costUsd, steps } = await run(model);

    expect(costUsd).toBeCloseTo(0.6, 10);
    expect(steps).toBe(4);
    expect(lastResult(model, 3)).toMatch(/money/i);
  });

  test('anything but a finish on that turn fails the run', async () => {
    const model = paid([...SAVES, call('more'), finish()]);

    await expect(run(model)).rejects.toThrow(/money/i);
    expect(model.requests).toHaveLength(4);
  });
});

test('the notes limit counts the notes text shown, not quotes or addresses', async () => {
  // 12 facts of 600 characters are about 8,000 shown; with three long quotes each they would pass 12,000.
  const quotes = [LONG.slice(0, 290), LONG.slice(300, 590), LONG.slice(600, 890)];
  const saves = Array.from({ length: 12 }, (_, i) => fact(`topic ${i}`, 'x'.repeat(600), quotes));
  const model = script([open('/words'), ...saves, task('File a grumble'), finish()]);

  const { memory } = await run(model);

  expect(memory.facts).toHaveLength(12);
  expect(memory.facts.map((f) => f.evidence.length)).toEqual(Array(12).fill(3));
});

describe('turns that call no counted tool cannot loop forever', () => {
  test.each<[string, Turn[]]>([
    ['a finish refused every time', times(300, finish('Again.'))],
    ['an unknown tool every time', times(300, call('publish_everything'))],
    ['no tool and a refused finish in turn', Array.from({ length: 300 }, (_, i) => (i % 2 ? finish('Again.') : say('Hm.')))],
  ])('%s: the run is ended, with every turn traced', async (_, turns) => {
    const model = script(turns, 0);

    const error = await run(model).then(
      () => undefined,
      (err: Error) => err,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error!.message).not.toMatch(/^test: /); // ended by the code, not by the script running out
    expect(model.requests.length).toBeLessThan(300);
    expect(model.trace).toHaveLength(model.requests.length);
  });
});

// --- refusal replies ---
const EXAMPLE = /\bexample\b|\be\.g\./i;

describe('a refused save names the rule it broke, with a correct example', () => {
  const judge: Judge = (text) => {
    if (text.includes('Too wide')) return { ...OK, verdict: 'wider', reason: 'Only one plan.' };
    if (text.includes('Whole product')) return { ...OK, scope: 'product' };
    return OK;
  };

  test.each<[string, Turn, string]>([
    ['a quote on no read page', fact('bad', 'Refused.', [QUILL]), notOnAPage(QUILL)],
    ["a quote cut with '...'", fact('bad', 'Refused.', ['a help desk ... repair shops']), 'copy without cutting'],
    ['a quote of one word', fact('bad', 'Refused.', ['Wobblecounting']), 'give 1 to 3 quotes'],
    ['a task quote on no read page', task('Count stock', ['One', 'Two'], [QUILL]), notOnAPage(QUILL)],
    ['a note wider than its quotes', fact('bad', 'Too wide.'), 'the note is wider: Only one plan.'],
    ['a whole-product rule from one page', fact('bad', 'Whole product.'), 'needs quotes from 2 different pages'],
    ['notes that would be too long', fact('bad', 'x'.repeat(13_000)), 'notes are limited to'],
  ])('%s', async (_, save, rule) => {
    const model = script([save, ...NOTES, finish()], 0.001, { judge });

    await run(model);

    expect(lastResult(model, 1)).toContain(rule);
    expect(lastResult(model, 1)).toMatch(EXAMPLE);
    // An accepted save needs no example.
    expect(lastResult(model, 2)).toContain('saved');
    expect(lastResult(model, 2)).not.toMatch(EXAMPLE);
  });

  test.each<[string, (title: string, quote: string) => Turn]>([
    ['fact', (title, quote) => fact(title, 'Refused.', [quote])],
    ['task', (title, quote) => task(title, ['One', 'Two'], [quote])],
  ])('the third refusal of one %s title says drop it or read another page', async (_, save) => {
    const model = script([
      save('Ledger', QUILL),
      save('Ledger', 'Wobblecounting'),
      save('Crew', QUILL), // another title has its own count
      save('Ledger', 'never written on this site'),
      ...NOTES,
      finish(),
    ]);

    await run(model);

    for (const i of [1, 2, 3]) expect(lastResult(model, i)).not.toMatch(/\bdrop\b/i);
    expect(lastResult(model, 4)).toContain(notOnAPage('never written on this site'));
    expect(lastResult(model, 4)).toMatch(/\bdrop\b/i);
    expect(lastResult(model, 4)).toMatch(/another page/i);
  });
});

// --- the CLI ---
// The real `node src/learn.ts <name> <url>` in its own process: real chat(), real browser, real memory folder.
// Only the address of OpenRouter is swapped, by a preload, for a local server that runs the scripted fake model.
const AGENT = new URL('../', import.meta.url);
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const { origin, pathname } = new URL(url);
    return real(origin === 'https://openrouter.ai' ? process.env.FAKE_OPENROUTER + pathname : url, init);
  };
`)}`;

async function cli(args: string[], turns: Turn[], env: Record<string, string> = {}, judging?: Parameters<typeof script>[2]) {
  const model = script(turns, 0.0123, judging);
  const bodies: { model: string; messages: Message[]; tools?: Tool[]; reasoning?: object }[] = []; // as sent
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const sent = JSON.parse(body);
      bodies.push(sent);
      // A real model takes a moment, which also lets the browser finish showing a failed load.
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        const reply = await model.fake(sent.model, sent.messages, sent.provider.max_price, sent.tools);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: reply.message, finish_reason: 'tool_calls' }],
            usage: { cost: reply.costUsd, prompt_tokens: 1000, completion_tokens: 100 },
          }),
        );
      } catch (err) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (err as Error).message, code: 402 } }));
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const { LEARN_MODEL: _, JUDGE_MODEL: _j, ...inherited } = process.env;
  const child = spawn(process.execPath, ['--import', PRELOAD, 'src/learn.ts', ...args], {
    cwd: AGENT,
    env: {
      ...inherited,
      OPENROUTER_API_KEY: 'test-key',
      FAKE_OPENROUTER: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      ...env,
    },
    timeout: 45_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
  const { requests, judged, tried, checked } = model;
  return { code, stdout, stderr, requests, judged, tried, checked, bodies };
}

const memoryFile = (name: string, ext = 'json') => new URL(`${name}.${ext}`, DIR);
const read = (name: string, ext = 'json') => readFileSync(memoryFile(name, ext), 'utf8');
const newName = () => `${PREFIX}-${++count}`;

const oldMemory = (name: string, titles = ['File a grumble'], summary = 'Corrected by hand.'): Memory => ({
  name,
  url: at('/'),
  learnedAt: '2026-12-01T10:00:00.000Z',
  model: 'old/model',
  judge: 'old/judge',
  summary,
  facts: [{ topic: 'what it is', text: 'A help desk.', evidence: [{ url: at('/'), quote: QUOTE }], scope: 'page' }],
  tasks: titles.map((title) => ({
    title,
    steps: ['One', 'Two'],
    evidence: [{ url: at('/'), quote: QUOTE }],
    scope: 'page' as const,
    status: 'read' as const,
  })),
  gaps: [],
});

// A learned product with its own previous copy, both as the bytes on disk.
function seed(titles?: string[]) {
  const name = newName();
  saveMemory(oldMemory(name, titles));
  writeFileSync(memoryFile(name, 'prev.json'), JSON.stringify(oldMemory(name, titles, 'The one before that.')));
  return { name, current: read(name), previous: read(name, 'prev.json') };
}

// Exit 1, one line that says why, no stack trace.
function expectReason(result: Awaited<ReturnType<typeof cli>>, reason: RegExp | string) {
  expect(result.code).toBe(1);
  expect(result.stderr.trim()).toMatch(reason);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
}

const expectUntouched = (old: ReturnType<typeof seed>) => {
  expect(read(old.name)).toBe(old.current);
  expect(read(old.name, 'prev.json')).toBe(old.previous);
};

const GOOD = () => [...NOTES, finish()];
const FOUR = ['File a grumble', 'Invite a teammate', 'Close a grumble', 'Print a Wobble'];
const learnTasks = (titles: string[]) => [
  fact('what it is', 'A help desk.'),
  ...titles.map((title) => task(title)),
  finish('Learned again.', titles),
];

describe('one call with name and URL, no page list, writes the memory', () => {
  test('exit 0, the memory is on disk, and cost, steps, pages, tasks and file are printed', async () => {
    const name = newName();

    const result = await cli([name, at('/')], [...NOTES, open('/pricing'), finish()]);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const memory = loadMemory(name);
    expect(memory.url).toBe(at('/'));
    expect(memory.model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(memory.summary).toBe('A help desk for repair shops.');
    expect(memory.tasks.map((t) => t.title)).toEqual(['File a grumble']);
    expect(result.requests[0]!.model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(result.requests[0]!.maxPrice).toEqual({ prompt: 0.2, completion: 0.8 });
    expect(hits).toContain('/pricing');
    expect(result.stdout).toContain('0.049'); // 4 calls at $0.0123
    expect(result.stdout).toMatch(/steps\D{0,5}4\b|\b4 steps/i);
    expect(result.stdout).toMatch(/pages\D{0,5}2\b|\b2 pages/i);
    expect(result.stdout).toMatch(/File a grumble|tasks\D{0,5}1\b|\b1 tasks?\b/i);
    expect(result.stdout).toContain(`memory/${name}.json`);
    // A first run has nothing to keep a copy of.
    expect(existsSync(memoryFile(name, 'prev.json'))).toBe(false);
  });

  test('LEARN_MODEL overrides the default model', async () => {
    const name = newName();

    const result = await cli([name, at('/')], GOOD(), { LEARN_MODEL: 'qwen/qwen4-35b-a3b' });

    expect(result.code).toBe(0);
    expect(result.requests.map((r) => r.model)).toEqual(Array(3).fill('qwen/qwen4-35b-a3b'));
    expect(loadMemory(name).model).toBe('qwen/qwen4-35b-a3b');
  });

  test('no URL, or a bad name, exits 1 with one reason and no model call', async () => {
    const noUrl = await cli([newName()], GOOD());
    expectReason(noUrl, /url|usage/i);
    expect(noUrl.requests).toEqual([]);

    const badName = await cli([`${PREFIX}_Bad`, at('/')], GOOD());
    expectReason(badName, /name/i);
    expect(badName.requests).toEqual([]);
  });

  test('a model error exits 1 with the server message and writes nothing', async () => {
    const name = newName();
    const broke: Turn = () => {
      throw new Error('Insufficient credits');
    };

    const result = await cli([name, at('/')], [broke]);

    expectReason(result, 'OpenRouter 402: Insufficient credits');
    expect(existsSync(memoryFile(name))).toBe(false);
  });

  test('a run stopped at a limit exits 1 and still prints what it cost', async () => {
    const name = newName();

    const result = await cli([name, at('/')], [...NOTES, ...times(40, call('more'))]);

    expectReason(result, /money limit.*\$0\.5166/); // 42 calls at $0.0123
    expect(existsSync(memoryFile(name))).toBe(false);
  });

  test('npm run learn runs it with .env.local', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('package.json', AGENT), 'utf8'));

    expect(scripts.learn).toBe('node --env-file=.env.local src/learn.ts');
  });
});

describe("unreadable or down site fails with 'nothing readable at <url>' and leaves the old file unchanged", () => {
  test('a site that is down', async () => {
    const old = seed();
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
    const url = `http://www.zorbdesk.localhost:${(gone.address() as AddressInfo).port}/`;
    await new Promise((resolve) => gone.close(resolve));

    const result = await cli([old.name, url], GOOD());

    expectReason(result, `nothing readable at ${url}`);
    expectUntouched(old);
  });

  test('a start page under 200 characters', async () => {
    const old = seed();

    const result = await cli([old.name, at('/short')], GOOD());

    expectReason(result, `nothing readable at ${at('/short')}`);
    expectUntouched(old);
  });

  test('an anti-bot page, however long', async () => {
    const old = seed();

    const result = await cli([old.name, at('/challenge')], GOOD());

    expectReason(result, `nothing readable at ${at('/challenge')}`);
    expectUntouched(old);
  });
});

describe('a mostly failed or much smaller learn leaves the file unchanged', () => {
  const broken = (n: number) => open(`/broken/${n}`);

  test('over half of the page loads failed', async () => {
    const old = seed();

    // The start page loads; the next three do not.
    const result = await cli([old.name, at('/')], [broken(1), broken(2), broken(3), ...GOOD()]);

    expect(hits).toContain('/broken/3');
    expectReason(result, /fail|load/i);
    expectUntouched(old);
  });

  test('exactly half of the page loads failing is accepted', async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], [broken(1), broken(2), open('/pricing'), ...GOOD()]);

    expect(hits).toContain('/broken/2');
    expect(result.code).toBe(0);
    expect(loadMemory(old.name).summary).toBe('A help desk for repair shops.');
    expect(read(old.name, 'prev.json')).toBe(old.current);
  });

  test('404 and 500 pages reached by open are failed loads, and the model is told the status', async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], [open('/gone/1'), open('/boom'), open('/gone/7'), ...GOOD()]);

    expectReason(result, /3 of \d+ page loads failed/);
    expectUntouched(old);
    const shown = fromCode(result.requests.at(-1)!.messages);
    expect(shown).toContain('HTTP 404:');
    expect(fromCode(result.requests[2]!.messages)).toContain('HTTP 500:');
  });

  test('404 pages reached by click are failed loads too', async () => {
    const old = seed();

    // The start page loads (twice, at most); one open and two clicks end on a 404.
    const result = await cli(
      [old.name, at('/')],
      [open('/gone/1'), click('link "Next gone"'), click('link "Next gone"'), ...GOOD()],
    );

    expect(hits).toContain('/gone/3');
    expectReason(result, /3 of \d+ page loads failed/);
    expectUntouched(old);
  });

  test('under half as many tasks as the old memory, and it says so', async () => {
    const old = seed(FOUR);

    const result = await cli([old.name, at('/')], learnTasks(FOUR.slice(0, 1)));

    expectReason(result, /tasks.*\$0\.0369/i); // rejected after learning: 3 calls at $0.0123
    expectUntouched(old);
  });

  test('half as many tasks is accepted', async () => {
    const old = seed(FOUR);

    const result = await cli([old.name, at('/')], learnTasks(FOUR.slice(0, 2)));

    expect(result.code).toBe(0);
    expect(loadMemory(old.name).tasks.map((t) => t.title)).toEqual(FOUR.slice(0, 2));
  });
});

// S0 saves once per run, so what can be seen is that the copy is made once, before that save.
describe('two saves in one run keep the pre-run copy', () => {
  test('the copy is the file as it was before the run, and the next run moves it on', async () => {
    const old = seed();

    const first = await cli([old.name, at('/')], GOOD());

    expect(first.code).toBe(0);
    expect(read(old.name, 'prev.json')).toBe(old.current);
    const learned = read(old.name);
    expect(JSON.parse(learned).summary).toBe('A help desk for repair shops.');

    const second = await cli([old.name, at('/')], [...NOTES, finish('Third time.')]);

    expect(second.code).toBe(0);
    expect(read(old.name, 'prev.json')).toBe(learned);
    expect(loadMemory(old.name).summary).toBe('Third time.');
  });
});

describe('the saved memory has evidence with the right urls, plus scope and judge', () => {
  const TURNS = () => [
    open('/pricing'),
    fact('pricing', 'For three.', [QUILL]),
    open('/help/grumbles'),
    task('File a grumble', ['Open the Gronk shelf', 'Press Blorp'], [BLORP, QUILL]),
    finish(),
  ];

  test('in the file the CLI writes', async () => {
    const name = newName();

    const result = await cli([name, at('/')], TURNS());

    expect(result.stderr).toBe('');
    const saved = JSON.parse(read(name));
    expect(saved.judge).toBe('anthropic/claude-haiku-5.5');
    expect(saved.facts).toEqual([
      { topic: 'pricing', text: 'For three.', evidence: [{ url: at('/pricing'), quote: QUILL }], scope: 'page' },
    ]);
    expect(saved.tasks).toEqual([
      {
        title: 'File a grumble',
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        evidence: [
          { url: at('/help/grumbles'), quote: BLORP },
          { url: at('/pricing'), quote: QUILL },
        ],
        scope: 'page',
        status: 'read',
      },
    ]);
    expect(result.judged.map((r) => r.model)).toEqual(Array(2).fill('anthropic/claude-haiku-5.5'));
  });

  test('JUDGE_MODEL overrides the judge', async () => {
    const name = newName();

    const result = await cli([name, at('/')], TURNS(), { JUDGE_MODEL: 'fake/other-judge' });

    expect(result.code).toBe(0);
    expect(result.judged.map((r) => r.model)).toEqual(Array(2).fill('fake/other-judge'));
    expect(loadMemory(name).judge).toBe('fake/other-judge');
  });
});

describe('judge cost counts toward the money limit and the printed cost: the CLI', () => {
  // 3 learner calls at $0.0123 and 2 checks at $0.05.
  const PAID = { judgeCost: 0.05 };

  test('a good run prints it', async () => {
    const result = await cli([newName(), at('/')], GOOD(), {}, PAID);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('$0.1369');
  });

  test('a failed run prints it', async () => {
    const old = seed(FOUR);

    const result = await cli([old.name, at('/')], learnTasks(FOUR.slice(0, 1)), {}, PAID);

    expectReason(result, /tasks.*\$0\.1369/);
    expectUntouched(old);
  });

  test('a judge that is down ends the run and the old memory stays', async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], [...NOTES, fact('third', 'Three.'), finish()], {}, { judge: down });

    expectReason(result, /judge unavailable/);
    expectUntouched(old);
  });
});

describe('a JSON typo gives the invalid-file error and learn leaves .prev.json unchanged; a v2-shaped file is backed up and replaced; a missing file still gives the AC8 message', () => {
  // As the first version wrote it: a source on each note, no evidence, scope or judge.
  const v2 = (name: string, titles = ['File a grumble']) =>
    JSON.stringify({
      name,
      url: at('/'),
      learnedAt: '2026-12-01T10:00:00.000Z',
      model: 'old/model',
      summary: 'Learned before notes were checked.',
      facts: [{ topic: 'what it is', text: 'A help desk.', source: at('/') }],
      tasks: titles.map((title) => ({ title, steps: ['One', 'Two'], source: at('/'), status: 'read' })),
      gaps: [],
    });

  test.each([
    ['a typo', '{"name": '],
    ['an empty file', ''],
  ])('%s stops learn before any model call', async (_, content) => {
    const old = seed();
    writeFileSync(memoryFile(old.name), content);

    const result = await cli([old.name, at('/')], GOOD());

    expectReason(result, new RegExp(`memory file agent/memory/${old.name}\\.json is invalid: .+; fix or delete it`));
    expect(result.requests).toEqual([]);
    expect(read(old.name)).toBe(content);
    expect(read(old.name, 'prev.json')).toBe(old.previous);
  });

  test.each<[string, (name: string) => string]>([
    ['a v2 file', (name) => v2(name)],
    ['an empty object', () => '{}'],
    ['JSON null', () => 'null'],
    ['tasks that are not a list', () => '{"tasks": 7}'],
  ])('%s is backed up and replaced', async (_, content) => {
    const name = newName();
    const before = content(name);
    writeFileSync(memoryFile(name), before);

    const result = await cli([name, at('/')], GOOD());

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(read(name, 'prev.json')).toBe(before);
    const saved = loadMemory(name);
    expect(saved.summary).toBe('A help desk for repair shops.');
    expect(saved.tasks[0]!.evidence).toEqual([{ url: at('/'), quote: QUOTE }]);
  });

  test("a v2 file's task count still feeds the under-half check", async () => {
    const name = newName();
    const before = v2(name, FOUR);
    writeFileSync(memoryFile(name), before);

    const result = await cli([name, at('/')], learnTasks(FOUR.slice(0, 1)));

    expectReason(result, /under half of the old 4/);
    expect(read(name)).toBe(before);
  });
});

// --- budget and last turn ---
const WRAP = 'Wrap up now: save what is missing, then finish.';
const lines = (model: ReturnType<typeof script>, i: number) => lastResult(model, i).split('\n');
// The notes exactly as request `i` showed them to the model, which is what the status line counts.
const notesShown = (model: ReturnType<typeof script>, i: number) =>
  /^Saved notes: (.*)$/m.exec(textOf(model.requests[i]!.messages[1]!))![1]!.length.toLocaleString('en-US');
const status = (step: number, saves: number, cost: string, minutes: number, notes: string) =>
  `Step ${step} of 60 | saves ${saves} of 50 | $${cost} of $0.50 | ${minutes} of 15 min | notes ${notes} of 12,000 characters`;
// The two counts on the status line of request `i`, as [browsing steps, saves].
const counts = (model: ReturnType<typeof script>, i: number) =>
  /^Step (\d+) of 60 \| saves (\d+) of 50 \| /.exec(lines(model, i).findLast((l) => l.startsWith('Step '))!)?.slice(1).map(Number);

describe('every result ends with the status line and the wrap-up line appears at 80%', () => {
  test('after the start page, saves, a failed click, an idle turn and a refused finish', async () => {
    const model = script(
      [
        fact('long', 'x'.repeat(6000)),
        task('File a grumble'),
        call('click', { ref: 'e999' }),
        say('Let me think.'),
        finish('Too early.', ['Invite a teammate']),
        finish(),
      ],
      0.01,
      { judgeCost: 0.02 },
    );

    await run(model);

    // $0.01 a turn and $0.02 a check. Only the click is a step; the idle turn and the finish are neither.
    const used = [[0, 0], [0, 1], [0, 2], [1, 2], [1, 2], [1, 2]] as const;
    const costs = ['0.00', '0.03', '0.06', '0.07', '0.08', '0.09'];
    expect(model.requests).toHaveLength(costs.length);
    expect(costs.map((_, i) => lines(model, i).at(-1))).toEqual(
      costs.map((cost, i) => status(used[i]![0], used[i]![1], cost, 0, notesShown(model, i))),
    );
    expect(notesShown(model, 1)).toMatch(/^6,\d{3}$/);
    // The result itself is still there, above the status line.
    expect(lastResult(model, 1)).toContain('saved');
    expect(lastResult(model, 3)).toContain('no control e999');
  });

  test('browsing and saves are counted separately, refused saves too, and finish counts as neither', async () => {
    const model = script([
      open('/'),
      call('more'),
      call('screenshot'),
      call('click', { ref: 'e999' }),
      call('type', { ref: 'e999', text: 'grumble' }),
      ...NOTES,
      call('forget', { title: 'nothing saved' }),
      fact('nowhere', 'Unread.', ['never written on this site']),
      finish('Too early.', ['Invite a teammate']),
      finish(),
    ]);

    await run(model);

    expect(model.requests.map((_, i) => counts(model, i))).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
      [5, 1],
      [5, 2],
      [5, 3],
      [5, 4],
      [5, 4],
    ]);
  });

  test('the minutes are those since the run started', async () => {
    const after = clock();
    const model = script([after(4.2, NOTES[0]!), NOTES[1]!, finish()]);

    await run(model);

    expect(lines(model, 1).at(-1)).toBe(status(0, 1, '0.00', 4, notesShown(model, 1)));
  });

  // Request `i` is the last one under 80% of the limit and request `i + 1` the first one over it.
  const expectWrapFrom = (model: ReturnType<typeof script>, i: number, browsed: number, next: number) => {
    expect(lines(model, i).at(-1)).toMatch(new RegExp(`^Step ${browsed} of 60 \\| saves \\d+ of 50 \\| .* characters$`));
    expect(lastResult(model, i)).not.toContain('Wrap up');
    expect(lines(model, i + 1).slice(-2)).toEqual([expect.stringMatching(new RegExp(`^Step ${next} of 60 \\| saves `)), WRAP]);
  };

  test('steps: from browsing step 48', async () => {
    const model = script([...NOTES, ...times(48, call('more')), finish()]);

    await run(model);

    expectWrapFrom(model, 49, 47, 48);
    expect(counts(model, 50)).toEqual([48, 2]);
  });

  test('saves: from save 40', async () => {
    const model = script([...NOTES, ...times(38, call('forget', { title: 'nothing saved' })), finish()]);

    await run(model);

    expectWrapFrom(model, 39, 0, 0);
    expect(counts(model, 40)).toEqual([0, 40]);
  });

  test('money: from $0.40', async () => {
    // $0.09 a turn: $0.36 after four turns, $0.45 after five.
    const model = script([...NOTES, ...times(3, call('more')), finish()], 0.09);

    await run(model);

    expectWrapFrom(model, 4, 2, 3);
  });

  test('time: from 12 minutes', async () => {
    const after = clock();
    const model = script([...NOTES, after(11, call('more')), after(2, call('more')), finish()]);

    await run(model);

    expectWrapFrom(model, 3, 1, 2);
  });

  test('notes: from 9,600 characters', async () => {
    const model = script([fact('alpha', 'x'.repeat(9000)), fact('bravo', 'y'.repeat(700)), task('File a grumble'), finish()]);

    await run(model);

    expectWrapFrom(model, 1, 0, 0);
  });
});

const TWO = ['File a grumble', 'Invite a teammate'];
const TWO_SAVED = () => [fact('what it is', 'A help desk.'), ...TWO.map((title) => task(title))];

describe('at the last turn a finish missing one main task is accepted when 2 tasks exist and that task is in gaps', () => {
  const MAIN = [...TWO, 'Close a grumble'];
  const expectGap = (memory: Memory) => {
    expect(memory.summary).toBe('Partly learned.');
    expect(memory.tasks.map((t) => t.title)).toEqual(TWO);
    expect(memory.gaps).toEqual(['not learned: Close a grumble']);
  };

  test('at the money limit', async () => {
    const model = script([...TWO_SAVED(), finish('Partly learned.', MAIN)], 0.2);

    const { memory } = await run(model);

    expectGap(memory);
    expect(model.requests).toHaveLength(4);
  });

  test('at the step limit', async () => {
    const model = script([...TWO_SAVED(), ...times(60, call('more')), finish('Partly learned.', MAIN)]);

    const { memory } = await run(model);

    expectGap(memory);
    expect(model.requests).toHaveLength(64);
  });

  test('at the save limit', async () => {
    const forget = call('forget', { title: 'nothing saved' });
    const model = script([...TWO_SAVED(), ...times(47, forget), finish('Partly learned.', MAIN)]);

    const { memory } = await run(model);

    expectGap(memory);
    expect(model.requests).toHaveLength(51);
  });

  test('at the time limit', async () => {
    const after = clock();
    const model = script([...TWO_SAVED(), after(16, call('more')), finish('Partly learned.', MAIN)]);

    const { memory } = await run(model);

    expectGap(memory);
  });

  test('every missing task is a gap, and a title that only differs in case is not', async () => {
    const main = ['FILE a  grumble', 'Invite a teammate', 'Close a grumble', 'Print a Wobble'];
    const model = script([...TWO_SAVED(), finish('Partly learned.', main)], 0.2);

    const { memory } = await run(model);

    expect(memory.gaps).toEqual(['not learned: Close a grumble', 'not learned: Print a Wobble']);
  });
});

describe('with under 2 tasks the last-turn finish fails and the old memory stays', () => {
  // The judge's price puts the finish on the last turn: two checks at $0.30, or three at $0.20.
  test.each<[string, () => Turn[], number, string[]]>([
    ['one saved task', () => [...NOTES, finish('Partly.', TWO)], 0.3, ['File a grumble']],
    [
      'a second task of one step only',
      () => [...NOTES, task('Invite a teammate', ['Press Blorp']), finish('Partly.', TWO)],
      0.2,
      ['File a grumble'],
    ],
    ['two tasks and no fact', () => [...TWO.map((t) => task(t)), finish('Partly.', [...TWO, 'Close a grumble'])], 0.3, []],
  ])('%s', async (_, turns, judgeCost, listed) => {
    const old = seed();
    const script = turns();

    const result = await cli([old.name, at('/')], script, {}, { judgeCost });

    expect(result.requests).toHaveLength(script.length);
    expectReason(result, /money limit.*finish refused/);
    // The refusal says what is saved.
    for (const title of listed) expect(result.stderr).toContain(title);
    expectUntouched(old);
    expect(existsSync(memoryFile(old.name, 'partial.json'))).toBe(false);
  });
});

describe('a last-turn finish with gaps over an existing memory fails, keeps the old file and writes .partial.json', () => {
  // Three checks at $0.20 put the finish on the last turn.
  const PARTLY = () => [...TWO_SAVED(), finish('Partly learned.', FOUR)];
  const PAID = { judgeCost: 0.2 };
  const GAPS = ['not learned: Close a grumble', 'not learned: Print a Wobble'];

  test('the reason names what was not learned and how to accept it', async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], PARTLY(), {}, PAID);

    expectReason(
      result,
      new RegExp(
        `incomplete: not learned Close a grumble\\W+Print a Wobble; old memory kept; ` +
          `delete agent/memory/${old.name}\\.json to accept it`,
      ),
    );
    expectUntouched(old);
    const partial = JSON.parse(read(old.name, 'partial.json'));
    expect(partial.summary).toBe('Partly learned.');
    expect(partial.tasks.map((t: Memory['tasks'][number]) => t.title)).toEqual(TWO);
    expect(partial.gaps).toEqual(GAPS);
  });

  test('with no memory to protect, the same run is saved with its gaps', async () => {
    const name = newName();

    const result = await cli([name, at('/')], PARTLY(), {}, PAID);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(loadMemory(name).gaps).toEqual(GAPS);
    expect(loadMemory(name).tasks.map((t) => t.title)).toEqual(TWO);
  });
});

describe('finish titles match ignoring case and spaces and a refusal lists the saved titles', () => {
  test('in the finish and in the saved title', async () => {
    const main = ['file a GRUMBLE', '  Invite   a teammate '];
    const model = script([
      fact('what it is', 'A help desk.'),
      task('  File  a Grumble '),
      task('Invite a teammate'),
      finish('Matched.', main),
      finish('Refused the first time.', ['  File  a Grumble ', 'Invite a teammate']),
    ]);

    const { memory } = await run(model);

    expect(memory.summary).toBe('Matched.');
    expect(memory.gaps).toEqual([]);
    expect(model.requests).toHaveLength(4);
  });

  test('a different title is refused, with the missing and the saved titles', async () => {
    const main = [...TWO, 'Close a grumble'];
    const model = script([...TWO_SAVED(), finish('Too early.', main), task('Close a grumble'), finish('Done.', main)]);

    const { memory } = await run(model);

    for (const title of main) expect(lastResult(model, 4)).toContain(title);
    expect(memory.summary).toBe('Done.');
    expect(memory.gaps).toEqual([]);
  });
});

// --- the trace ---
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const stepsOf = (trace: Line[]) => trace.map((line) => line.step);
const toolsOf = (trace: Line[]) => trace.map((line) => line.tool);

describe('a successful run leaves one line per step', () => {
  test("with the step's tool, arguments, result, own cost and the judge's ruling", async () => {
    const judge: Judge = (text) => ({ ...OK, reason: text.includes('For three.') ? 'Quill matches.' : 'Task matches.' });
    const model = script(
      [
        open('/pricing'),
        fact('pricing', 'For three.', [QUILL]),
        call('click', { ref: 'e999' }),
        say('Let me think.'),
        task('File a grumble'),
        finish(),
      ],
      0.01,
      { judge, judgeCost: 0.02 },
    );

    const { costUsd } = await run(model);

    const { trace } = model;
    expect(stepsOf(trace)).toEqual(upTo(6));
    // The fourth turn called no tool: it is a step all the same.
    expect([0, 1, 2, 4, 5].map((i) => trace[i]!.tool)).toEqual(['open', 'save_fact', 'click', 'save_task', 'finish']);
    expect([0, 1, 2].map((i) => JSON.parse(trace[i]!.args))).toEqual([
      { url: at('/pricing') },
      { topic: 'pricing', text: 'For three.', quotes: [QUILL] },
      { ref: 'e999' },
    ]);
    expect(trace[1]!.result).toContain('saved');
    expect(trace[2]!.result).toContain('no control e999');
    expect(trace[4]!.result).toContain('saved');
    // Each line has what that step cost, the judge's call included.
    [0.01, 0.03, 0.01, 0.01, 0.03, 0.01].forEach((cost, i) => expect(trace[i]!.costUsd).toBeCloseTo(cost, 10));
    expect(trace.reduce((sum, line) => sum + line.costUsd, 0)).toBeCloseTo(costUsd, 10);
    expect(trace.map((line) => line.judge)).toEqual([
      undefined,
      { verdict: 'ok', reason: 'Quill matches.' },
      undefined,
      undefined,
      { verdict: 'ok', reason: 'Task matches.' },
      undefined,
    ]);
  });

  test("a refused save keeps the judge's ruling and says why it was refused", async () => {
    const judge: Judge = (text) => {
      if (text.includes('Too wide')) return { ...OK, verdict: 'wider', reason: 'Only the Wombat plan.' };
      if (text.includes('Whole product')) return { ...OK, scope: 'product', reason: 'It is stated.' };
      return OK;
    };
    const model = script([fact('a', 'Too wide.'), fact('b', 'Whole product.'), ...NOTES, finish()], 0.001, { judge });

    await run(model);

    const { trace } = model;
    expect(trace).toHaveLength(5);
    expect(trace[0]!.judge).toEqual({ verdict: 'wider', reason: 'Only the Wombat plan.' });
    expect(trace[0]!.result).toContain('Only the Wombat plan.');
    // The judge said ok; the refusal is from the two-pages rule.
    expect(trace[1]!.judge).toEqual({ verdict: 'ok', reason: 'It is stated.' });
    expect(trace[1]!.result).toContain('a rule for the whole product needs quotes from 2 different pages');
  });
});

describe('a failed run (limit, model error) leaves one line per step', () => {
  test('a model error: the steps before it', async () => {
    const broke: Turn = () => {
      throw new Error('OpenRouter 402: Insufficient credits');
    };
    const model = script([...NOTES, broke]);

    await expect(run(model)).rejects.toThrow('OpenRouter 402: Insufficient credits');

    expect(stepsOf(model.trace)).toEqual([1, 2]);
    expect(toolsOf(model.trace)).toEqual(['save_fact', 'save_task']);
  });

  test('the step limit', async () => {
    const model = script([...NOTES, ...times(100, call('more'))]);

    await expect(run(model)).rejects.toThrow(/step limit/i);

    expect(stepsOf(model.trace)).toEqual(upTo(63));
    expect(model.trace.at(-1)!.tool).toBe('more');
    expect(model.trace.at(-1)!.result).toMatch(/step limit/i);
  });

  test('the save limit', async () => {
    const model = script(times(100, call('forget', { title: 'nothing saved' })));

    await expect(run(model)).rejects.toThrow(/saves? limit/i);

    expect(stepsOf(model.trace)).toEqual(upTo(51));
    for (const line of model.trace) {
      expect([line.tool, line.args]).toEqual(['forget', JSON.stringify({ title: 'nothing saved' })]);
      expect(line.costUsd).toBeCloseTo(0.001, 10);
    }
    expect(model.trace[49]!.result).toBe('forgotten');
    expect(model.trace[50]!.result).toMatch(/saves? limit/i);
  });

  test('the money limit, with something other than a finish on the last turn', async () => {
    const model = script([...NOTES, call('more'), fact('late', 'Too late.'), finish()], 0.2);

    await expect(run(model)).rejects.toThrow(/money limit/i);

    expect(stepsOf(model.trace)).toEqual(upTo(4));
    expect(model.trace[3]!.tool).toBe('save_fact');
    expect(JSON.parse(model.trace[3]!.args)).toEqual({ topic: 'late', text: 'Too late.', quotes: [QUOTE] });
  });

  test('a finish refused on the last turn', async () => {
    const model = script([NOTES[0]!, call('more'), call('more'), finish()], 0.2);

    await expect(run(model)).rejects.toThrow(/finish refused/);

    expect(stepsOf(model.trace)).toEqual(upTo(4));
    expect(model.trace[3]!.tool).toBe('finish');
    expect(model.trace[3]!.result).toContain('finish refused');
  });

  test('a model that stops calling tools', async () => {
    const model = script([...NOTES, ...times(3, say('Let me think.'))]);

    await expect(run(model)).rejects.toThrow(/stopped calling tools/);

    expect(stepsOf(model.trace)).toEqual(upTo(5));
  });

  test('a judge that is down, the step that ends the run included', async () => {
    const model = script([fact('a', 'One.'), task('File a grumble'), fact('b', 'Three.')], 0.001, { judge: down });

    await expect(run(model)).rejects.toThrow('judge unavailable');

    expect(stepsOf(model.trace)).toEqual(upTo(3));
    expect(toolsOf(model.trace)).toEqual(['save_fact', 'save_task', 'save_fact']);
    for (const line of model.trace) expect(line.result).toContain('the check failed, try again');
  });
});

describe('save and finish arguments are in full, others cut to 300 characters', () => {
  const LONG_TEXT = 'grumble '.repeat(60);

  test('save_fact, save_task and finish keep every character', async () => {
    const saved = { topic: 'what it is', text: LONG_TEXT, quotes: [QUOTE] };
    const how = { title: 'File a grumble', steps: [LONG_TEXT, 'Press Blorp'], quotes: [QUOTE] };
    const done = { summary: LONG_TEXT, main_tasks: ['File a grumble'] };
    const model = script([call('save_fact', saved), call('save_task', how), call('finish', done)]);

    await run(model);

    expect(model.trace.map((line) => line.args)).toEqual([saved, how, done].map((args) => JSON.stringify(args)));
  });

  test('the arguments of every other tool are cut', async () => {
    const long = [
      ['open', { url: at(`/pricing?shelf=${'a'.repeat(400)}`) }],
      ['type', { ref: 'e999', text: LONG_TEXT }],
      ['click', { ref: `e${'9'.repeat(400)}` }],
      ['forget', { title: LONG_TEXT }],
      ['publish_everything', { note: LONG_TEXT }],
    ] as const;
    const model = script([...long.map(([tool, args]) => call(tool, args)), ...NOTES, finish()]);

    await run(model);

    expect(model.trace.slice(0, 5).map((line) => [line.tool, line.args])).toEqual(
      long.map(([tool, args]) => [tool, JSON.stringify(args).slice(0, 300)]),
    );
    expect(model.trace[0]!.args).toHaveLength(300);
    // The finish of this run, the eighth step.
    expect(model.trace).toHaveLength(8);
    expect(JSON.parse(model.trace[7]!.args).main_tasks).toEqual(['File a grumble']);
  });

  test('results are cut too, a save or finish one included; the model is still told everything', async () => {
    const reason = 'Only the Wombat plan says so. '.repeat(20);
    const judge: Judge = (text) => (text.includes('Too wide') ? { ...OK, verdict: 'wider', reason } : OK);
    const main = Array.from({ length: 10 }, (_, i) => `Missing task number ${i} about the Gronk shelf`);
    const model = script([fact('a', 'Too wide.'), NOTES[0]!, finish('Too early.', main), ...NOTES, finish()], 0.001, { judge });

    await run(model);

    expect(model.trace[0]!.result).toHaveLength(300);
    expect(model.trace[0]!.result).toMatch(/^refused: the note is wider: Only the Wombat plan says so\./);
    expect(model.trace[2]!.result).toHaveLength(300);
    expect(model.trace[2]!.result).toMatch(/^finish refused: /);
    expect(lastResult(model, 1)).toContain(reason);
    expect(lastResult(model, 3)).toContain(main[9]);
  });
});

// The trace file of a CLI run, one JSON object per line.
const traceFile = (name: string): Line[] =>
  read(name, 'trace.jsonl')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const STALE = `${JSON.stringify({ step: 99, tool: 'from-an-earlier-run', args: '', result: '', costUsd: 0 })}\n`;
const brokeApi: Turn = () => {
  throw new Error('Insufficient credits');
};

describe('a successful run leaves one line per step: the CLI', () => {
  test('memory/<name>.trace.jsonl replaces the one of the last run', async () => {
    const name = newName();
    writeFileSync(memoryFile(name, 'trace.jsonl'), STALE);

    const result = await cli([name, at('/')], GOOD());

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const trace = traceFile(name);
    expect(stepsOf(trace)).toEqual([1, 2, 3]);
    expect(toolsOf(trace)).toEqual(['save_fact', 'save_task', 'finish']);
    expect(JSON.parse(trace[0]!.args)).toEqual({ topic: 'what it is', text: 'A help desk.', quotes: [QUOTE] });
    for (const line of trace) expect(line.costUsd).toBeCloseTo(0.0123, 10);
    expect(trace[0]!.judge).toEqual({ verdict: 'ok', reason: OK.reason });
  });

  test('each line is written as its step ends, not when the run does', async () => {
    const name = newName();
    let during = '';
    const peek: Turn = (messages) => {
      const file = memoryFile(name, 'trace.jsonl');
      during = existsSync(file) ? readFileSync(file, 'utf8') : '';
      return finish()(messages);
    };

    const result = await cli([name, at('/')], [...NOTES, peek]);

    expect(result.code).toBe(0);
    expect(during.split('\n').filter(Boolean).map((line) => JSON.parse(line).tool)).toEqual(['save_fact', 'save_task']);
  });
});

describe('a failed run (limit, model error) leaves one line per step: the CLI', () => {
  test('a model error keeps the file, and the old memory', async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], [...NOTES, brokeApi]);

    expectReason(result, 'OpenRouter 402: Insufficient credits');
    expect(toolsOf(traceFile(old.name))).toEqual(['save_fact', 'save_task']);
    expectUntouched(old);
  });

  test('a run stopped at a limit keeps the file', async () => {
    const name = newName();

    const result = await cli([name, at('/')], [...NOTES, ...times(40, call('more'))]);

    expectReason(result, /money limit/);
    expect(stepsOf(traceFile(name))).toEqual(upTo(42));
  });

  test('a run that fails before its first step does not leave the last one looking like its own', async () => {
    const name = newName();
    writeFileSync(memoryFile(name, 'trace.jsonl'), STALE);

    const result = await cli([name, at('/')], [brokeApi]);

    expectReason(result, 'Insufficient credits');
    const file = memoryFile(name, 'trace.jsonl');
    expect(existsSync(file) ? readFileSync(file, 'utf8') : '').toBe('');
  });
});

// --- the resumed run: the self-check goes back for what it could not answer ---
const ASKED = ['What does Zorbdesk cost each month?', 'Is there a phone app?'];
const DONE_TITLE = 'File a grumble'; // tried
const OLD_GAPS = ['not learned: Close an account'];

// What the first run and the try left behind.
const learned = (): Memory => {
  const evidence = [{ url: at('/'), quote: QUOTE }];
  return {
    name: newName(),
    url: at('/'),
    learnedAt: '2026-12-24T09:00:00.000Z',
    model: 'fake/model',
    judge: 'anthropic/claude-haiku-5.5',
    summary: 'A help desk for repair shops.',
    facts: [{ topic: 'what it is', text: 'A help desk.', evidence, scope: 'page' }],
    tasks: [
      {
        title: DONE_TITLE,
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        evidence,
        scope: 'page',
        status: 'tried',
        finalStep: 'click "Send grumble"',
      },
      { title: 'Invite a teammate', steps: ['Open the Crew drawer', 'Press Add'], evidence, scope: 'page', status: 'read' },
      { title: 'Print a Wobble', steps: ['Open the Wobble', 'Press Print'], evidence, scope: 'page', status: 'read' },
    ],
    gaps: OLD_GAPS,
  };
};

const resume = (model: ReturnType<typeof script>, memory: Memory, maxCost = 0.3) =>
  learn(memory.name, memory.url, {
    chat: model.fake,
    browser,
    model: 'fake/model',
    trace: (line: Line) => void model.trace.push(line),
    resume: { memory: structuredClone(memory), questions: ASKED, maxSteps: 20, maxCost },
  });

describe('a resumed run starts from the memory and reads for the unanswered questions', () => {
  test('keeps the old notes and adds only the new ones that pass the quote and judge checks', async () => {
    const old = learned();
    const judge: Judge = (text) => (text.includes('Too wide') ? { ...OK, verdict: 'wider', reason: 'One plan only.' } : OK);
    const model = script(
      [
        open('/pricing'),
        fact('pricing', 'For three.', [QUILL]),
        fact('phone app', 'There is one.', ['There is a phone app.']),
        fact('any plan', 'Too wide.', [QUILL]),
        task('Close a grumble', ['Open the Gronk shelf', 'Press Blorp'], [QUILL]),
        finish(old.summary, ['Close a grumble']),
      ],
      0.001,
      { judge },
    );

    const { memory } = await resume(model, old);

    const priced = { url: at('/pricing'), quote: QUILL };
    expect(memory.facts).toEqual([...old.facts, { topic: 'pricing', text: 'For three.', evidence: [priced], scope: 'page' }]);
    expect(memory.tasks).toEqual([
      ...old.tasks,
      {
        title: 'Close a grumble',
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        evidence: [priced],
        scope: 'page',
        status: 'read',
      },
    ]);
    expect([memory.name, memory.url, memory.summary]).toEqual([old.name, old.url, old.summary]);
    expect(memory.gaps).toEqual(OLD_GAPS);
    expect(lastResult(model, 3)).toContain(notOnAPage('There is a phone app.'));
    expect(lastResult(model, 4)).toContain('refused: the note is wider: One plan only.');
  });

  test('the model is told the unanswered questions on every turn, the old notes and the 20 steps', async () => {
    const old = learned();
    const model = script([task('Close a grumble'), fact('more', 'A help desk.'), finish(old.summary, ['Close a grumble'])]);

    await resume(model, old);

    expect(model.requests).toHaveLength(3);
    for (const request of model.requests) {
      for (const question of ASKED) expect(everything(request.messages)).toContain(question);
    }
    const first = fromCode(model.requests[0]!.messages);
    expect(first).toContain('A help desk.');
    for (const t of old.tasks) expect(first).toContain(t.title);
    expect(lastResult(model, 0)).toContain('Step 0 of 20 | saves 0 of 50 | $0.00 of $0.30');
  });

  test('at 20 browsing steps without a finish it returns the old notes and the new ones', async () => {
    const old = learned();
    const model = script([
      open('/pricing'),
      fact('pricing', 'For three.', [QUILL]),
      task('Close a grumble', ['Open the Gronk shelf', 'Press Blorp'], [QUILL]),
      ...times(100, call('more')),
    ]);

    const result = await resume(model, old);

    // 20 browsing steps and 2 saves, and at most the one extra last turn that asks for a finish.
    expect([22, 23]).toContain(model.requests.length);
    expect(result.steps).toBe(model.requests.length);
    expect(result.memory.facts.map((f) => f.topic)).toEqual(['what it is', 'pricing']);
    expect(result.memory.tasks.map((t) => t.title)).toEqual([...old.tasks.map((t) => t.title), 'Close a grumble']);
    expect(result.memory.tasks[0]).toEqual(old.tasks[0]);
    expect(result.memory.gaps).toEqual(OLD_GAPS);
  });

  test('at its own money limit it returns what is saved', async () => {
    const old = learned();
    const model = script([task('Close a grumble'), ...times(100, call('more'))], 0.02);

    const result = await resume(model, old, 0.05);

    // The third turn passes $0.05; at most one last turn follows.
    expect([3, 4]).toContain(model.requests.length);
    expect(result.costUsd).toBeCloseTo(model.requests.length * 0.02, 10);
    expect(result.memory.facts).toEqual(old.facts);
    expect(result.memory.tasks.map((t) => t.title)).toEqual([...old.tasks.map((t) => t.title), 'Close a grumble']);
  });

  test("a 'tried' task cannot be replaced or forgotten, while a 'read' one can", async () => {
    const old = learned();
    const model = script([
      open('/help/grumbles'),
      task(DONE_TITLE, ['Open the Gronk shelf', 'Press Delete'], [BLORP]),
      call('forget', { title: DONE_TITLE }),
      task('Invite a teammate', ['Open the Gronk shelf', 'Press Blorp'], [BLORP]),
      call('forget', { title: 'Print a Wobble' }),
      fact('filing', 'Press Blorp files one.', [BLORP]),
      finish(old.summary, ['Invite a teammate']),
    ]);

    const { memory } = await resume(model, old);

    expect(memory.tasks).toEqual([
      old.tasks[0],
      {
        title: 'Invite a teammate',
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        evidence: [{ url: at('/help/grumbles'), quote: BLORP }],
        scope: 'page',
        status: 'read',
      },
    ]);
    for (const i of [2, 3]) {
      expect(lastResult(model, i)).toMatch(/refused/);
      expect(lastResult(model, i)).toMatch(/tried/);
    }
  });
});

// --- after learning: learnCommand tries the tasks in the browser and checks itself ---
PAGES['/new'] = `<h1>New grumble</h1><p>Start it on the New grumble page.</p>
  <p>Type your grumble into the Grumble text box.</p><input aria-label="Grumble text">
  <button onclick="fetch('/clicked?b=send')">Send grumble</button>`;
const START = 'Start it on the New grumble page.';
const TYPE_IT = 'Type your grumble into the Grumble text box.';
const TRIED_STEPS = ['Open the New grumble page', 'Type the grumble into Grumble text'];

const refOf = (messages: Message[], label: string): string =>
  JSON.parse((click(label)(messages) as any).tool_calls[0].function.arguments).ref;
// The try's first two turns are its actions 1 and 2.
const triedIt: Turn = (messages) =>
  call('task_result', {
    worked: true,
    steps: [
      { text: TRIED_STEPS[0]!, action: 1, quote: START },
      { text: TRIED_STEPS[1]!, action: 2, quote: TYPE_IT },
    ],
    stopped_before: refOf(messages, 'button "Send grumble"'),
  })(messages);
const gaveUp = call('task_result', { worked: false, steps: [], stopped_before: null });

const PHONE_APP = 'Is there a phone app?';
const QUILL_FOR = 'Who is the Quill plan for?';
const TWELVE = [QUILL_FOR, PHONE_APP, ...Array.from({ length: 10 }, (_, i) => `What is on shelf ${i}?`)];
// 12 questions; `reply` answers from the memory, which is in the system prompt; the judge passes every reply.
const selfCheckBy =
  (reply: (question: string, system: string) => string = () => 'Yes.'): NonNullable<Stage['check']> =>
  (kind, sent) => {
    if (kind === 'questions') return JSON.stringify({ questions: TWELVE });
    if (kind === 'grade') return JSON.stringify({ answered: true, reason: 'fake' });
    return reply(String(sent.messages.at(-1)!.content), String(sent.messages[0]!.content));
  };

// A task as learning saves it. Built when used, once the site has its port.
const asRead = (title: string) => ({
  title,
  steps: ['Open the Gronk shelf', 'Press Blorp'],
  evidence: [{ url: at('/'), quote: QUOTE }],
  scope: 'page' as const,
  status: 'read' as const,
});

// The memory is the one learning saved: nothing tried, no gaps.
const expectLearnedOnly = (name: string, titles = [DONE_TITLE]) => {
  const memory = loadMemory(name);
  expect(memory.summary).toBe('A help desk for repair shops.');
  expect(memory.tasks).toEqual(titles.map(asRead));
  expect(memory.gaps).toEqual([]);
};

describe('a successful run saves tried statuses, finalStep and gaps, and the backup is still the pre-run file', () => {
  test('each task is tried, the self-check reads once more, and the output says what is tried, read and missing', async () => {
    const old = seed();
    const INVITE = 'Invite a teammate';
    const priced = 'The Quill plan is for three people.';

    const result = await cli(
      [old.name, at('/')],
      [
        ...NOTES,
        task(INVITE),
        finish('A help desk for repair shops.', [DONE_TITLE, INVITE]),
        // The one more read, for what the memory could not answer.
        open('/pricing'),
        fact('pricing', priced, [QUILL]),
        finish(),
      ],
      {},
      {
        stage: {
          tries: [open('/new'), typeInto('textbox "Grumble text"', 'The shelf wobbles'), triedIt, gaveUp],
          check: selfCheckBy((question, system) => {
            const known = question === QUILL_FOR ? system.includes(priced) : question !== PHONE_APP;
            return known ? 'Yes.' : "I haven't learned that yet.";
          }),
        },
      },
    );

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const memory = loadMemory(old.name);
    expect(memory.tasks).toEqual([
      {
        title: DONE_TITLE,
        steps: TRIED_STEPS,
        evidence: [
          { url: at('/new'), quote: START },
          { url: at('/new'), quote: TYPE_IT },
        ],
        scope: 'page',
        status: 'tried',
        finalStep: 'click "Send grumble"',
      },
      asRead(INVITE),
    ]);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'pricing']);
    expect(memory.gaps).toEqual([PHONE_APP]);
    expect(read(old.name, 'prev.json')).toBe(old.current);
    expect(hits).not.toContain('/clicked?b=send');
    for (const question of [QUILL_FOR, PHONE_APP]) expect(everything(result.requests[4]!.messages)).toContain(question);
    // 7 learner turns at $0.0123, then 4 try turns and 29 self-check calls at $0.001.
    expect(result.stdout).toContain('$0.1191');
    const about = (title: string) => result.stdout.split(/[\n;,|]/).filter((part) => part.includes(title));
    expect(about(DONE_TITLE).join('\n')).toMatch(/\btried\b/i);
    expect(about(INVITE).join('\n')).toMatch(/\bread\b/i);
    expect(about(INVITE).join('\n')).not.toMatch(/\btried\b/i);
    expect(result.stdout).toContain(PHONE_APP);
    expect(toolsOf(traceFile(old.name))).toEqual([
      ...['save_fact', 'save_task', 'save_task', 'finish'],
      ...['open', 'type', 'task_result', 'task_result'],
      ...['open', 'save_fact', 'finish'],
    ]);
  });
});

describe('a try or self-check that throws keeps the S0 memory and the output says so', () => {
  const noCredit: Turn = () => {
    throw new Error('Insufficient credits');
  };

  test.each<[string, Stage, string]>([
    // 3 learner turns at $0.0123, and each stage call that was paid for before the failure at $0.001.
    ['the try', { tries: [call('more'), noCredit] }, '$0.0379'],
    [
      'the self-check',
      {
        tries: [gaveUp],
        check: selfCheckBy(() => {
          throw new Error('Insufficient credits');
        }),
      },
      '$0.0389',
    ],
  ])('%s: exit 0, the reason and the cost with the stage are printed', async (_, stage, cost) => {
    const old = seed();

    const result = await cli([old.name, at('/')], GOOD(), {}, { stage });

    expect(result.code).toBe(0);
    expect(result.stdout + result.stderr).toContain('Insufficient credits');
    expect(result.stdout).toContain(cost);
    expectLearnedOnly(old.name);
    expect(read(old.name, 'prev.json')).toBe(old.current);
  });
});

describe('at most 6 tasks are tried and the stage stops at its money limit', () => {
  const EIGHT = [...FOUR, 'Rename a crew', 'Move a grumble', 'Find a Wobble', 'Share a shelf'];

  test('of 8 learned tasks 6 are tried, and the self-check still runs', async () => {
    const name = newName();

    const result = await cli([name, at('/')], learnTasks(EIGHT), {}, {
      stage: { tries: times(8, gaveUp), check: selfCheckBy() },
    });

    expect(result.code).toBe(0);
    const asked = result.tried.map((r) => /^Task: (.*)$/m.exec(fromCode(r.messages))![1]!);
    expect(asked).toHaveLength(6);
    expect(new Set(asked).size).toBe(6);
    for (const title of asked) expect(EIGHT).toContain(title);
    expect(result.checked).toHaveLength(25); // the questions, 12 answers and 12 gradings
    expect(loadMemory(name).tasks.map((t) => [t.title, t.status])).toEqual(EIGHT.map((title) => [title, 'read']));
  });

  test('once the tries have cost $0.50, no further task is tried and nothing else is asked', async () => {
    const name = newName();
    const titles = FOUR.slice(0, 3);

    const result = await cli([name, at('/')], learnTasks(titles), {}, {
      stage: { tries: times(3, gaveUp), tryCost: 0.3, check: selfCheckBy() },
    });

    expect(result.code).toBe(0);
    expect(result.tried).toHaveLength(2);
    expect(result.checked).toEqual([]);
    expect(result.stdout + result.stderr).toMatch(/limit|money|\$0\.50/i);
    expect(result.stdout).toContain('$0.6615'); // 5 learner turns at $0.0123 and 2 tries at $0.30
    expect(loadMemory(name).tasks.map((t) => [t.title, t.status])).toEqual(titles.map((title) => [title, 'read']));
  });

  test("the self-check's questions, answers and gradings count, and unasked questions are not gaps", async () => {
    const old = seed();

    const result = await cli([old.name, at('/')], GOOD(), {}, {
      stage: { tries: [gaveUp], tryCost: 0, check: selfCheckBy(), checkCost: 0.11 },
    });

    expect(result.code).toBe(0);
    expect(result.checked).toHaveLength(5); // $0.55, the first total over $0.50
    expect(result.stdout + result.stderr).toMatch(/limit|money|\$0\.50/i);
    expect(result.stdout).toContain('$0.5869');
    expectLearnedOnly(old.name);
    expect(read(old.name, 'prev.json')).toBe(old.current);
  });
});

// --- the extra read may be cut short: what it checked is kept, and replaces nothing it should not ---
describe('a resumed run cut short by a model error keeps the notes already checked', () => {
  test.each<[string, Turn[], Judge]>([
    ['the API fails', [brokeApi], () => OK],
    [
      'the judge is unavailable',
      times(3, fact('unjudged', 'For three.', ['The Quill plan is for three people.'])),
      (asked, n) => (n === 0 ? OK : down(asked, n)),
    ],
  ])('%s: it returns the old notes and the new one instead of throwing', async (_, failing, judge) => {
    const old = learned();
    const model = script([open('/pricing'), fact('pricing', 'For three.', [QUILL]), ...failing], 0.001, { judge });

    const result = await resume(model, old);

    const priced = { url: at('/pricing'), quote: QUILL };
    expect(result.memory.facts).toEqual([...old.facts, { topic: 'pricing', text: 'For three.', evidence: [priced], scope: 'page' }]);
    expect(result.memory.tasks).toEqual(old.tasks);
    expect(result.memory.gaps).toEqual(OLD_GAPS);
    expect(result.costUsd).toBeCloseTo(model.requests.length * 0.001 - (failing[0] === brokeApi ? 0.001 : 0), 10);
  });

  test('its own time limit, resume.maxMs, stops it: it goes on under it and returns once past it', async () => {
    const after = clock();
    const old = learned();
    const model = script([
      open('/pricing'),
      after(4, fact('pricing', 'For three.', [QUILL])),
      after(2, call('more')),
      fact('late', 'A help desk.'),
      finish(),
    ]);

    const result = await learn(old.name, old.url, {
      chat: model.fake,
      browser,
      model: 'fake/model',
      trace: () => {},
      resume: { memory: structuredClone(old), questions: ASKED, maxSteps: 20, maxCost: 0.3, maxMs: 5 * 60_000 },
    });

    expect(model.requests).toHaveLength(3);
    expect(result.memory.facts.map((f) => f.topic)).toEqual(['what it is', 'pricing']);
  });
});

// learnCommand in this process, so that a test can move its clock; openrouter's requests go to the scripted model.
function learnHere(name: string, model: ReturnType<typeof script>) {
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  vi.stubEnv('LEARN_MODEL', undefined);
  vi.stubEnv('JUDGE_MODEL', undefined);
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const sent = JSON.parse(init.body);
    try {
      const reply = await model.fake(sent.model, sent.messages, sent.provider.max_price, sent.tools);
      return Response.json({ choices: [{ message: reply.message }], usage: { cost: reply.costUsd } });
    } catch (err) {
      return Response.json({ error: { message: (err as Error).message } }, { status: 402 });
    }
  });
  return learnCommand(name, at('/'));
}

describe('after learning, an extra read that is cut short loses nothing and leaves room for the re-check', () => {
  afterEach(() => void vi.unstubAllGlobals());

  const PRICED = 'The Quill plan is for three people.';
  // The phone app is never known; the Quill question is once the price is saved.
  const check = () =>
    selfCheckBy((question, system) => {
      const known = question === QUILL_FOR ? system.includes(PRICED) : question !== PHONE_APP;
      return known ? 'Yes.' : "I haven't learned that yet.";
    });
  const addsPrice = () => [open('/pricing'), fact('pricing', PRICED, [QUILL])];
  const topics = (name: string) => loadMemory(name).facts.map((f) => f.topic);

  test('a model error in the extra read keeps the notes already checked, and they are re-checked', async () => {
    const name = newName();
    const model = script([...GOOD(), ...addsPrice(), brokeApi], 0.001, { stage: { tries: [gaveUp], check: check() } });

    await learnHere(name, model);

    expect(topics(name)).toEqual(['what it is', 'pricing']);
    expect(loadMemory(name).gaps).toEqual([PHONE_APP]);
  });

  test("the run's time limit in the extra read keeps the notes already checked and says the re-check did not run", async () => {
    const after = clock();
    const name = newName();
    // 5 minutes go on the try, so the run's 15 minutes end before the extra read's own would.
    const model = script([...GOOD(), ...addsPrice(), after(11, call('more')), call('more'), finish()], 0.001, {
      stage: { tries: [after(5, gaveUp)], check: check() },
    });

    await learnHere(name, model);

    expect(topics(name)).toEqual(['what it is', 'pricing']);
    expect(loadMemory(name).gaps).toContainEqual(expect.stringMatching(/^self-check not run: .*time limit/));
  });

  test('a partial result with under half the old tasks goes to .partial.json and the memory file is unchanged', async () => {
    const old = seed(FOUR);
    const [kept, dropped] = FOUR as [string, string];
    let before = ''; // the memory file as the extra read finds it
    const forgets: Turn = (messages) => {
      before = read(old.name);
      return call('forget', { title: dropped })(messages);
    };
    // 2 of the old 4 tasks is enough to replace them; the extra read then leaves 1.
    const model = script([...learnTasks([kept, dropped]), forgets, brokeApi], 0.001, {
      stage: { tries: times(2, gaveUp), check: check() },
    });

    await learnHere(old.name, model).catch(() => {}); // it may say so by throwing, as for a learned memory

    expect(existsSync(memoryFile(old.name, 'partial.json'))).toBe(true);
    expect(JSON.parse(read(old.name, 'partial.json')).tasks.map((t: { title: string }) => t.title)).toEqual([kept]);
    expect(read(old.name)).toBe(before);
  });

  test('the extra read stops at 70% of the money, and the re-check still runs', async () => {
    const name = newName();
    // $0.10 a learner turn, the try and self-check free: the 4th turn of the extra read passes $0.35 of $0.50.
    const model = script([...GOOD(), ...times(10, call('more'))], 0.1, {
      stage: { tries: [gaveUp], tryCost: 0, check: check(), checkCost: 0 },
    });

    await learnHere(name, model);

    expect(model.requests).toHaveLength(GOOD().length + 4);
    expect(loadMemory(name).gaps).toEqual([QUILL_FOR, PHONE_APP]);
  });

  test('the extra read stops at 70% of the time: it goes on at 10 of 15 minutes and stops at 11', async () => {
    const after = clock();
    const name = newName();
    const model = script(
      [
        ...GOOD(),
        open('/pricing'),
        after(10, fact('pricing', PRICED, [QUILL])),
        after(1, call('more')),
        fact('late', 'A help desk.'),
        finish(),
      ],
      0.001,
      { stage: { tries: [gaveUp], check: check() } },
    );

    await learnHere(name, model);

    expect(model.requests).toHaveLength(GOOD().length + 3);
    expect(topics(name)).toEqual(['what it is', 'pricing']);
    expect(loadMemory(name).gaps).toEqual([PHONE_APP]);
  });

  test("a re-check that fails puts 'self-check not run: <reason>' in the saved gaps", async () => {
    const name = newName();
    let phoneAsked = 0;
    const answers = check();
    const model = script([...GOOD(), ...addsPrice(), finish()], 0.001, {
      stage: {
        tries: [gaveUp],
        check: (kind, sent) => {
          // The second time the phone app is asked about is the re-check.
          if (kind === 'answer' && sent.messages.at(-1)!.content === PHONE_APP && ++phoneAsked === 2) {
            throw new Error('Insufficient credits');
          }
          return answers(kind, sent);
        },
      },
    });

    await learnHere(name, model);

    expect(topics(name)).toEqual(['what it is', 'pricing']);
    expect(loadMemory(name).gaps).toContainEqual(expect.stringMatching(/^self-check not run: .*Insufficient credits/));
  });
});

describe('the learner and the judge are never from one vendor', () => {
  const LUNA = 'openai/gpt-6-luna';
  const HAIKU = 'anthropic/claude-haiku-5.5';
  // One try that works, so the try stage asks the judge too, then a self-check with every question answered.
  const stage = (): Stage => ({
    tries: [open('/new'), typeInto('textbox "Grumble text"', 'The shelf wobbles'), triedIt],
    check: selfCheckBy(),
  });
  type Bodies = Awaited<ReturnType<typeof cli>>['bodies'];
  const startingWith = (bodies: Bodies, start: string) =>
    bodies.filter((b) => String(b.messages[0]!.content).startsWith(start));

  test('learn() with a learner from the judge vendor asks openai/gpt-6-luna and saves it as the judge', async () => {
    vi.stubEnv('JUDGE_MODEL', undefined);
    const model = script([...NOTES, finish()]);

    const { memory } = await learn(`${PREFIX}-${++count}`, at('/'), {
      chat: model.fake,
      browser,
      model: HAIKU,
      trace: () => {},
    });

    expect(model.judged.map((r) => r.model)).toEqual([LUNA, LUNA]);
    expect(memory.judge).toBe(LUNA);
  });

  test('learn, the try and the self-check all judge with openai/gpt-6-luna at low reasoning', async () => {
    const name = newName();

    const result = await cli([name, at('/')], GOOD(), { LEARN_MODEL: HAIKU }, { stage: stage() });

    expect(result.code).toBe(0);
    const judging = startingWith(result.bodies, 'You check'); // notes and gradings
    expect(judging).toHaveLength(15); // 2 notes, the tried task, 12 gradings
    for (const b of judging) expect([b.model, b.reasoning]).toEqual([LUNA, { effort: 'low' }]);
    expect(loadMemory(name).judge).toBe(LUNA);
    expect(loadMemory(name).tasks[0]!.status).toBe('tried');
    // The learner is not asked for low reasoning.
    for (const b of result.bodies.filter((b) => b.tools)) expect(b).not.toHaveProperty('reasoning');
  });

  test('openai/gpt-6-luna as learner sends low reasoning when learning, trying and asking questions', async () => {
    const name = newName();

    const result = await cli([name, at('/')], GOOD(), { LEARN_MODEL: LUNA }, { stage: stage() });

    expect(result.code).toBe(0);
    const learner = [
      ...result.bodies.filter((b) => b.tools),
      ...startingWith(result.bodies, 'You are thinking of buying'),
    ];
    expect(learner).toHaveLength(7); // 3 learning turns, 3 try turns, the questions
    for (const b of learner) expect([b.model, b.reasoning]).toEqual([LUNA, { effort: 'low' }]);
    // Its notes are judged by the other vendor, which is asked for no reasoning setting.
    const notes = startingWith(result.bodies, 'You check a note');
    expect(notes.map((b) => b.model)).toEqual([HAIKU, HAIKU, HAIKU]);
    for (const b of notes) expect(b).not.toHaveProperty('reasoning');
    expect(loadMemory(name).judge).toBe(HAIKU);
  });
});
