import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

const note = {
  evidence: z.array(z.object({ url: z.string(), quote: z.string() })).min(1).max(12), // a tried task has one per step; the quote check holds a saved note to 3
  scope: z.enum(['page', 'kind of page', 'product']),
};

const Schema = z.object({
  name: z.string(),
  url: z.string(),
  learnedAt: z.string(),
  model: z.string(),
  judge: z.string(),
  summary: z.string(),
  facts: z.array(z.object({ topic: z.string(), text: z.string(), ...note })),
  tasks: z.array(
    z.object({
      title: z.string(),
      steps: z.array(z.string()),
      ...note,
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

function invalid(name: string, cause: unknown): Error {
  const issue = cause instanceof z.ZodError ? cause.issues[0] : undefined;
  const problem = issue ? `${issue.path.join('.') || 'file'}: ${issue.message}` : (cause as Error).message;
  const text = `memory file agent/memory/${name}.json is invalid: ${problem.replace(/\s+/g, ' ')}; fix or delete it`;
  return new Error(text, { cause });
}

export function loadMemory(name: string): Memory {
  const path = file(name);
  try {
    return Schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw invalid(name, cause);
    throw new Error(`no memory for "${name}"; run: npm run learn -- ${name} <url>`, { cause });
  }
}

// How many tasks the file about to be replaced has, whatever its shape. Only a file that is not JSON stops learn.
export function oldTaskCount(name: string): number {
  const path = file(name);
  if (!existsSync(path)) return 0;
  try {
    const old = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(old?.tasks) ? old.tasks.length : 0;
  } catch (cause) {
    throw invalid(name, cause);
  }
}

export function hasMemory(name: string): boolean {
  return existsSync(file(name));
}

// 'partial.json' is a memory with gaps, written for reading only.
export function saveMemory(m: Memory, ext: 'json' | 'partial.json' = 'json'): void {
  const path = file(m.name, ext);
  const tmp = file(m.name, `${ext}.tmp`);
  mkdirSync(DIR, { recursive: true });
  writeFileSync(tmp, JSON.stringify(m, null, 2));
  renameSync(tmp, path);
}

export function backupMemory(name: string): void {
  const path = file(name);
  // A first learn run has nothing to back up.
  if (existsSync(path)) copyFileSync(path, file(name, 'prev.json'));
}

// Empties the last learn run's trace and returns what adds a line to this one's.
export function openTrace(name: string): (line: object) => void {
  const path = file(name, 'trace.jsonl');
  mkdirSync(DIR, { recursive: true });
  writeFileSync(path, '');
  return (line) => appendFileSync(path, `${JSON.stringify(line)}\n`);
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
