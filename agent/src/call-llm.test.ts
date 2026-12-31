import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_API_CONNECT_OPTIONS, Tagger, initializeLogger, llm, metrics, voice } from '@livekit/agents';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { callChain, callLlm, callOptions } from './call-llm.ts';
import { CALL_MAX_PRICE, CALL_MODEL, FALLBACK_MODEL } from './models.ts';
import { observeCall } from './telemetry.ts';

initializeLogger({ pretty: false, level: 'silent' });

// No network: a local server answers with OpenRouter's SSE stream, and global fetch sends every request to it.
const PIECES = ['Zorbdesk ', 'is a ', 'help desk.'];
const chunk = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({
    id: 'gen-1',
    object: 'chat.completion.chunk',
    created: 1_797_400_000,
    model: 'fake/model',
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;

let received: { method?: string; path?: string; authorization?: string; body: Record<string, any>; hungUp?: boolean }[] = [];
// A model listed here is answered by its own script instead, for slow and stalled replies.
let scripts: Record<string, (res: ServerResponse) => void> = {};
// The server writes the first piece, then waits for this before writing the rest.
let rest: Promise<void> = Promise.resolve();

const server = createServer((req, res) => {
  let text = '';
  req.on('data', (data) => (text += data));
  req.on('end', async () => {
    const entry: (typeof received)[number] = { method: req.method, path: req.url, authorization: req.headers.authorization, body: JSON.parse(text) };
    received.push(entry);
    res.on('close', () => (entry.hungUp = !res.writableEnded)); // true: the caller gave up on an unfinished reply
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const script = scripts[entry.body.model];
    if (script) return script(res);
    res.write(chunk({ role: 'assistant', content: PIECES[0] }));
    await rest;
    for (const content of PIECES.slice(1)) res.write(chunk({ content }));
    res.write(chunk({}, 'stop'));
    res.end('data: [DONE]\n\n');
  });
});

let local = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const realFetch = globalThis.fetch;
let asked: string[] = [];
beforeEach(() => {
  received = [];
  scripts = {};
  asked = [];
  rest = Promise.resolve();
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
  // The plugin's default key, which must not be the one sent.
  vi.stubEnv('OPENAI_API_KEY', 'sk-openai-wrong');
  // Stubbed before callLlm() runs: the OpenAI SDK takes hold of fetch when the client is built.
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push(url.href);
    return realFetch(local + url.pathname + url.search, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Streams one reply; onText runs as each piece of text reaches the caller.
const stream = async (model: string, onText: () => void = () => {}, sessionId?: string) => {
  const client = callLlm(model, sessionId);
  const errors: unknown[] = [];
  client.on('error', (event) => errors.push(event.error));
  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: 'user', content: 'What is Zorbdesk?' });

  const texts: string[] = [];
  const connOptions = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 3000 };
  for await (const { delta } of client.chat({ chatCtx, connOptions })) {
    if (!delta?.content) continue;
    texts.push(delta.content);
    onText();
  }
  expect(errors).toEqual([]);
  return texts;
};

describe('callLlm streams through OpenRouter', () => {
  test('the reply arrives as more than one streamed chunk and joins to the full text', async () => {
    // The rest is sent only after the caller has the first piece, so a reply that is buffered whole never finishes.
    let release!: () => void;
    rest = new Promise<void>((resolve) => (release = resolve));

    const texts = await stream('fake/model', () => release());

    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join('')).toBe('Zorbdesk is a help desk.');
  });

  test('the request goes to /chat/completions with the OpenRouter key, the given model and stream true', async () => {
    await stream('mistralai/mistral-small-2603');

    expect(asked).toEqual(['https://openrouter.ai/api/v1/chat/completions']);
    expect(received).toHaveLength(1);
    const [{ method, path, authorization, body }] = received as [(typeof received)[number]];
    expect(method).toBe('POST');
    expect(path).toBe('/api/v1/chat/completions');
    expect(authorization).toBe('Bearer sk-or-test');
    expect(body.model).toBe('mistralai/mistral-small-2603');
    expect(body.stream).toBe(true);
    expect(body.messages).toMatchObject([{ role: 'user', content: 'What is Zorbdesk?' }]);
  });
});

// Every model here allows reasoning effort 'none' on OpenRouter's model list.
const OPTIONS = { reasoning: { effort: 'none' }, provider: { sort: 'latency', max_price: CALL_MAX_PRICE }, max_tokens: 300 };

describe('the voice request asks OpenRouter for a fast, short, capped reply', () => {
  test.each([CALL_MODEL, FALLBACK_MODEL])('%s: reasoning, provider sort and max_price, max_tokens 300 and session_id', async (model) => {
    await stream(model, undefined, 'demo-f7ac02bd');

    expect(received).toHaveLength(1);
    const { body } = received[0]!;
    expect(body).toMatchObject({ ...OPTIONS, session_id: 'demo-f7ac02bd' });
    expect(body.provider).toEqual(OPTIONS.provider);
    // What the plugin's own options would add must not contradict the above.
    expect([undefined, 'none']).toContain(body.reasoning_effort);
    expect([undefined, 300]).toContain(body.max_completion_tokens);
    expect(body).toMatchObject({ model, stream: true, messages: [{ role: 'user', content: 'What is Zorbdesk?' }] });
  });

  test('with no session id, none is sent', async () => {
    await stream(CALL_MODEL);

    const { body } = received[0]!;
    expect(body).toMatchObject(OPTIONS);
    expect(body).not.toHaveProperty('session_id');
  });

  test('llama is sent to Groq first', async () => {
    await stream('meta-llama/llama-3.3-70b-instruct');

    expect(received[0]!.body.provider).toEqual({ ...OPTIONS.provider, order: ['groq'] });
  });

  test('callOptions builds what the voice request carries', () => {
    expect(callOptions(CALL_MODEL, 'demo-f7ac02bd')).toEqual({ ...OPTIONS, session_id: 'demo-f7ac02bd' });
    expect(callOptions(CALL_MODEL)).toEqual(OPTIONS);
  });
});

const say = (res: ServerResponse, pieces: string[]) => {
  for (const content of pieces) res.write(chunk({ content }));
  res.write(chunk({}, 'stop'));
  res.end('data: [DONE]\n\n');
};
const later = (res: ServerResponse, ms: number, run: () => void) => {
  const timer = setTimeout(run, ms);
  res.on('close', () => clearTimeout(timer));
};

describe('callChain never leaves the call silent on a stalled model', () => {
  let logged: string[] = [];
  const stalls = () => logged.filter((line) => line.includes('"msg":"llm stall"'));

  beforeEach(() => {
    logged = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((line) => (logged.push(String(line)), true));
    initializeLogger({ pretty: false, level: 'info' });
    scripts[FALLBACK_MODEL] = (res) => say(res, ['Fallback ', 'here.']);
  });
  afterEach(() => {
    server.closeAllConnections(); // ends the stalled replies, also those of the adapter's recovery probes
    vi.restoreAllMocks();
    initializeLogger({ pretty: false, level: 'silent' });
  });

  // One turn, asked as AgentSession asks it: with its default connect options (which allow retries).
  const turn = async () => {
    const chain = callChain([CALL_MODEL, FALLBACK_MODEL], 'demo-f7ac02bd');
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'What is Zorbdesk?' });
    const texts: string[] = [];
    const start = performance.now();
    const reply = chain.chat({ chatCtx, connOptions: DEFAULT_API_CONNECT_OPTIONS });
    const hungSilent = setTimeout(() => reply.close(), 8000); // so a missing guard fails on the values, not on a timeout
    for await (const { delta } of reply) {
      if (delta?.content) texts.push(delta.content);
    }
    clearTimeout(hungSilent);
    return { texts, ms: performance.now() - start };
  };
  const requestsTo = (model: string) => received.filter(({ body }) => body.model === model);

  test.each([
    ['nothing', (res: ServerResponse) => res.flushHeaders()],
    // What OpenRouter sends while a provider has not started: SSE comments, no token.
    [
      'only keep-alive comments',
      (res: ServerResponse) => {
        const timer = setInterval(() => res.write(': OPENROUTER PROCESSING\n\n'), 500);
        res.on('close', () => clearInterval(timer));
      },
    ],
  ])(
    'headers then %s: the fallback model answers after about 2 s',
    async (_, stall) => {
      scripts[CALL_MODEL] = stall;

      const { texts, ms } = await turn();

      expect(texts).toEqual(['Fallback ', 'here.']);
      expect(ms).toBeGreaterThan(1800);
      expect(ms).toBeLessThan(3500);
      expect(received[0]!.body.model).toBe(CALL_MODEL);
      expect(requestsTo(FALLBACK_MODEL)).toHaveLength(1);
      expect(requestsTo(FALLBACK_MODEL)[0]!.body).toMatchObject({ ...OPTIONS, session_id: 'demo-f7ac02bd' });
    },
    15_000,
  );

  test('a first token after 1.2 s is waited for: the fallback is never asked', async () => {
    scripts[CALL_MODEL] = (res) => later(res, 1200, () => say(res, PIECES));

    const { texts } = await turn();

    expect(texts).toEqual(PIECES);
    expect(received.map(({ body }) => body.model)).toEqual([CALL_MODEL]);
  }, 15_000);

  test('one chunk then nothing: the reply is aborted after about 4 s and llm stall is logged', async () => {
    scripts[CALL_MODEL] = (res) => res.write(chunk({ role: 'assistant', content: PIECES[0] }));

    const { texts, ms } = await turn();

    // What was already spoken is not followed by a second answer.
    expect(texts).toEqual([PIECES[0]]);
    expect(ms).toBeGreaterThan(3800);
    expect(ms).toBeLessThan(5500);
    expect(requestsTo(FALLBACK_MODEL)).toEqual([]);
    await vi.waitFor(() => expect(received[0]!.hungUp).toBe(true));
    expect(stalls()).toHaveLength(1);
  }, 15_000);

  test('a 3 s pause mid-reply is not a stall: the whole reply arrives', async () => {
    scripts[CALL_MODEL] = (res) => {
      res.write(chunk({ role: 'assistant', content: PIECES[0] }));
      later(res, 3000, () => say(res, PIECES.slice(1)));
    };

    const { texts } = await turn();

    expect(texts).toEqual(PIECES);
    expect(stalls()).toEqual([]);
  }, 15_000);
});

describe("a call's tokens are counted once in the spend ledger", () => {
  const ledger = join(tmpdir(), `zz-spend-chain-${process.pid}.jsonl`);
  beforeEach(() => vi.stubEnv('SPEND_LEDGER', ledger));
  afterEach(() => rmSync(ledger, { force: true }));

  test('one request through callChain reports its tokens once', async () => {
    // OpenRouter's last chunk: no choices, and the request's usage.
    const usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 };
    scripts[CALL_MODEL] = (res) => {
      for (const content of PIECES) res.write(chunk({ content }));
      res.write(chunk({}, 'stop'));
      res.write(`data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', model: 'fake/model', choices: [], usage })}\n\n`);
      res.end('data: [DONE]\n\n');
    };
    const session = new EventEmitter();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    observeCall(session as unknown as voice.AgentSession, logger, new Tagger());

    const chain = callChain([CALL_MODEL, FALLBACK_MODEL], 'demo-f7ac02bd');
    // What AgentSession does with its LLM's metrics: collects them and announces the running totals per model.
    const collector = new metrics.ModelUsageCollector();
    let reported = 0;
    chain.on('metrics_collected', (ev) => {
      reported++;
      collector.collect(ev);
      session.emit(voice.AgentSessionEventTypes.MetricsCollected, { metrics: ev });
      session.emit(voice.AgentSessionEventTypes.SessionUsageUpdated, { usage: { modelUsage: collector.flatten() } });
    });
    const chatCtx = new llm.ChatContext();
    chatCtx.addMessage({ role: 'user', content: 'What is Zorbdesk?' });
    const texts: string[] = [];
    for await (const { delta } of chain.chat({ chatCtx, connOptions: DEFAULT_API_CONNECT_OPTIONS })) {
      if (delta?.content) texts.push(delta.content);
    }
    await vi.waitFor(() => expect(reported).toBeGreaterThan(0));
    session.emit(voice.AgentSessionEventTypes.Close, { reason: 'participant_disconnected', error: null });

    expect(texts).toEqual(PIECES);
    expect(received.map(({ body }) => body.model)).toEqual([CALL_MODEL]);
    const lines = existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const costUsd = (1000 * CALL_MAX_PRICE.prompt + 200 * CALL_MAX_PRICE.completion) / 1e6;
    expect(lines).toEqual([{ at: expect.any(String), script: 'main.ts', model: CALL_MODEL, costUsd: expect.closeTo(costUsd, 10) }]);
  });
});
