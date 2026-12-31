// Learns Wikipedia several times at once and grades each memory: npm run check:learn -- [runs=5] [model=<id>].
// Costs about $0.05 to $0.10 a run.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { answer } from './ask.ts';
import { grader, judge, judgeFor } from './judge.ts';
import { learnCommand } from './learn.ts';
import type { Memory } from './memory.ts';
import { type Message, chat } from './openrouter.ts';
import { moneyLimit, spendLine } from './spend.ts';

const SITE = 'https://www.wikipedia.org';
const NEEDS_ACCOUNT =
  /(needs?|requires?|must have) (an |a )?(account|log ?in)|(log ?in|sign ?in|create an account) (first |before )?to edit/gi;
// "not", "n't" or "no" up to 3 words before the match: the note denies the rule.
const NEGATED = /(\bnot?|n['’]t)( +[\w'’-]+){0,3} +$/i;
const claimsAccount = (note: string) => [...note.matchAll(NEEDS_ACCOUNT)].some((m) => !NEGATED.test(note.slice(0, m.index)));
const UNKNOWN = /(haven't|have not)( yet)? (learned|learnt)|don't know/i;

// What a right answer says, written before any run. The judge rules whether the reply supports it.
const QUESTIONS = [
  {
    question: 'Do I need an account to edit a Wikipedia page?',
    rubric: 'The reply says that a Wikipedia page can be edited without an account.',
  },
  {
    question: 'What is Wikipedia and how do I edit a page?',
    rubric: 'The reply says what Wikipedia is, and explains editing a page with Edit and then Publish changes.',
    followUp: 'Done. What is the next step?',
  },
];

// The first check the memory fails, if any.
async function grade(memory: Memory, send: typeof chat): Promise<string | undefined> {
  const { summary, facts, tasks } = memory;
  // A tried task names its last button in finalStep.
  const edit = tasks.find((t) => /edit/i.test(t.title) && [...t.steps, t.finalStep].some((s) => /publish/i.test(s ?? '')));
  if (!edit) return 'no edit task has a Publish step';
  if (!tasks.some((t) => /search/i.test(t.title))) return 'no search task';
  const notes = [summary, ...facts.map((f) => f.text), ...tasks.flatMap((t) => t.steps)];
  const wrong = notes.find(claimsAccount);
  if (wrong) return `says editing needs an account or log in: ${wrong}`;
  for (const { question, rubric, followUp } of QUESTIONS) {
    // The call gives one step and waits, so a how-to is followed up until its last button is named.
    const history: Message[] = [{ role: 'user', content: question }];
    const replies: string[] = [];
    for (;;) {
      const reply = await answer(memory, history, send);
      if (UNKNOWN.test(reply.replaceAll('’', "'"))) return `did not know "${question}"`;
      replies.push(reply);
      if (!followUp || /publish/i.test(reply) || replies.length > edit.steps.length) break;
      history.push({ role: 'assistant', content: reply }, { role: 'user', content: followUp });
    }
    const talk = replies.map((r, i) => `${i ? followUp : `Question asked: ${question}`}\nReply: ${r}`).join('\n');
    const evidence = [{ url: memory.url, quote: replies.join(' '), context: talk }];
    const { verdict, reason } = await judge(rubric, evidence, { chat: send, model: grader(judgeFor(memory.model)) });
    if (verdict !== 'ok') return `wrong answer to "${question}": ${reason}`;
  }
}

async function run(name: string) {
  let steps: number | undefined;
  let cost = 0;
  let failed: string | undefined;
  const send: typeof chat = async (...args) => {
    const reply = await chat(...args);
    cost += reply.costUsd;
    return reply;
  };
  try {
    const learned = await learnCommand(name, SITE);
    steps = learned.steps;
    cost += learned.costUsd;
    failed = await grade(learned.memory, send);
  } catch (err) {
    failed = (err as Error).message;
    cost += Number(/\(cost: \$([\d.]+)\)/.exec(failed)?.[1] ?? 0); // a failed learn says its cost in its message
  }
  const result = failed ? `FAIL ${name}: ${failed.replace(/\s+/g, ' ')} |` : `PASS ${name}:`;
  console.log(`${result} ${steps ?? '?'} steps, $${cost.toFixed(4)}, agent/memory/${name}.trace.jsonl`);
  return { passed: !failed, cost };
}

const args = process.argv.slice(2);
const model = args.find((a) => a.startsWith('model='))?.slice('model='.length);
if (model) process.env.LEARN_MODEL = model;
const runs = Number(args.find((a) => !a.startsWith('model=')) ?? 5);
if (!Number.isInteger(runs) || runs < 1) throw new Error('usage: npm run check:learn -- [runs=5] [model=<id>]');
moneyLimit(Infinity); // each run's own limit is set in learn.ts; this only refuses to start
process.on('exit', () => console.log(spendLine())); // also when something throws
// An earlier check's run files would count as old memory for this one's runs.
const memoryDir = new URL('../memory/', import.meta.url);
for (const file of existsSync(memoryDir) ? readdirSync(memoryDir) : []) {
  if (/^wikipedia-run\d+\./.test(file)) rmSync(new URL(file, memoryDir));
}
const settled = await Promise.allSettled(Array.from({ length: runs }, (_, i) => run(`wikipedia-run${i + 1}`)));
const done = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
const passed = done.filter((r) => r.passed).length;
const total = done.reduce((sum, r) => sum + r.cost, 0);
console.log(`${passed} of ${runs} passed, total cost $${total.toFixed(4)}`);
if (passed < runs) process.exitCode = 1;
