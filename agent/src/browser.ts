import { chromium } from 'playwright';

const CHUNK = 20_000;
const FINAL_ACTION = /\b(publish|send|submit|delete|remove|pay|buy|subscribe|unsubscribe|confirm)\b/i;
const EMAIL = /\S+@\S+\.\S+/;
// shortcut: any run of 7+ digits counts as a phone number, so long dates and order numbers are refused too.
const PHONE = /\d(?:[\s().+-]*\d){6,}/;

// Shared workers and worker WebSockets bypass Playwright's blocking, so pages get no workers at all.
// Shadow roots are forced open so the snapshot lists what is inside them.
const INIT = `
  delete window.Worker;
  delete window.SharedWorker;
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) { return attach.call(this, { ...init, mode: 'open' }); };
`;

// Drops link addresses, images and unnamed wrappers. A clickable one keeps its line.
const tidy = (snapshot: string) =>
  snapshot
    .split('\n')
    .filter(
      (l) =>
        !/^\s*- \/url:/.test(l) &&
        !(/^\s*- '?img\b/.test(l) && !l.includes('[cursor=pointer]')) &&
        !/^\s*- (generic|group)( \[active\])?( \[ref=\w+\])?:?$/.test(l),
    )
    .join('\n');

// What the control is called in the snapshot: its name or text, else the text inside it.
function label(snapshot: string, ref: string): string {
  const lines = snapshot.split('\n');
  const at = lines.findIndex((l) => l.includes(`[ref=${ref}]`));
  if (at < 0) throw new Error(`no control ${ref} on the last page view`);
  const depth = (l: string) => l.search(/\S/);
  const own = lines[at]!.replace(/^\s*- '?\w+/, '').replace(/\[[^\]"]*\]|[':]/g, '').trim();
  if (own) return own;
  let end = at + 1;
  while (end < lines.length && depth(lines[end]!) > depth(lines[at]!)) end++;
  return lines.slice(at + 1, end).join(' ');
}

export async function openBrowser(site: string) {
  const labels = (url: URL) => url.hostname.split('.').slice(-2).join('.');
  // shortcut: the last two labels are too loose for co.uk-style domains; use a public-suffix list then.
  const home = labels(new URL(site));
  const onSite = (address: string) => {
    const url = URL.parse(address);
    return !!url && /^https?:$/.test(url.protocol) && labels(url) === home;
  };

  // Playwright passes our whole environment, API keys included, unless told otherwise.
  const browser = await chromium.launch({ env: { HOME: process.env.HOME ?? '', PATH: process.env.PATH ?? '' } });
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  await context.addInitScript(INIT);
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  await context.route('**/*', (route) => {
    const request = route.request();
    let top = request.isNavigationRequest();
    try {
      top &&= !request.frame().parentFrame();
    } catch {
      // A new window's first request has no frame yet; it is a top-level one.
    }
    const read = ['GET', 'HEAD', 'OPTIONS'].includes(request.method());
    // 'aborted' leaves the current page on screen instead of an error page.
    return read && (!top || onSite(request.url())) ? route.continue() : route.abort('aborted');
  });
  const page = await context.newPage();
  context.on('page', (popup) => void popup.close().catch(() => {}));

  let snapshot = '';
  let rest = '';

  // Redirects are only seen at their first address, so where the page ended up is checked too.
  const checkSite = async () => {
    const url = page.url();
    if (url === 'about:blank' || onSite(url)) return;
    snapshot = rest = '';
    await page.goto('about:blank');
    throw new Error('refused: that leads off the product site');
  };

  const settle = async () => {
    await page.waitForTimeout(500);
    // Some pages never go idle, so the wait is short.
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  };

  const more = async () => {
    if (rest.length <= CHUNK) {
      const last = rest;
      rest = '';
      return last;
    }
    const cut = rest.lastIndexOf('\n', CHUNK);
    const end = cut > 0 ? cut : CHUNK;
    const chunk = rest.slice(0, end);
    rest = rest.slice(end);
    return `${chunk}\n(more below: call more)`;
  };

  const look = async () => {
    await checkSite();
    snapshot = rest = tidy(await page.ariaSnapshot({ mode: 'ai' }));
    await checkSite();
    return more();
  };

  const act = async (action: () => Promise<unknown>) => {
    await action();
    await settle();
    return look();
  };

  return {
    look,
    more,
    url: () => page.url(),
    async open(url: string) {
      if (!onSite(url)) throw new Error(`refused: only http(s) pages of the product site can be opened, not ${url}`);
      return act(() => page.goto(url));
    },
    async click(ref: string) {
      const name = label(snapshot, ref);
      if (FINAL_ACTION.test(name)) throw new Error(`refused: ${ref} looks like a final action`);
      return act(() => page.locator(`aria-ref=${ref}`).click({ timeout: 5000 }));
    },
    async type(ref: string, text: string) {
      if (EMAIL.test(text) || PHONE.test(text)) throw new Error('refused: no email addresses or phone numbers');
      return act(() => page.locator(`aria-ref=${ref}`).fill(text, { timeout: 5000 }));
    },
    async screenshot() {
      await checkSite();
      return page.screenshot({ type: 'jpeg', quality: 60 });
    },
    close: () => browser.close(),
  };
}
