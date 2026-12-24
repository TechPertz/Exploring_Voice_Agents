// The call model, served by OpenRouter through the OpenAI plugin (LiveKit's with_openrouter helper is Python only).
import * as openai from '@livekit/agents-plugin-openai';

export function callLlm(model: string): openai.LLM {
  return new openai.LLM({ model, baseURL: 'https://openrouter.ai/api/v1', apiKey: process.env.OPENROUTER_API_KEY });
}
