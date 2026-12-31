import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { openBrowser } from './browser.ts';
import { createEvidence } from './evidence.ts';
import type { Message, chat } from './openrouter.ts';

// The snapshots are the real browser's, of a made-up local site, Zorbdesk. The judge is a scripted fake.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SHARED = 'a help desk for small repair shops';
const QUILL = 'The Quill plan is for three people.';
const PARTS = 'The back shelf holds spare parts.';
const RARE = 'Only the Vellum drawer has a lock.';
// Shows one of two paragraphs, picked by the #fragment, as a tabbed help page does.
const TABS = `<div id="tab"></div><script>
  const show = () => {
    document.getElementById('tab').textContent =
      location.hash === '#send' ? 'Press Blorp to send the invoice.' : 'Press Wobble to print the receipt.';
  };
  addEventListener('hashchange', show);
  show();
</script>`;
const PAGES: Record<string, { title: string; body: string }> = {
  '/': { title: 'Zorbdesk', body: `<h1>Home</h1><p>Zorbdesk is ${SHARED}.</p>` },
  '/pricing': { title: 'Quill price list', body: `<h1>Pricing</h1><p>${QUILL}</p><p>Zorbdesk is ${SHARED}.</p>` },
  '/labels': {
    title: 'Ledger',
    body: `<h1>Ledger</h1><p>Press the <a href="/pricing">Gronk lever</a> to close it.</p>`,
  },
  '/tabs': { title: 'Invoices', body: TABS },
  '/drawer': { title: 'Drawer', body: `<p>${RARE}</p>` },
  ...Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => [`/shelf/${i}`, { title: `Shelf ${i}`, body: `<p>${PARTS}</p>` }]),
  ),
  '/long': {
    title: 'Long page',
    body: Array.from({ length: 900 }, (_, i) => `<p>Grumble number ${i} is on the shelf.</p>`).join(''),
  },
};

const server = createServer((req, res) => {
  const page = PAGES[req.url ?? '/'];
  res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>${page?.title ?? 'Zorbdesk'}</title>${page?.body ?? ''}`);
});

let port = 0;
const at = (path = '/') => `http://www.zorbdesk.localhost:${port}${path}`;
let browser: Awaited<ReturnType<typeof openBrowser>>;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  browser = await openBrowser(at('/'));
});
afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

type Verdict = { verdict: 'ok' | 'wider' | 'unsupported'; scope: 'page' | 'kind of page' | 'product'; reason: string };
const OK: Verdict = { verdict: 'ok', scope: 'page', reason: 'The quotes say the same as the note.' };
const DOWN = 'down';

// Answers each judge call with the next verdict, then with OK. DOWN is a failed call.
function setup(...verdicts: (Verdict | typeof DOWN)[]) {
  const calls: { model: string; asked: string }[] = [];
  const fake: typeof chat = async (model, messages: Message[]) => {
    calls.push({ model, asked: messages.map((m) => String(m.content)).join('\n') });
    const next = verdicts.shift() ?? OK;
    if (next === DOWN) throw new Error('OpenRouter 500: judge upstream broke');
    return { message: { role: 'assistant', content: JSON.stringify(next) }, costUsd: 0.001 };
  };
  const evidence = createEvidence({ chat: fake, model: 'fake/judge' });
  // As learn() does it: open in the browser, then pass on where it ended up, its title and its snapshot.
  const visit = async (path: string) => {
    const snapshot = await browser.open(at(path));
    evidence.read(browser.url(), await browser.title(), snapshot);
    return snapshot;
  };
  return { evidence, calls, visit };
}

const notOnAPage = (quote: string) => `refused: "${quote}" is not on any page you read`;

describe('a quote is looked for on the pages passed to read()', () => {
  test('a quote on a read page is saved with that url, after the judge saw it with the page title', async () => {
    const { evidence, calls, visit } = setup();
    await visit('/pricing');

    const checked = await evidence.check('pricing: Quill is for three.', [QUILL], at('/pricing'));

    expect(checked).toEqual({ evidence: [{ url: at('/pricing'), quote: QUILL }], scope: 'page' });
    expect(calls.map((c) => c.model)).toEqual(['fake/judge']);
    for (const part of ['pricing: Quill is for three.', QUILL, at('/pricing'), 'Quill price list']) {
      expect(calls[0]!.asked).toContain(part);
    }
    expect(evidence.ruling()).toEqual({ verdict: 'ok', reason: OK.reason });
    expect(evidence.judgeErrors()).toBe(0);
  });

  test('a quote on no read page is refused and not judged, and it leaves no ruling behind', async () => {
    const { evidence, calls, visit } = setup();
    expect(evidence.ruling()).toBeUndefined();
    expect(await evidence.check('note', [QUILL], at('/'))).toBe(notOnAPage(QUILL));
    await visit('/');
    expect(await evidence.check('note', [SHARED], at('/'))).toEqual(expect.objectContaining({ scope: 'page' }));

    // /pricing has this quote, but it was never passed to read().
    const checked = await evidence.check('note', [SHARED, QUILL], at('/'));

    expect(checked).toBe(notOnAPage(QUILL));
    expect(calls).toHaveLength(1);
    expect(evidence.ruling()).toBeUndefined();
  });

  test('the current page wins, else the page read last, and reading a page again makes it the last', async () => {
    const { evidence, visit } = setup();
    await visit('/');
    await visit('/pricing');
    const urlOf = async (here: string) => {
      const checked = await evidence.check('note', [SHARED], here);
      return typeof checked === 'string' ? checked : checked.evidence[0]!.url;
    };

    expect(await urlOf(at('/'))).toBe(at('/'));
    expect(await urlOf(at('/labels'))).toBe(at('/pricing'));
    await visit('/');
    expect(await urlOf(at('/labels'))).toBe(at('/'));
  });

  test('a later part of a long page is added to what was already read of it', async () => {
    const { evidence, visit } = setup();
    const first = 'Grumble number 0 is on the shelf.';
    const later = 'Grumble number 450 is on the shelf.';
    await visit('/long');
    expect(await evidence.check('note', [later], at('/long'))).toBe(notOnAPage(later));

    evidence.read(browser.url(), await browser.title(), await browser.more());
    const checked = await evidence.check('note', [first, later], at('/long'));

    expect(checked).toEqual({
      evidence: [
        { url: at('/long'), quote: first },
        { url: at('/long'), quote: later },
      ],
      scope: 'page',
    });
  });

  test('the words are matched without the snapshot markup', async () => {
    const { evidence, visit } = setup();
    const snapshot = await visit('/labels');
    const markup = /"Gronk lever" (\[ref=\w+\])/.exec(snapshot)![1]!;
    const words = 'Press the Gronk lever to close it';

    expect(await evidence.check('note', [words], at('/labels'))).toEqual({
      evidence: [{ url: at('/labels'), quote: words }],
      scope: 'page',
    });
    const quoted = `Gronk lever ${markup}`;
    expect(await evidence.check('note', [quoted], at('/labels'))).toBe(notOnAPage(quoted));
  });
});

describe('the #fragment is not part of a page', () => {
  const TWO_PAGES = 'refused: a rule for the whole product needs quotes from 2 different pages';
  const product: Verdict = { ...OK, scope: 'product' };
  const PRINT = 'Press Wobble to print the receipt.';
  const SEND = 'Press Blorp to send the invoice.';

  test('two #fragments of one page count as one page', async () => {
    const { evidence, visit } = setup(product);
    expect(await visit('/tabs#print')).toContain(PRINT);
    expect(await visit('/tabs#send')).toContain(SEND);

    expect(await evidence.check('note', [PRINT, SEND], at('/tabs#send'))).toBe(TWO_PAGES);
    expect(await evidence.check('note', [PRINT, SEND], at('/tabs#send'))).toEqual({
      evidence: [
        { url: at('/tabs'), quote: PRINT },
        { url: at('/tabs'), quote: SEND },
      ],
      scope: 'page',
    });
  });

  test('the same wording under two #fragments is saved once, without a fragment', async () => {
    const { evidence, visit } = setup();
    await visit('/pricing#plans');
    await visit('/pricing#team');

    expect(await evidence.check('note', [QUILL], at('/pricing#team'))).toEqual({
      evidence: [{ url: at('/pricing'), quote: QUILL }],
      scope: 'page',
    });
  });

  test('the current page still comes first when its address has a fragment that was never read', async () => {
    const { evidence, visit } = setup();
    await visit('/pricing');
    await visit('/');

    expect(await evidence.check('note', [SHARED], at('/pricing#top'))).toEqual({
      evidence: [
        { url: at('/pricing'), quote: SHARED },
        { url: at('/'), quote: SHARED },
      ],
      scope: 'page',
    });
  });
});

describe('a quote found on several pages', () => {
  const product: Verdict = { ...OK, scope: 'product' };

  test('the same wording on two pages keeps both urls and satisfies the two-page rule', async () => {
    const { evidence, visit } = setup(product);
    await visit('/');
    await visit('/pricing');

    expect(await evidence.check('note', [SHARED], at('/pricing'))).toEqual({
      evidence: [
        { url: at('/pricing'), quote: SHARED },
        { url: at('/'), quote: SHARED },
      ],
      scope: 'product',
    });
  });

  test('no more than 12 pieces of evidence are kept, and each quote keeps at least one', async () => {
    const { evidence, visit } = setup();
    await visit('/drawer');
    for (let i = 0; i < 14; i++) await visit(`/shelf/${i}`);

    const checked = await evidence.check('note', [PARTS, RARE], at('/shelf/0'));

    if (typeof checked === 'string') throw new Error(checked);
    expect(checked.evidence).toHaveLength(12);
    expect(checked.evidence[0]).toEqual({ url: at('/shelf/0'), quote: PARTS });
    expect(checked.evidence.filter((e) => e.quote === RARE)).toEqual([{ url: at('/drawer'), quote: RARE }]);
    const shelves = checked.evidence.filter((e) => e.quote === PARTS).map((e) => e.url);
    expect(new Set(shelves).size).toBe(11);
  });
});

describe('the other refusals keep their text', () => {
  const RULE = '1 to 3 quotes, each of 2 or more words and 10 to 300 characters';

  test.each<[string, string[], string]>([
    ['a cut quote', ['The Quill plan ... people.'], 'refused: copy without cutting: a quote cannot have "..."'],
    ['no quote', [], `refused: give ${RULE}`],
    ['one word', ['Zorbdesk'], `refused: give ${RULE}`],
    ['four quotes', [QUILL, QUILL, QUILL, QUILL], `refused: give ${RULE}`],
  ])('%s', async (_, quotes, refusal) => {
    const { evidence, calls, visit } = setup();
    await visit('/pricing');

    expect(await evidence.check('note', quotes, at('/pricing'))).toBe(refusal);
    expect(calls).toHaveLength(0);
  });

  test('a judge verdict that is not ok, with its reason', async () => {
    const { evidence, visit } = setup({ verdict: 'wider', scope: 'page', reason: 'Only the Quill plan.' });
    await visit('/pricing');

    const checked = await evidence.check('note', [QUILL], at('/pricing'));

    expect(checked).toBe('refused: the note is wider: Only the Quill plan.');
    expect(evidence.ruling()).toEqual({ verdict: 'wider', reason: 'Only the Quill plan.' });
  });

  test("a 'product' scope needs quotes from 2 pages", async () => {
    const product: Verdict = { ...OK, scope: 'product' };
    const { evidence, visit } = setup(product, product);
    await visit('/pricing');

    expect(await evidence.check('note', [QUILL], at('/pricing'))).toBe(
      'refused: a rule for the whole product needs quotes from 2 different pages',
    );
    await visit('/labels');
    expect(await evidence.check('note', [QUILL, 'to close it'], at('/labels'))).toEqual({
      evidence: [
        { url: at('/pricing'), quote: QUILL },
        { url: at('/labels'), quote: 'to close it' },
      ],
      scope: 'product',
    });
  });

  test('failed judge calls are counted in a row, and a good reply starts the count again', async () => {
    const { evidence, visit } = setup(DOWN, DOWN, OK, DOWN);
    await visit('/pricing');
    const check = () => evidence.check('note', [QUILL], at('/pricing'));

    expect(await check()).toBe('refused: the check failed, try again');
    expect(evidence.ruling()).toBeUndefined();
    expect(evidence.judgeErrors()).toBe(1);
    await check();
    expect(evidence.judgeErrors()).toBe(2);
    await check();
    expect(evidence.judgeErrors()).toBe(0);
    await check();
    expect(evidence.judgeErrors()).toBe(1);
  });
});
