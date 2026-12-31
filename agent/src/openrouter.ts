import { basename } from 'node:path';
import { recordSpend, reserve } from './spend.ts';

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type Tool = { type: 'function'; function: { name: string; description: string; parameters: object } };

// The max_tokens of a request that sets none, so a reply cannot run past what was held for it.
const REPLY_TOKENS = 8000;
// A screenshot is billed by its size in pixels, not by the length of its base64 text.
const IMAGE_TOKENS = 2000;

// maxPrice is in dollars per million tokens.
export async function chat(
  model: string,
  messages: Message[],
  maxPrice: { prompt: number; completion: number },
  tools?: Tool[],
  extra?: object, // more body fields; a `provider` here replaces the default one
): Promise<{ message: Message; costUsd: number }> {
  // This model thinks at length unless told otherwise; `extra` can still say otherwise.
  const reasoning = model === 'openai/gpt-6-luna' ? { effort: 'low' } : undefined;
  const provider = { max_price: maxPrice, require_parameters: true };
  const body = JSON.stringify({ model, messages, tools, provider, reasoning, max_tokens: REPLY_TOKENS, ...extra });
  // What one request can cost at the ceiling, at about 3 characters a token.
  let images = 0;
  const chars = body.replace(/data:image\/[^"]*/g, () => (images++, '')).length;
  const promptTokens = chars / 3 + images * IMAGE_TOKENS;
  const replyTokens = (extra as { max_tokens?: number } | undefined)?.max_tokens ?? REPLY_TOKENS;
  const worstUsd = (promptTokens * maxPrice.prompt + replyTokens * maxPrice.completion) / 1e6;
  for (let attempt = 1; ; attempt++) {
    const release = reserve(worstUsd); // each attempt is a request of its own
    try {
      let res: Response;
      let text: string;
      try {
        res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(120_000),
        });
        text = await res.text();
      } catch (error) {
        if (attempt === 2 || (error as Error).name !== 'TimeoutError') throw error;
        continue;
      }
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        // Gateway error pages are not JSON; their text goes into the error below.
      }
      const message = data?.choices?.[0]?.message;
      const answered = res.ok && (message?.content || message?.tool_calls?.length);
      // An empty reply can be billed too, so it is logged like an answer.
      if (answered || (res.ok && data?.usage)) {
        const { cost, prompt_tokens = 0, completion_tokens = 0 } = data.usage ?? {};
        const atCeiling = (prompt_tokens * maxPrice.prompt + completion_tokens * maxPrice.completion) / 1e6;
        const costUsd: number = cost ?? atCeiling;
        recordSpend({ script: basename(process.argv[1] ?? ''), model, costUsd });
        if (answered) return { message, costUsd };
      }
      // An OK status that gets here is an empty reply.
      const retryable = res.ok || res.status === 429 || res.status >= 500;
      if (attempt === 2 || !retryable) {
        throw new Error(`OpenRouter ${res.status}: ${data?.error?.message ?? (res.ok ? 'empty reply' : text)}`);
      }
    } finally {
      release();
    }
  }
}
