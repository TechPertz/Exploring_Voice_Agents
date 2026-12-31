// The models that run a call, on OpenRouter. Picked by the trial in .work/VA-3/progress.md.
export const CALL_MODEL = 'openai/gpt-6-luna';
export const FALLBACK_MODEL = 'mistralai/mistral-small-2603';
export const CALL_MAX_PRICE = { prompt: 0.2, completion: 0.8 }; // dollars per million tokens, covers both
