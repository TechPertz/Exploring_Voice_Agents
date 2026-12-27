// What OpenRouter was paid, one JSON line per charge, and the cap on the total. It fails closed: a line that cannot
// be read stops the caller, since the total is then unknown.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_LEFT = 0.05;

// Both are read at call time, so a test can point them elsewhere.
const ledger = () => process.env.SPEND_LEDGER || fileURLToPath(new URL('../memory/spend.jsonl', import.meta.url));
const cap = () => Number(process.env.SPEND_CAP_USD || 3);

export function recordSpend(line: { script: string; model: string; costUsd: number }): void {
  mkdirSync(dirname(ledger()), { recursive: true });
  appendFileSync(ledger(), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
}

export function spentUsd(): number {
  let text: string;
  try {
    text = readFileSync(ledger(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  return text.split('\n').reduce((sum, line, i) => {
    if (!line) return sum;
    let costUsd: unknown;
    try {
      costUsd = JSON.parse(line)?.costUsd;
    } catch {
      // Reported below.
    }
    if (!Number.isFinite(costUsd)) throw new Error(`bad line ${i + 1} in the spend ledger ${ledger()}`);
    return sum + (costUsd as number);
  }, 0);
}

export const spendLeft = (): number => cap() - spentUsd();

// What requests still waiting for a reply may cost. In this process only: another one does not see it.
let inFlight = 0;

// Holds a request's possible cost until the returned function is called; refuses one that could pass the cap.
export function reserve(usd: number): () => void {
  const left = spendLeft() - inFlight;
  if (!(usd <= left)) {
    throw new Error(`not sent: it could cost $${usd.toFixed(3)} and $${left.toFixed(3)} is free under the $${cap().toFixed(2)} spend cap`);
  }
  inFlight += usd;
  return () => void (inFlight -= usd);
}

// A script's money limit: its own, or what is left when that is less.
export function moneyLimit(own: number): number {
  const left = spendLeft();
  // The slack keeps float rounding from refusing exactly $0.05; a cap that is not a number is refused.
  if (!(left >= MIN_LEFT - 1e-9)) {
    throw new Error(`$${left.toFixed(2)} left of the $${cap().toFixed(2)} spend cap; at least $${MIN_LEFT} is needed`);
  }
  return Math.min(own, left);
}

export const spendLine = (): string => `OpenRouter this revision: $${spentUsd().toFixed(2)} of $${cap().toFixed(2)}`;
