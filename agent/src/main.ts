import { type JobContext, ServerOptions, cli, defineAgent, inference, llm, log, voice } from '@livekit/agents';
import { guardCall } from './guards.ts';
import { loadMemory } from './memory.ts';
import { GREETING, instructions } from './prompt.ts';
import { observeCall } from './telemetry.ts';

const MAX_CALL_MS = 15 * 60_000;

function productMemory() {
  const name = process.env.PRODUCT;
  if (!name) throw new Error('missing env PRODUCT; set it in .env.local, then run: npm run learn -- <name> <url>');
  return loadMemory(name);
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const memory = productMemory(); // loaded per call, so a relearn reaches the next one
    const session = new voice.AgentSession({
      stt: 'deepgram/nova-3',
      // Cross-provider so one vendor's outage doesn't silence the call. STT/TTS fall back inside LiveKit Inference.
      llm: new llm.FallbackAdapter({
        llms: [new inference.LLM({ model: 'openai/gpt-4.1-mini' }), new inference.LLM({ model: 'google/gemini-2.5-flash-lite' })],
      }),
      tts: 'cartesia/sonic-3',
      transcriptionTimeout: 3000, // speech heard but no transcript within 3 s → counted as an STT failure
    });

    observeCall(session, log().child({ room: ctx.room.name }), ctx.tagger);
    guardCall(session, MAX_CALL_MS, ctx.tagger);
    // A closed session (error, user left, guard) must end the job, or the agent sits silent in the room.
    session.on(voice.AgentSessionEventTypes.Close, ({ reason }) => ctx.shutdown(reason));

    await session.start({ agent: new voice.Agent({ instructions: instructions(memory) }), room: ctx.room });
    await ctx.connect();
    session.say(GREETING);
  },
});

// Job processes import this file too; only the process started from the CLI runs the worker.
if (process.argv[1] === import.meta.filename) {
  for (const name of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
    if (!process.env[name]) throw new Error(`missing env ${name}; copy .env.example to .env.local`);
  }
  productMemory(); // refuse to start with nothing learned
  cli.runApp(new ServerOptions({ agent: import.meta.filename }));
}
