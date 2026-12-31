// The models that run a call, on OpenRouter. Picked by the trial in .work/VA-3/progress.md.
export const CALL_MODEL = 'anthropic/claude-haiku-5.5';
export const FALLBACK_MODEL = 'google/gemini-3.1-flash-lite';
export const CALL_MAX_PRICE = { prompt: 0.6, completion: 1.5 }; // dollars per million tokens; covers both, and every trial candidate
