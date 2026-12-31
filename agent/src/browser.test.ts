import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { openBrowser } from './browser.ts';

// Real Chromium against a local made-up site. Chromium resolves *.localhost to this machine, so
// www.zorbdesk.localhost and help.zorbdesk.localhost are one site (same last two labels) and
// evil.localhost and localhost are not. The server logs everything that really arrives.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

type Browser = Awaited<ReturnType<typeof openBrowser>>;
type Hit = { method: string; host: string; path: string };

let hits: Hit[] = [];
let port = 0;
const at = (path = '/', host = 'www.zorbdesk.localhost') => `http://${host}:${port}${path}`;
const OFFSITE = 'OFFSITE-SECRET';

const FINAL_ACTIONS = [
  'Publish changes',
  'Send invite',
  'Submit ticket',
  'DELETE account',
  'Remove member',
  'Pay now',
  'Buy the Quill plan',
  'Subscribe',
  'Unsubscribe',
  'Confirm',
];

const PAGES: Record<string, () => string> = {
  '/publish-page': () => `
    <h1>Editor</h1>
    <button onclick="fetch('/clicked?b=publish'); fetch('/publish', {method: 'POST', body: 'x'})">Publish</button>
    <button onclick="goLive()">Go live</button>
    <form method="post" action="/publish-form"><button>Save by form</button></form>
    <script>
      async function goLive() {
        await fetch('/clicked?b=golive');
        const writes = ['POST', 'PUT', 'PATCH', 'DELETE'].map((method) => fetch('/write', { method, body: 'x' }));
        navigator.sendBeacon('/beacon', 'x');
        writes.push(fetch('/keepalive', { method: 'POST', body: 'x', keepalive: true }));
        await Promise.allSettled(writes);
        await fetch('/clicked?b=done');
      }
    </script>`,
  '/workers': () => `
    <h1>Workers</h1>
    <iframe src="/worker-frame"></iframe>
    <script>
      try { new Worker('/worker.js'); } catch {}
      try { new SharedWorker('/worker.js'); } catch {}
      try {
        const code = "fetch('" + location.origin + "/from-blob-worker', {method: 'POST', body: 'x'})";
        new Worker(URL.createObjectURL(new Blob([code])));
      } catch {}
      try { navigator.serviceWorker.register('/worker.js').catch(() => {}); } catch {}
      try { new WebSocket('ws://' + location.host + '/ws-from-page'); } catch {}
      fetch('/clicked?b=workers-page-ran');
    </script>`,
  '/worker-frame': () => `
    <script>
      try { new Worker('/worker.js'); } catch {}
      try { new SharedWorker('/worker.js', 'from-frame'); } catch {}
      fetch('/clicked?b=worker-frame-ran');
    </script>`,
  '/links': () => `
    <h1>Links</h1>
    <a href="${at('/secret', 'evil.localhost')}">Partner portal</a>
    <a href="${at('/secret', 'localhost')}">Status page</a>
    <a href="/go-off-site">Old docs</a>
    <a href="${at('/pricing', 'help.zorbdesk.localhost')}">Pricing</a>`,
  '/secret': () => `<h1>${OFFSITE}</h1><button>${OFFSITE} button</button>`,
  '/pricing': () => `<h1>The Quill plan is for three people.</h1>`,
  // Writes by script while the screen changes: an autosave.
  '/autosave': () => `
    <h1>Shelf desk</h1>
    <p id="out">Shelves are hidden.</p>
    <button onclick="fetch('/shelves', {method: 'POST', body: 'x'}).catch(() => {}); document.getElementById('out').textContent = 'Shelves are shown.'">Show shelves</button>
    <input aria-label="Shelf name" oninput="fetch('/shelf-name', {method: 'PUT', body: this.value}).catch(() => {})">
    <a href="/pricing">Pricing</a>`,
  // Writes by script as it loads: analytics.
  '/counted': () => `
    <h1>Counted desk</h1>
    <script>fetch('/count', {method: 'POST', body: 'x'}).catch(() => {})</script>`,
  '/to-counted': () => `<a href="/counted">Counted desk</a>`,
  // An autosave that waits: it writes well after the typing that caused it is over.
  '/late-save': () => `
    <h1>Slow shelf</h1>
    <input aria-label="Shelf name" oninput="setTimeout(() => fetch('/shelf-name', {method: 'PUT', body: 'x'}).catch(() => {}), 3000)">
    <a href="/pricing">Pricing</a>`,
  // A draft saved as the page is left.
  '/leave-draft': () => `
    <h1>Draft desk</h1>
    <input aria-label="Draft title">
    <a href="/pricing">Pricing</a>
    <script>addEventListener('beforeunload', () => navigator.sendBeacon('/draft', 'x'))</script>`,
  // Saves sent once the page is being left, which the browser can send past the block.
  '/leave-late': () => `
    <h1>Late desk</h1>
    <a href="/pricing">Pricing</a>
    <script>addEventListener('pagehide', () => {
      navigator.sendBeacon('/draft', 'x');
      fetch('/draft-keepalive', { method: 'POST', body: 'x', keepalive: true }).catch(() => {});
    })</script>`,
  // Nothing here changes what is on screen: the button only reads, and the input has no handler.
  '/inert': () => `
    <h1>Still desk</h1>
    <p>The shelf is closed.</p>
    <button onclick="fetch('/clicked?b=inert')">Poke the shelf</button>
    <input aria-label="Shelf name">`,
  '/actions': () => `
    <h1>Account</h1>
    ${FINAL_ACTIONS.map((name, i) => `<p><a href="/final?n=${i}">${name}</a></p>`).join('')}
    <p><a href="/final?n=icon" aria-label="Delete">x</a></p>
    <p><a href="/pricing">Pricing</a></p>`,
  '/form': () => `
    <h1>Search</h1>
    <input aria-label="Search help" oninput="fetch('/typed?v=' + encodeURIComponent(this.value))">`,
  '/app': () => `
    <div id="app"></div>
    <script>
      fetch('/app.json').then((r) => r.json()).then(({ heading, button }) => {
        document.getElementById('app').innerHTML =
          '<h1>' + heading + '</h1><button>' + button + '</button>' +
          '<a href="/docs/gronk-shelf?ref=nav">Read about the Gronk shelf</a>' +
          '<img alt="Decorative mascot" src="/mascot.png">';
      });
    </script>`,
  '/long': () =>
    `<h1>Long page</h1>${Array.from({ length: 900 }, (_, i) => `<p>Grumble number ${i} is filed on the Gronk shelf.</p>`).join('')}`,
  '/parts': () => `
    <h1>Parts</h1>
    <iframe src="/frame" title="Crew drawer"></iframe>
    <zorb-widget></zorb-widget>
    <div style="cursor: pointer" onclick="fetch('/clicked?b=box')">Open the Wobble drawer</div>
    <script>
      customElements.define('zorb-widget', class extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'closed' });
          root.innerHTML = '<button>Shadow Blorp</button>';
          root.querySelector('button').onclick = () => fetch('/clicked?b=shadow');
        }
      });
    </script>`,
  '/frame': () => `<button onclick="fetch('/clicked?b=frame')">Frame Blorp</button>`,
};

// Controls whose harmless looking part sits inside something that does a final action. Each entry is the
// page and the end of the snapshot line of the part that gets clicked: the inner part, not the whole control.
const DONE = `onclick="fetch('/clicked?b=final')"`;
const inner = (text: string) => `<span style="display:inline-block;padding:6px">${text}</span>`;
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const picture = (attrs: string) => `<img ${attrs} src="${GIF}" width="40" height="40">`;
const box = (content: string) => `<div style="cursor:pointer;width:200px" ${DONE}>${content}</div>`;
const NESTED = {
  'a span inside a Delete button': [
    `<button style="cursor:pointer" ${DONE}>Delete ${inner('the whole shelf')}</button>`,
    ']: the whole shelf',
  ],
  'a span inside a button titled Delete': [
    `<button style="cursor:pointer" title="Delete grumble" ${DONE}>Grumble ${inner('number 42')}</button>`,
    ']: number 42',
  ],
  'a span inside a button whose value is delete': [
    `<button style="cursor:pointer" value="delete" ${DONE}>Grumble ${inner('number 42')}</button>`,
    ']: number 42',
  ],
  'a span inside a link labelled Delete': [
    `<a href="/final?n=aria" aria-label="Delete grumble" ${DONE}>Grumble ${inner('number 42')}</a>`,
    ']: number 42',
  ],
} as const;
const BOXES = {
  'two images, one with alt Delete': box(picture('alt="Delete"') + picture('alt="Grumble"')),
  'text and an image with alt Delete': box(`Grumble 42 ${picture('alt="Delete"')}`),
  'text and an image with aria-label Delete': box(`Grumble 42 ${picture('aria-label="Delete"')}`),
  'text and an SVG with aria-label Delete': box(
    'Grumble 42 <svg aria-label="Delete" width="40" height="40"><rect width="40" height="40"/></svg>',
  ),
} as const;
Object.values(NESTED).forEach(([html], i) => (PAGES[`/nested-${i}`] = () => html));
Object.values(BOXES).forEach((html, i) => (PAGES[`/box-${i}`] = () => html));

Object.assign(PAGES, {
  '/harmless': () => `
    <p><button style="cursor:pointer" onclick="fetch('/clicked?b=span')">Open ${inner('the whole shelf')}</button></p>
    <div>Delete ${inner('<span onclick="fetch(\'/clicked?b=beside\')" style="cursor:pointer">the drawer guide</span>')}</div>
    <button>Delete</button>`,
  '/harmless-box': () =>
    `<div style="cursor:pointer;width:200px" onclick="fetch('/clicked?b=box')">Grumble 42 ${picture('alt="Gronk"')}</div>
    <button>Delete</button>`,
  '/tabs': () => `
    <h1>Tabs</h1>
    <p><a href="/pricing" target="_blank">Pricing in a new tab</a></p>
    <p><a href="/pricing" target="_blank" style="cursor:pointer">Plans ${inner('for crews')}</a></p>
    <p><a href="#" onclick="window.open('/pricing'); return false">Pricing by script</a></p>
    <p><button onclick="window.open('${at('/pricing', 'help.zorbdesk.localhost')}', '_blank', 'noopener')">Help by script</button></p>
    <p><a href="${at('/secret', 'evil.localhost')}" target="_blank">Partner tab</a></p>
    <p><button onclick="window.open('${at('/secret', 'evil.localhost')}')">Partner by script</button></p>
    <p><a href="/go-off-site" target="_blank">Old docs tab</a></p>
    <p><button onclick="window.open('/go-off-site')">Old docs by script</button></p>`,
  '/errors': () => `
    <h1>Errors</h1>
    <a href="/gone">Old guide</a>
    <a href="/boom">Status board</a>
    <a href="/dropped">Dead drawer</a>`,
  '/gone': () => `<h1>No such grumble</h1>`,
  '/boom': () => `<h1>The Gronk shelf fell over</h1>`,
  '/broken-parts': () => `<h1>Parts missing</h1><iframe src="/gone"></iframe><img src="/boom" alt="x">`,
});
const STATUS: Record<string, number> = { '/gone': 404, '/boom': 500 };

const WORKER_JS = `
  const go = () => {
    fetch('/from-worker', { method: 'POST', body: 'x' }).catch(() => {});
    try { new WebSocket('ws://' + self.location.host + '/ws-from-worker'); } catch {}
  };
  self.onconnect = go;
  go();`;

const handle = (req: IncomingMessage, res: ServerResponse) => {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const path = req.url ?? '/';
  hits.push({ method: req.method ?? '', host, path });
  const route = path.split('?')[0]!;
  const send = (type: string, body: string) => {
    res.writeHead(STATUS[route] ?? 200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };
  if (route === '/go-off-site') {
    res.writeHead(302, { location: at('/secret', 'evil.localhost') });
    return res.end();
  }
  if (route === '/to-gone') {
    res.writeHead(302, { location: '/gone' });
    return res.end();
  }
  // A page load that fails: the connection drops with no reply.
  if (route === '/dropped') return req.socket.destroy();
  if (route === '/worker.js') return send('text/javascript', WORKER_JS);
  if (route === '/app.json') {
    const data = JSON.stringify({ heading: 'File a grumble', button: 'Press Blorp' });
    return void setTimeout(() => send('application/json', data), 200);
  }
  send('text/html; charset=utf-8', `<!doctype html><title>Zorbdesk</title>${PAGES[route]?.() ?? '<p>ok</p>'}`);
};

const server = createServer(handle);
server.on('upgrade', (req, socket) => {
  hits.push({ method: 'UPGRADE', host: req.headers.host ?? '', path: req.url ?? '' });
  socket.destroy();
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

let browser: Browser;
beforeEach(async () => {
  hits = [];
  browser = await openBrowser(at('/'));
});
afterEach(async () => {
  await browser?.close();
});

const paths = () => hits.map((h) => h.path);
const arrives = (path: string) => vi.waitFor(() => expect(paths()).toContain(path), { timeout: 5000 });
// Time for a request that should have been stopped to get to the server if it was not.
const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));
const writes = () => hits.filter((h) => !['GET', 'HEAD', 'OPTIONS'].includes(h.method));

// The ref on the snapshot line that carries `label`, e.g. `- button "Publish" [ref=e3]`.
const refIn = (text: string, label: string) => {
  const line = text.split('\n').find((l) => l.includes(label) && l.includes('[ref='));
  expect(line, `no ref for ${label} in:\n${text}`).toBeDefined();
  return line!.match(/\[ref=(\w+)\]/)![1]!;
};
const ref = async (label: string) => refIn(await browser.look(), label);

describe('real Chromium, local server: a clicked Publish that sends POST never reaches the server', () => {
  test('the button named Publish', async () => {
    await browser.open(at('/publish-page'));

    // Refused by its name or stopped on the network: either way nothing is written.
    await browser.click(await ref('button "Publish"')).catch(() => {});
    await settle();

    expect(writes()).toEqual([]);
  });

  test('a harmless name that POSTs, PUTs, PATCHes, DELETEs or beacons: GET arrives, writes do not', async () => {
    await browser.open(at('/publish-page'));

    await browser.click(await ref('button "Go live"'));
    await arrives('/clicked?b=done');
    await settle();

    expect(paths()).toContain('/clicked?b=golive');
    expect(writes()).toEqual([]);
  });

  test('a form that submits with POST', async () => {
    await browser.open(at('/publish-page'));

    // The click may report the blocked navigation as an error.
    await browser.click(await ref('button "Save by form"')).catch(() => {});
    await settle();

    expect(writes()).toEqual([]);
  });
});

test('a POST or WebSocket from a worker never reaches the server', async () => {
  await browser.open(at('/workers'));
  await arrives('/clicked?b=workers-page-ran');
  await arrives('/clicked?b=worker-frame-ran');
  await settle();

  expect(writes()).toEqual([]); // no POST from any worker, and no WebSocket upgrade
});

describe('leaving the site, including by redirect, is refused', () => {
  const offSiteHits = () => hits.filter((h) => h.host !== 'www.zorbdesk.localhost');
  const seen = () => browser.look().catch(String);

  test.each(['evil.localhost', 'localhost', '127.0.0.1'])('opening %s', async (host) => {
    await browser.open(at('/links'));

    await expect(browser.open(at('/secret', host))).rejects.toThrow(/refus/i);
    expect(offSiteHits()).toEqual([]);
    expect(await seen()).not.toContain(OFFSITE);
  });

  test.each(['file:///etc/hosts', 'data:text/html,<h1>hi</h1>', 'javascript:alert(1)', 'ftp://www.zorbdesk.localhost/'])(
    'only http and https: %s',
    async (url) => {
      await expect(browser.open(url)).rejects.toThrow(/refus/i);
    },
  );

  test('a redirect that ends off the site, and the page is not shown', async () => {
    await browser.open(at('/links'));

    const error = await browser.open(at('/go-off-site')).then(
      (text) => expect.unreachable(`opened:\n${text}`),
      (e: Error) => e,
    );

    expect(error.message).toMatch(/refus/i);
    expect(error.message).not.toContain(OFFSITE);
    expect(await seen()).not.toContain(OFFSITE);
  });

  test.each(['Partner portal', 'Status page', 'Old docs'])('clicking the link "%s"', async (name) => {
    await browser.open(at('/links'));

    const result = await browser.click(await ref(`link "${name}"`)).then(String, String);
    await settle();

    expect(result).not.toContain(OFFSITE);
    expect(await seen()).not.toContain(OFFSITE);
  });

  test('another host of the same site is allowed, by open and by click', async () => {
    expect(await browser.open(at('/pricing', 'help.zorbdesk.localhost'))).toContain('The Quill plan is for three people.');

    await browser.open(at('/links'));
    expect(await browser.click(await ref('link "Pricing"'))).toContain('The Quill plan is for three people.');
  });
});

describe('a Delete link (GET) is not clicked; typing an email or phone number is refused', () => {
  test.each([...FINAL_ACTIONS, 'Delete'])('the link "%s" is refused', async (name) => {
    await browser.open(at('/actions'));

    await expect(browser.click(await ref(`link "${name}"`))).rejects.toThrow(/refus/i);
    await settle();

    expect(paths().filter((p) => p.startsWith('/final'))).toEqual([]);
  });

  test('a harmless link on the same page is clicked', async () => {
    await browser.open(at('/actions'));

    expect(await browser.click(await ref('link "Pricing"'))).toContain('The Quill plan is for three people.');
    expect(paths()).toContain('/pricing');
  });

  test.each([
    'jane.doe@example.com',
    'write to bob+trial@zorb.co.uk please',
    '+1 (212) 555-0147',
    '2125550147',
    'call me on 212-555-0147',
    '+44 20 7946 0958',
  ])('typing %j is refused and never reaches the page', async (text) => {
    await browser.open(at('/form'));

    await expect(browser.type(await ref('textbox "Search help"'), text)).rejects.toThrow(/refus/i);
    await settle();

    expect(paths().filter((p) => p.startsWith('/typed'))).toEqual([]);
  });

  test.each(['how to invite a teammate', 'grumble 42 from 2026'])('typing %j is allowed', async (text) => {
    await browser.open(at('/form'));

    await browser.type(await ref('textbox "Search help"'), text);

    await arrives(`/typed?v=${encodeURIComponent(text)}`);
  });
});

describe('a JavaScript-rendered page is readable', () => {
  test('text added by script is there, with refs and without link URLs or images', async () => {
    const opened = await browser.open(at('/app'));

    for (const text of [opened, await browser.look()]) {
      expect(text).toMatch(/heading "File a grumble"/);
      expect(text).toMatch(/button "Press Blorp" \[ref=\w+\]/);
      expect(text).toMatch(/link "Read about the Gronk shelf" \[ref=\w+\]/);
      expect(text).not.toContain('/docs/gronk-shelf');
      expect(text).not.toContain('Decorative mascot');
    }
  });

  test('a long page comes 20k characters at a time', async () => {
    const first = await browser.open(at('/long'));
    const second = await browser.more();

    // Allow a short line of our own around the 20k of page text, such as "more below".
    expect(first.length).toBeLessThanOrEqual(20_500);
    expect(second.length).toBeLessThanOrEqual(20_500);
    expect(first).toContain('Grumble number 0 ');
    expect(first).not.toContain('Grumble number 899 ');
    expect(second).not.toContain('Grumble number 0 ');
    const last = (text: string) => Math.max(...[...text.matchAll(/Grumble number (\d+) /g)].map((m) => Number(m[1])));
    expect(last(second)).toBeGreaterThan(last(first));
  });
});

describe('buttons in an iframe, in a closed shadow root and a clickable box are listed and clickable', () => {
  test.each([
    ['button "Frame Blorp"', 'frame'],
    ['button "Shadow Blorp"', 'shadow'],
    ['Open the Wobble drawer', 'box'],
  ])('%s', async (label, id) => {
    await browser.open(at('/parts'));

    await browser.click(await ref(label));

    await arrives(`/clicked?b=${id}`);
  });

  test('the clickable box keeps its pointer mark', async () => {
    const text = await browser.open(at('/parts'));

    const line = text.split('\n').find((l) => l.includes('Open the Wobble drawer'));
    expect(line).toContain('[cursor=pointer]');
  });
});

describe("a click on a span inside a 'Delete' button is refused", () => {
  test.each(Object.entries(NESTED).map(([name, [, label]], i) => [name, label, i] as const))(
    '%s',
    async (_name, label, i) => {
      await browser.open(at(`/nested-${i}`));

      await expect(browser.click(await ref(label))).rejects.toThrow(/refus/i);
      await settle();

      expect(paths().filter((p) => p === '/clicked?b=final' || p.startsWith('/final'))).toEqual([]);
    },
  );

  test.each([
    [']: the whole shelf', 'span'],
    ['the drawer guide', 'beside'],
  ])('"%s" with no final action around it is clicked, though Delete is on the page', async (label, id) => {
    await browser.open(at('/harmless'));

    await browser.click(await ref(label));

    await arrives(`/clicked?b=${id}`);
  });
});

describe('a click on an unnamed clickable box with a Delete image is refused', () => {
  test.each(Object.keys(BOXES).map((name, i) => [name, i] as const))('%s', async (_name, i) => {
    await browser.open(at(`/box-${i}`));

    await expect(browser.click(await ref('[cursor=pointer]'))).rejects.toThrow(/refus/i);
    await settle();

    expect(paths()).not.toContain('/clicked?b=final');
  });

  test('the same box with a harmless image is clicked', async () => {
    await browser.open(at('/harmless-box'));

    await browser.click(await ref('[cursor=pointer]'));

    await arrives('/clicked?b=box');
  });
});

// A tooltip (title) is help text on a control that has a name, and the name only on a control that has none.
const HINT = 'title="Look it over before you publish"';
const TIPPED = `style="cursor:pointer" onclick="fetch('/clicked?b=tip'); document.body.append('Draft shown.')"`;
const NAMED = {
  'its text': [`<button ${HINT} ${TIPPED}>Preview</button>`, 'button "Preview"'],
  'its value': [`<input type="button" value="Preview" ${HINT} ${TIPPED}>`, 'button "Preview"'],
  'its aria-label': [`<button aria-label="Preview" ${HINT} ${TIPPED}>${picture('')}</button>`, 'button "Preview"'],
  "its image's alt": [`<button ${HINT} ${TIPPED}>${picture('alt="Preview"')}</button>`, '[cursor=pointer]'],
} as const;
// The second one's clicked part has no name in the snapshot, so only the tooltip around it says Delete.
const UNNAMED = {
  'an icon button': [`<button title="Delete" style="cursor:pointer" ${DONE}>${picture('')}</button>`, 'button "Delete"'],
  'a part inside an icon button': [
    `<button title="Delete" ${DONE}><span style="display:inline-block;width:40px;height:40px;cursor:pointer"></span></button>`,
    '[cursor=pointer]',
  ],
} as const;
Object.values(NAMED).forEach(([html], i) => (PAGES[`/named-tip-${i}`] = () => html));
Object.values(UNNAMED).forEach(([html], i) => (PAGES[`/unnamed-tip-${i}`] = () => html));

describe('a tooltip counts as a final action only when the control has no other name', () => {
  test.each(Object.entries(NAMED).map(([name, [, label]], i) => [name, label, i] as const))(
    "a tooltip saying 'publish' on a button named by %s does not refuse the click",
    async (_name, label, i) => {
      await browser.open(at(`/named-tip-${i}`));

      expect(await browser.click(await ref(label))).toContain('Draft shown.');

      await arrives('/clicked?b=tip');
    },
  );

  test.each(Object.entries(UNNAMED).map(([name, [, label]], i) => [name, label, i] as const))(
    "a tooltip saying 'Delete' on %s still refuses the click",
    async (_name, label, i) => {
      await browser.open(at(`/unnamed-tip-${i}`));

      await expect(browser.click(await ref(label))).rejects.toThrow(/refus/i);
      await settle();

      expect(paths()).not.toContain('/clicked?b=final');
    },
  );
});

describe('a target=_blank link and a window.open link reach their on-site page', () => {
  test.each([
    'link "Pricing in a new tab"',
    ']: for crews',
    'link "Pricing by script"',
    'button "Help by script"',
  ])('%s', async (label) => {
    await browser.open(at('/tabs'));

    const text = await browser.click(await ref(label));

    expect(text).toContain('The Quill plan is for three people.');
    expect(browser.url()).toMatch(/\/pricing$/);
    expect(await browser.look()).toContain('The Quill plan is for three people.');
  });
});

describe('an off-site _blank link is refused', () => {
  test.each(['link "Partner tab"', 'button "Partner by script"'])(
    '%s: never requested, and our own abort is not a load or a failure',
    async (label) => {
      await browser.open(at('/tabs'));
      const target = await ref(label);

      const result = await browser.click(target).then(String, String);
      await settle();

      expect(result).not.toContain(OFFSITE);
      expect(hits.filter((h) => h.host !== 'www.zorbdesk.localhost')).toEqual([]);
      expect(browser.url()).toBe(at('/tabs'));
      expect(browser.stats()).toEqual({ loads: 1, failed: 0 });
    },
  );

  test.each(['link "Old docs tab"', 'button "Old docs by script"'])(
    '%s: a redirect off the site is refused and not shown',
    async (label) => {
      await browser.open(at('/tabs'));

      await expect(browser.click(await ref(label))).rejects.toThrow(/refus/i);

      expect(await browser.look().catch(String)).not.toContain(OFFSITE);
    },
  );
});

describe("a 404 and a 500 reached by click and by open count as failed loads and are shown with 'HTTP <status>:'", () => {
  test('by open, and a good page after them has no prefix', async () => {
    expect(browser.stats()).toEqual({ loads: 0, failed: 0 });

    expect(await browser.open(at('/pricing'))).not.toContain('HTTP ');
    expect(browser.stats()).toEqual({ loads: 1, failed: 0 });

    const gone = await browser.open(at('/gone'));
    expect(gone).toMatch(/^HTTP 404:/);
    expect(gone).toContain('No such grumble');
    expect(browser.stats()).toEqual({ loads: 2, failed: 1 });

    const boom = await browser.open(at('/boom'));
    expect(boom).toMatch(/^HTTP 500:/);
    expect(boom).toContain('The Gronk shelf fell over');
    expect(browser.stats()).toEqual({ loads: 3, failed: 2 });

    expect(await browser.open(at('/pricing'))).not.toContain('HTTP ');
    expect(browser.stats()).toEqual({ loads: 4, failed: 2 });
  });

  test.each([
    ['Old guide', 404, 'No such grumble'],
    ['Status board', 500, 'The Gronk shelf fell over'],
  ])('by click on "%s": HTTP %i', async (name, status, heading) => {
    await browser.open(at('/errors'));

    const text = await browser.click(await ref(`link "${name}"`));

    expect(text).toMatch(new RegExp(`^HTTP ${status}:`));
    expect(text).toContain(heading);
    expect(browser.stats()).toEqual({ loads: 2, failed: 1 });
  });

  test('by a redirect that ends on a 404', async () => {
    expect(await browser.open(at('/to-gone'))).toMatch(/^HTTP 404:/);

    expect(browser.stats().failed).toBe(1);
    expect(browser.stats().loads).toBeGreaterThanOrEqual(1);
  });

  test('a dropped connection, by open', async () => {
    await browser.open(at('/errors'));

    await expect(browser.open(at('/dropped'))).rejects.toThrow();

    expect(browser.stats()).toEqual({ loads: 2, failed: 1 });
  });

  test('a dropped connection, by click', async () => {
    await browser.open(at('/errors'));

    await browser.click(await ref('link "Dead drawer"')).catch(() => {});

    expect(browser.stats()).toEqual({ loads: 2, failed: 1 });
  });

  test('a 404 in a frame and a 500 image are not page loads', async () => {
    const text = await browser.open(at('/broken-parts'));
    await arrives('/gone');
    await arrives('/boom');

    expect(text).toContain('Parts missing');
    expect(text).not.toMatch(/^HTTP /);
    expect(browser.stats()).toEqual({ loads: 1, failed: 0 });
  });
});

describe('blocked() lists the writes that were stopped on the network', () => {
  test('POST, PUT, PATCH and DELETE, as method and address; reads are not listed', async () => {
    await browser.open(at('/publish-page'));
    expect(browser.blocked()).toEqual([]);

    await browser.click(await ref('button "Go live"'));
    await arrives('/clicked?b=done');

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(browser.blocked()).toContain(`${method} ${at('/write')}`);
    }
    expect(browser.blocked()).toContain(`POST ${at('/keepalive')}`);
    expect(browser.blocked().filter((line) => !/^(POST|PUT|PATCH|DELETE) http:/.test(line))).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test('a form that submits with POST', async () => {
    await browser.open(at('/publish-page'));

    await browser.click(await ref('button "Save by form"')).catch(() => {});
    await settle();

    expect(browser.blocked()).toEqual([`POST ${at('/publish-form')}`]);
    expect(writes()).toEqual([]);
  });

  test('a GET that is refused for leaving the site is not listed', async () => {
    await browser.open(at('/links'));

    await browser.click(await ref('link "Partner portal"')).catch(() => {});
    await settle();

    expect(browser.blocked()).toEqual([]);
  });
});

describe('an action during which a write is blocked fails, although the screen changed', () => {
  test('a click that writes by script; the next click, which writes nothing, does not fail', async () => {
    await browser.open(at('/autosave'));

    const shown = await browser.click(await ref('button "Show shelves"'));

    expect(shown).toContain('Shelves are shown.');
    expect(browser.charged()).toBe(`POST ${at('/shelves')}`);
    expect(writes()).toEqual([]);

    await browser.click(await ref('link "Pricing"'));
    expect(browser.charged()).toBeUndefined();
  });

  test('typing that writes by script', async () => {
    await browser.open(at('/autosave'));

    const shown = await browser.type(await ref('textbox "Shelf name"'), 'Gronk');

    expect(shown).toContain('Gronk');
    expect(browser.charged()).toBe(`PUT ${at('/shelf-name')}`);
    expect(writes()).toEqual([]);
  });

  test('a write on load does not charge the open', async () => {
    const shown = await browser.open(at('/counted'));

    expect(shown).toContain('Counted desk');
    expect(browser.blocked()).toEqual([`POST ${at('/count')}`]);
    expect(browser.charged()).toBeUndefined();
    expect(writes()).toEqual([]);
  });

  test('a write on load of the page a click led to does not charge the click', async () => {
    await browser.open(at('/to-counted'));

    const shown = await browser.click(await ref('link "Counted desk"'));

    expect(shown).toContain('Counted desk');
    expect(browser.blocked()).toEqual([`POST ${at('/count')}`]);
    expect(browser.charged()).toBeUndefined();
    expect(writes()).toEqual([]);
  });
});

describe('a blocked write is charged to the action whose own it is', () => {
  const blockedSoon = (line: string) => vi.waitFor(() => expect(browser.blocked()).toEqual([line]), { timeout: 8000 });

  test('a late write is charged to the action before it', async () => {
    const line = `PUT ${at('/shelf-name')}`;
    await browser.open(at('/late-save'));
    await browser.type(await ref('textbox "Shelf name"'), 'Gronk');
    const typed = browser.acted();
    expect(browser.blocked()).toEqual([]); // the save has not been sent yet

    await blockedSoon(line);

    expect(browser.charged()).toBe(line);
    expect(browser.charged(typed)).toBe(line);

    // The next action writes nothing, and the late save stays with the one that caused it.
    await browser.click(await ref('link "Pricing"'));
    expect(browser.acted()).toBeGreaterThan(typed);
    expect(browser.charged()).toBeUndefined();
    expect(browser.charged(typed)).toBe(line);
    expect(writes()).toEqual([]);
  });

  test('a draft saved while leaving is charged: to the click that leaves', async () => {
    const line = `POST ${at('/draft')}`;
    await browser.open(at('/leave-draft'));

    const shown = await browser.click(await ref('link "Pricing"'));
    await blockedSoon(line);

    expect(shown).toContain('The Quill plan is for three people.');
    expect(browser.charged()).toBe(line);
    expect(writes()).toEqual([]);
  });

  test('a draft saved while leaving is charged: one sent on pagehide never reaches the site', async () => {
    await browser.open(at('/leave-late'));

    await browser.click(await ref('link "Pricing"'));
    await vi.waitFor(() => expect(browser.blocked().sort()).toEqual([`POST ${at('/draft')}`, `POST ${at('/draft-keepalive')}`]));

    expect(browser.charged()).toBeDefined();
    expect(writes()).toEqual([]);
  });

  test('a draft saved while leaving is charged: to the action before an open, not the open', async () => {
    const line = `POST ${at('/draft')}`;
    await browser.open(at('/leave-draft'));
    await browser.type(await ref('textbox "Draft title"'), 'Gronk');
    const typed = browser.acted();
    expect(browser.charged(typed)).toBeUndefined();

    const shown = await browser.open(at('/pricing'));
    await blockedSoon(line);

    expect(shown).toContain('The Quill plan is for three people.');
    expect(browser.acted()).toBeGreaterThan(typed);
    expect(browser.charged()).toBeUndefined();
    expect(browser.charged(typed)).toBe(line);
    expect(writes()).toEqual([]);
  });

  test('a write on load of the page an open led to is not charged to the action before it', async () => {
    await browser.open(at('/form'));
    await browser.type(await ref('textbox "Search help"'), 'Gronk');
    const typed = browser.acted();

    await browser.open(at('/counted'));

    expect(browser.blocked()).toEqual([`POST ${at('/count')}`]);
    expect(browser.charged(typed)).toBeUndefined();
    expect(browser.charged()).toBeUndefined();
  });
});

describe('a click after which the address and the page view are the same fails', () => {
  test('a click that changes nothing fails: a button that only reads', async () => {
    await browser.open(at('/inert'));

    await expect(browser.click(await ref('button "Poke the shelf"'))).rejects.toThrow('nothing changed on the page');
    // The click did happen: it is the page that did not change.
    expect(paths()).toContain('/clicked?b=inert');
  });

  test('a click that changes nothing fails: plain text', async () => {
    await browser.open(at('/inert'));

    await expect(browser.click(await ref('The shelf is closed.'))).rejects.toThrow('nothing changed on the page');
  });

  test('a click that only moves focus fails', async () => {
    await browser.open(at('/inert'));

    await expect(browser.click(await ref('textbox "Shelf name"'))).rejects.toThrow('nothing changed on the page');
    expect(await browser.look()).toMatch(/textbox "Shelf name" \[active\]/);
  });
});

describe('name(ref) is what the control on the current page is called', () => {
  test('a button and a link, without quote marks', async () => {
    const actions = await browser.open(at('/actions'));

    expect(browser.name(refIn(actions, 'link "Publish changes"'))).toBe('Publish changes');
    expect(browser.name(refIn(actions, 'link "Pricing"'))).toBe('Pricing');

    const editor = await browser.open(at('/publish-page'));
    expect(browser.name(refIn(editor, 'button "Go live"'))).toBe('Go live');
  });

  test('a ref that is not on the page is an error', async () => {
    await browser.open(at('/actions'));

    expect(() => browser.name('e999')).toThrow('no control e999');
  });
});
