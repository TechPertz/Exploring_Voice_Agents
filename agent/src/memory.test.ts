import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { type Memory, backupMemory, loadMemory, renderMemory, saveMemory } from './memory.ts';

// The real memory folder (agent/memory/), so only names no product would have, removed after each test.
const DIR = new URL('../memory/', import.meta.url);
const hadDir = existsSync(DIR);
const PREFIX = `zz-test-${process.pid}`;
let count = 0;
const newName = () => `${PREFIX}-${++count}`;
const file = (name: string) => new URL(`${name}.json`, DIR);
const prev = (name: string) => new URL(`${name}.prev.json`, DIR);
const filesFor = (name: string) => readdirSync(DIR).filter((f) => f.startsWith(name)).sort();
const put = (name: string, text: string) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(file(name), text);
};

afterEach(() => {
  if (!existsSync(DIR)) return;
  for (const f of readdirSync(DIR)) if (f.toLowerCase().includes(PREFIX)) rmSync(new URL(f, DIR), { force: true });
});
afterAll(() => {
  if (!hadDir && existsSync(DIR) && readdirSync(DIR).length === 0) rmdirSync(DIR);
});

const memory = (name: string, over: Partial<Memory> = {}): Memory => ({
  name,
  url: 'https://www.zorbdesk.example/',
  learnedAt: '2026-12-21T18:09:00.000Z',
  model: 'fake/model',
  summary: 'Zorbdesk is a help desk for small repair shops.',
  facts: [{ topic: 'pricing', text: 'The Quill plan is for three people.', source: 'https://www.zorbdesk.example/pricing' }],
  tasks: [
    {
      title: 'File a grumble',
      steps: ['Open the Gronk shelf', 'Press Blorp'],
      source: 'https://help.zorbdesk.example/grumbles',
      status: 'tried',
      finalStep: 'click "Publish grumble"',
    },
    {
      title: 'Invite a teammate',
      steps: ['Open the Crew drawer', 'Press Wobble'],
      source: 'http://help.zorbdesk.example/crew?tab=2',
      status: 'read',
    },
  ],
  gaps: [],
  ...over,
});

test('save then load returns the same memory', () => {
  const name = newName();
  const m = memory(name, { gaps: ['Is there a phone app?'] });
  saveMemory(m);

  expect(loadMemory(name)).toEqual(m);
  expect(JSON.parse(readFileSync(file(name), 'utf8'))).toEqual(m);
  expect(filesFor(name)).toEqual([`${name}.json`]); // no temp file left behind

  const newer = memory(name, { summary: 'Relearned.', tasks: [] });
  saveMemory(newer);
  expect(loadMemory(name)).toEqual(newer);
  expect(filesFor(name)).toEqual([`${name}.json`]);
});

describe("missing, empty and invalid files throw the 'no memory for' message", () => {
  const noMemory = (name: string) => new Error(`no memory for "${name}"; run: npm run learn -- ${name} <url>`);

  test('missing file', () => {
    const name = newName();
    expect(() => loadMemory(name)).toThrow(noMemory(name));
  });

  test.each<[string, (name: string) => string]>([
    ['an empty file', () => ''],
    ['not JSON', () => '{"name": '],
    ['an empty object', () => '{}'],
    ['JSON null', () => 'null'],
    ['a status that is neither read nor tried', (n) =>
      JSON.stringify(memory(n, { tasks: [{ title: 't', steps: ['s'], source: 'x', status: 'guessed' as 'read' }] }))],
    ['steps that are not a list', (n) =>
      JSON.stringify(memory(n, { tasks: [{ title: 't', steps: 'Press Blorp' as unknown as string[], source: 'x', status: 'read' }] }))],
    ['a fact with no source', (n) =>
      JSON.stringify(memory(n, { facts: [{ topic: 'pricing', text: 'Free.' } as Memory['facts'][number]] }))],
    ['no summary', (n) => JSON.stringify({ ...memory(n), summary: undefined })],
  ])('%s', (_, content) => {
    const name = newName();
    put(name, content(name));
    expect(() => loadMemory(name)).toThrow(noMemory(name));
  });
});

describe('a bad name is refused', () => {
  // A valid memory sits at the path each name points to, so only the name check can refuse it.
  test.each(['Upper', 'under_score', 'dot.ted', 'spa ce'])('%j', (suffix) => {
    const name = `${newName()}-${suffix}`;
    put(name, JSON.stringify(memory(name)));

    expect(() => loadMemory(name)).toThrow();
    expect(() => backupMemory(name)).toThrow();
    expect(existsSync(prev(name))).toBe(false);
    expect(() => saveMemory(memory(name, { summary: 'overwritten' }))).toThrow();
    expect(JSON.parse(readFileSync(file(name), 'utf8'))).toEqual(memory(name));
  });

  test('a name that would leave the memory folder writes nothing', () => {
    const escaped = newName();
    const outside = new URL(`../${escaped}.json`, DIR);
    mkdirSync(DIR, { recursive: true });
    try {
      expect(() => saveMemory(memory(`../${escaped}`))).toThrow();
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  test('an empty name', () => {
    expect(() => saveMemory(memory(''))).toThrow();
    expect(existsSync(file(''))).toBe(false);
  });
});

test('backupMemory keeps the previous copy', () => {
  const name = newName();
  const first = memory(name, { summary: 'First learn, corrected by hand.' });
  const second = memory(name, { summary: 'Second learn.' });
  saveMemory(first);
  backupMemory(name);
  saveMemory(second);

  expect(JSON.parse(readFileSync(prev(name), 'utf8'))).toEqual(first);
  expect(loadMemory(name)).toEqual(second);

  // The next run's backup replaces the older one: only one previous version is kept.
  backupMemory(name);
  expect(JSON.parse(readFileSync(prev(name), 'utf8'))).toEqual(second);
  expect(loadMemory(name)).toEqual(second); // a copy, not a move
  expect(filesFor(name)).toEqual([`${name}.json`, `${name}.prev.json`]);
});

describe('renderMemory has no URLs, speaks finalStep last and marks read tasks', () => {
  const MARK = 'from the help pages, not tried';
  const m = memory('zorbdesk');
  const [tried, read] = m.tasks;

  test('carries the summary, facts, task titles and steps, and no URLs', () => {
    const text = renderMemory(m);

    for (const part of [m.summary, m.facts[0].text, tried.title, ...tried.steps, read.title, ...read.steps]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toContain('zorbdesk.example');
    expect(text).not.toContain('undefined');
  });

  test("finalStep comes after that task's steps and before the next task", () => {
    const text = renderMemory(m);
    const at = [tried.steps[0], tried.steps[1], tried.finalStep!, read.title].map((s) => text.indexOf(s));

    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(text.split(tried.finalStep!)).toHaveLength(2); // said once
  });

  test('only read tasks are marked as not tried', () => {
    expect(renderMemory(memory('zorbdesk', { tasks: [tried] }))).not.toContain(MARK);
    expect(renderMemory(memory('zorbdesk', { tasks: [read] }))).toContain(MARK);
    expect(renderMemory(m).split(MARK)).toHaveLength(2); // one read task, one mark
  });
});
