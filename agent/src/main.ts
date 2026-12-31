import { type JobContext, type JobProcess, ServerOptions, cli, defineAgent, inference, log, voice } from '@livekit/agents';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import { callChain } from './call-llm.ts';
import { guardCall } from './guards.ts';
import { loadMemory } from './memory.ts';
import { CALL_MODEL, FALLBACK_MODEL } from './models.ts';
import { GREETING, instructions } from './prompt.ts';
import { observeCall } from './telemetry.ts';

const MAX_CALL_MS = 15 * 60_000;

function productMemory() {
  const name = process.env.PRODUCT;
  if (!name) throw new Error('missing env PRODUCT; set it in .env.local, then run: npm run learn -- <name> <url>');
  return loadMemory(name);
}

export default defineAgent({
  // Loaded before a call arrives. The turn detector cannot be built here: without a job it has no inference executor
  // and would call every pause the end of the turn. The SDK already preloads its weights in the inference process.
  prewarm: (proc: JobProcess) => {
    proc.userData.vad = new inference.VAD({ model: 'silero' });
  },
  entry: async (ctx: JobContext) => {
    const memory = productMemory(); // loaded per call, so a relearn reaches the next one
    const room = ctx.job?.room?.name; // ctx.room.name is empty until connect()
    const session = new voice.AgentSession({
      // Nothing here runs on LiveKit inference: Deepgram and OpenRouter use our own keys, turn detection runs in this process.
      stt: new deepgram.STT({ model: 'nova-3' }),
      // Cross-provider models so one vendor's outage doesn't silence the call.
      llm: callChain([CALL_MODEL, FALLBACK_MODEL], room),
      tts: new deepgram.TTS({ model: 'aura-2-andromeda-en' }),
      vad: ctx.proc?.userData.vad as inference.VAD | undefined, // from prewarm; unset, the SDK makes the same one
      turnHandling: {
        preemptiveGeneration: { enabled: true, preemptiveTts: true }, // reply and speech start before the turn is confirmed
        turnDetection: new inference.TurnDetector({ version: 'v1-mini' }), // unset, it can be the cloud model
        interruption: { mode: 'vad' }, // unset, it can be LiveKit's cloud 'adaptive'
      },
      transcriptionTimeout: 3000, // speech heard but no transcript within 3 s → counted as an STT failure
    });

    observeCall(session, log().child({ room: ctx.room.name }), ctx.tagger);
    guardCall(session, MAX_CALL_MS, ctx.tagger);
    // A closed session (error, user left, guard) must end the job, or the agent sits silent in the room.
    session.on(voice.AgentSessionEventTypes.Close, ({ reason }) => ctx.shutdown(reason));

    // record is set on purpose, not left to the project setting: transcripts feed evals and call tags upload only with it. Audio too.
    await session.start({ agent: new voice.Agent({ instructions: instructions(memory) }), room: ctx.room, record: true });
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
  for (const name of ['DEEPGRAM_API_KEY', 'OPENROUTER_API_KEY']) {
    if (!process.env[name]) throw new Error(`missing env ${name}; set it in .env.local`);
  }
  // With AGENT_NAME the worker takes only jobs dispatched to that name; without it, dispatch is automatic.
  cli.runApp(new ServerOptions({ agent: import.meta.filename, agentName: process.env.AGENT_NAME }));
}
