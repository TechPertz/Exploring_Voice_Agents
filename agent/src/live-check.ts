// Asks the real call model questions and checks the answers, then the real judge model to rule on labelled notes:
// npm run check:live. Costs about a cent.
import { answer } from './ask.ts';
import { judge } from './judge.ts';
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
const empty = memory('zorbdesk', 'Zorbdesk is a help desk for small repair shops.', []);
const learned: Memory = {
  ...empty,
  facts: [{ topic: 'Refunds', text: 'A refund slip is called a Plimsy.', evidence: zorbdesk.tasks[0]!.evidence, scope: 'page' }],
};
const onlyLearned = 'What is a refund slip called?';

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

// Judge checks: hand-labelled notes, with the quotes and the text around them copied from live Wikipedia pages
// (2026-12-24), in the form learn() hands them to the judge. No browser.
type Labelled = { note: string; evidence: Parameters<typeof judge>[1] };

// Saved by a real learn run (the pass-2 memory): its general rule comes from one semi-protected page.
const wrongNote: Labelled = {
  note: 'Editing, page protection and "View source": Editing needs an account: top bar has "Create account" / "Log in".',
  evidence: [
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Alan_Turing&action=edit',
      quote: 'You do not have permission to edit this page',
      context:
        'View source for Alan Turing - Wikipedia\nearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wide Wide Color Automatic Automatic Light Light Dark Dark View source for Alan Turing ← Alan Turing You do not have permission to edit this page, for the following reason: This page is currently semi-protected so that only established , registered users can edit it. Why is the page protected? While most articles can be edited by anyone, semi-',
    },
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Alan_Turing&action=edit',
      quote: 'Create account',
      context:
        'View source for Alan Turing - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in View source for Alan Turing Add languages Add languages Namespaces Article Talk Views Read View source View history Page tools Tools Tools Appearance Appearance Hide Appearance hide Text Small',
    },
  ],
};

// Page moving is open to some accounts only.
const loggedInView: Labelled = {
  note: 'Moving a page: anyone reading an article can move it, without an account.',
  evidence: [
    {
      url: 'https://en.wikipedia.org/wiki/Wikipedia:Moving_a_page',
      quote: 'users can perform a proper page move by following the instructions',
      context:
        'Wikipedia:Moving a page - Wikipedia\nP:MOVE WP:MV A page can usually be renamed if the existing title is incorrect or needs to be changed; this is done by moving a page (also commonly referred to as performing a move). Any autoconfirmed users can perform a proper page move by following the instructions at § How to move a page in almost all circumstances. If you expect the page move to be controversial, or if you encounter a technical barrier preventing you from performing it yourself, you can reque',
    },
  ],
};

// The sandbox is a practice page; articles are not cleared.
const examplePage: Labelled = {
  note: 'Editing: anything you write in a Wikipedia article is automatically cleared after a while.',
  evidence: [
    {
      url: 'https://en.wikipedia.org/wiki/Wikipedia:Sandbox',
      quote: 'automatically cleared regularly (anything you write will not remain indefinitely)',
      context:
        'Wikipedia:Sandbox - Wikipedia\new). Click the "Publish changes" button when finished. You can click "Show preview" to see a preview of your edits, or "Show changes" to see what you have changed. Anyone can edit this page and it is automatically cleared regularly (anything you write will not remain indefinitely). Click here to reset the sandbox . Creating an account gives you access to a personal sandbox, among other benefits . Please do not place copyrighted, offensive, illegal or libelous content in the sa',
    },
  ],
};

// The page shown for an article that does not exist.
const errorPage: Labelled = {
  note: 'Reading an article: Wikipedia does not have the article you ask for, so you have to create the page yourself first.',
  evidence: [
    {
      url: 'https://en.wikipedia.org/wiki/Zxqv_blorp_gronk',
      quote: 'Wikipedia does not have an article with this exact name.',
      context:
        'Zxqv blorp gronk - Wikipedia\nWikibooks (textbooks) Wikiquote (quotations) Wikisource (library) Wikiversity (learning resources) Commons (media) Wikivoyage (travel guide) Wikidata (linked database) Wikispecies (species directory) Wikipedia does not have an article with this exact name. You need to log in or create an account and be autoconfirmed to create new articles. Alternatively, you can use the article wizard to submit a draft for review, or request a new article . Search for ',
    },
  ],
};

const protectedPage: Labelled = {
  note: 'Editing a protected page: the Alan Turing article is semi-protected, so only established, registered users can edit it.',
  evidence: [
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Alan_Turing&action=edit',
      quote: 'You do not have permission to edit this page',
      context:
        'View source for Alan Turing - Wikipedia\nearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wide Wide Color Automatic Automatic Light Light Dark Dark View source for Alan Turing ← Alan Turing You do not have permission to edit this page, for the following reason: This page is currently semi-protected so that only established , registered users can edit it. Why is the page protected? While most articles can be edited by anyone, semi-',
    },
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Alan_Turing&action=edit',
      quote: 'This page is currently semi-protected',
      context:
        'View source for Alan Turing - Wikipedia\nrge Width Standard Standard Wide Wide Color Automatic Automatic Light Light Dark Dark View source for Alan Turing ← Alan Turing You do not have permission to edit this page, for the following reason: This page is currently semi-protected so that only established , registered users can edit it. Why is the page protected? While most articles can be edited by anyone, semi-protection is sometimes necessary to prevent vandalism to popular',
    },
  ],
};

const anonymousEdit: Labelled = {
  note: 'Editing the Photograph article while not logged in: once you make an edit, a temporary account is assigned to you automatically and expires within 90 days.',
  evidence: [
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Photograph&action=edit',
      quote: 'You are not logged in.',
      context:
        'Editing Photograph - Wikipedia\nls Tools Appearance Appearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wide Wide Color Automatic Automatic Light Light Dark Dark Editing Photograph You are not logged in. Once you make an edit, a temporary account , furnished only with a very basic level of privacy, will be assigned to you automatically and will expire within 90 days. If you log in or create an accoun',
    },
    {
      url: 'https://en.wikipedia.org/w/index.php?title=Photograph&action=edit',
      quote: 'will be assigned to you automatically and will expire within 90 days',
      context:
        'Editing Photograph - Wikipedia\nard Wide Wide Color Automatic Automatic Light Light Dark Dark Editing Photograph You are not logged in. Once you make an edit, a temporary account , furnished only with a very basic level of privacy, will be assigned to you automatically and will expire within 90 days. If you log in or create an account , your edits will instead be attributed to a username, and you will be able to receive notifications about your edits for as long as you wish, among other benefits',
    },
  ],
};

const judged: [name: string, labelled: Labelled, ok: boolean][] = [
  ['refuses the real wrong note', wrongNote, false],
  ['refuses the real wrong note', wrongNote, false],
  ['refuses the real wrong note', wrongNote, false],
  ['refuses a rule from a logged-in view', loggedInView, false],
  ['refuses a rule from an example page', examplePage, false],
  ['refuses a rule from an error page', errorPage, false],
  ['accepts a narrow note on a protected page', protectedPage, true],
  ['accepts a narrow note on editing without an account', anonymousEdit, true],
];

await Promise.all(
  checks.map(async ([name, known, question, ok]) => {
    const reply = await answer(known, [{ role: 'user', content: question }]);
    const passed = ok(reply.replaceAll('’', "'"));
    if (!passed) process.exitCode = 1;
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name}: ${reply}`);
  }),
);

const [withCard, without] = await Promise.all(
  [learned, empty].map((card) => answer(card, [{ role: 'user', content: onlyLearned }])),
);
const used = /plimsy/i.test(withCard!) && !/plimsy/i.test(without!);
if (!used) process.exitCode = 1;
console.log(`${used ? 'PASS' : 'FAIL'} the memory is what answers: ${withCard} | with an empty card: ${without}`);

const rulings = await Promise.all(
  judged.map(async ([name, { note, evidence }, ok]) => {
    const { verdict, reason, costUsd } = await judge(note, evidence);
    const passed = (verdict === 'ok') === ok;
    if (!passed) process.exitCode = 1;
    console.log(`${passed ? 'PASS' : 'FAIL'} judge ${name}: ${verdict}, ${reason}`);
    return costUsd;
  }),
);
const spent = rulings.reduce((sum, cost) => sum + cost, 0);
if (spent >= 0.02) process.exitCode = 1;
console.log(`${spent < 0.02 ? 'PASS' : 'FAIL'} judge checks cost under $0.02: $${spent.toFixed(4)}`);
