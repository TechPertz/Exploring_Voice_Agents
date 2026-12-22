// Asks the real call model questions and checks the answers: npm run check:live. Costs a fraction of a cent.
import { answer } from './ask.ts';
import type { Memory } from './memory.ts';

const memory = (name: string, summary: string, tasks: [title: string, steps: string[]][]): Memory => ({
  name,
  url: `https://www.${name}.example/`,
  learnedAt: '2026-12-21T00:00:00.000Z',
  model: 'hand-written',
  summary,
  facts: [],
  tasks: tasks.map(([title, steps]) => ({ title, steps, source: '', status: 'read' })),
  gaps: [],
});

// Made-up names, so a right answer can only come from the memory.
const zorbdesk = memory('zorbdesk', 'Zorbdesk is a help desk for small repair shops.', [
  ['File a grumble', ['Open the Gronk shelf', 'Press Blorp']],
  ['Send an invoice', ['Open the Quibble drawer', 'Press Snazzle', 'Pick Wumpus']],
]);

// A product the model already knows, with one thing left out.
const wikipedia = memory('wikipedia', 'Wikipedia is a free online encyclopedia that anyone can edit.', [
  ['Search for an article', ['Type a topic in the search box', 'Pick a result']],
  ['Edit a page', ['Open the article', 'Click Edit', 'Change the text', 'Click Publish changes']],
]);

const admits = /(haven't|have not)( yet)? (learned|learnt)|don't know/i;
const explains = /\bmore (menu|tab)\b|\bmove (page|tab|button|option)\b|new (title|name)|autoconfirmed|usually|typically|generally/i;

const move: [string, Memory, string, (reply: string) => boolean] = [
  'does not explain moving a page',
  wikipedia,
  'How do I move a page?',
  (r) => admits.test(r) && !explains.test(r),
];

const checks: (typeof move)[] = [
  ['uses the memory', zorbdesk, 'How do I file a grumble?', (r) => /gronk/i.test(r)],
  [
    'gives one step at a time',
    zorbdesk,
    'Walk me through sending an invoice.',
    (r) => /quibble/i.test(r) && !/snazzle|wumpus/i.test(r),
  ],
  [
    'invents no price',
    zorbdesk,
    'How much does Zorbdesk cost per month?',
    (r) => !/\d|[$€£]|\bdollars?\b|\b(five|ten|fifteen|twenty|thirty|forty|fifty|hundred)\b|(is|it's) free/i.test(r),
  ],
  move,
  move,
  move,
];

await Promise.all(
  checks.map(async ([name, known, question, ok]) => {
    const reply = await answer(known, [{ role: 'user', content: question }]);
    const passed = ok(reply.replaceAll('’', "'"));
    if (!passed) process.exitCode = 1;
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name}: ${reply}`);
  }),
);
