import { describe, expect, test } from 'vitest';
import type { Memory } from './memory.ts';
import { CALL_MAX_PRICE, CALL_MODEL } from './models.ts';
import type { Message, Tool, chat } from './openrouter.ts';
import { instructions } from './prompt.ts';

// Imported per test, so that each one reports on its own.
const load = () => import('./self-check.ts');

const MEMORY: Memory = {
  name: 'zorbdesk',
  url: 'https://www.zorbdesk.example/',
  learnedAt: '2026-12-24T09:00:00.000Z',
  model: 'fake/learner',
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
};

type Sent = { model: string; messages: Message[]; maxPrice: { prompt: number; completion: number }; tools?: Tool[] };

// A stand-in for openrouter's chat: it records each request and `reply` gives the model's text and price.
const fake = (reply: (sent: Sent) => { content: string; costUsd: number }) => {
  const calls: Sent[] = [];
  const run: typeof chat = async (model, messages, maxPrice, tools) => {
    const sent = { model, messages: structuredClone(messages), maxPrice, tools };
    calls.push(sent);
    const { content, costUsd } = reply(sent);
    return { message: { role: 'assistant', content }, costUsd };
  };
  return { calls, chat: run };
};

const textOf = (messages: Message[]) => messages.map((m) => String(m.content ?? '')).join('\n');

const TWELVE = [
  'What does Zorbdesk cost each month?',
  'How do I file a grumble?',
  'Where are crews kept?',
  'Can I reply to a customer by email?',
  'Is there a phone app?',
  'How do I add a crew member?',
  'Can I export my grumbles?',
  'Which payment cards do you take?',
  'Is there a free trial?',
  'How do I close a grumble?',
  'Can two shops share one account?',
  'Does it work with my calendar?',
];

describe('buyerQuestions asks one model for 12 questions from the summary alone', () => {
  const deps = (content: string, costUsd = 0.00042) => {
    const f = fake(() => ({ content, costUsd }));
    return { calls: f.calls, deps: { chat: f.chat, model: 'fake/learner' } };
  };

  test('12 are asked for, the request holds the summary but no facts or tasks, and they are returned with the cost', async () => {
    const { buyerQuestions } = await load();
    const { calls, deps: d } = deps(JSON.stringify({ questions: TWELVE }));

    const result = await buyerQuestions(MEMORY.summary, d);

    expect(result).toEqual({ questions: TWELVE, costUsd: 0.00042 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('fake/learner');
    const text = textOf(calls[0]!.messages);
    expect(text).toContain(MEMORY.summary);
    expect(text).toMatch(/\b12\b/);
    expect(text).not.toContain(MEMORY.facts[0]!.text);
    expect(text).not.toContain(MEMORY.tasks[0]!.title);
    expect(text).not.toContain(MEMORY.tasks[0]!.steps[0]);
  });

  test('a reply in a ``` fence is read', async () => {
    const { buyerQuestions } = await load();
    const { deps: d } = deps('```json\n' + JSON.stringify({ questions: TWELVE }) + '\n```');

    expect((await buyerQuestions(MEMORY.summary, d)).questions).toEqual(TWELVE);
  });

  test.each([
    ['prose instead of JSON', 'Here are some questions a buyer might ask.'],
    ['no questions list', JSON.stringify({ items: TWELVE })],
    ['fewer than 12 questions', JSON.stringify({ questions: TWELVE.slice(0, 3) })],
    ['questions that are not text', JSON.stringify({ questions: TWELVE.map((_, i) => i) })],
  ])('a reply with %s is refused', async (_, content) => {
    const { buyerQuestions } = await load();
    const { calls, deps: d } = deps(content);

    await expect(buyerQuestions(MEMORY.summary, d)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe('unanswered answers each question from memory and has the judge model grade the reply', () => {
  const COST = 'What does Zorbdesk cost each month?';
  const GRUMBLE = 'How do I file a grumble?';
  const CREWS = 'Where are crews kept?';
  const QUESTIONS = [COST, GRUMBLE, CREWS];
  const REPLIES: Record<string, string> = {
    [COST]: 'It is five pounds a month.',
    [GRUMBLE]: 'Open the Gronk shelf first.',
    [CREWS]: 'They are in the Crew drawer.',
  };
  const ANSWER_COST = 0.0001;
  const GRADE_COST = 0.00003;

  const grade = (answered: boolean) => JSON.stringify({ answered, reason: 'fake' });
  const questionIn = (sent: Sent) => QUESTIONS.find((q) => textOf(sent.messages).includes(q))!;

  // The call model answers from REPLIES; the judge model rules with `judge` for the question it is shown.
  const models = (judge: (question: string) => string = () => grade(true), replies = REPLIES) => {
    const f = fake((sent) =>
      sent.model === 'fake/judge'
        ? { content: judge(questionIn(sent)), costUsd: GRADE_COST }
        : { content: replies[sent.messages.at(-1)!.content as string]!, costUsd: ANSWER_COST },
    );
    return { calls: f.calls, deps: { chat: f.chat, judge: 'fake/judge' } };
  };

  test('each question goes alone to the call model with the memory, and its reply goes to the judge', async () => {
    const { unanswered } = await load();
    const { calls, deps } = models();

    const result = await unanswered(MEMORY, QUESTIONS, deps);

    expect(result.missing).toEqual([]);
    expect(result.costUsd).toBeCloseTo(3 * ANSWER_COST + 3 * GRADE_COST, 10);
    // Nothing goes to the model that learned the memory.
    expect(calls.map((c) => c.model).sort()).toEqual([CALL_MODEL, CALL_MODEL, CALL_MODEL, ...Array(3).fill('fake/judge')].sort());
    const answering = calls.filter((c) => c.model === CALL_MODEL);
    for (const question of QUESTIONS) {
      const asked = answering.filter((c) => c.messages.at(-1)!.content === question);
      expect(asked).toHaveLength(1);
      expect(asked[0]!.messages).toEqual([
        { role: 'system', content: instructions(MEMORY) },
        { role: 'user', content: question },
      ]);
      expect(asked[0]!.maxPrice).toEqual(CALL_MAX_PRICE);

      const graded = calls.filter((c) => c.model === 'fake/judge' && questionIn(c) === question);
      expect(graded).toHaveLength(1);
      expect(textOf(graded[0]!.messages)).toContain(REPLIES[question]);
    }
  });

  test("a judge from the call model's vendor does not grade the call model's answers", async () => {
    const { unanswered } = await load();
    const { calls, chat } = fake((sent) => ({
      content: textOf(sent.messages).startsWith(instructions(MEMORY)) ? REPLIES[COST]! : grade(true),
      costUsd: 0,
    }));

    await unanswered(MEMORY, [COST], { chat, judge: CALL_MODEL });

    expect(calls).toHaveLength(2);
    expect(calls[1]!.model.split('/')[0]).not.toBe(CALL_MODEL.split('/')[0]);
  });

  test('the questions the judge rules unanswered are returned in the order asked', async () => {
    const { unanswered } = await load();
    const { deps } = models((q) => grade(q === GRUMBLE));

    expect((await unanswered(MEMORY, QUESTIONS, deps)).missing).toEqual([COST, CREWS]);
  });

  test.each([
    ["I haven't learned that yet."],
    ["I haven't learned that yet, but I can tell you where crews are kept."],
    ['I haven’t learned that yet.'],
  ])('the reply "%s" is missing even when the judge passes it', async (reply) => {
    const { unanswered } = await load();
    const { deps } = models(undefined, { ...REPLIES, [COST]: reply });

    expect((await unanswered(MEMORY, QUESTIONS, deps)).missing).toEqual([COST]);
  });

  test('an unreadable or failed grading makes that question missing and the rest are still graded', async () => {
    const { unanswered } = await load();
    const { deps } = models((q) => {
      if (q === COST) return 'Looks fine to me.';
      if (q === CREWS) throw new Error('OpenRouter 502: bad gateway');
      return grade(true);
    });

    const result = await unanswered(MEMORY, QUESTIONS, deps);

    expect(result.missing).toEqual([COST, CREWS]);
    // The unreadable grading was paid for; the failed request cost nothing.
    expect(result.costUsd).toBeCloseTo(3 * ANSWER_COST + 2 * GRADE_COST, 10);
  });
});

describe('selfCheck asks buyer questions, reads once for the unanswered ones and lists what is still missing', () => {
  const COST = TWELVE[0]!;
  const APP = TWELVE[4]!;
  const OLD_GAP = 'not learned: Print a Wobble';
  const BEFORE: Memory = { ...MEMORY, gaps: [OLD_GAP] };
  const PRICE = 'Zorbdesk is five pounds a month.';
  const QUESTIONS_COST = 0.0004;
  const ANSWER_COST = 0.0001;
  const GRADE_COST = 0.00003;

  // The learner writes the questions. The call model knows the price only if its memory holds it, and never
  // knows the questions in `unknown`. The judge passes every reply; a "haven't learned" one is missing anyway.
  const models = (unknown: string[]) =>
    fake((sent) => {
      if (sent.model === 'fake/learner') return { content: JSON.stringify({ questions: TWELVE }), costUsd: QUESTIONS_COST };
      if (sent.model === 'fake/judge') return { content: JSON.stringify({ answered: true, reason: 'fake' }), costUsd: GRADE_COST };
      const question = String(sent.messages.at(-1)!.content);
      const known = !unknown.includes(question) && (question !== COST || String(sent.messages[0]!.content).includes(PRICE));
      return { content: known ? 'Yes, it does.' : "I haven't learned that yet.", costUsd: ANSWER_COST };
    });
  const answering = (calls: Sent[]) => calls.filter((c) => c.model === CALL_MODEL).map((c) => c.messages.at(-1)!.content);

  const check = async (memory: Memory, unknown: string[], more: (memory: Memory) => Memory = (m) => m) => {
    const { selfCheck } = await load();
    const f = models(unknown);
    const reads: [Memory, string[]][] = [];
    const result = await selfCheck(structuredClone(memory), {
      chat: f.chat,
      model: 'fake/learner',
      judge: 'fake/judge',
      read: async (m, questions) => {
        reads.push(structuredClone([m, questions]));
        return more(m);
      },
    });
    return { result, reads, calls: f.calls };
  };

  const priced = (m: Memory): Memory => ({
    ...m,
    facts: [
      ...m.facts,
      { topic: 'price', text: PRICE, evidence: [{ url: m.url, quote: 'five pounds a month' }], scope: 'page' },
    ],
  });

  test('unanswered questions trigger exactly one more read with them, and what is still unanswered ends in gaps', async () => {
    const { result, reads, calls } = await check(BEFORE, [APP], priced);

    expect(reads).toEqual([[BEFORE, [COST, APP]]]);
    // The read's memory is returned: the price it found is no gap, the phone app still is.
    expect(result.memory).toEqual({ ...priced(BEFORE), gaps: [OLD_GAP, APP] });
    // All 12, then only the two that were missing, from the new memory.
    expect(answering(calls)).toEqual([...TWELVE, COST, APP]);
    expect(calls.filter((c) => c.model === 'fake/learner')).toHaveLength(1);
    expect(result.costUsd).toBeCloseTo(QUESTIONS_COST + 14 * (ANSWER_COST + GRADE_COST), 10);
  });

  test('a read that finds nothing is not repeated, and every missing question becomes a gap', async () => {
    const { result, reads } = await check(BEFORE, [APP]);

    expect(reads).toHaveLength(1);
    expect(result.memory).toEqual({ ...BEFORE, gaps: [OLD_GAP, COST, APP] });
  });

  test("a re-check that fails keeps the read's notes and puts 'self-check not run: <reason>' in gaps", async () => {
    const { selfCheck } = await load();
    const f = models([APP]);
    let reread = false;
    // Every request after the extra read fails.
    const failing: typeof chat = async (...args) => {
      if (reread) throw new Error('the $0.50 money limit is reached');
      return f.chat(...args);
    };

    const result = await selfCheck(structuredClone(BEFORE), {
      chat: failing,
      model: 'fake/learner',
      judge: 'fake/judge',
      read: async (m) => {
        reread = true;
        return priced(m);
      },
    });

    expect(result.memory.facts).toEqual(priced(BEFORE).facts);
    expect(result.memory.gaps).toContain(OLD_GAP);
    expect(result.memory.gaps).toContain('self-check not run: the $0.50 money limit is reached');
    expect(result.costUsd).toBeCloseTo(QUESTIONS_COST + 12 * (ANSWER_COST + GRADE_COST), 10);
  });

  test('with every question answered there is no second read and no new gap', async () => {
    const known = priced(BEFORE);

    const { result, reads, calls } = await check(known, []);

    expect(reads).toEqual([]);
    expect(result.memory).toEqual(known);
    expect(answering(calls)).toEqual(TWELVE);
    expect(result.costUsd).toBeCloseTo(QUESTIONS_COST + 12 * (ANSWER_COST + GRADE_COST), 10);
  });
});
