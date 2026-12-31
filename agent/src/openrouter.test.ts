import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type Message, type Tool, chat } from './openrouter.ts';

// No network: global fetch is replaced, and replies are real Response objects in OpenRouter's shape.
const fetchMock = vi.fn<typeof fetch>();
// chat() logs what it spends; each test has its own ledger, so the real one is never written.
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zz-openrouter-'));
  vi.stubEnv('SPEND_LEDGER', join(dir, 'spend.jsonl'));
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const PRICE = { prompt: 0.2, completion: 0.8 };
const ASK: Message[] = [{ role: 'user', content: 'What is Zorbdesk?' }];
const USAGE = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, cost: 0.000123 };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const completion = (message: object, usage?: object) => ({
  id: 'gen-1',
  object: 'chat.completion',
  created: 1_797_400_000,
  model: 'fake/model',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
  ...(usage && { usage }),
});
const ok = (content = 'A help desk.', usage: object | undefined = USAGE) => json(completion({ content }, usage));
const fail = (status: number, message: string) => json({ error: { code: status, message } }, status);

// The replies are handed out in order; a fresh Response each time, because a body can be read once.
const reply = (...replies: (() => Response)[]) => {
  for (const r of replies) fetchMock.mockImplementationOnce(async () => r());
  fetchMock.mockImplementation(async () => {
    throw new Error('more requests than the test expected');
  });
};

// Whatever form fetch was called in, read it back as the request the server would get.
const sent = async (i = 0) => {
  const [input, init] = fetchMock.mock.calls[i]!;
  const req = new Request(input, init);
  return { req, body: (await req.json()) as Record<string, any> };
};

describe('request carries max_price, require_parameters and tools', () => {
  const tools: Tool[] = [
    {
      type: 'function',
      function: {
        name: 'open',
        description: 'Open a page',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
    },
  ];
  const call = { id: 'call_1', type: 'function' as const, function: { name: 'open', arguments: '{"url":"https://zorbdesk.example/"}' } };

  test('with tools and a tool exchange in the history', async () => {
    const history: Message[] = [
      { role: 'system', content: 'Learn the product.' },
      { role: 'user', content: 'Start.' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Zorbdesk home' },
    ];
    reply(() => ok());

    await chat('fake/model', history, PRICE, tools);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { req, body } = await sent();
    expect(req.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(req.method).toBe('POST');
    expect(req.headers.get('authorization')).toBe('Bearer sk-or-test');
    expect(req.headers.get('content-type')).toContain('application/json');
    expect(body.model).toBe('fake/model');
    expect(body.messages).toEqual(history);
    expect(body.tools).toEqual(tools);
    expect(body.provider.require_parameters).toBe(true);
    // The API takes a price per million tokens as a number or a numeric string.
    expect(Number(body.provider.max_price.prompt)).toBe(0.2);
    expect(Number(body.provider.max_price.completion)).toBe(0.8);
  });

  test("without tools none are sent, and the caller's ceiling is used", async () => {
    reply(() => ok());

    await chat('openai/gpt-4.1-mini', ASK, { prompt: 0.4, completion: 1.6 });

    const { body } = await sent();
    expect(body.model).toBe('openai/gpt-4.1-mini');
    expect(body).not.toHaveProperty('tools');
    expect(body.provider.require_parameters).toBe(true);
    expect(Number(body.provider.max_price.prompt)).toBe(0.4);
    expect(Number(body.provider.max_price.completion)).toBe(1.6);
  });

  test("returns the model's text", async () => {
    reply(() => ok('A help desk.'));

    const { message } = await chat('fake/model', ASK, PRICE);

    expect(message).toMatchObject({ role: 'assistant', content: 'A help desk.' });
  });

  test('a tool call with no text is a reply, not an empty one', async () => {
    reply(() => json(completion({ content: null, refusal: null, tool_calls: [call] }, USAGE)));

    const { message } = await chat('fake/model', ASK, PRICE, tools);

    expect(message).toMatchObject({ role: 'assistant', tool_calls: [call] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("HTTP error and empty reply throw with the server's message", () => {
  test.each([
    [400, 'tools.0.function.name: invalid characters'],
    [401, 'No auth credentials found'],
    [404, 'No endpoints found that can handle the requested parameters.'],
  ])('HTTP %i', async (status, text) => {
    reply(() => fail(status, text));

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow(text);
  });

  test('an error page that is not JSON keeps its text', async () => {
    const gateway = () => new Response('upstream connect error', { status: 502 });
    reply(gateway, gateway);

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow('upstream connect error');
  });

  test('HTTP 200 that carries an error instead of a choice', async () => {
    const broken = () => json({ error: { code: 502, message: 'Provider returned error' } });
    reply(broken, broken);

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow('Provider returned error');
  });

  test.each<[string, object]>([
    ['no choices', { ...completion({}, USAGE), choices: [] }],
    ['null content', completion({ content: null }, USAGE)],
    ['empty text', completion({ content: '' }, USAGE)],
  ])('a reply with %s', async (_, body) => {
    reply(() => json(body), () => json(body));

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow(/empty/i);
  });
});

describe('one retry on 429, 5xx and empty reply, not on 400', () => {
  const retried: [string, () => Response][] = [
    ['429', () => fail(429, 'Rate limit exceeded')],
    ['500', () => fail(500, 'Internal Server Error')],
    ['503', () => fail(503, 'No provider available')],
    ['an empty reply', () => json(completion({ content: '' }, USAGE))],
  ];

  test.each(retried)('%s then a good reply succeeds', async (_, first) => {
    reply(first, () => ok('Second try.'));

    const { message } = await chat('fake/model', ASK, PRICE);

    expect(message.content).toBe('Second try.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await sent(1)).body).toEqual((await sent(0)).body);
  });

  test('a second failure is thrown, with its own message, and there is no third request', async () => {
    reply(
      () => fail(429, 'Rate limit exceeded'),
      () => fail(503, 'No provider available'),
      () => ok('Too late.'),
    );

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow('No provider available');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('400 is not retried', async () => {
    reply(
      () => fail(400, 'Invalid request parameters'),
      () => ok('Should not be asked.'),
    );

    await expect(chat('fake/model', ASK, PRICE)).rejects.toThrow('Invalid request parameters');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('costUsd from usage, and from tokens times the ceiling when absent', () => {
  // 1000 prompt tokens at $0.20 and 500 completion tokens at $0.80, both per million.
  const AT_CEILING = 0.0006;

  test('the cost in usage wins', async () => {
    reply(() => ok('Hi.', USAGE));

    expect((await chat('fake/model', ASK, PRICE)).costUsd).toBe(0.000123);
  });

  test('a cost of zero is a cost, not a missing one', async () => {
    reply(() => ok('Hi.', { ...USAGE, cost: 0 }));

    expect((await chat('fake/model', ASK, PRICE)).costUsd).toBe(0);
  });

  test.each<[string, object]>([
    ['left out', { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }],
    ['null', { ...USAGE, cost: null }],
  ])('cost %s', async (_, usage) => {
    reply(() => ok('Hi.', usage));

    expect((await chat('fake/model', ASK, PRICE)).costUsd).toBeCloseTo(AT_CEILING, 10);
  });
});

describe('a hanging request is aborted after the timeout and retried once', () => {
  const TIMEOUT_MS = 120_000;

  beforeEach(() => {
    vi.useFakeTimers();
    // Node's AbortSignal.timeout runs on an internal timer that fake timers do not reach, so it is
    // rebuilt on setTimeout, aborting with the same TimeoutError as the real one.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  type Fetch = (...args: Parameters<typeof fetch>) => Promise<Response>;

  // As the real fetch does: no reply, and a rejection with the signal's reason only if it is aborted.
  const hangs: Fetch = (_, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason));
    });
  // The status line and headers arrive, then the body stalls; aborting the request errors the body.
  const stalls: Fetch = async (_, init) => {
    const signal = init?.signal;
    const stream = new ReadableStream({
      start(controller) {
        signal?.addEventListener('abort', () => controller.error(signal.reason));
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const script = (...steps: Fetch[]) => {
    for (const step of steps) fetchMock.mockImplementationOnce(step);
    fetchMock.mockImplementation(async () => {
      throw new Error('more requests than the test expected');
    });
  };
  const signalOf = (i: number) => fetchMock.mock.calls[i]![1]!.signal!;

  test.each<[string, Fetch]>([
    ['no reply at all', hangs],
    ['a body that never finishes', stalls],
  ])('%s: aborted at 120 s, not before, and the second try succeeds', async (_, first) => {
    script(first, async () => ok('Second try.'));

    const result = chat('fake/model', ASK, PRICE);
    result.catch(() => {}); // awaited below; this only stops an early rejection being reported as unhandled

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signalOf(0)?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signalOf(0).aborted).toBe(true);
    // Each request has its own time limit; the retry does not start out aborted.
    expect(signalOf(1).aborted).toBe(false);
    expect((await result).message.content).toBe('Second try.');
    expect((await sent(1)).body).toEqual((await sent(0)).body);
  });

  test('a second timeout is thrown, and there is no third request', async () => {
    script(hangs, hangs, async () => ok('Too late.'));

    const result = chat('fake/model', ASK, PRICE);
    const rejected = result.catch((error: Error) => error);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);

    expect(await rejected).toHaveProperty('message', expect.stringMatching(/time(d )?out/i));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a timeout after a 5xx is the second failure, so it is not retried again', async () => {
    script(async () => fail(503, 'No provider available'), hangs, async () => ok('Too late.'));

    const result = chat('fake/model', ASK, PRICE);
    const rejected = result.catch((error: Error) => error);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signalOf(1)?.aborted).toBe(true);

    expect(await rejected).toHaveProperty('message', expect.stringMatching(/time(d )?out/i));
  });
});

describe('each paid reply is one line in the spend ledger', () => {
  const logged = () => {
    try {
      return readFileSync(join(dir, 'spend.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const line = (model: string, costUsd: number) => ({
    at: expect.any(String),
    script: basename(process.argv[1]!),
    model,
    costUsd,
  });

  test('written as the reply arrives, so a run killed later loses at most one request', async () => {
    let onDiskAtSecondRequest: unknown[] = [];
    reply(
      () => ok(),
      () => {
        onDiskAtSecondRequest = logged();
        return ok('Hi.', { ...USAGE, cost: 0.002 });
      },
    );
    const before = Date.now();

    await chat('fake/model', ASK, PRICE);
    await chat('fake/judge', ASK, PRICE);

    expect(onDiskAtSecondRequest).toEqual([line('fake/model', 0.000123)]);
    expect(logged()).toEqual([line('fake/model', 0.000123), line('fake/judge', 0.002)]);
    expect(Date.parse(logged()[0].at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(logged()[0].at)).toBeLessThanOrEqual(Date.now());
  });

  test('with no cost in usage, the line has the cost at the ceiling price', async () => {
    reply(() => ok('Hi.', { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }));

    await chat('fake/model', ASK, PRICE);

    expect(logged()).toEqual([line('fake/model', expect.closeTo(0.0006, 10))]);
  });

  test('a refused request costs nothing and has no line; an empty reply that was billed has one', async () => {
    reply(
      () => fail(429, 'Rate limit exceeded'),
      () => ok('After the 429.'),
      () => json(completion({ content: '' }, { ...USAGE, cost: 0.004 })),
      () => ok('After the empty one.'),
    );

    await chat('fake/model', ASK, PRICE);
    await chat('fake/model', ASK, PRICE);

    expect(logged()).toEqual([line('fake/model', 0.000123), line('fake/model', 0.004), line('fake/model', 0.000123)]);
  });
});

describe("the call's extra body goes into the request, and only when it is given", () => {
  const EXTRA = { reasoning: { effort: 'none' }, provider: { sort: 'latency', max_price: PRICE }, max_tokens: 300 };

  test('it is merged into the body, its provider in place of the default one, on the retry too', async () => {
    reply(
      () => fail(429, 'Rate limit exceeded'),
      () => ok(),
    );

    await chat('fake/model', ASK, PRICE, undefined, EXTRA);

    const want = { model: 'fake/model', messages: ASK, ...EXTRA };
    expect((await sent(0)).body).toEqual(want);
    expect((await sent(1)).body).toEqual(want);
  });

  // Learner and judge requests: no extra body, so the body is what it was, also after a call that had one.
  test('without it the body has no reasoning, max_tokens or provider sort', async () => {
    reply(
      () => ok(),
      () => ok(),
    );

    await chat('fake/model', ASK, PRICE, undefined, EXTRA);
    await chat('fake/judge', ASK, PRICE);

    expect((await sent(1)).body).toEqual({
      model: 'fake/judge',
      messages: ASK,
      provider: { max_price: PRICE, require_parameters: true },
    });
  });
});

// Without a limit of its own a reply could run past what was reserved for it.
describe('a request with no max_tokens of its own sends 8000', () => {
  test.each<[string, object | undefined]>([
    ['with no extra body', undefined],
    ['with an extra body that sets other fields only', { reasoning: { effort: 'none' } }],
  ])('%s, on the retry too', async (_, extra) => {
    reply(
      () => fail(429, 'Rate limit exceeded'),
      () => ok(),
    );

    await chat('fake/model', ASK, PRICE, undefined, extra);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await sent(0)).body.max_tokens).toBe(8000);
    expect((await sent(1)).body.max_tokens).toBe(8000);
  });

  test('its own max_tokens still wins, and the next request without one is back to 8000', async () => {
    reply(
      () => ok(),
      () => ok(),
    );

    await chat('fake/model', ASK, PRICE, undefined, { max_tokens: 300 });
    await chat('fake/judge', ASK, PRICE);

    expect((await sent(0)).body.max_tokens).toBe(300);
    expect((await sent(1)).body.max_tokens).toBe(8000);
  });
});

// AC19. The requests are about the size of a learning step late in a run: some 20,000 prompt tokens.
describe('SPEND_CAP_USD holds when paid requests run in parallel', () => {
  const DOLLAR = { prompt: 1, completion: 1 }; // per million tokens
  const LONG: Message[] = [{ role: 'user', content: 'Zorbdesk keeps grumbles on the Gronk shelf. '.repeat(1800) }];
  // 20,000 prompt and 1,000 completion tokens at those prices: $0.021.
  const BILL = { prompt_tokens: 20_000, completion_tokens: 1000, total_tokens: 21_000, cost: 0.021 };

  beforeEach(() => vi.stubEnv('SPEND_CAP_USD', undefined)); // the default, $3

  const ledgerPath = () => join(dir, 'spend.jsonl');
  const spend = (costUsd: number) =>
    writeFileSync(ledgerPath(), `${JSON.stringify({ at: '2026-12-26T09:00:00.000Z', script: 'learn.ts', model: 'fake/model', costUsd })}\n`);
  const total = () =>
    readFileSync(ledgerPath(), 'utf8')
      .split('\n')
      .filter(Boolean)
      .reduce((sum, l) => sum + (JSON.parse(l).costUsd as number), 0);

  test('parallel requests against a nearly spent ledger never take the total past the cap', async () => {
    spend(2.85); // 12 requests at $0.021 would end at $3.10
    // No reply arrives until every request has been started, so all that are sent are in flight together.
    const held: (() => void)[] = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => held.push(() => resolve(ok('A help desk.', BILL)))));

    const started = Array.from({ length: 12 }, (_, i) => chat(i % 2 ? 'fake/judge' : 'fake/model', LONG, DOLLAR));
    const settled = Promise.allSettled(started);
    await new Promise((resolve) => setTimeout(resolve, 20));
    held.forEach((release) => release());
    const results = await settled;

    expect(total()).toBeLessThanOrEqual(3);
    const sentCount = fetchMock.mock.calls.length;
    expect(sentCount).toBeGreaterThanOrEqual(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(sentCount);
    const refused = results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error).message] : []));
    expect(refused).toHaveLength(12 - sentCount);
    for (const message of refused) expect(message).toMatch(/cap/i);
  });

  test('a request that could pass the cap on its own is not sent', async () => {
    spend(2.999); // $0.001 left, and the prompt alone can cost $0.02
    reply(() => ok('A help desk.', BILL));

    await expect(chat('fake/model', LONG, DOLLAR)).rejects.toThrow(/cap/i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(total()).toBeCloseTo(2.999, 10);
  });

  test('a retry is a new request: not sent once the billed first reply has used up the room', async () => {
    spend(2.85);
    const empty = completion({ content: '' }, { ...BILL, completion_tokens: 120_000, total_tokens: 140_000, cost: 0.14 });
    reply(
      () => json(empty),
      () => ok('Second try.', BILL),
    );

    await expect(chat('fake/model', LONG, DOLLAR)).rejects.toThrow(/cap/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(total()).toBeCloseTo(2.99, 10);
  });

  test('a request that fits is still sent', async () => {
    spend(2.85);
    reply(() => ok('A help desk.', BILL));

    const { message, costUsd } = await chat('fake/model', LONG, DOLLAR);

    expect(message.content).toBe('A help desk.');
    expect(costUsd).toBe(0.021);
    expect(total()).toBeCloseTo(2.871, 10);
  });

  // What a finished request held back is free again, however it ended.
  test.each<[string, () => Promise<Response>]>([
    ['answered', async () => ok('Done.', { ...BILL, cost: 0 })],
    ['refused by the server', async () => fail(400, 'Invalid request parameters')],
    ['never connected', async () => Promise.reject(new TypeError('fetch failed'))],
  ])('a request that fits is still sent after ten that were %s', async (_, earlier) => {
    spend(2.85);
    for (let i = 0; i < 10; i++) fetchMock.mockImplementationOnce(earlier);
    fetchMock.mockImplementationOnce(async () => ok('Still room.', BILL));
    for (let i = 0; i < 10; i++) await chat('fake/model', LONG, DOLLAR).catch(() => {});

    const { message } = await chat('fake/model', LONG, DOLLAR);

    expect(message.content).toBe('Still room.');
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });
});
