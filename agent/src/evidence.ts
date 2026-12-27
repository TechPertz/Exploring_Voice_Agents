import { judge } from './judge.ts';
import type { Memory } from './memory.ts';
import type { chat } from './openrouter.ts';

const straight = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

// The words of a page view without the snapshot's markup: roles, [ref=..] and quote marks around names and values.
const pageText = (snapshot: string) =>
  straight(
    snapshot
      .split('\n')
      .filter((line) => line !== '(more below: call more)')
      .map((line) => {
        const item = /^(?:HTTP \d+: )?\s*- (.*)$/.exec(line)?.[1];
        if (item === undefined) return line;
        const key = item.replace(/^'(.*)'(?=:|$)/, (_, inner: string) => inner.replaceAll("''", "'"));
        const node = /^[a-z]+(?: "((?:[^"\\]|\\.)*)")?(?: \[[^\]]*\])*:?(?: (.*))?$/.exec(key);
        if (!node) return key;
        const [, name = '', value = ''] = node;
        return `${name} ${value.replace(/^"(.*)"$/, '$1')}`.replace(/\\(["\\])/g, '$1');
      })
      .join(' '),
  );

// A #fragment points inside a page, so it does not make another page.
const page = (url: string) => url.split('#')[0]!;

// Checks notes against the pages read: their quotes first, then the judge. deps.chat counts the caller's cost.
export function createEvidence(deps: { chat: typeof chat; model: string }) {
  // Every page text shown to the model, one line per view, in the order the pages were last read.
  const seen = new Map<string, { title: string; text: string }>();
  let judgeErrors = 0; // in a row
  let judged: { verdict: string; reason: string } | undefined; // the last check's ruling

  const read = (address: string, title: string, snapshot: string) => {
    const url = page(address);
    const before = seen.get(url);
    const now = pageText(snapshot);
    seen.delete(url);
    seen.set(url, { title, text: before ? `${before.text}\n${now}` : now });
  };

  // Where each quote was found, with the text around it for the judge, or why the note is refused.
  const find = (quoted: string[], here: string, max: number) => {
    if (quoted.some((q) => /\.\.\.|…/.test(q))) return 'refused: copy without cutting: a quote cannot have "..."';
    const fits = (q: string) => q.trim().split(/\s+/).length >= 2 && q.trim().length >= 10 && q.trim().length <= 300;
    if (!quoted.length || quoted.length > max || !quoted.every(fits)) {
      return `refused: give 1 to ${max} quotes, each of 2 or more words and 10 to 300 characters`;
    }
    const found: { url: string; quote: string; context: string }[] = [];
    for (const [i, quote] of quoted.entries()) {
      const want = straight(quote).toLowerCase();
      // Every page that had it: the current page first, then the latest read.
      const urls = [...new Set([page(here), ...[...seen.keys()].reverse()])].filter((u) =>
        seen.get(u)?.text.toLowerCase().includes(want),
      );
      if (!urls.length) return `refused: "${quote}" is not on any page you read`;
      // The memory holds 12 pieces of evidence, and each quote still to come needs one.
      for (const url of urls.slice(0, 12 - found.length - (quoted.length - i - 1))) {
        const { title, text } = seen.get(url)!;
        const at = text.toLowerCase().indexOf(want);
        const context = `${title}\n${text.slice(Math.max(0, at - 200), at + want.length + 200)}`;
        found.push({ url, quote, context });
      }
    }
    return found;
  };

  // The evidence and scope to save with a note, or why it is refused.
  async function check(note: string, quoted: string[], here: string, max = 3) {
    judged = undefined;
    const found = find(quoted, here, max);
    if (typeof found === 'string') return found;
    let ruling: Awaited<ReturnType<typeof judge>>;
    try {
      ruling = await judge(note, found, deps);
    } catch {
      judgeErrors++;
      return 'refused: the check failed, try again';
    }
    judgeErrors = 0;
    judged = { verdict: ruling.verdict, reason: ruling.reason };
    if (ruling.verdict !== 'ok') return `refused: the note is ${ruling.verdict}: ${ruling.reason}`;
    if (ruling.scope === 'product' && new Set(found.map((e) => e.url)).size < 2) {
      return 'refused: a rule for the whole product needs quotes from 2 different pages';
    }
    return { evidence: found.map(({ url, quote }) => ({ url, quote })), scope: ruling.scope };
  }

  return { read, check, judgeErrors: () => judgeErrors, ruling: () => judged };
}
