import { basename } from 'node:path';
import { recordSpend } from './spend.ts';

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type Tool = { type: 'function'; function: { name: string; description: string; parameters: object } };

// maxPrice is in dollars per million tokens.
export async function chat(
  model: string,
  messages: Message[],
  maxPrice: { prompt: number; completion: number },
  tools?: Tool[],
  extra?: object, // more body fields; a `provider` here replaces the default one
): Promise<{ message: Message; costUsd: number }> {
  const body = JSON.stringify({ model, messages, tools, provider: { max_price: maxPrice, require_parameters: true }, ...extra });
  for (let attempt = 1; ; attempt++) {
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
  }
}
