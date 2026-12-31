// The call model, served by OpenRouter through the OpenAI plugin (LiveKit's with_openrouter helper is Python only).
import { APIConnectionError, llm, log } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { OpenAI } from 'openai';
import { CALL_MAX_PRICE } from './models.ts';

// What every request to a call model asks for: no thinking, the quickest provider, a short and price-capped reply.
export function callOptions(model: string, sessionId?: string) {
  return {
    reasoning: { effort: 'none' as const }, // every candidate that reasons allows 'none' on OpenRouter's model list
    provider: {
      sort: 'latency' as const,
      max_price: CALL_MAX_PRICE,
      ...(model === 'meta-llama/llama-3.3-70b-instruct' && { order: ['groq'] }),
    },
    max_tokens: 300 as const,
    ...(sessionId && { session_id: sessionId }), // keeps one provider per call, so its cached prompt is reused
  };
}

export function callLlm(model: string, sessionId?: string): openai.LLM {
  const extra = callOptions(model, sessionId);
  // The plugin has no option for extra body fields, so they are merged in as the request goes out.
  const client = new OpenAI({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY ?? '', // never undefined: the SDK would then send OPENAI_API_KEY
    maxRetries: 0,
    fetch: (url, init) => {
      const body = JSON.parse(init!.body as string);
      // The silence check-in follows the agent's own reply, and Claude refuses a request that ends on an assistant turn.
      if (body.messages.at(-1)?.role === 'assistant') body.messages.push({ role: 'user', content: '(silence)' });
      return fetch(url, { ...init, body: JSON.stringify({ ...body, ...extra }) });
    },
  });
  return new openai.LLM({ model, client });
}

const FIRST_TOKEN_MS = 2000;
const STALL_MS = 4000;

// The adapter's attemptTimeout stops counting at the response headers, so the wait for each chunk is timed here.
function guardStalls(client: openai.LLM): openai.LLM {
  const chat = client.chat.bind(client);
  client.chat = (args) => {
    const stream = chat(args);
    const next = stream.next.bind(stream);
    const firstTokenBy = Date.now() + FIRST_TOKEN_MS;
    let replying = false;
    stream.next = async () => {
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            if (replying) log().warn({ model: client.model }, 'llm stall');
            // Not retryable: mid-reply, a retry would speak a second answer after the first words.
            reject(new APIConnectionError({ message: `${client.model} stalled`, options: { retryable: false } }));
            stream.close();
          },
          replying ? STALL_MS : firstTokenBy - Date.now(),
        );
      });
      const result = await Promise.race([next(), stalled]).finally(() => clearTimeout(timer));
      replying ||= !result.done && llm.hasResponse(result.value);
      return result;
    };
    return stream;
  };
  return client;
}

// The call's model and its fallback: no first token in 2 s moves the turn on, and a reply that stops for 4 s is cut off.
export function callChain(models: [string, string], sessionId?: string): llm.LLM {
  const chain = new llm.FallbackAdapter({ llms: models.map((model) => guardStalls(callLlm(model, sessionId))) });
  // The adapter passes on each model's metrics and then emits its own for the same tokens, so its own are dropped.
  // The models' are the ones kept: they also count the adapter's recovery requests.
  const emit = chain.emit.bind(chain);
  chain.emit = (event, ...args) =>
    !(event === 'metrics_collected' && (args[0] as { label?: string }).label === chain.label()) && emit(event, ...args);
  return chain;
}
