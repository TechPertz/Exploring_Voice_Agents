import { loadMemory, type Memory } from './memory.ts';
import { CALL_MAX_PRICE, CALL_MODEL } from './models.ts';
import { type Message, chat } from './openrouter.ts';
import { instructions } from './prompt.ts';

export async function answer(memory: Memory, history: Message[], send: typeof chat = chat): Promise<string> {
  const messages: Message[] = [{ role: 'system', content: instructions(memory) }, ...history];
  const { message } = await send(CALL_MODEL, messages, CALL_MAX_PRICE);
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
