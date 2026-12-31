import { type Request, chromium } from 'playwright';

const CHUNK = 20_000;
const FINAL_ACTION = /\b(publish|send|submit|delete|remove|pay|buy|subscribe|unsubscribe|confirm)\b/i;
// What a click would count as. [onclick] is left out of the second list, so an inner handler cannot hide the
// button or link around it.
const CONTROLS = 'a, button, input, select, summary, label, [role=button], [role=link], [role=menuitem], [role=tab], [role=option]';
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
  // New windows stay in this one, so the site check applies to them. Frames keep theirs, which get closed.
  if (window === window.top) {
    window.addEventListener('click', (e) => {
      for (const el of e.composedPath()) if (el.matches?.('a, area')) el.setAttribute('target', '_self');
    }, true);
    window.open = (url) => { if (url) location.assign(url); return null; };
  }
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
  // Writes stopped here, as 'POST https://...', each with the action it is charged to. A write made by a new page
  // as it loads, or later, is that page's own (onLoad) and charged to nobody.
  const blocked: { line: string; action: number; onLoad: boolean }[] = [];
  let action = 0; // number of the latest open, click or type
  let opening = false; // the latest action is an open, which is never charged
  let arrived = false; // a new page has arrived since the latest action began
  let leaving = ''; // the address that action started on
  const read = (method: string) => ['GET', 'HEAD', 'OPTIONS'].includes(method);
  // What an open leaves behind belongs to the action before it.
  const stop = (method: string, url: string, onLoad: boolean) =>
    blocked.push({ line: `${method} ${url}`, action: opening ? action - 1 : action, onLoad });
  // context.route never sees what a page sends while it is being left (sendBeacon, keepalive fetch); this does.
  // A write the route stops never gets here, so each one that does is a save made while leaving.
  const cdp = await browser.newBrowserCDPSession();
  cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
    const pass = read(request.method);
    if (!pass) stop(request.method, request.url, false);
    void cdp
      .send(pass ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId, errorReason: 'Aborted' })
      .catch(() => {}); // the browser is closing
  });
  await cdp.send('Fetch.enable');
  await context.route('**/*', (route) => {
    const request = route.request();
    let top = request.isNavigationRequest();
    try {
      top &&= !request.frame().parentFrame();
    } catch {
      // A new window's first request has no frame yet; it is a top-level one.
    }
    if (!read(request.method())) {
      // shortcut: a site that sends no Referer can hide a save made while leaving.
      stop(request.method(), request.url(), arrived && request.headers().referer !== leaving);
    }
    // 'aborted' leaves the current page on screen instead of an error page.
    return read(request.method()) && (!top || onSite(request.url())) ? route.continue() : route.abort('aborted');
  });
  const page = await context.newPage();
  context.on('page', (popup) => void popup.close().catch(() => {}));

  let snapshot = '';
  let rest = '';

  // Page loads of the main frame. A redirect counts once, where it ends.
  let loads = 0;
  let failed = 0;
  let status = 0; // of the page on screen
  const isLoad = (request: Request) => request.isNavigationRequest() && request.frame() === page.mainFrame();
  page.on('response', (response) => {
    if (!isLoad(response.request()) || (response.status() >= 300 && response.status() < 400)) return;
    status = response.status();
    arrived = true;
    // Back on the same address, the Referer cannot tell the old page from the new one.
    if (response.url() === leaving) leaving = '';
    loads++;
    if (status >= 400) failed++;
  });
  page.on('requestfailed', (request) => {
    // ERR_ABORTED is our own refusal, or a load that another one replaced.
    if (!isLoad(request) || request.failure()?.errorText === 'net::ERR_ABORTED') return;
    loads++;
    failed++;
  });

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
    const text = await more();
    return status >= 400 ? `HTTP ${status}: ${text}` : text;
  };

  const act = async (run: () => Promise<unknown>, isOpen = false) => {
    action++;
    opening = isOpen;
    arrived = false;
    leaving = page.url().split('#')[0]!;
    await run();
    await settle();
    return look();
  };

  return {
    look,
    more,
    url: () => page.url(),
    title: () => page.title(),
    stats: () => ({ loads, failed }),
    blocked: () => blocked.map((w) => w.line),
    acted: () => action,
    // The first blocked write that is that action's own. It fails the action even if the screen changed: a script
    // write can look like it worked.
    charged: (n = action) => blocked.find((w) => !w.onLoad && w.action === n)?.line,
    name: (ref: string) => label(snapshot, ref).replace(/^"(.*)"$/, '$1'),
    async open(url: string) {
      if (!onSite(url)) throw new Error(`refused: only http(s) pages of the product site can be opened, not ${url}`);
      return act(() => page.goto(url), true);
    },
    async click(ref: string) {
      const name = label(snapshot, ref);
      const target = page.locator(`aria-ref=${ref}`);
      // A click also reaches the controls around the element, so their names count too.
      const around = await target.evaluate(
        (el, controls) =>
          [el.closest(`${controls}, [onclick]`) ?? el, el.closest(controls) ?? el]
            .flatMap((c: any) => {
              const names = [
                c.innerText ?? c.textContent,
                c.value,
                ...[c, ...c.querySelectorAll('img, svg')].flatMap((i) => [i.getAttribute('aria-label'), i.getAttribute('alt')]),
              ];
              // A tooltip is help text on a named control, and the name only on a control that has no other.
              return names.some((n) => n?.trim()) ? names : [c.getAttribute('title')];
            })
            .join('\n'),
        CONTROLS,
        { timeout: 5000 },
      );
      if (FINAL_ACTION.test(name) || FINAL_ACTION.test(around)) {
        throw new Error(`refused: ${ref} looks like a final action`);
      }
      return act(() => target.click({ timeout: 5000 }));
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
