import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

const Schema = z.object({
  name: z.string(),
  url: z.string(),
  learnedAt: z.string(),
  model: z.string(),
  summary: z.string(),
  facts: z.array(z.object({ topic: z.string(), text: z.string(), source: z.string() })),
  tasks: z.array(
    z.object({
      title: z.string(),
      steps: z.array(z.string()),
      source: z.string(),
      status: z.enum(['read', 'tried']),
      finalStep: z.string().optional(),
    }),
  ),
  gaps: z.array(z.string()),
});

export type Memory = z.infer<typeof Schema>;

const DIR = new URL('../memory/', import.meta.url);

// The name becomes a file name, so it is checked before any path is built.
function file(name: string, ext = 'json'): URL {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad product name "${name}": use a-z, 0-9 and -`);
  return new URL(`${name}.${ext}`, DIR);
}

export function loadMemory(name: string): Memory {
  const path = file(name);
  try {
    return Schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (cause) {
    throw new Error(`no memory for "${name}"; run: npm run learn -- ${name} <url>`, { cause });
  }
}

export function saveMemory(m: Memory): void {
  const path = file(m.name);
  const tmp = file(m.name, 'json.tmp');
  mkdirSync(DIR, { recursive: true });
  writeFileSync(tmp, JSON.stringify(m, null, 2));
  renameSync(tmp, path);
}

export function backupMemory(name: string): void {
  const path = file(name);
  // A first learn run has nothing to back up.
  if (existsSync(path)) copyFileSync(path, file(name, 'prev.json'));
}

// Spoken aloud, so no sources and no addresses.
export function renderMemory(m: Memory): string {
  const tasks = m.tasks.map((t) => {
    const steps = t.finalStep ? [...t.steps, t.finalStep] : t.steps;
    const mark = t.status === 'read' ? ' (from the help pages, not tried)' : '';
    return [`${t.title}${mark}`, ...steps.map((step, i) => `${i + 1}. ${step}`)].join('\n');
  });
  const facts = m.facts.map((f) => `${f.topic}: ${f.text}`);
  return [m.summary, 'Facts:', ...facts, 'Tasks:', ...tasks].join('\n').replace(/https?:\/\/\S+/g, '');
}
