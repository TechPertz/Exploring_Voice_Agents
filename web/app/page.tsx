'use client';

import { useState } from 'react';
import { LiveKitRoom, RoomAudioRenderer, StartAudio } from '@livekit/components-react';
import { Call } from './call';

type Conn = { serverUrl: string; token: string };

export default function Home() {
  const [conn, setConn] = useState<Conn>();
  const [error, setError] = useState<string>();

  async function start() {
    setError(undefined);
    try {
      const res = await fetch('/api/token');
      const body = await res.json();
      if (!res.ok) return setError(body.error ?? 'Could not start the call');
      setConn(body);
    } catch {
      setError('Could not reach the server, check it is running');
    }
  }

  return (
    <main>
      <h1>Voice demo agent</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {conn ? (
        <LiveKitRoom
          serverUrl={conn.serverUrl}
          token={conn.token}
          connect
          audio
          video={false}
          onDisconnected={() => setConn(undefined)}
          onError={(e) => setError(`Could not connect: ${e.message}`)}
          onMediaDeviceFailure={() => setError('Microphone blocked — allow it in the browser and retry')}
        >
          <Call onFail={setError} />
          <RoomAudioRenderer />
          <StartAudio label="Click to enable audio" />
        </LiveKitRoom>
      ) : (
        <button onClick={start}>Start</button>
      )}
    </main>
  );
}
