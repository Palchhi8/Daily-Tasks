/**
 * Day-22 Automated Test Suite: Observability (Coworking Room Scheduler)
 * Verifies structured JSON logs, correlationId end-to-end tracing, 3 key metrics,
 * alert state transitions (OK -> FIRING), and simulated latency incident diagnosis.
 */
process.env.OBS_SILENT = 'true';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');
const Room = require('../src/models/Room');
const Booking = require('../src/models/Booking');
const { generateToken } = require('../src/middleware/auth');
const {
  observability,
  OVERLAP_P95_THRESHOLD_MS
} = require('../src/services/observabilityService');

describe('Day-22: Observability — Structured Logs, 3 Key Metrics & Alerting', () => {
  let server;
  let baseUrl;
  let memberToken;
  let bookingsDb;
  let simulatedDbDelayMs = 0;

  const origRoomFindOne = Room.findOne;
  const origBookingFind = Booking.find;
  const origBookingCreate = Booking.create;

  before(async () => {
    memberToken = generateToken({
      _id: 'usr_alice_22',
      email: 'alice.member@acme.com',
      role: 'MEMBER',
      name: 'Alice Member'
    });

    Room.findOne = async ({ roomId }) =>
      roomId === 'room_conference_a'
        ? { roomId: 'room_conference_a', name: 'Apollo Conference Room A', capacity: 12 }
        : null;

    Booking.find = (query) => ({
      lean: async () => {
        if (simulatedDbDelayMs > 0) {
          await new Promise((r) => setTimeout(r, simulatedDbDelayMs));
        }
        return bookingsDb.filter(
          (b) =>
            b.roomId === query.roomId &&
            b.status === query.status &&
            b.startTime < query.startTime.$lt &&
            b.endTime > query.endTime.$gt
        );
      }
    });

    Booking.create = async (doc) => {
      bookingsDb.push(doc);
      return doc;
    };

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => {
    bookingsDb = [];
    simulatedDbDelayMs = 0;
    observability.reset();
  });

  after(async () => {
    Room.findOne = origRoomFindOne;
    Booking.find = origBookingFind;
    Booking.create = origBookingCreate;
    if (server) {
      await new Promise((r) => server.close(r));
    }
  });

  async function reqJson(method, path, { headers = {}, body = null } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, headers: res.headers, json: await res.json() };
  }

  it('propagates X-Correlation-Id across HTTP ingress, overlap check, and structured JSON logs', async () => {
    const correlationId = 'corr-booking-trace-101';
    const res = await reqJson('POST', '/api/bookings', {
      headers: { 'x-correlation-id': correlationId },
      body: {
        roomId: 'room_conference_a',
        startTime: '2026-12-20T10:00:00.000Z',
        endTime: '2026-12-20T11:00:00.000Z',
        purpose: 'API Observability Design Sync'
      }
    });

    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-correlation-id'), correlationId);
    assert.equal(res.json.requestId, correlationId);

    const logsRes = await reqJson('GET', `/api/observability/logs?correlationId=${correlationId}`);
    assert.equal(logsRes.status, 200);
    const events = logsRes.json.data.map((l) => l.event);
    assert.deepEqual(events, [
      'http_request_started',
      'overlap_check_completed',
      'booking_confirmed',
      'http_request_completed'
    ]);
    assert.ok(logsRes.json.data.every((l) => l.correlationId === correlationId));
    assert.equal(logsRes.json.data[1].roomId, 'room_conference_a');
  });

  it('tracks all 3 key metrics (overlap latency, conflict rate, HTTP error/throughput counts)', async () => {
    // 1. Confirmed booking
    const okRes = await reqJson('POST', '/api/bookings', {
      headers: { 'x-correlation-id': 'corr-metric-ok' },
      body: {
        roomId: 'room_conference_a',
        startTime: '2026-12-20T13:00:00.000Z',
        endTime: '2026-12-20T14:00:00.000Z',
        purpose: 'Sprint Planning'
      }
    });
    assert.equal(okRes.status, 201);

    // 2. Overlapping conflict booking -> 409 Conflict
    const conflictRes = await reqJson('POST', '/api/bookings', {
      headers: { 'x-correlation-id': 'corr-metric-conflict' },
      body: {
        roomId: 'room_conference_a',
        startTime: '2026-12-20T13:30:00.000Z',
        endTime: '2026-12-20T14:30:00.000Z',
        purpose: 'Double Booking Attempt'
      }
    });
    assert.equal(conflictRes.status, 409);

    const metricsRes = await reqJson('GET', '/api/observability/metrics');
    assert.equal(metricsRes.status, 200);
    const m = metricsRes.json.data;

    assert.equal(m.booking_overlap_check_duration_ms.count, 2);
    assert.ok(m.booking_overlap_check_duration_ms.p95Ms >= 0);

    assert.equal(m.booking_overlap_conflicts_total.totalAttempts, 2);
    assert.equal(m.booking_overlap_conflicts_total.confirmedCount, 1);
    assert.equal(m.booking_overlap_conflicts_total.conflictCount, 1);
    assert.equal(m.booking_overlap_conflicts_total.conflictRatePct, 50);
    assert.equal(m.booking_overlap_conflicts_total.byRoom.room_conference_a, 1);

    assert.equal(m.api_http_requests_total.byStatusFamily['2xx'], 1);
    assert.equal(m.api_http_requests_total.byStatusFamily['4xx'], 1);
  });

  it('SIMULATED INCIDENT: fires alert on slow unindexed overlap scan and diagnoses via correlationId', async () => {
    // Healthy baseline (3 fast bookings -> alert state OK)
    for (let i = 0; i < 3; i += 1) {
      const hour = String(8 + i).padStart(2, '0');
      const healthyRes = await reqJson('POST', '/api/bookings', {
        headers: { 'x-correlation-id': `corr-healthy-${i}` },
        body: {
          roomId: 'room_conference_a',
          startTime: `2026-12-21T${hour}:00:00.000Z`,
          endTime: `2026-12-21T${hour}:45:00.000Z`,
          purpose: `Healthy Slot ${i}`
        }
      });
      assert.equal(healthyRes.status, 201);
    }

    const preAlert = await reqJson('GET', '/api/observability/alerts');
    assert.equal(preAlert.json.data.state, 'OK');

    // Simulate unindexed MongoDB collection scan adding 280ms delay on overlap check
    simulatedDbDelayMs = 280;
    const incidentCorrId = 'corr-incident-slow-db-911';
    const slowRes = await reqJson('POST', '/api/bookings', {
      headers: { 'x-correlation-id': incidentCorrId },
      body: {
        roomId: 'room_conference_a',
        startTime: '2026-12-21T16:00:00.000Z',
        endTime: '2026-12-21T17:00:00.000Z',
        purpose: 'Slow Query Incident Probe'
      }
    });
    assert.equal(slowRes.status, 201);

    // Alert evaluates to FIRING because p95 > 250ms threshold
    const postAlert = await reqJson('GET', '/api/observability/alerts');
    assert.equal(postAlert.json.data.state, 'FIRING');
    assert.equal(postAlert.json.data.severity, 'CRITICAL');
    assert.ok(
      postAlert.json.data.metrics.booking_overlap_check_duration_ms.p95Ms > OVERLAP_P95_THRESHOLD_MS
    );
    assert.ok(postAlert.json.data.triggerCorrelationIds.includes(incidentCorrId));

    // Developer drills down using triggerCorrelationIds -> finds slow DB overlap log
    const diagLogs = await reqJson('GET', `/api/observability/logs?correlationId=${incidentCorrId}`);
    const overlapLog = diagLogs.json.data.find((l) => l.event === 'overlap_check_completed');
    assert.ok(overlapLog);
    assert.equal(overlapLog.slowQueryDetected, true);
    assert.equal(overlapLog.roomId, 'room_conference_a');
    assert.ok(overlapLog.durationMs >= 260);
  });
});
