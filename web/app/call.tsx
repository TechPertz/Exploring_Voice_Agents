'use client';

import { useEffect } from 'react';
import { useConnectionState, useRoomContext, useVoiceAssistant } from '@livekit/components-react';
import { ConnectionState, type RemoteParticipant, RoomEvent } from 'livekit-client';

// Worker down or at capacity shows up as "no agent joined", not as an error from LiveKit.
const JOIN_TIMEOUT_MS = 15_000;

export function Call({ onFail }: { onFail: (message: string) => void }) {
  const room = useRoomContext();
  const connection = useConnectionState();
  const { agent, state } = useVoiceAssistant();

  useEffect(() => {
    if (agent) return;
    const timer = setTimeout(() => {
      onFail('No agent available, try again in a moment');
      room.disconnect();
    }, JOIN_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [agent, room, onFail]);

  // The agent leaving mid-call (crash, max duration, user away) would otherwise look like "waiting for agent…".
  useEffect(() => {
    const onLeft = (p: RemoteParticipant) => {
      if (!p.isAgent) return;
      // A full reconnect also "disconnects" every remote participant, then flips the room to Reconnecting.
      queueMicrotask(() => {
        if (room.state !== ConnectionState.Connected) return;
        onFail('The agent ended the call');
        room.disconnect();
      });
    };
    room.on(RoomEvent.ParticipantDisconnected, onLeft);
    return () => void room.off(RoomEvent.ParticipantDisconnected, onLeft);
  }, [room, onFail]);

  const label = connection === ConnectionState.Reconnecting ? 'reconnecting…' : agent ? state : 'waiting for agent…';
  return (
    <>
      <p aria-live="polite">Agent: {label}</p>
      <button onClick={() => room.disconnect()}>Hang up</button>
    </>
  );
}
