/**
 * Automated Verification Suite: Day-13 Realtime WebSockets
 * Context: Coworking Room Scheduler (Resource Booking & Overlap Prevention)
 *
 * Tests:
 *  1. Upgrade JWT Authorization (rejects missing/invalid JWT with 401; validates room existence)
 *  2. Live Broadcast (`booking.created` & `booking.cancelled`) + Role-Based PII Redaction
 *  3. Reconnect Replay (`lastSeq` catch-up delivers missed bookings without duplicates)
 *  4. Stale & Duplicate Event Filtering (`eventId` dedup + monotonic `seq` ordering)
 */
require('dotenv').config();
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const mongoose = require('mongoose');

const app = require('../src/app');
const connectDB = require('../src/config/db');
const { resetSeedData } = require('../src/controllers/bookingController');
const { createRoomRealtimeHub } = require('../src/realtime/wsHub');
const { RoomSchedulerWsClient } = require('../src/realtime/wsClientHelper');
const User = require('../src/models/User');

function waitForEvent(client, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS event`));
    }, timeoutMs);

    client.onEvent((msg) => {
      if (predicate(msg)) {
        clearTimeout(timer);
        resolve(msg);
      }
    });
  });
}

describe('Coworking Room Scheduler — Realtime WebSocket Events (/ws/rooms)', () => {
  let server;
  let wsHub;
  let baseUrl;
  let wsUrl;

  let aliceToken;
  let bobToken;
  let adminToken;

  before(async () => {
    await connectDB();
    await resetSeedData();

    // Register Bob (a second MEMBER) so we test cross-member redaction cleanly
    await User.create({
      name: 'Bob Member',
      email: 'bob.ws@acme.com',
      password: 'BobPassword123!',
      role: 'MEMBER'
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws/rooms`;

    wsHub = createRoomRealtimeHub();
    wsHub.attachToServer(server);
    app.set('wsHub', wsHub);

    async function login(email, password) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const json = await res.json();
      return json.data.token;
    }

    aliceToken = await login('alice.member@acme.com', 'MemberPassword123!');
    bobToken = await login('bob.ws@acme.com', 'BobPassword123!');
    adminToken = await login('admin@coworking.io', 'AdminPassword123!');
  });

  after(async () => {
    if (wsHub) wsHub.close();
    if (server) await new Promise((r) => server.close(r));
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
    }
  });

  it('rejects unauthenticated and invalid-JWT WebSocket upgrades with HTTP 401', async () => {
    const noTokenReject = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.on('unexpected-response', (req, res) => {
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.on('error', () => {});
    });
    assert.equal(noTokenReject, 401);

    const badTokenReject = await new Promise((resolve) => {
      const ws = new WebSocket(`${wsUrl}?token=tampered.jwt.token`);
      ws.on('unexpected-response', (req, res) => {
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.on('error', () => {});
    });
    assert.equal(badTokenReject, 401);
  });

  it('returns ROOM_NOT_FOUND error frame when subscribing to a nonexistent room', async () => {
    const client = new RoomSchedulerWsClient({ url: wsUrl, token: bobToken });
    await client.connect();

    const errPromise = waitForEvent(client, (m) => m.event === 'error');
    client.subscribe('room_does_not_exist');
    const errFrame = await errPromise;

    assert.equal(errFrame.code, 'ROOM_NOT_FOUND');
    client.close();
  });

  it('broadcasts booking.created & booking.cancelled with role-scoped PII redaction, reconnect replay, and stale/duplicate filtering', async () => {
    const bobClient = new RoomSchedulerWsClient({
      url: wsUrl,
      token: bobToken,
      roomIds: ['room_conference_a']
    });
    const adminClient = new RoomSchedulerWsClient({
      url: wsUrl,
      token: adminToken,
      roomIds: ['room_conference_a']
    });

    const bobSnapPromise = waitForEvent(bobClient, (m) => m.event === 'room.sync_snapshot');
    const adminSnapPromise = waitForEvent(adminClient, (m) => m.event === 'room.sync_snapshot');
    await Promise.all([bobClient.connect(), adminClient.connect()]);
    await Promise.all([bobSnapPromise, adminSnapPromise]);

    // 1. Alice creates a booking via REST -> triggers realtime `booking.created` (seq 1)
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const s1 = new Date(tomorrow);
    s1.setHours(9, 0, 0, 0);
    const e1 = new Date(tomorrow);
    e1.setHours(11, 0, 0, 0);

    const bobCreatedPromise = waitForEvent(bobClient, (m) => m.event === 'booking.created' && m.seq === 1);
    const adminCreatedPromise = waitForEvent(adminClient, (m) => m.event === 'booking.created' && m.seq === 1);

    const createRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceToken}`
      },
      body: JSON.stringify({
        roomId: 'room_conference_a',
        startTime: s1.toISOString(),
        endTime: e1.toISOString(),
        purpose: 'Confidential M&A Board Prep'
      })
    });
    assert.equal(createRes.status, 201);
    const createdJson = await createRes.json();
    const bookingId1 = createdJson.data.bookingId;

    const [bobEvt, adminEvt] = await Promise.all([bobCreatedPromise, adminCreatedPromise]);

    // Role-based redaction: Bob (non-owner MEMBER) cannot see Alice's email or private purpose
    assert.equal(bobEvt.payload.bookingId, bookingId1);
    assert.equal(bobEvt.payload.bookedBy.email, undefined);
    assert.equal(bobEvt.payload.purpose, 'Reserved (Private)');
    assert.equal(bobClient.activeSlotsByRoom.get('room_conference_a').has(bookingId1), true);

    // Admin sees full operational details
    assert.equal(adminEvt.payload.bookedBy.email, 'alice.member@acme.com');
    assert.equal(adminEvt.payload.purpose, 'Confidential M&A Board Prep');

    // 2. Alice cancels booking -> triggers realtime `booking.cancelled` (seq 2)
    const bobCancelPromise = waitForEvent(bobClient, (m) => m.event === 'booking.cancelled' && m.seq === 2);
    const delRes = await fetch(`${baseUrl}/api/bookings/${bookingId1}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(delRes.status, 200);
    await bobCancelPromise;

    assert.equal(bobClient.activeSlotsByRoom.get('room_conference_a').has(bookingId1), false);
    assert.equal(bobClient.lastSeqByRoom.get('room_conference_a'), 2);

    // 3. Reconnect Replay: Bob disconnects cleanly at lastSeq=2, Alice books while Bob is offline (seq 3)
    bobClient.close();

    const s2 = new Date(tomorrow);
    s2.setHours(13, 0, 0, 0);
    const e2 = new Date(tomorrow);
    e2.setHours(15, 0, 0, 0);

    const offlineBookRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceToken}`
      },
      body: JSON.stringify({
        roomId: 'room_conference_a',
        startTime: s2.toISOString(),
        endTime: e2.toISOString(),
        purpose: 'Engineering Architecture Sync'
      })
    });
    assert.equal(offlineBookRes.status, 201);
    const bookingId2 = (await offlineBookRes.json()).data.bookingId;

    // Bob reconnects -> automatically sends { event: 'room.subscribe', roomId: 'room_conference_a', lastSeq: 2 }
    const replayedPromise = waitForEvent(bobClient, (m) => m.event === 'booking.created' && m.seq === 3);
    const subAckPromise = waitForEvent(bobClient, (m) => m.event === 'room.subscribed');
    await bobClient.connect();
    const [replayedEvt, subAck] = await Promise.all([replayedPromise, subAckPromise]);

    assert.equal(replayedEvt.payload.bookingId, bookingId2);
    assert.equal(subAck.replayedCount, 1);
    assert.equal(bobClient.lastSeqByRoom.get('room_conference_a'), 3);
    assert.equal(bobClient.activeSlotsByRoom.get('room_conference_a').has(bookingId2), true);

    // 4. Stale & Duplicate Event Filtering
    // Duplicate delivery (identical eventId as seq 3)
    const dupResult = bobClient.processIncomingMessage(replayedEvt);
    assert.equal(dupResult.applied, false);
    assert.equal(dupResult.reason, 'DUPLICATE_EVENT_ID');

    // Out-of-order stale frame (new eventId, but older seq: 1 <= lastSeq: 3)
    const staleResult = bobClient.processIncomingMessage({
      ...bobEvt,
      eventId: 'evt_stale_redelivery_999',
      seq: 1
    });
    assert.equal(staleResult.applied, false);
    assert.equal(staleResult.reason, 'STALE_SEQUENCE');

    assert.equal(bobClient.stats.ignoredDuplicate, 1);
    assert.equal(bobClient.stats.ignoredStale, 1);
    // Live slot state remains untouched
    assert.equal(bobClient.activeSlotsByRoom.get('room_conference_a').has(bookingId1), false);
    assert.equal(bobClient.activeSlotsByRoom.get('room_conference_a').has(bookingId2), true);

    bobClient.close();
    adminClient.close();
  });
});
