/**
 * Client-Side WebSocket Consumer with Reconnect Backoff, Deduplication,
 * Stale-Sequence Filtering, and Live Room Slot State Reconciliation.
 */
const WebSocket = require('ws');

class RoomSchedulerWsClient {
  constructor({ url, token, roomIds = [], baseBackoffMs = 100, maxBackoffMs = 5000 }) {
    this.url = url;
    this.token = token;
    this.roomIds = [...roomIds];
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;

    this.ws = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.manuallyClosed = false;

    // State & Deduplication / Ordering Guards
    this.lastSeqByRoom = new Map();     // roomId -> highest processed seq
    this.seenEventIds = new Set();      // bounded Set of seen eventIds
    this.activeSlotsByRoom = new Map(); // roomId -> Map<bookingId, slot>

    this.stats = {
      appliedEvents: 0,
      ignoredDuplicate: 0,
      ignoredStale: 0,
      reconnects: 0
    };
    this.listeners = [];
  }

  onEvent(fn) {
    this.listeners.push(fn);
  }

  computeBackoffDelay() {
    const exp = Math.min(this.baseBackoffMs * Math.pow(2, this.reconnectAttempt), this.maxBackoffMs);
    const jitter = Math.floor(Math.random() * 50);
    return exp + jitter;
  }

  connect() {
    this.manuallyClosed = false;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, {
        headers: { Authorization: `Bearer ${this.token}` }
      });
      this.ws = ws;

      let settled = false;

      ws.on('open', () => {
        this.reconnectAttempt = 0;
        for (const roomId of this.roomIds) {
          this.subscribe(roomId);
        }
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.event === 'connection.ready' && !settled) {
          settled = true;
          resolve(msg);
        }
        this.processIncomingMessage(msg);
      });

      ws.on('close', () => {
        if (!this.manuallyClosed) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  subscribe(roomId) {
    if (!this.roomIds.includes(roomId)) {
      this.roomIds.push(roomId);
    }
    const lastSeq = this.lastSeqByRoom.get(roomId) || 0;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ event: 'room.subscribe', roomId, lastSeq }));
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.manuallyClosed) return;
    const delay = this.computeBackoffDelay();
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.stats.reconnects += 1;
      this.connect().catch(() => {
        // Error handler triggers next backoff cycle if needed
      });
    }, delay);
  }

  /**
   * Handles incoming realtime frames with strict duplicate and stale-event rejection.
   * Exposed publicly so tests can also inject simulated stale/duplicate packets directly.
   */
  processIncomingMessage(msg) {
    if (msg.event === 'room.sync_snapshot') {
      const slotMap = new Map();
      for (const s of msg.payload?.activeSlots || []) {
        slotMap.set(s.bookingId, s);
      }
      this.activeSlotsByRoom.set(msg.roomId, slotMap);
      this.lastSeqByRoom.set(msg.roomId, msg.seq || 0);
      if (msg.eventId) this.seenEventIds.add(msg.eventId);
      this.listeners.forEach((fn) => fn(msg));
      return { applied: true, reason: 'SNAPSHOT' };
    }

    if (msg.event !== 'booking.created' && msg.event !== 'booking.cancelled') {
      this.listeners.forEach((fn) => fn(msg));
      return { applied: false, reason: 'CONTROL_EVENT' };
    }

    // 1. Duplicate check via unique eventId
    if (msg.eventId && this.seenEventIds.has(msg.eventId)) {
      this.stats.ignoredDuplicate += 1;
      return { applied: false, reason: 'DUPLICATE_EVENT_ID' };
    }

    // 2. Stale / Out-of-order check via monotonic per-room seq
    const lastSeq = this.lastSeqByRoom.get(msg.roomId) || 0;
    if (typeof msg.seq === 'number' && msg.seq <= lastSeq) {
      this.stats.ignoredStale += 1;
      return { applied: false, reason: 'STALE_SEQUENCE' };
    }

    // Record eventId (bound memory to last 500 IDs) and advance seq
    if (msg.eventId) {
      this.seenEventIds.add(msg.eventId);
      if (this.seenEventIds.size > 500) {
        const oldest = this.seenEventIds.values().next().value;
        this.seenEventIds.delete(oldest);
      }
    }
    this.lastSeqByRoom.set(msg.roomId, msg.seq);

    // Apply booking state transition
    if (!this.activeSlotsByRoom.has(msg.roomId)) {
      this.activeSlotsByRoom.set(msg.roomId, new Map());
    }
    const slots = this.activeSlotsByRoom.get(msg.roomId);
    const { bookingId } = msg.payload;

    if (msg.event === 'booking.created') {
      slots.set(bookingId, msg.payload);
    } else if (msg.event === 'booking.cancelled') {
      slots.delete(bookingId);
    }

    this.stats.appliedEvents += 1;
    this.listeners.forEach((fn) => fn(msg));
    return { applied: true, reason: 'APPLIED' };
  }

  close() {
    this.manuallyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
    }
  }
}

module.exports = { RoomSchedulerWsClient };
