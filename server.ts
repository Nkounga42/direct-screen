import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

interface Room {
  roomId: string;
  broadcaster: WebSocket;
  qualityLabel: string;
  createdAt: number;
  viewers: Map<string, WebSocket>;
  relayViewers: Set<string>;
}

interface ClientMeta {
  clientId: string;
  role: 'idle' | 'broadcaster' | 'viewer';
  roomId: string | null;
  isAlive: boolean;
}

const rooms = new Map<string, Room>();
const clientMeta = new Map<WebSocket, ClientMeta>();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_RELAY_BUFFER_BYTES = 512 * 1024; // 512 KB backpressure cap for low latency

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  if (rooms.has(code)) {
    return generateRoomCode();
  }
  return code;
}

function generateClientId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function safeSend(ws: WebSocket | undefined, payload: unknown): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient send errors on closing sockets
  }
}

function getPublicRoomsList() {
  return Array.from(rooms.values()).map((room) => ({
    roomId: room.roomId,
    qualityLabel: room.qualityLabel,
    viewerCount: room.viewers.size,
    createdAt: room.createdAt,
  }));
}

function broadcastRoomsList(): void {
  const list = getPublicRoomsList();
  for (const [ws] of clientMeta) {
    safeSend(ws, { type: 'rooms-list', rooms: list });
  }
}

function notifyRelayState(room: Room): void {
  safeSend(room.broadcaster, {
    type: 'relay-state',
    roomId: room.roomId,
    active: room.relayViewers.size > 0,
    relayViewerCount: room.relayViewers.size,
  });
}

function cleanupClient(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta) return;

  if (meta.role === 'broadcaster' && meta.roomId) {
    const room = rooms.get(meta.roomId);
    if (room && room.broadcaster === ws) {
      for (const [, viewerWs] of room.viewers) {
        const viewerMeta = clientMeta.get(viewerWs);
        if (viewerMeta) {
          viewerMeta.role = 'idle';
          viewerMeta.roomId = null;
        }
        safeSend(viewerWs, { type: 'room-closed', roomId: room.roomId });
      }
      rooms.delete(meta.roomId);
      broadcastRoomsList();
    }
  } else if (meta.role === 'viewer' && meta.roomId) {
    const room = rooms.get(meta.roomId);
    if (room) {
      room.viewers.delete(meta.clientId);
      const hadRelay = room.relayViewers.delete(meta.clientId);
      if (hadRelay) {
        notifyRelayState(room);
      }
      safeSend(room.broadcaster, {
        type: 'viewer-left',
        viewerId: meta.clientId,
        viewerCount: room.viewers.size,
      });
      broadcastRoomsList();
    }
  }

  meta.role = 'idle';
  meta.roomId = null;
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activeRooms: rooms.size });
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

  wss.on('connection', (ws: WebSocket) => {
    const clientId = generateClientId();
    clientMeta.set(ws, {
      clientId,
      role: 'idle',
      roomId: null,
      isAlive: true,
    });

    safeSend(ws, {
      type: 'welcome',
      clientId,
      rooms: getPublicRoomsList(),
    });

    ws.on('pong', () => {
      const meta = clientMeta.get(ws);
      if (meta) meta.isAlive = true;
    });

    ws.on('message', (rawData, isBinary) => {
      const meta = clientMeta.get(ws);
      if (!meta) return;

      // Fast-path binary video frame relay from broadcaster to relay viewers
      if (isBinary) {
        if (meta.role !== 'broadcaster' || !meta.roomId) return;
        const room = rooms.get(meta.roomId);
        if (!room || room.broadcaster !== ws) return;

        for (const viewerId of room.relayViewers) {
          const viewerWs = room.viewers.get(viewerId);
          if (!viewerWs || viewerWs.readyState !== WebSocket.OPEN) continue;
          // Drop frame for slow clients rather than building up latency
          if (viewerWs.bufferedAmount > MAX_RELAY_BUFFER_BYTES) continue;
          try {
            viewerWs.send(rawData, { binary: true });
          } catch {
            // Ignore transient write failures
          }
        }
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(msg.type || '');

      if (type === 'list-rooms') {
        safeSend(ws, { type: 'rooms-list', rooms: getPublicRoomsList() });
        return;
      }

      if (type === 'create-room') {
        cleanupClient(ws);
        const roomId = generateRoomCode();
        const qualityLabel = typeof msg.qualityLabel === 'string' ? msg.qualityLabel : '1080p · 30 fps';

        rooms.set(roomId, {
          roomId,
          broadcaster: ws,
          qualityLabel,
          createdAt: Date.now(),
          viewers: new Map(),
          relayViewers: new Set(),
        });

        meta.role = 'broadcaster';
        meta.roomId = roomId;

        safeSend(ws, { type: 'room-created', roomId });
        broadcastRoomsList();
        return;
      }

      if (type === 'quality-updated') {
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : meta.roomId;
        if (!roomId) return;
        const room = rooms.get(roomId);
        if (!room || room.broadcaster !== ws) return;

        room.qualityLabel = typeof msg.qualityLabel === 'string' ? msg.qualityLabel : room.qualityLabel;
        for (const [, viewerWs] of room.viewers) {
          safeSend(viewerWs, {
            type: 'quality-updated',
            roomId,
            qualityLabel: room.qualityLabel,
          });
        }
        broadcastRoomsList();
        return;
      }

      if (type === 'join-room') {
        const requestedCode = typeof msg.roomId === 'string' ? msg.roomId.trim().toUpperCase() : '';
        const room = rooms.get(requestedCode);
        if (!room) {
          safeSend(ws, {
            type: 'error',
            code: 'ROOM_NOT_FOUND',
            message: `Aucune diffusion active pour le code « ${requestedCode || '—'} ».`,
          });
          return;
        }

        cleanupClient(ws);
        meta.role = 'viewer';
        meta.roomId = room.roomId;
        room.viewers.set(meta.clientId, ws);

        safeSend(ws, {
          type: 'joined-room',
          roomId: room.roomId,
          viewerId: meta.clientId,
          qualityLabel: room.qualityLabel,
        });

        safeSend(room.broadcaster, {
          type: 'viewer-joined',
          viewerId: meta.clientId,
          viewerCount: room.viewers.size,
        });

        broadcastRoomsList();
        return;
      }

      if (type === 'request-relay') {
        if (meta.role !== 'viewer' || !meta.roomId) return;
        const room = rooms.get(meta.roomId);
        if (!room) return;
        room.relayViewers.add(meta.clientId);
        notifyRelayState(room);
        safeSend(ws, {
          type: 'relay-started',
          roomId: room.roomId,
        });
        return;
      }

      if (type === 'leave-room') {
        cleanupClient(ws);
        return;
      }

      if (type === 'offer') {
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        const viewerId = typeof msg.viewerId === 'string' ? msg.viewerId : '';
        const room = rooms.get(roomId);
        if (!room || room.broadcaster !== ws) return;
        const viewerWs = room.viewers.get(viewerId);
        if (viewerWs) {
          safeSend(viewerWs, {
            type: 'offer',
            roomId,
            viewerId,
            sdp: msg.sdp,
          });
        }
        return;
      }

      if (type === 'answer') {
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        const room = rooms.get(roomId);
        if (!room) return;
        safeSend(room.broadcaster, {
          type: 'answer',
          roomId,
          viewerId: meta.clientId,
          sdp: msg.sdp,
        });
        return;
      }

      if (type === 'ice-candidate') {
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        const room = rooms.get(roomId);
        if (!room) return;

        if (meta.role === 'broadcaster') {
          const viewerId = typeof msg.viewerId === 'string' ? msg.viewerId : '';
          const viewerWs = room.viewers.get(viewerId);
          if (viewerWs) {
            safeSend(viewerWs, {
              type: 'ice-candidate',
              roomId,
              viewerId,
              from: 'broadcaster',
              candidate: msg.candidate,
            });
          }
        } else if (meta.role === 'viewer') {
          safeSend(room.broadcaster, {
            type: 'ice-candidate',
            roomId,
            viewerId: meta.clientId,
            from: 'viewer',
            candidate: msg.candidate,
          });
        }
      }
    });

    ws.on('close', () => {
      cleanupClient(ws);
      clientMeta.delete(ws);
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const [ws, meta] of clientMeta) {
      if (!meta.isAlive) {
        cleanupClient(ws);
        clientMeta.delete(ws);
        ws.terminate();
        continue;
      }
      meta.isAlive = false;
      ws.ping();
    }
  }, 25000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
