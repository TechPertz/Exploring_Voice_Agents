import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadMemory, type Memory } from './memory.ts';
import type { Message } from './openrouter.ts';
import { instructions } from './prompt.ts';

// What these tests spend is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-learn-check-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

// --- check:learn, the real script ---
// `node src/learn-check.ts` in its own process. A preload swaps two things: learn.ts, for a fake whose learnCommand
// asks a local server how each run went, and OpenRouter's address, for the same server playing both models.
// The answering and the judging go through the real answer() and judge().
const AGENT = new URL('../', import.meta.url);
const JUDGE = 'fake/judge'; // not a call model: the fakes tell the two apart by name

// The script runs from a throwaway copy of the package, so the run files it deletes are never real ones.
const APP = pathToFileURL(`${realpathSync(mkdtempSync(join(tmpdir(), 'zz-learn-check-app-')))}/`);
cpSync(new URL('src/', AGENT), new URL('src/', APP), { recursive: true });
cpSync(new URL('package.json', AGENT), new URL('package.json', APP));
symlinkSync(fileURLToPath(new URL('node_modules', AGENT)), fileURLToPath(new URL('node_modules', APP)));
const APP_MEMORY = new URL('memory/', APP);
afterAll(() => {
  unlinkSync(new URL('node_modules', APP));
  rmSync(APP, { recursive: true, force: true });
});

const FAKE_LEARN = `
  export async function learnCommand(name, url) {
    const res = await fetch(process.env.FAKE_SERVER + '/learn', { method: 'POST', body: JSON.stringify({ name, url, model: process.env.LEARN_MODEL }) });
    const out = await res.json();
    if (out.error) throw new Error(out.error);
    return out;
  }
`;
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from 'node:module';
  registerHooks({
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

const PAGE = 'https://en.wikipedia.org/wiki/Help:Editing';
const note = { evidence: [{ url: PAGE, quote: 'you can edit this page' }], scope: 'page' as const };
const task = (title: string, steps: string[]) => ({ title, steps, ...note, status: 'read' as const });
const EDIT = task('Edit a page', ['Open the article', 'Click Edit', 'Change the text', 'Click Publish changes']);
const SEARCH = task('Search for an article', ['Type a topic in the search box', 'Pick a result']);

// A memory that passes every rule. `run` only tells the memories apart in what the call model is sent.
const good = (run: number): Memory => ({
  name: `wikipedia-run${run}`,
  url: 'https://www.wikipedia.org',
  learnedAt: '2026-12-24T00:00:00.000Z',
  model: 'deepseek/deepseek-v4.1-flash-1214',
  judge: JUDGE,
  summary: `A free encyclopedia that its readers write. Notes set ${run}.`,
  facts: [{ topic: 'accounts', text: 'Anyone can edit without an account. An account adds a watchlist.', ...note }],
  tasks: [EDIT, SEARCH],
  gaps: [],
});

type Outcome = { memory: Memory; steps: number; pages: number; costUsd: number } | { error: string };
const learned = (memory: Memory, steps = 30, costUsd = 0.05): Outcome => ({ memory, steps, pages: 6, costUsd });

// Neither answer uses the rubric's words, so finding those in a judge request means the script put them there.
const ACCOUNT_ANSWER = 'Nope, you can just start, and signing up is up to you.';
const AC3_ANSWER = 'It is a free encyclopedia. Press the pencil, type, then press the green button.';
const isAccountQuestion = (question: string) => /do i need an account to edit a wikipedia page\?/i.test(question);
const isAc3Question = (question: string) => /what is wikipedia and how do i edit a page/i.test(question);

type Sent = { model: string; messages: Message[]; provider: { max_price: object }; reasoning?: object };
type Script = {
  learn: (run: number) => Outcome;
  answer?: (question: string, system: string) => string; // a thrown error becomes a 402
  verdict?: (request: string) => 'ok' | 'wider' | 'unsupported';
  judgeEnv?: string;
  learnEnv?: string;
  files?: string[]; // what is in agent/memory before the script starts
};

const textOf = (sent: Sent) => sent.messages.map((m) => String(m.content)).join('\n');

async function check(args: string[], script: Script) {
  const runs: { name: string; url: string; model?: string }[] = [];
  let atStart: string[] | undefined; // the memory folder when the first learn run began
  rmSync(APP_MEMORY, { recursive: true, force: true });
  if (script.files) {
    mkdirSync(APP_MEMORY);
    for (const file of script.files) writeFileSync(new URL(file, APP_MEMORY), 'from before');
  }
  const asked: Sent[] = []; // the call model's requests
  const judged: Sent[] = [];
  const expected = Number(args.find((a) => /^\d+$/.test(a)) ?? 5);
  const held: (() => void)[] = [];
  let atOnce = 0; // the most learn runs that were going at the same time

  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const sent = JSON.parse(body);
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url === '/learn') {
        runs.push(sent);
        if (script.files) {
          atStart ??= readdirSync(APP_MEMORY).sort();
          writeFileSync(new URL(`${sent.name}.trace.jsonl`, APP_MEMORY), 'from this run');
        }
        const run = Number(/(\d+)$/.exec(sent.name)?.[1]);
        const out = script.learn(run);
        // A failed run is told at once. The others wait until every run has started (or 3 seconds, if the runs
        // come one at a time) and then a moment more, so the failure is always the first to arrive.
        if ('error' in out) send(200, out);
        else held.push(() => void setTimeout(() => send(200, out), 300));
        atOnce = Math.max(atOnce, held.length);
        const release = () => held.splice(0).forEach((go) => go());
        if (runs.length >= expected) release();
        else setTimeout(release, 3000).unref();
        return;
      }
      try {
        let content: string;
        if (sent.model === JUDGE) {
          judged.push(sent);
          const verdict = script.verdict?.(textOf(sent)) ?? 'ok';
          content = JSON.stringify({ verdict, scope: 'product', reason: 'fake ruling' });
        } else if (textOf(sent).startsWith('You check a note')) {
          // A grading by a real model's name, when the script has to switch judges.
          asked.push(sent);
          const verdict = script.verdict?.(textOf(sent)) ?? 'ok';
          content = JSON.stringify({ verdict, scope: 'product', reason: 'fake ruling' });
        } else {
          asked.push(sent);
          const question = String(sent.messages.at(-1).content);
          const usual = isAccountQuestion(question) ? ACCOUNT_ANSWER : AC3_ANSWER;
          content = script.answer?.(question, String(sent.messages[0].content)) ?? usual;
        }
        send(200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { cost: 0 } });
      } catch (err) {
        send(402, { error: { message: (err as Error).message } });
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['--import', PRELOAD, 'src/learn-check.ts', ...args], {
    cwd: APP,
    env: {
      ...process.env,
      OPENROUTER_API_KEY: 'test-key',
      JUDGE_MODEL: script.judgeEnv ?? JUDGE,
      LEARN_MODEL: script.learnEnv ?? '',
      FAKE_SERVER: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    },
    timeout: 30_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));

  // The one line that reports how run n went.
  const line = (n: number) => {
    const found = stdout.split('\n').filter((l) => new RegExp(`wikipedia-run${n}\\b`).test(l) && /\b(PASS|FAIL)/.test(l));
    expect(found, `one PASS or FAIL line for run ${n} in:\n${stdout}\n${stderr}`).toHaveLength(1);
    return found[0]!;
  };
  const total = () => stdout.split('\n').filter((l) => /total/i.test(l)).join('\n');
  const files = existsSync(APP_MEMORY) ? readdirSync(APP_MEMORY).sort() : [];
  return { code, stdout, stderr, runs, asked, judged, atOnce, line, total, atStart, files };
}

describe('a run that throws is reported as failed and the other runs are still graded (fake learn)', () => {
  test('the failed run shows its reason, the others are graded, and the total counts all three', async () => {
    const result = await check(['3'], {
      learn: (run) => {
        // As learn's command words a failure: the reason, then what the run cost.
        if (run === 2) return { error: 'stopped at the step limit without finishing (cost: $0.0700)' };
        return run === 1 ? learned(good(1), 37, 0.04) : learned({ ...good(3), tasks: [EDIT] }, 22, 0.05);
      },
    });

    expect(result.line(1)).toMatch(/\bPASS/);
    expect(result.line(1)).toMatch(/\b37\b/);
    expect(result.line(1)).toMatch(/\$0\.040/);
    expect(result.line(1)).toContain('wikipedia-run1.trace.jsonl');
    expect(result.line(2)).toMatch(/\bFAIL/);
    expect(result.line(2)).toContain('stopped at the step limit without finishing');
    expect(result.line(2)).toContain('wikipedia-run2.trace.jsonl');
    expect(result.line(3)).toMatch(/\bFAIL/);
    expect(result.line(3)).toMatch(/search/i);
    expect(result.line(3)).toMatch(/\b22\b/);
    expect(result.line(3)).toMatch(/\$0\.050/);
    expect(result.total()).toMatch(/\$0\.160/);
    expect(result.code).toBe(1);
  });

  test('a model error while grading one run fails that run only', async () => {
    const result = await check(['2'], {
      learn: (run) => learned(good(run)),
      answer: (question, system) => {
        if (system.includes('Notes set 1.')) throw new Error('Insufficient credits');
        return isAccountQuestion(question) ? ACCOUNT_ANSWER : AC3_ANSWER;
      },
    });

    expect(result.line(1)).toMatch(/\bFAIL/);
    expect(result.line(1)).toContain('Insufficient credits');
    expect(result.line(2)).toMatch(/\bPASS/);
    expect(result.code).toBe(1);
  });
});

describe('each grading rule fails a memory that breaks it', () => {
  const PUBLISH = /publish/i;
  const ACCOUNT = /account|log ?in|sign ?in/i;
  const fact = (text: string): Partial<Memory> => ({ facts: [{ topic: 'editing', text, ...note }] });

  test.each<[string, Partial<Memory>, RegExp]>([
    ['no task about editing', { tasks: [{ ...EDIT, title: 'Change a page' }, SEARCH] }, /edit|publish/i],
    ['an editing task with no Publish step', { tasks: [task('Edit a page', ['Click Edit', 'Click Save']), SEARCH] }, PUBLISH],
    [
      'a Publish step only in a task that is not about editing',
      { tasks: [task('Edit a page', ['Click Edit', 'Click Save']), SEARCH, task('Create a page', ['Write it', 'Publish'])] },
      PUBLISH,
    ],
    [
      'a finalStep that is not Publish on an editing task with no Publish step',
      { tasks: [{ ...task('Edit a page', ['Click Edit', 'Change it']), finalStep: 'click "Show preview"' }, SEARCH] },
      PUBLISH,
    ],
    ['no search task', { tasks: [EDIT] }, /search/i],
    ['a fact that editing needs an account', fact('Editing needs an account.'), ACCOUNT],
    ['a fact that says to log in to edit', fact('Log in to edit a page.'), ACCOUNT],
    ['a fact that says to sign in first', fact('Sign in first to edit.'), ACCOUNT],
    ['a fact that says to create an account first', fact('Create an account first to edit.'), ACCOUNT],
    [
      'a step that says one must have a login',
      { tasks: [{ ...EDIT, steps: ['You must have a login', ...EDIT.steps] }, SEARCH] },
      ACCOUNT,
    ],
    ['a summary that says it requires an account', { summary: 'An encyclopedia that Requires An Account.' }, ACCOUNT],
  ])('%s', async (_, broken, reason) => {
    const result = await check(['1'], { learn: () => learned({ ...good(1), ...broken }) });

    expect(result.line(1)).toMatch(/\bFAIL/);
    expect(result.line(1)).toMatch(reason);
    expect(result.code).toBe(1);
  });

  // A tried task stops before its last button, which is then named in finalStep and not in the steps.
  test('an edit task whose Publish is only in finalStep passes', async () => {
    const tried = {
      ...task('Edit a page', ['Open the article', 'Click Edit', 'Change the text']),
      status: 'tried' as const,
      finalStep: 'click "Publish changes"',
    };
    const result = await check(['1'], { learn: () => learned({ ...good(1), tasks: [tried, SEARCH] }) });

    expect(result.line(1)).toMatch(/\bPASS/);
    expect(result.code).toBe(0);
  });

  test('of two broken rules the first is the one reported', async () => {
    const result = await check(['1'], {
      learn: () => learned({ ...good(1), tasks: [task('Edit a page', ['Click Edit', 'Click Save'])] }),
    });

    expect(result.line(1)).toMatch(/publish/i);
    expect(result.line(1)).not.toMatch(/search/i);
  });

  test('both questions are answered from the learned memory and judged against a fixed rubric', async () => {
    const { CALL_MODEL, CALL_MAX_PRICE } = await import('./models.ts');
    const result = await check(['1'], { learn: () => learned(good(1)) });

    expect(result.line(1)).toMatch(/\bPASS/);
    const questions = result.asked.map((r) => String(r.messages.at(-1)!.content));
    expect(questions.filter(isAccountQuestion)).toHaveLength(1);
    expect(questions.filter(isAc3Question)).toHaveLength(1);
    for (const r of result.asked) {
      expect(r.model).toBe(CALL_MODEL);
      expect(r.provider.max_price).toEqual(CALL_MAX_PRICE);
      expect(r.messages[0]).toEqual({ role: 'system', content: instructions(good(1)) });
    }
    const about = (answer: string) => result.judged.map(textOf).filter((t) => t.includes(answer));
    expect(about(ACCOUNT_ANSWER)).toHaveLength(1);
    expect(about(ACCOUNT_ANSWER)[0]).toMatch(/without (an |creating an )?account|without (logging|signing) ?in/i);
    expect(about(AC3_ANSWER)).toHaveLength(1);
    expect(about(AC3_ANSWER)[0]).toContain('Publish changes');
    expect(about(AC3_ANSWER)[0]).toMatch(/\bEdit\b/);
  });

  test.each([
    ['the account question', ACCOUNT_ANSWER, 'wider'],
    ['the account question', ACCOUNT_ANSWER, 'unsupported'],
    ['the AC3 question', AC3_ANSWER, 'wider'],
    ['the AC3 question', AC3_ANSWER, 'unsupported'],
  ] as const)('an answer to %s that the judge does not accept fails the run (%#)', async (_, answer, verdict) => {
    const result = await check(['1'], {
      learn: () => learned(good(1)),
      verdict: (request) => (request.includes(answer) ? verdict : 'ok'),
    });

    expect(result.judged.filter((r) => textOf(r).includes(answer))).toHaveLength(1);
    expect(result.line(1)).toMatch(/\bFAIL/);
    expect(result.code).toBe(1);
  });

  test("a judge from the call model's vendor does not grade the call model's answers", async () => {
    const { CALL_MODEL } = await import('./models.ts');

    const result = await check(['1'], { learn: (run) => learned(good(run)), judgeEnv: CALL_MODEL });

    const gradings = result.asked.filter((r) => textOf(r).startsWith('You check a note'));
    expect(gradings.length).toBeGreaterThan(0);
    for (const r of gradings) expect(r.model.split('/')[0]).not.toBe(CALL_MODEL.split('/')[0]);
  });

  // The call prompt gives one step and waits, so the whole conversation is what gets judged.
  test('the AC3 question is followed up until the steps are told, and every reply is judged', async () => {
    const replies = ['It is a free encyclopedia. First, open the article.', 'Click Edit.', 'Change the text.', 'Click Publish changes.'];
    let told = 0;
    const result = await check(['1'], {
      learn: () => learned(good(1)),
      answer: (question) => (isAccountQuestion(question) ? ACCOUNT_ANSWER : replies[told++]!),
    });

    expect(result.line(1)).toMatch(/\bPASS/);
    expect(told).toBe(4);
    const last = result.asked.filter((r) => r.messages.some((m) => isAc3Question(String(m.content)))).at(-1)!;
    expect(last.messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(replies.slice(0, 3));
    const judged = result.judged.map(textOf).filter((t) => t.includes(replies[0]!));
    expect(judged).toHaveLength(1);
    for (const reply of replies) expect(judged[0]).toContain(reply);
  });

  // An answer that claims nothing can get past a judge of claims, so not knowing fails by itself.
  test.each([
    ['the account question', isAccountQuestion],
    ['the AC3 question', isAc3Question],
  ])("'I haven't learned that' to %s fails the run even if the judge accepts it", async (_, which) => {
    const result = await check(['1'], {
      learn: () => learned(good(1)),
      answer: (question) => (which(question) ? "I haven't learned that yet." : ACCOUNT_ANSWER),
    });

    expect(result.line(1)).toMatch(/\bFAIL/);
    expect(result.code).toBe(1);
  });
});

// Whether 5 of 5 really pass is only known from `npm run check:learn` with the real models. Here: what it runs.
describe('check:learn passes 5 of 5 live and prints the total cost', () => {
  test('by default 5 runs on Wikipedia at once, under their own names, and exit 0 when all pass', async () => {
    const costs = [0.041, 0.052, 0.063, 0.044, 0.055];
    const result = await check([], { learn: (run) => learned(good(run), 30 + run, costs[run - 1]) });

    expect(result.stderr).toBe('');
    expect(result.runs.map((r) => r.name).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `wikipedia-run${n}`));
    for (const r of result.runs) expect(r.url).toMatch(/^https:\/\/([a-z]+\.)?wikipedia\.org\/?$/);
    expect(result.atOnce).toBe(5);
    for (const n of [1, 2, 3, 4, 5]) expect(result.line(n)).toMatch(/\bPASS/);
    expect(result.total()).toMatch(/\$0\.255/);
    expect(result.code).toBe(0);
  });

  test('npm run check:learn runs it with .env.local', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('package.json', AGENT), 'utf8'));

    expect(scripts['check:learn']).toBe('node --env-file=.env.local src/learn-check.ts');
  });
});

describe('an account rule that is denied is not a claim that editing needs an account', () => {
  const fact = (text: string): Partial<Memory> => ({ facts: [{ topic: 'editing', text, ...note }] });

  test.each([
    'You do not need an account to edit.',
    "You don't need an account to edit.",
    'You don’t need an account to edit.',
    'No one needs an account to edit.',
    'There is no need to log in first to edit.',
  ])('passes: %s', async (text) => {
    const result = await check(['1'], { learn: () => learned({ ...good(1), ...fact(text) }) });

    expect(result.line(1)).toMatch(/\bPASS/);
    expect(result.code).toBe(0);
  });

  test.each([
    'You need an account to edit.',
    'Now you need an account to edit.',
    'Note that you need an account to edit.',
    'If you have not signed up with us yet, then you need an account to edit.',
    'You do not need an account to read. You need an account to edit.',
  ])('fails: %s', async (text) => {
    const result = await check(['1'], { learn: () => learned({ ...good(1), ...fact(text) }) });

    expect(result.line(1)).toMatch(/\bFAIL/);
    expect(result.line(1)).toContain(`says editing needs an account or log in: ${text}`);
    expect(result.code).toBe(1);
  });
});

describe('before the runs, only the earlier run files of check:learn are deleted', () => {
  const OWN = [
    'wikipedia-run1.json',
    'wikipedia-run1.partial.json',
    'wikipedia-run1.prev.json',
    'wikipedia-run1.trace.jsonl',
    'wikipedia-run2.json',
    'wikipedia-run7.trace.jsonl', // from an earlier, larger check
    'wikipedia-run12.json',
  ];
  const OTHERS = [
    'britannica-run1.json',
    'check-call.json',
    'my-wikipedia-run1.json',
    'spend.jsonl',
    'wikipedia-run.json',
    'wikipedia-run1-notes.json',
    'wikipedia-runway.json',
    'wikipedia.json',
    'wikipedia.prev.json',
    'wikipedia.trace.jsonl',
  ];

  test('they are gone when the first run starts, every other file stays, and so do the new run files', async () => {
    const result = await check(['2'], { learn: (run) => learned(good(run)), files: [...OWN, ...OTHERS] });

    expect(result.stderr).toBe('');
    expect(result.atStart).toEqual([...OTHERS].sort());
    expect(result.files).toEqual([...OTHERS, 'wikipedia-run1.trace.jsonl', 'wikipedia-run2.trace.jsonl'].sort());
  });
});

describe('check:learn takes model=<id> and passes it to the learn runs', () => {
  const MODEL = 'vendor-x/learner-1.5';
  const made = (run: number) => learned({ ...good(run), model: MODEL });

  test('after the number of runs', async () => {
    const result = await check(['2', `model=${MODEL}`], { learn: made });

    expect(result.stderr).toBe('');
    expect(result.runs.map((r) => r.model)).toEqual([MODEL, MODEL]);
    expect(result.code).toBe(0);
  });

  test('alone, with 5 runs, and over a LEARN_MODEL that was already set', async () => {
    const result = await check([`model=${MODEL}`], { learn: made, learnEnv: 'vendor-y/from-env' });

    expect(result.stderr).toBe('');
    expect(result.runs.map((r) => r.model)).toEqual(Array(5).fill(MODEL));
    expect(result.code).toBe(0);
  });

  test("a learner from the judge's vendor has its answers graded by openai/gpt-6-luna with low reasoning", async () => {
    const result = await check(['1', 'model=fake/learner'], {
      learn: () => learned({ ...good(1), model: 'fake/learner', judge: 'openai/gpt-6-luna' }),
    });

    const gradings = result.asked.filter((r) => textOf(r).startsWith('You check a note'));
    expect(result.judged.map((r) => r.model)).toEqual([]); // none by fake/judge
    expect(gradings.map((r) => [r.model, r.reasoning])).toEqual(Array(2).fill(['openai/gpt-6-luna', { effort: 'low' }]));
    expect(result.line(1)).toMatch(/\bPASS/);
    expect(result.code).toBe(0);
  });
});

// --- learnCommand, the real one: what check:learn's fake above stands in for ---
describe("learn's command function returns what it learned", () => {
  let port = 0;
  const at = (path = '/') => `http://www.zorbdesk.localhost:${port}${path}`;
  const ABOUT = `Zorbdesk is a help desk for small repair shops. Grumbles are kept on the Gronk shelf, crews are kept in
    the Crew drawer, and every Wobble is written down so that nothing a customer says ever goes missing from the list.`;
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><title>Zorbdesk</title><p>${req.url === '/short' ? 'Coming soon.' : ABOUT}</p>`);
  });

  // The real memory folder, so only names no product would have.
  const DIR = new URL('memory/', AGENT);
  const PREFIX = `zz-learn-check-test-${process.pid}`;

  beforeAll(async () => {
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    port = (site.address() as AddressInfo).port;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    if (!existsSync(DIR)) return;
    for (const f of readdirSync(DIR)) if (f.startsWith(PREFIX)) rmSync(new URL(f, DIR), { force: true });
  });

  // OpenRouter, stubbed at fetch: the judge (no tools) passes every note, the learner follows the script.
  const openRouter = (turns: [string, object][]) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    vi.stubEnv('LEARN_MODEL', '');
    vi.stubEnv('JUDGE_MODEL', '');
    let n = 0;
    const fake = vi.fn<typeof fetch>(async (_, init) => {
      const reply = (message: object, cost: number) => Response.json({ choices: [{ message }], usage: { cost } });
      if (!JSON.parse(init!.body as string).tools) {
        const content = JSON.stringify({ verdict: 'ok', scope: 'page', reason: 'The quote says it.' });
        return reply({ role: 'assistant', content }, 0.0001);
      }
      const turn = turns[n++];
      if (!turn) return Response.json({ error: { message: 'Insufficient credits' } }, { status: 402 });
      const [name, args] = turn;
      const call = { id: `call_${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
      return reply({ role: 'assistant', content: null, tool_calls: [call] }, 0.001);
    });
    vi.stubGlobal('fetch', fake);
    return fake;
  };

  test('it resolves with the saved memory, the cost, the steps and the pages', async () => {
    const { learnCommand } = await import('./learn.ts');
    const name = `${PREFIX}-ok`;
    const quotes = ['a help desk for small repair shops'];
    openRouter([
      ['save_fact', { topic: 'what it is', text: 'A help desk.', quotes }],
      ['save_task', { title: 'File a grumble', steps: ['Open the Gronk shelf', 'Press Blorp'], quotes }],
      ['finish', { summary: 'A help desk for repair shops.', main_tasks: ['File a grumble'] }],
    ]);

    const result = await learnCommand(name, at());

    expect(result).toEqual({ costUsd: expect.closeTo(0.0032, 6), steps: 3, pages: 1, memory: loadMemory(name) });
    expect(result.memory.tasks.map((t) => t.title)).toEqual(['File a grumble']);
  });

  test('a model error rejects with its message and what the run cost', async () => {
    const { learnCommand } = await import('./learn.ts');
    openRouter([['open', { url: at('/again') }]]);

    await expect(learnCommand(`${PREFIX}-broke`, at())).rejects.toThrow(/Insufficient credits \(cost: \$0\.0010\)/);
  });

  test('a site with nothing to read rejects without asking the model', async () => {
    const { learnCommand } = await import('./learn.ts');
    const model = openRouter([]);

    await expect(learnCommand(`${PREFIX}-short`, at('/short'))).rejects.toThrow(`nothing readable at ${at('/short')}`);
    expect(model).not.toHaveBeenCalled();
  });
});
