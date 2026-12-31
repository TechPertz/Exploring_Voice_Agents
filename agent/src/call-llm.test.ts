import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initializeLogger, llm } from '@livekit/agents';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { callLlm } from './call-llm.ts';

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

let received: { method?: string; path?: string; authorization?: string; body: Record<string, any> }[] = [];
// The server writes the first piece, then waits for this before writing the rest.
let rest: Promise<void> = Promise.resolve();

const server = createServer((req, res) => {
  let text = '';
  req.on('data', (data) => (text += data));
  req.on('end', async () => {
    received.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: JSON.parse(text) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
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
const stream = async (model: string, onText: () => void = () => {}) => {
  const client = callLlm(model);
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
