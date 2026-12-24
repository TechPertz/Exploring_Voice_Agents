import { loadMemory, type Memory } from './memory.ts';
import { type Message, chat } from './openrouter.ts';
import { instructions } from './prompt.ts';

const MODEL = 'openai/gpt-4.1-mini'; // the model that runs the call
const MAX_PRICE = { prompt: 0.4, completion: 1.6 }; // dollars per million tokens

export async function answer(memory: Memory, history: Message[], send: typeof chat = chat): Promise<string> {
  const messages: Message[] = [{ role: 'system', content: instructions(memory) }, ...history];
  const { message } = await send(MODEL, messages, MAX_PRICE);
  return message.content as string;
}

async function main(name?: string, questions: string[] = []) {
  if (!name || !questions.length) throw new Error('usage: npm run ask -- <name> "<question>" ["<question>" ...]');
  const memory = loadMemory(name);
  const history: Message[] = [];
  for (const question of questions) {
    history.push({ role: 'user', content: question });
    const reply = await answer(memory, history);
    history.push({ role: 'assistant', content: reply });
    console.log(`> ${question}\n${reply}`);
  }
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2], process.argv.slice(3)).catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
