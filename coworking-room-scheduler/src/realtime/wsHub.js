/**
 * Realtime WebSocket Hub (`/ws/rooms`) for Coworking Room Scheduler
 *
 * Features:
 * - HTTP Upgrade JWT Authentication (`Authorization: Bearer <token>` or `?token=<jwt>`)
 * - Room-Scoped Pub/Sub (`room.subscribe`, `room.unsubscribe`)
 * - Monotonic Per-Room Sequence (`seq`) + Bounded Event Ring Buffer for Reconnect Replay
 * - Role-Scoped Payload Redaction (`MEMBER` sees interval & bookedBy.name; `ADMIN` sees email & purpose)
 * - Heartbeat Ping/Pong Pruning for Stale TCP Connections
 */
const { WebSocketServer, WebSocket } = require('ws');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const Room = require('../models/Room');
const Booking = require('../models/Booking');

const JWT_SECRET = process.env.JWT_SECRET || 'dev_coworking_secret_never_commit_to_prod';
const MAX_BUFFER_PER_ROOM = 100;
const HEARTBEAT_INTERVAL_MS = 25000;

function extractTokenFromUpgrade(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  try {
    const url = new URL(req.url, 'http://localhost');
    return url.searchParams.get('token');
  } catch {
    return null;
  }
}

function createRoomRealtimeHub(options = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const roomSubscribers = new Map(); // roomId -> Set<ws>
  const roomSequences = new Map();   // roomId -> number (monotonic)
  const roomEventBuffers = new Map(); // roomId -> Array<canonicalEvent>

  const verifyRoomExists =
    options.verifyRoomExists ||
    (async (roomId) => {
      const room = await Room.findOne({ roomId }).lean();
      return Boolean(room);
    });

  const loadActiveBookings =
    options.loadActiveBookings ||
    (async (roomId) => {
      return Booking.find({
        roomId,
        status: 'CONFIRMED',
        endTime: { $gt: new Date() }
      })
        .sort({ startTime: 1 })
        .lean();
    });

  function getRoomSeq(roomId) {
    return roomSequences.get(roomId) || 0;
  }

  function nextRoomSeq(roomId) {
    const next = getRoomSeq(roomId) + 1;
    roomSequences.set(roomId, next);
    return next;
  }

  function redactEventForRole(canonicalEvent, user) {
    const isAdminOrOwner =
      user.role === 'ADMIN' ||
      (canonicalEvent.payload?.bookedBy?.id &&
        canonicalEvent.payload.bookedBy.id.toString() === user.id.toString());

    const cloned = structuredClone(canonicalEvent);
    if (!isAdminOrOwner && cloned.payload) {
      if (cloned.payload.bookedBy) {
        delete cloned.payload.bookedBy.email;
        delete cloned.payload.bookedBy.id;
      }
      if (cloned.payload.purpose) {
        cloned.payload.purpose = 'Reserved (Private)';
      }
    }
    return cloned;
  }

  function sendJson(ws, message) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  /**
   * Publishes a canonical room booking lifecycle event (`booking.created` or `booking.cancelled`)
   */
  function publishBookingEvent({ event, roomId, booking, version = 1 }) {
    const seq = nextRoomSeq(roomId);
    const canonicalEvent = {
      eventId: `evt_${crypto.randomUUID()}`,
      event, // 'booking.created' | 'booking.cancelled'
      roomId,
      seq,
      version,
      emittedAt: new Date().toISOString(),
      payload: {
        bookingId: booking.bookingId,
        roomId: booking.roomId,
        startTime: new Date(booking.startTime).toISOString(),
        endTime: new Date(booking.endTime).toISOString(),
        status: booking.status,
        purpose: booking.purpose,
        bookedBy: {
          id: booking.userId ? booking.userId.toString() : undefined,
          name: booking.userName,
          email: booking.userEmail
        }
      }
    };

    // Append to per-room ring buffer for reconnect catch-up
    const buffer = roomEventBuffers.get(roomId) || [];
    buffer.push(canonicalEvent);
    if (buffer.length > MAX_BUFFER_PER_ROOM) {
      buffer.shift();
    }
    roomEventBuffers.set(roomId, buffer);

    // Broadcast to subscribed & authenticated clients with role-based redaction
    const subscribers = roomSubscribers.get(roomId);
    if (subscribers) {
      for (const client of subscribers) {
        if (client.readyState === WebSocket.OPEN) {
          sendJson(client, redactEventForRole(canonicalEvent, client.user));
        }
      }
    }

    return canonicalEvent;
  }

  async function handleSubscribe(ws, { roomId, lastSeq = 0 }) {
    if (!roomId || typeof roomId !== 'string') {
      return sendJson(ws, { event: 'error', code: 'INVALID_ROOM_ID', message: 'roomId is required.' });
    }

    const exists = await verifyRoomExists(roomId);
    if (!exists) {
      return sendJson(ws, { event: 'error', code: 'ROOM_NOT_FOUND', message: `Room '${roomId}' does not exist.` });
    }

    if (!roomSubscribers.has(roomId)) {
      roomSubscribers.set(roomId, new Set());
    }
    roomSubscribers.get(roomId).add(ws);
    ws.subscribedRooms.add(roomId);

    const currentSeq = getRoomSeq(roomId);
    const buffer = roomEventBuffers.get(roomId) || [];
    const oldestBufferedSeq = buffer.length > 0 ? buffer[0].seq : currentSeq + 1;

    // Decide between incremental replay vs full snapshot
    const parsedLastSeq = Number.isFinite(Number(lastSeq)) ? Number(lastSeq) : 0;

    if (parsedLastSeq > 0 && parsedLastSeq >= oldestBufferedSeq - 1) {
      const missedEvents = buffer.filter((evt) => evt.seq > parsedLastSeq);
      for (const evt of missedEvents) {
        sendJson(ws, redactEventForRole(evt, ws.user));
      }
      sendJson(ws, {
        event: 'room.subscribed',
        roomId,
        currentSeq,
        replayedCount: missedEvents.length
      });
    } else {
      // Fresh subscription or client fell behind buffer -> push snapshot
      const activeBookings = await loadActiveBookings(roomId);
      const safeSlots = activeBookings.map((b) => ({
        bookingId: b.bookingId,
        startTime: new Date(b.startTime).toISOString(),
        endTime: new Date(b.endTime).toISOString(),
        status: b.status,
        bookedBy: {
          name: b.userName,
          ...(ws.user.role === 'ADMIN' ? { email: b.userEmail } : {})
        }
      }));

      sendJson(ws, {
        event: 'room.sync_snapshot',
        eventId: `evt_${crypto.randomUUID()}`,
        roomId,
        seq: currentSeq,
        emittedAt: new Date().toISOString(),
        payload: {
          activeSlots: safeSlots
        }
      });
    }
  }

  function handleUnsubscribe(ws, { roomId }) {
    if (roomSubscribers.has(roomId)) {
      roomSubscribers.get(roomId).delete(ws);
    }
    ws.subscribedRooms.delete(roomId);
    sendJson(ws, { event: 'room.unsubscribed', roomId });
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.subscribedRooms = new Set();

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const seqSnapshot = {};
    for (const [rId, s] of roomSequences.entries()) {
      seqSnapshot[rId] = s;
    }

    sendJson(ws, {
      event: 'connection.ready',
      emittedAt: new Date().toISOString(),
      payload: {
        userId: ws.user.id,
        role: ws.user.role,
        heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        currentSeqByRoom: seqSnapshot
      }
    });

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(ws, { event: 'error', code: 'MALFORMED_JSON', message: 'WebSocket frame must be valid JSON.' });
      }

      if (msg.event === 'ping') {
        return sendJson(ws, { event: 'pong', ts: msg.ts || Date.now() });
      }
      if (msg.event === 'room.subscribe') {
        return handleSubscribe(ws, msg);
      }
      if (msg.event === 'room.unsubscribe') {
        return handleUnsubscribe(ws, msg);
      }

      return sendJson(ws, {
        event: 'error',
        code: 'UNKNOWN_EVENT',
        message: `Unsupported client event '${msg.event}'.`
      });
    });

    ws.on('close', () => {
      for (const rId of ws.subscribedRooms) {
        roomSubscribers.get(rId)?.delete(ws);
      }
      ws.subscribedRooms.clear();
    });
  });

  // Periodic heartbeat to close dead half-open sockets
  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, options.heartbeatIntervalMs || HEARTBEAT_INTERVAL_MS);

  function attachToServer(httpServer) {
    httpServer.on('upgrade', (req, socket, head) => {
      const pathname = req.url.split('?')[0];
      if (pathname !== '/ws/rooms') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const token = extractTokenFromUpgrade(req);
      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.user = decoded;
          wss.emit('connection', ws, req);
        });
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });
  }

  function close() {
    clearInterval(heartbeatTimer);
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
  }

  return {
    wss,
    attachToServer,
    publishBookingEvent,
    getRoomSeq,
    close
  };
}

module.exports = { createRoomRealtimeHub };
