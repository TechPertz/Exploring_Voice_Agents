import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { answered, judge, judgeFor } from './judge.ts';
import { type Message, chat } from './openrouter.ts';

// What these tests spend is made up: it goes to a throwaway ledger, never the real one, and never runs out.
process.env.SPEND_LEDGER = join(tmpdir(), `zz-spend-judge-${process.pid}.jsonl`);
process.env.SPEND_CAP_USD = '1000';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const NOTE = 'Replying to tickets: every plan can reply to a ticket by email.';
// context is the page title plus the text around the quote on that page.
const EVIDENCE = [
  {
    url: 'https://zorbdesk.example/help/replies',
    quote: 'Reply to a ticket by email',
    context: 'Replying - Zorbdesk Help. On the Wombat plan only. Reply to a ticket by email from your own inbox.',
  },
  {
    url: 'https://zorbdesk.example/pricing',
    quote: 'email replies are included',
    context: 'Pricing - Zorbdesk. The Wombat plan costs more than Newt and email replies are included in it.',
  },
];

const VERDICT = { verdict: 'ok', scope: 'page', reason: 'The quotes say the same as the note.' };

// A stand-in for openrouter's chat: it records each request and answers with one assistant message.
const fake = (content: string, costUsd = 0.00021) => {
  const calls: { model: string; messages: Message[]; maxPrice: { prompt: number; completion: number } }[] = [];
  const run: typeof chat = async (model, messages, maxPrice) => {
    calls.push({ model, messages: structuredClone(messages), maxPrice });
    return { message: { role: 'assistant', content }, costUsd };
  };
  return { calls, deps: { chat: run, model: 'fake/judge' } };
};

// All text the judge model is given, whichever messages it is split over.
const textOf = (messages: Message[]) =>
  messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content.map((p) => (p.type === 'text' ? p.text : '')) : [m.content ?? '']))
    .join('\n');

describe('the reply is parsed into verdict, scope, reason and costUsd', () => {
  test.each([
    ['ok', 'page', 'The note says only what the quote says.', 0.00021],
    ['wider', 'product', 'The page limits this to the Wombat plan; the note says every plan.', 0.00034],
    ['unsupported', 'kind of page', 'Neither quote mentions replying by phone.', 0],
  ])('verdict %s with scope "%s"', async (verdict, scope, reason, costUsd) => {
    const { calls, deps } = fake(JSON.stringify({ verdict, scope, reason }), costUsd);

    const result = await judge(NOTE, EVIDENCE, deps);

    expect(result).toEqual({ verdict, scope, reason, costUsd });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('fake/judge');
    expect(calls[0]!.maxPrice).toEqual({ prompt: 0.2, completion: 1.0 });
  });

  // Without deps the real chat() is used, so only the network is replaced.
  test.each([
    ['anthropic/claude-haiku-5.5', undefined],
    ['fake/other-judge', 'fake/other-judge'],
  ])('without deps the model is %s when JUDGE_MODEL is %s', async (model, env) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
    vi.stubEnv('JUDGE_MODEL', env);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(VERDICT) } }],
        usage: { prompt_tokens: 900, completion_tokens: 60, total_tokens: 960, cost: 0.00012 },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    // A fresh import, so JUDGE_MODEL counts however the module reads it.
    vi.resetModules();
    const fresh = await import('./judge.ts');

    const result = await fresh.judge(NOTE, EVIDENCE);

    expect(result).toEqual({ ...VERDICT, costUsd: 0.00012 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    const body = (await new Request(input, init).json()) as { model: string; provider: { max_price: object } };
    expect(body.model).toBe(model);
    expect(body.provider.max_price).toEqual({ prompt: 0.2, completion: 1.0 });
  });
});

// Seen live: the judge quotes a button name inside its reason without escaping it.
test('a reason with unescaped double quotes is still read', async () => {
  const content = '{"verdict": "wider", "scope": "page", "reason": "Nothing shows what happens after "Coffee" is typed."}';
  const { deps } = fake(content);

  const result = await judge(NOTE, EVIDENCE, deps);

  expect(result).toMatchObject({ verdict: 'wider', scope: 'page', reason: 'Nothing shows what happens after "Coffee" is typed.' });
});

describe('a malformed reply throws', () => {
  test.each([
    ['prose instead of JSON', 'The note looks fine to me.'],
    ['JSON cut short', '{"verdict":"ok","scope":"page","reas'],
    ['a verdict that is not one of the three', JSON.stringify({ ...VERDICT, verdict: 'mostly ok' })],
    ['a scope that is not one of the three', JSON.stringify({ ...VERDICT, scope: 'site' })],
    ['no verdict', JSON.stringify({ scope: 'page', reason: 'Fine.' })],
    ['no scope', JSON.stringify({ verdict: 'ok', reason: 'Fine.' })],
    ['no reason', JSON.stringify({ verdict: 'ok', scope: 'page' })],
    ['a bare string', '"ok"'],
  ])('%s', async (_, content) => {
    const { calls, deps } = fake(content);

    await expect(judge(NOTE, EVIDENCE, deps)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe('the url, quote and context of each piece of evidence are in the request', () => {
  test('with two pieces of evidence, next to the note', async () => {
    const { calls, deps } = fake(JSON.stringify(VERDICT));

    await judge(NOTE, EVIDENCE, deps);

    const text = textOf(calls[0]!.messages);
    expect(text).toContain(NOTE);
    for (const { url, quote, context } of EVIDENCE) {
      expect(text).toContain(url);
      expect(text).toContain(quote);
      expect(text).toContain(context);
    }
  });
});

describe('the request states the procedure rule and the wider conditions', () => {
  // The standing instructions only: page text in the user message cannot set the rules.
  const rules = async () => {
    const { calls, deps } = fake(JSON.stringify(VERDICT));
    await judge(NOTE, EVIDENCE, deps);
    return textOf(calls[0]!.messages.filter((m) => m.role === 'system')).replace(/\s+/g, ' ');
  };

  test("one typical page supports a task as a procedure on pages of that kind, as 'ok'", async () => {
    const text = await rules();

    expect(text).toMatch(/procedure/i);
    expect(text).toMatch(/one typical page/i);
    expect(text).toMatch(/on pages of that kind/i);
    const at = text.search(/on pages of that kind/i);
    const near = text.slice(Math.max(0, at - 250), at + 250);
    expect(near).toMatch(/\bkind of page\b/);
    expect(near).toMatch(/\bok\b/);
  });

  test("'wider' is only for an added step, condition or rule, or a special page made into a general rule", async () => {
    const text = await rules();

    expect(text).toMatch(/wider\W+only (when|if)\b/i);
    for (const word of ['step', 'condition', 'rule', 'needs', 'requires', 'only', 'always', 'never', 'cannot']) {
      expect(text).toMatch(new RegExp(`\\b${word}\\b`, 'i'));
    }
    for (const special of ['protected', 'error', 'example', 'logged-in']) {
      expect(text).toMatch(new RegExp(`\\b${special}\\b`, 'i'));
    }
    expect(text).toMatch(/general rule/i);
  });

  test("a task's steps are each checked against the quotes", async () => {
    expect(await rules()).toMatch(/\b(each|every) step\b|\bsteps\b[^.]*\beach\b/i);
  });
});

describe('answered() rules whether a reply answers a buyer question', () => {
  const QUESTION = 'Can I reply to a ticket by phone?';
  const REPLY = 'You can reply to a ticket by email from your own inbox.';

  test.each([
    [true, 'The reply says how to do it.', 0.00012],
    [false, 'The reply is about email, not phone.', 0],
  ])('answered %s is returned with the reason and the cost', async (ruled, reason, costUsd) => {
    const { calls, deps } = fake(JSON.stringify({ answered: ruled, reason }), costUsd);

    const result = await answered(QUESTION, REPLY, deps);

    expect(result).toEqual({ answered: ruled, reason, costUsd });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('fake/judge');
    expect(calls[0]!.maxPrice).toEqual({ prompt: 0.2, completion: 1.0 });
    const text = textOf(calls[0]!.messages);
    expect(text).toContain(QUESTION);
    expect(text).toContain(REPLY);
  });

  test('a reply in a ``` fence is read', async () => {
    const { deps } = fake('```json\n{"answered": true, "reason": "It says how."}\n```');

    expect(await answered(QUESTION, REPLY, deps)).toMatchObject({ answered: true, reason: 'It says how.' });
  });

  test.each([
    ['prose instead of JSON', 'Yes, that answers it.'],
    ['JSON cut short', '{"answered": true, "rea'],
    ['answered as a word', JSON.stringify({ answered: 'yes', reason: 'It does.' })],
    ['no answered', JSON.stringify({ reason: 'It does.' })],
    ['no reason', JSON.stringify({ answered: true })],
    ['a bare boolean', 'true'],
  ])('a malformed reply throws: %s', async (_, content) => {
    const { calls, deps } = fake(content);

    await expect(answered(QUESTION, REPLY, deps)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("judgeFor(learner) is never a model of the learner's vendor", () => {
  test.each<[string, string | undefined, string]>([
    ['anthropic/claude-haiku-5.5', undefined, 'openai/gpt-6-luna'],
    ['anthropic/claude-sonnet-5', undefined, 'openai/gpt-6-luna'],
    ['deepseek/deepseek-v4.1-flash-1214', undefined, 'anthropic/claude-haiku-5.5'],
    ['openai/gpt-6-luna', undefined, 'anthropic/claude-haiku-5.5'],
    ['deepseek/deepseek-v4.1-flash-1214', 'deepseek/other-judge', 'openai/gpt-6-luna'],
    ['anthropic/claude-haiku-5.5', 'fake/other-judge', 'fake/other-judge'],
  ])('learner %s with JUDGE_MODEL %s is judged by %s', (learner, env, expected) => {
    vi.stubEnv('JUDGE_MODEL', env);

    expect(judgeFor(learner)).toBe(expected);
  });
});

describe('the openai/gpt-6-luna judge asks for low reasoning', () => {
  // The real chat(), with the network replaced; returns the request body.
  const stub = (content: object) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
    const bodies: { model: string; reasoning?: object }[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      const message = { role: 'assistant', content: JSON.stringify(content) };
      return Response.json({ choices: [{ message }], usage: { cost: 0.0001 } });
    });
    return bodies;
  };

  test('judging a note for a learner from the default judge vendor', async () => {
    vi.stubEnv('JUDGE_MODEL', undefined);
    const bodies = stub(VERDICT);

    await judge(NOTE, EVIDENCE, { chat, model: judgeFor('anthropic/claude-haiku-5.5') });

    expect(bodies.map((b) => [b.model, b.reasoning])).toEqual([['openai/gpt-6-luna', { effort: 'low' }]]);
  });

  test('grading a reply', async () => {
    vi.stubEnv('JUDGE_MODEL', undefined);
    const bodies = stub({ answered: true, reason: 'It says how.' });

    await answered('Can I reply by email?', 'Yes.', { chat, model: judgeFor('anthropic/claude-haiku-5.5') });

    expect(bodies.map((b) => [b.model, b.reasoning])).toEqual([['openai/gpt-6-luna', { effort: 'low' }]]);
  });

  test('when JUDGE_MODEL names it, as for a check:live run with that judge', async () => {
    vi.stubEnv('JUDGE_MODEL', 'openai/gpt-6-luna');
    const bodies = stub(VERDICT);

    await judge(NOTE, EVIDENCE);

    expect(bodies.map((b) => [b.model, b.reasoning])).toEqual([['openai/gpt-6-luna', { effort: 'low' }]]);
  });

  test('another judge is sent no reasoning setting', async () => {
    vi.stubEnv('JUDGE_MODEL', undefined);
    const bodies = stub(VERDICT);

    await judge(NOTE, EVIDENCE, { chat, model: judgeFor('deepseek/deepseek-v4.1-flash-1214') });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.model).toBe('anthropic/claude-haiku-5.5');
    expect(bodies[0]).not.toHaveProperty('reasoning');
  });
});
