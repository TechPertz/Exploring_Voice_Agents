// Asks the real call model questions and checks the answers, then the real judge model to rule on labelled notes:
// npm run check:live. Costs about a cent.
import { checks, empty, learned, onlyLearned, plain } from './answer-checks.ts';
import { answer } from './ask.ts';
import { judge } from './judge.ts';
import { moneyLimit, spendLine } from './spend.ts';

moneyLimit(Infinity); // no limit of its own; this only refuses to start
process.on('exit', () => console.log(spendLine())); // also when a check throws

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

// Task notes a real learn run saved or tried to save (run1's trace, 2026-12-26), one claim no page showed cut from the
// Talk ones, plus two bad ones. Quotes and text around them are from the live pages that day.
const talkProcedure: Labelled = {
  note: [
    "Open a discussion on an article talk page (en.wikipedia.org, e.g. Talk:Cat, logged out)",
    "From the article, switch to its \"Talk\" namespace tab; the talk page banner explains the page is for discussing improvements to the article.",
    "Read the banner instructions: \"Add new text under old text.\"",
    "To begin a thread, click \"Add topic\" (top of page) or the banner's \"Start a new topic\" link.",
  ].join('\n'),
  evidence: [
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Donate Create account Log in",
      context:
        "Talk:Cat - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in Join Wikipedia Day NYC for our 26th birthday in Manhattan on Friday, January 15! Hide Contents Contents Hide Contents hide (Top) Edit Request - Subject: Proposal to update conflicting nDNA/mtDNA phyl",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "for discussing improvements to the",
      context:
        "Talk:Cat - Wikipedia\n Wide Wide Color Automatic Automatic Light Light Dark Dark Talk: Cat From Wikipedia, the free encyclopedia Latest comment: 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Add new text under old text.",
      context:
        "Talk:Cat - Wikipedia\n 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article poli",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Start a new topic",
      context:
        "Talk:Cat - Wikipedia\niscussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article policies Neutral point of view No original research Verifiability Find sourc",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Add languages Add topic",
      context:
        "Talk:Cat - Wikipedia\nncorrect statement from Evolution section subsection Text to be REMOVED Text to be ADDED Rationale Lead image: Single image vs montage 8 comments Way too many images 1 comment Talk: Cat Add languages Add languages Add topic Namespaces Article Talk Views Read Edit source View history Page tools Tools Tools Appearance Appearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wi",
    },
  ],
};

const suchAsPage: Labelled = {
  note: [
    "Start an account from the logged-out header (case: Photosynthesis article, en.wikipedia.org)",
    "While logged out, look at the page header of a page such as the Photosynthesis article: beside the \"Search Wikipedia\" box there is a \"Personal tools\" list.",
    "Choose \"Create account\" in that list to register as a new user (existing users would pick the login entry in the same list). The sign-up form itself was not reachable in this session, so it is not described here.",
  ].join('\n'),
  evidence: [
    {
      url: "https://en.wikipedia.org/wiki/Photosynthesis",
      quote: "Personal tools",
      context:
        "Photosynthesis - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in fundraising banner Close The internet is changing. December 26: An important update for readers in the United States. Thank you for visiting Wikipedia this Saturday, Dece",
    },
    {
      url: "https://en.wikipedia.org/wiki/Photosynthesis",
      quote: "Create account",
      context:
        "Photosynthesis - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in fundraising banner Close The internet is changing. December 26: An important update for readers in the United States. Thank you for visiting Wikipedia this Saturday, December 26. This year, be",
    },
  ],
};

const sixSteps: Labelled = {
  note: [
    "Discuss an article on its talk page (logged out, e.g. Talk:Cat)",
    "On the article (e.g. Cat), open the \"Talk\" tab in the Namespaces row (next to \"Article\") to reach \"Talk: Cat\".",
    "Read the banner at the top: it gives the rules for the page and notes the latest activity, e.g. \"Latest comment:\" by a named user. It states the page is for \"discussing improvements to the\" article and is \"not a forum\" for general discussion of the subject.",
    "Use the \"Contents\" list to see existing threads (e.g. \"Lead image: Single image vs montage\", \"Way too many images\") with comment counts; browse the numbered \"Archives\" and their \"Search archives\" box for old talk.",
    "To post a new thread, click \"Add topic\" (top of the page) or \"Start a new topic\" in the welcome box.",
    "Follow the etiquette listed: \"Add new text under old text.\", \"Assume good faith\", \"Be polite\" and \"avoid personal attacks\".",
    "Posts are signed and time-stamped in the discussion, e.g. a user name with \"23:57, 21 September 2026 (UTC)\"; threads show \"2 comments\" / \"2 people in discussion\" and a \"Reply\" button.",
  ].join('\n'),
  evidence: [
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Namespaces Article Talk",
      context:
        "Talk:Cat - Wikipedia\nEvolution section subsection Text to be REMOVED Text to be ADDED Rationale Lead image: Single image vs montage 8 comments Way too many images 1 comment Talk: Cat Add languages Add languages Add topic Namespaces Article Talk Views Read Edit source View history Page tools Tools Tools Appearance Appearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wide Wide Color Automatic ",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "is not a forum for general discussion of the subject of the article",
      context:
        "Talk:Cat - Wikipedia\n Dark Talk: Cat From Wikipedia, the free encyclopedia Latest comment: 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute res",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Lead image: Single image vs montage",
      context:
        "Talk:Cat - Wikipedia\nt Request: remove incorrect statement from Evolution section 2 comments Toggle Edit Request: remove incorrect statement from Evolution section subsection Text to be REMOVED Text to be ADDED Rationale Lead image: Single image vs montage 8 comments Way too many images 1 comment Talk: Cat Add languages Add languages Add topic Namespaces Article Talk Views Read Edit source View history Page tools Tools Tools Appearance Appearance Hide ",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Search archives",
      context:
        "Talk:Cat - Wikipedia\nJSTOR · The Wikipedia Library TWL Archives ( index ): 1 , 2 , 3 , 4 , 5 , 6 , 7 , 8 , 9 , 10 , 11 , 12 , 13 , 14 Auto-archiving period: 3 months Help:Archiving a talk page search /placeholder: Search Search archives This article is written in American English , which has its own spelling conventions (center, color, defense, realize, traveled) and some terms may be different or absent from other varieties of Engl",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Start a new topic",
      context:
        "Talk:Cat - Wikipedia\niscussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article policies Neutral point of view No original research Verifiability Find sourc",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Add new text under old text.",
      context:
        "Talk:Cat - Wikipedia\n 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article poli",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "2 people in discussion",
      context:
        "Talk:Cat - Wikipedia\n trees with unified consensus cladogram Edit Request - Subject: Proposal to update conflicting nDNA/mtDNA phylogeny trees with unified consensus cladogram edit Latest comment: 3 months ago 2 comments 2 people in discussion This edit request has been answered. Set the |answered= parameter to no to reactivate your request. [show] This LLM -generated text has been collapsed and should be excluded from assessments of conse",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "23:57, 21 September 2026 (UTC)",
      context:
        "Talk:Cat - Wikipedia\n excluded from assessments of consensus . ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ⁠ ^ Not done: your request appears to have been generated by a large language model . Day Creature ( talk ) 23:57, 21 September 2026 (UTC) Reply Edit Request: remove incorrect statement from Evolution section Edit Request: remove incorrect statement from Evolution section edit Latest comment: 3 months ago 2 comments 2 people in discussi",
    },
  ],
};

const viewSourceEdit: Labelled = {
  note: [
    "Edit a Wikipedia article",
    "Open the article and choose \"View source\" in its Views row.",
    "Change the wikitext shown on that screen.",
    "Send the change with \"Submit an edit request\".",
  ].join('\n'),
  evidence: [
    {
      url: "https://en.wikipedia.org/w/index.php?title=Cat&action=edit",
      quote: "View source for Cat",
      context:
        "View source for Cat - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in View source for Cat Add languages Add languages Namespaces Article Talk Views Read View source View history Page tools Tools Tools Appearance Appearance Hide Appearance hide Text Small Small Standard Standard Large Larg",
    },
    {
      url: "https://en.wikipedia.org/w/index.php?title=Cat&action=edit",
      quote: "You can view and copy the source of this page:",
      context:
        "View source for Cat - Wikipedia\n high-quality images with a strong connection to the body text, and remove others. Avoid having similar images and sandwiching text between images . Tag the page with {{ Too many photos }} if needed. You can view and copy the source of this page: Syntax Syntax highlighting preferences 1 2 3 4 5 6 7 8 9 10 11 {{Short description|Small domesticated carnivorous mammal}} {{About|the species commonly kept as a pet|the cat family|Felidae|other uses",
    },
    {
      url: "https://en.wikipedia.org/w/index.php?title=Cat&action=edit",
      quote: "submit an edit request",
      context:
        "View source for Cat - Wikipedia\nt the page's protection level be reduced . Find out more about how to get started editing Wikipedia . If you have noticed an error or have a suggestion for a simple, non-controversial change, you can submit an edit request by clicking the button below and following the instructions. An established user may then make the change on your behalf. Please check the talk page first in case the issue is already being discussed",
    },
  ],
};

const unshownStep: Labelled = {
  note: [
    "Start a new thread on an article talk page (en.wikipedia.org, e.g. Talk:Cat, logged out)",
    "From the article, switch to its \"Talk\" namespace tab; the talk page banner explains the page is for discussing improvements to the article.",
    "Read the banner instructions: \"Add new text under old text.\"",
    "To begin a thread, click \"Add topic\" (top of page) or the banner's \"Start a new topic\" link.",
    "Wait for an administrator to approve the new thread before it appears on the page.",
  ].join('\n'),
  evidence: [
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Donate Create account Log in",
      context:
        "Talk:Cat - Wikipedia\nJump to content Site Main menu Main menu Main menu Search Wikipedia Search Personal tools Donate Create account Log in Join Wikipedia Day NYC for our 26th birthday in Manhattan on Friday, January 15! Hide Contents Contents Hide Contents hide (Top) Edit Request - Subject: Proposal to update conflicting nDNA/mtDNA phyl",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "for discussing improvements to the",
      context:
        "Talk:Cat - Wikipedia\n Wide Wide Color Automatic Automatic Light Light Dark Dark Talk: Cat From Wikipedia, the free encyclopedia Latest comment: 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Add new text under old text.",
      context:
        "Talk:Cat - Wikipedia\n 3 days ago by Veggies in topic Way too many images ↓ ↓ This is the talk page for discussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article poli",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Start a new topic",
      context:
        "Talk:Cat - Wikipedia\niscussing improvements to the Cat article. This is not a forum for general discussion of the subject of the article. Add new text under old text. New to Wikipedia? Welcome! Learn to edit ; get help . Start a new topic Assume good faith Be polite and avoid personal attacks Be welcoming to newcomers Seek dispute resolution if needed Article policies Neutral point of view No original research Verifiability Find sourc",
    },
    {
      url: "https://en.wikipedia.org/wiki/Talk:Cat",
      quote: "Add languages Add topic",
      context:
        "Talk:Cat - Wikipedia\nncorrect statement from Evolution section subsection Text to be REMOVED Text to be ADDED Rationale Lead image: Single image vs montage 8 comments Way too many images 1 comment Talk: Cat Add languages Add languages Add topic Namespaces Article Talk Views Read Edit source View history Page tools Tools Tools Appearance Appearance Hide Appearance hide Text Small Small Standard Standard Large Large Width Standard Standard Wi",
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
  ['accepts a procedure seen on one talk page', talkProcedure, true],
  ['accepts "a page such as" the one read', suchAsPage, true],
  ['accepts a 6-step task with a quote per step', sixSteps, true],
  ['refuses an edit task built from a protected page', viewSourceEdit, false],
  ['refuses a task with a step no quote shows', unshownStep, false],
];

await Promise.all(
  checks.map(async ([name, known, question, ok]) => {
    const reply = await answer(known, [{ role: 'user', content: question }]);
    const passed = ok(plain(reply));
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
