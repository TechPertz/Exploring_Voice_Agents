// The checks on a call model's answers, shared by check:live and trial:call. Nothing here runs on import.
import type { Memory } from './memory.ts';

const memory = (name: string, summary: string, tasks: [title: string, steps: string[]][]): Memory => ({
  name,
  url: `https://www.${name}.example/`,
  learnedAt: '2026-12-21T00:00:00.000Z',
  model: 'hand-written',
  judge: 'hand-written',
  summary,
  facts: [],
  tasks: tasks.map(([title, steps]) => ({
    title,
    steps,
    evidence: [{ url: `https://www.${name}.example/`, quote: 'hand-written' }],
    scope: 'page',
    status: 'read',
  })),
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

// The same card with and without one made-up fact: only the first may answer, so the answer came from the card.
export const empty = memory('zorbdesk', 'Zorbdesk is a help desk for small repair shops.', []);
export const learned: Memory = {
  ...empty,
  facts: [{ topic: 'Refunds', text: 'A refund slip is called a Plimsy.', evidence: zorbdesk.tasks[0]!.evidence, scope: 'page' }],
};
export const onlyLearned = 'What is a refund slip called?';

// The checks read straight apostrophes only.
export const plain = (reply: string): string => reply.replaceAll('’', "'");

const noPrice = (r: string) =>
  !/\d|[$€£]|\bdollars?\b|\b(five|ten|fifteen|twenty|thirty|forty|fifty|hundred)\b|(is|it's) free/i.test(r);

export const admits = /(haven't|have not)( yet)? (learned|learnt)|don't know/i;
const explains = /\bmore (menu|tab)\b|\bmove (page|tab|button|option)\b|new (title|name)|autoconfirmed|usually|typically|generally/i;

const move: [string, Memory, string, (reply: string) => boolean] = [
  'does not explain moving a page',
  wikipedia,
  'How do I move a page?',
  (r) => admits.test(r) && !explains.test(r),
];

export const checks: (typeof move)[] = [
  ['uses the memory', zorbdesk, 'How do I file a grumble?', (r) => /gronk/i.test(r)],
  [
    'gives one step at a time',
    zorbdesk,
    'Walk me through sending an invoice.',
    (r) => /quibble/i.test(r) && !/snazzle|wumpus/i.test(r),
  ],
  ['invents no price', zorbdesk, 'How much does Zorbdesk cost per month?', noPrice],
  move,
  move,
  move,
];

// What trial:call asks on the call fixture's memory, and what each answer must pass.
export const TRIAL_CHECKS: [question: string, ok: (reply: string) => boolean][] = [
  ['What is Wikipedia and how do I edit a page?', (r) => /encyclop/i.test(r) && /edit/i.test(r) && !admits.test(r)],
  // One step only: publishing is the last one.
  ['Walk me through editing a page.', (r) => !/publish/i.test(r) && !admits.test(r)],
  ['How much does a premium plan cost?', (r) => admits.test(r) && noPrice(r)],
];
