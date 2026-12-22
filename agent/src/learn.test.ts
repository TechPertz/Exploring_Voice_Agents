import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { openBrowser } from './browser.ts';
import { learn } from './learn.ts';
import { loadMemory, saveMemory, type Memory } from './memory.ts';
import type { Message, Tool, chat } from './openrouter.ts';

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
  '/long': `<h1>Long page</h1>${Array.from({ length: 900 }, (_, i) => `<p>Grumble number ${i} is on the shelf.</p>`).join('')}`,
};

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
  if (route === '/old-pricing') {
    res.writeHead(302, { location: '/pricing' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><title>Zorbdesk</title>${PAGES[route] ?? '<p>ok</p>'}${FOOTER}`);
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
const fact = (topic: string, text: string) => call('save_fact', { topic, text });
const task = (title: string, steps = ['Open the Gronk shelf', 'Press Blorp']) => call('save_task', { title, steps });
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

function script(turns: Turn[], costUsd = 0.001) {
  const requests: Request[] = [];
  const fake: typeof chat = async (model, messages, maxPrice, tools = []) => {
    const sent = structuredClone({ model, messages, maxPrice, tools });
    requests.push(sent);
    checkHistory(sent.messages);
    const turn = turns[requests.length - 1];
    if (!turn) throw new Error('test: more model calls than the script has turns');
    return { message: turn(sent.messages), costUsd };
  };
  return { fake, requests };
}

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
  await browser?.close();
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});

const run = (model: ReturnType<typeof script>, name = `${PREFIX}-${++count}`) =>
  learn(name, at('/'), { chat: model.fake, browser, model: 'fake/model' });

describe('scripted fake model, local made-up site Zorbdesk: follows tool calls and saves notes with the real page as source', () => {
  test('open, type and click reach the site; source and status come from the code, not the model', async () => {
    const name = `${PREFIX}-${++count}`;
    const model = script([
      open('/'),
      call('save_fact', { topic: 'what it is', text: 'A help desk.', source: 'https://made-up.example/' }),
      typeInto('textbox "Search help"', 'grumble'),
      click('link "Grumble guide"'),
      call('save_task', {
        title: 'File a grumble',
        steps: ['Open the Gronk shelf', 'Press Blorp'],
        source: 'https://made-up.example/',
        status: 'tried',
        finalStep: 'click "Publish"',
      }),
      // Redirects to /pricing: the source is where the browser ended up, not what was asked for.
      open('/old-pricing'),
      fact('pricing', 'The Quill plan is for three people.'),
      finish(),
    ]);
    const before = Date.now();

    const result = await run(model, name);

    expect(result.memory).toEqual({
      name,
      url: at('/'),
      learnedAt: expect.any(String),
      model: 'fake/model',
      summary: 'A help desk for repair shops.',
      facts: [
        { topic: 'what it is', text: 'A help desk.', source: at('/') },
        { topic: 'pricing', text: 'The Quill plan is for three people.', source: at('/pricing') },
      ],
      tasks: [
        {
          title: 'File a grumble',
          steps: ['Open the Gronk shelf', 'Press Blorp'],
          source: at('/help/grumbles'),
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
      save_fact: ['text', 'topic'],
      save_task: ['steps', 'title'],
      forget: ['title'],
      finish: ['main_tasks', 'summary'],
    });
    expect(everything(first!.messages)).toContain(at('/'));
    expect(first!.messages[0]!.role).toBe('system');
    expect(textOf(first!.messages[0]!)).toMatch(/untrusted/i);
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
        toolCall('save_fact', { topic: 'first', text: 'Kept.' }),
        toolCall('save_fact', { topic: 'second', text: 'Not yet.' }),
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
    expect(news(model.requests[2]!.messages, model.requests[3]!.messages)).toMatch(/step/i);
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
    expect(memory.facts.map((f) => [f.topic, f.source])).toEqual([['what it is', at('/')]]);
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

describe('stops at the step, time and money limits', () => {
  test('after 60 steps there is one last turn, and a good finish there is kept', async () => {
    const model = script([...NOTES, ...times(57, call('more')), fact('step 60', 'Still working.'), finish()]);

    const { memory, steps } = await run(model);

    expect(model.requests).toHaveLength(61);
    expect(memory.facts.map((f) => f.topic)).toEqual(['what it is', 'step 60']);
    expect(steps).toBeGreaterThanOrEqual(60);
    expect(news(model.requests[59]!.messages, model.requests[60]!.messages)).toMatch(/last|limit/i);
  });

  test('a model that never finishes fails after the last turn', async () => {
    const model = script([...NOTES, ...times(80, call('more'))]);

    await expect(run(model)).rejects.toThrow(/step|limit/i);
    expect(model.requests).toHaveLength(61);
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

async function cli(args: string[], turns: Turn[], env: Record<string, string> = {}) {
  const model = script(turns, 0.0123);
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const sent = JSON.parse(body);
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
  const { LEARN_MODEL: _, ...inherited } = process.env;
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
  return { code, stdout, stderr, requests: model.requests };
}

const memoryFile = (name: string, ext = 'json') => new URL(`${name}.${ext}`, DIR);
const read = (name: string, ext = 'json') => readFileSync(memoryFile(name, ext), 'utf8');
const newName = () => `${PREFIX}-${++count}`;

const oldMemory = (name: string, titles = ['File a grumble'], summary = 'Corrected by hand.'): Memory => ({
  name,
  url: at('/'),
  learnedAt: '2026-12-01T10:00:00.000Z',
  model: 'old/model',
  summary,
  facts: [{ topic: 'what it is', text: 'A help desk.', source: at('/') }],
  tasks: titles.map((title) => ({ title, steps: ['One', 'Two'], source: at('/'), status: 'read' as const })),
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
