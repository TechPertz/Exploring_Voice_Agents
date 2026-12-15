import { randomUUID } from 'node:crypto';
import { connection } from 'next/server';
import { AccessToken } from 'livekit-server-sdk';

// shortcut: unauthenticated token minting, fine while the server binds 127.0.0.1 (package.json -H); add auth before any public deploy
export async function GET() {
  await connection(); // per-request: never prerender a token at build time
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
  for (const [name, value] of Object.entries({ LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET })) {
    if (!value) return Response.json({ error: `missing env ${name}` }, { status: 500 });
  }

  // A fresh room per call; the agent auto-joins every new room in the project.
  const room = `demo-${randomUUID().slice(0, 8)}`;
  const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { identity: `user-${randomUUID().slice(0, 8)}`, ttl: '10m' });
  at.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true });
  return Response.json({ serverUrl: LIVEKIT_URL, token: await at.toJwt() });
}
