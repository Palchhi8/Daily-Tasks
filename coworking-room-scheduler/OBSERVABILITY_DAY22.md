# Day-22: Observability — Coworking Room Scheduler

> **Context:** Coworking room scheduler (`resource booking` and `overlap prevention`)  
> **Live Endpoints:** `GET /api/observability/metrics`, `GET /api/observability/alerts`, `GET /api/observability/logs?correlationId=<id>`  
> **Modules:** [`src/services/observabilityService.js`](./src/services/observabilityService.js), [`src/middleware/requestId.js`](./src/middleware/requestId.js), [`src/middleware/requestLogger.js`](./src/middleware/requestLogger.js), [`src/services/overlapService.js`](./src/services/overlapService.js)

---

## 1. Correlation Flow Diagram

```
Client / Browser
   │  POST /api/bookings  [Header: X-Correlation-Id: corr-incident-slow-db-911]
   ▼
requestId.js ──► binds req.correlationId + echoes X-Correlation-Id & X-Request-Id headers
   │
   ▼
requestLogger.js ──► emits JSON log: event="http_request_started" (correlationId)
   │
   ▼
bookingController.createBooking()
   ├──► checkRoomOverlap(..., correlationId)
   │      └─ measures hrtime latency -> emits event="overlap_check_completed" (durationMs, roomId)
   │      └─ updates booking_overlap_check_duration_ms histogram & slowQueryDetected flag
   │
   ├──► Conflict (409) or Confirmed (201) -> updates booking_overlap_conflicts_total & wsHub
   │
   ▼
response finish -> emits JSON log: event="http_request_completed" -> updates api_http_requests_total
```

---

## 2. Structured JSON Logs & API Example

Every request and internal booking check emits single-line JSON keyed by `correlationId`:
```json
{
  "timestamp": "2026-12-18T03:54:12.140Z",
  "level": "WARN",
  "service": "coworking-room-scheduler",
  "event": "overlap_check_completed",
  "correlationId": "corr-incident-slow-db-911",
  "requestId": "corr-incident-slow-db-911",
  "roomId": "room_conference_a",
  "durationMs": 284.42,
  "hasConflict": false,
  "conflictCount": 0,
  "slowQueryDetected": true
}
```

Inspect logs scoped to one trace:
```bash
curl http://localhost:3000/api/observability/logs?correlationId=corr-incident-slow-db-911
```

---

## 3. Three Key Metrics & One Alert

### Three Key Metrics (`GET /api/observability/metrics`)
1. **`booking_overlap_check_duration_ms` (`count`, `avgMs`, `p95Ms`, `maxMs`):** Tracks interval collision query time inside `checkRoomOverlap`. A sudden p95 jump detects missing MongoDB compound indexes (`{ roomId, status, startTime, endTime }`) before booking timeouts cascade.
2. **`booking_overlap_conflicts_total` (`totalAttempts`, `confirmedCount`, `conflictCount`, `conflictRatePct`, `byRoom`):** Measures `409 Conflict` overlap rejections per room. Spikes reveal stale calendar UIs, retry storms, or room bottlenecks.
3. **`api_http_requests_total` (`total`, `byStatusFamily: 2xx/4xx/5xx`):** Monitors total traffic, validation/`409` rate (`4xx`), and unhandled server failures (`5xx`).

### Alert Rule (`GET /api/observability/alerts`)
- **Alert Name:** `RoomSchedulerOverlapLatencyAndConflictAlert` (`severity: CRITICAL`)
- **Triggers `FIRING` when any of:**
  - `booking_overlap_check_duration_ms.p95Ms > 250ms` (with `>= 3` samples), OR
  - `booking_overlap_conflicts_total.conflictRatePct > 40%` (double-booking storm with `>= 4` attempts), OR
  - `api_http_requests_total.byStatusFamily['5xx'] >= 1`.

---

## 4. How a Developer Diagnoses the Simulated Incident

Verified in [`test/test_observability.js`](./test/test_observability.js):
1. **Incident Triggered:** We simulate an unindexed MongoDB collection scan slowing `Booking.find(...)` in `checkRoomOverlap` by `280ms` during a `POST /api/bookings` call tagged with `X-Correlation-Id: corr-incident-slow-db-911`.
2. **Step 1 — Check Alert State:** `GET /api/observability/alerts` transitions from `state: "OK"` to **`state: "FIRING"`**, reporting `Overlap check p95 latency (>250ms) exceeded 250ms SLA` and listing `triggerCorrelationIds: ["corr-incident-slow-db-911"]`.
3. **Step 2 — Correlate Across Layers:** Developer queries `GET /api/observability/logs?correlationId=corr-incident-slow-db-911`.
4. **Step 3 — Pinpoint Root Cause:** Comparing `http_request_completed` (`~285ms`) against child event `overlap_check_completed` (`durationMs >= 260ms`, `slowQueryDetected: true`, `roomId: "room_conference_a"`) proves time was spent inside MongoDB overlap querying rather than JWT auth or Express serialization.
5. **Step 4 — Remediate:** Run MongoDB `.explain("executionStats")` and ensure the compound index `{ roomId: 1, status: 1, startTime: 1, endTime: 1 }` is active.

---

## 5. Verification

Run:
```bash
cd coworking-room-scheduler
npm run test:obs
```

Latest run (`2026-12-18`): **`3 / 3` integration tests passing** in `test/test_observability.js`.
