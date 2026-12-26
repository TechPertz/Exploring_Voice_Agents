// Times call models on the call prompt and checks their answers: npm run trial:call -- [model...]. Under $0.10.
import { readFileSync } from 'node:fs';
import { TRIAL_CHECKS, plain } from './answer-checks.ts';
import { callOptions } from './call-llm.ts';
import type { Memory } from './memory.ts';
import { CALL_MAX_PRICE } from './models.ts';
import type { Message } from './openrouter.ts';
import { GREETING, instructions } from './prompt.ts';
import { moneyLimit, recordSpend, spendLine, spentUsd } from './spend.ts';

const CANDIDATES = [
  'openai/gpt-5.4-nano',
  'openai/gpt-6-luna',
  'google/gemini-2.5-flash-lite',
  'google/gemini-3.1-flash-lite',
  'anthropic/claude-haiku-5.5',
  'meta-llama/llama-3.3-70b-instruct',
];
const TIMED = 10;
const HISTORY: Message[] = [
  { role: 'user', content: 'Hello.' },
  { role: 'assistant', content: GREETING },
  { role: 'user', content: "I'm new to this." },
  { role: 'assistant', content: "That's fine, we can take it slowly." },
  { role: 'user', content: 'Sounds good.' },
  { role: 'assistant', content: 'What would you like to see first?' },
];

export type Row = { model: string; p50Ms?: number; p90Ms?: number; passed: boolean; error?: string };

// One streamed request, as the call sends it.
async function ask(model: string, memory: Memory, question: string): Promise<{ reply: string; firstMs: number }> {
  const messages: Message[] = [{ role: 'system', content: instructions(memory) }, ...HISTORY, { role: 'user', content: question }];
  const start = performance.now();
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, ...callOptions(model) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${await res.text()}`);
  let reply = '';
  let firstMs: number | undefined;
  let rest = '';
  for await (const text of res.body!.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + text).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data: ') || line.startsWith('data: [DONE]')) continue;
      const data = JSON.parse(line.slice(6));
      if (data.error) throw new Error(`OpenRouter: ${data.error.message}`);
      if (data.usage) {
        const { cost, prompt_tokens = 0, completion_tokens = 0 } = data.usage;
        const atCeiling = (prompt_tokens * CALL_MAX_PRICE.prompt + completion_tokens * CALL_MAX_PRICE.completion) / 1e6;
        recordSpend({ script: 'call-trial.ts', model, costUsd: cost ?? atCeiling });
      }
      const content: string | undefined = data.choices?.[0]?.delta?.content;
      if (!content) continue;
      firstMs ??= performance.now() - start;
      reply += content;
    }
  }
  if (firstMs === undefined) throw new Error('OpenRouter: empty reply');
  return { reply, firstMs };
}

export async function trial(model: string, memory: Memory): Promise<Row> {
  try {
    const times: number[] = [];
    for (let i = 0; i < TIMED; i++) times.push((await ask(model, memory, 'How do I search?')).firstMs);
    times.sort((a, b) => a - b);
    const at = (share: number) => Math.round(times[Math.ceil(share * TIMED) - 1]!);
    let passed = true;
    for (const [question, ok] of TRIAL_CHECKS) {
      const { reply } = await ask(model, memory, question);
      const good = ok(plain(reply));
      passed &&= good;
      if (!good) console.log(`FAIL ${model} "${question}": ${reply}`);
    }
    return { model, p50Ms: at(0.5), p90Ms: at(0.9), passed };
  } catch (error) {
    return { model, passed: false, error: (error as Error).message };
  }
}

// The fastest passing model runs the call; the fastest passing one from another vendor backs it up.
export function pick(rows: Row[]): { call?: string; fallback?: string } {
  const [call, ...others] = rows.filter((r) => r.passed && !r.error).sort((a, b) => a.p50Ms! - b.p50Ms!);
  if (!call) return {};
  const vendor = (row: Row) => row.model.split('/')[0];
  const fallback = others.find((r) => vendor(r) !== vendor(call));
  return { call: call.model, ...(fallback && { fallback: fallback.model }) };
}

async function main(models: string[]) {
  const memory: Memory = JSON.parse(readFileSync(new URL('../test/fixtures/call-memory.json', import.meta.url), 'utf8'));
  const limit = moneyLimit(0.1);
  const before = spentUsd();
  const rows: Row[] = [];
  try {
    for (const model of models.length ? models : CANDIDATES) {
      if (spentUsd() - before >= limit) throw new Error(`money limit of $${limit.toFixed(2)} reached before ${model}`);
      rows.push(await trial(model, memory));
    }
  } finally {
    console.table(rows.map((r) => (r.error ? { model: r.model, passed: 'error', error: r.error.slice(0, 120) } : r)));
    console.log(pick(rows));
    console.log(spendLine());
  }
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv.slice(2)).catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
