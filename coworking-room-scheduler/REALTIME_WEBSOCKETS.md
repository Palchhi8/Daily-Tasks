# Day-13 — Realtime WebSockets: Coworking Room Scheduler

Realtime **Live Room Availability & Overlap Prevention Stream** (`/ws/rooms`) implemented with `ws` and integrated with the Express booking endpoints (`POST /api/bookings`, `DELETE /api/bookings/:bookingId`).

---

## 1. Realtime Architecture & Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Bob as Member Bob (Calendar UI)
    actor Alice as Member Alice (API Client)
    participant API as Express Booking API
    participant Hub as WebSocket Hub (`/ws/rooms`)
    participant DB as MongoDB Atlas

    Bob->>Hub: HTTP Upgrade /ws/rooms (Authorization: Bearer <JWT>)
    Hub->>Hub: Verify JWT signature & expiry (401 if invalid)
    Hub-->>Bob: { event: "connection.ready", currentSeqByRoom }
    Bob->>Hub: { event: "room.subscribe", roomId: "room_conference_a", lastSeq: 0 }
    Hub-->>Bob: { event: "room.sync_snapshot", seq: 0, activeSlots: [...] }

    Alice->>API: POST /api/bookings (09:00–11:00 room_conference_a)
    API->>DB: Overlap Check + Booking.create(bk_...)
    API->>Hub: publishBookingEvent("booking.created", seq=1)
    Hub-->>Bob: { event: "booking.created", seq: 1, purpose: "Reserved (Private)" }
    Note over Bob: Calendar locks 09:00–11:00 instantly (prevents 409 conflict!)

    Bob--xHub: Transient Wi-Fi Drop (at lastSeq = 2)
    Alice->>API: POST /api/bookings (13:00–15:00) -> seq = 3 buffered
    Bob->>Hub: Reconnect + room.subscribe { lastSeq: 2 }
    Hub-->>Bob: Replays missed seq=3 event + { event: "room.subscribed", replayedCount: 1 }
```

---

## 2. Event Names & Payload Contracts

### Client → Server Control Events
| Event | Payload Example | Purpose |
| :--- | :--- | :--- |
| `room.subscribe` | `{"event":"room.subscribe","roomId":"room_conference_a","lastSeq":2}` | Subscribe to room updates; resumes from `lastSeq` if within buffer. |
| `room.unsubscribe` | `{"event":"room.unsubscribe","roomId":"room_conference_a"}` | Unsubscribe from room notifications. |
| `ping` | `{"event":"ping","ts":1733633000000}` | Application-level heartbeat check. |

### Server → Client Broadcast Events
All booking events share a canonical envelope:
```json
{
  "eventId": "evt_7f4b21d9-...",
  "event": "booking.created",
  "roomId": "room_conference_a",
  "seq": 1,
  "version": 1,
  "emittedAt": "2026-12-08T04:54:31.480Z",
  "payload": {
    "bookingId": "bk_1eadb5ec",
    "roomId": "room_conference_a",
    "startTime": "2026-12-09T03:30:00.000Z",
    "endTime": "2026-12-09T05:30:00.000Z",
    "status": "CONFIRMED",
    "purpose": "Reserved (Private)",
    "bookedBy": { "name": "Alice Member" }
  }
}
```
- **`connection.ready`:** Sent on handshake with authenticated `userId`, `role`, `heartbeatIntervalMs`, and `currentSeqByRoom`.
- **`room.sync_snapshot`:** Sent on fresh subscribe or when `lastSeq` falls behind the 100-event ring buffer.
- **`booking.created` / `booking.cancelled`:** Pushed immediately when `POST /api/bookings` or `DELETE /api/bookings/:bookingId` commits to MongoDB Atlas.
- **`error`:** Signals protocol/room validation failures (`ROOM_NOT_FOUND`, `INVALID_ROOM_ID`).

---

## 3. Reconnect, Authorization & Stale/Duplicate Handling

### A. Authorization & Role-Based PII Redaction
- **Upgrade Auth:** `wsHub` intercepts the HTTP `upgrade` event on `/ws/rooms` and validates `Authorization: Bearer <token>` (or `?token=<jwt>`). Missing, invalid, or expired JWTs receive `HTTP/1.1 401 Unauthorized` before a WebSocket frame is ever accepted.
- **Room Validation:** Unknown `roomId` subscriptions are rejected with `{ event: "error", code: "ROOM_NOT_FOUND" }`.
- **PII Redaction:** For non-owner `MEMBER` subscribers, `bookedBy.email` and `bookedBy.id` are stripped and `purpose` is masked as `"Reserved (Private)"`. `ADMIN` connections receive full operational metadata.

### B. Reconnect Behavior (`RoomSchedulerWsClient`)
- **Exponential Backoff + Jitter:** `baseBackoffMs * 2^attempt + jitter`, capped at `maxBackoffMs`, preventing thundering-herd reconnect storms after a server restart.
- **Missed-Event Replay:** Client stores `lastSeqByRoom.get(roomId)` and passes `lastSeq` on `room.subscribe`. The server replays missed events (`evt.seq > lastSeq`) from its per-room ring buffer (`MAX_BUFFER_PER_ROOM = 100`), or falls back cleanly to a fresh `room.sync_snapshot` if the client was offline longer than the buffer window.
- **Heartbeat Pruning:** Server pings sockets every `25s` and calls `terminate()` on dead half-open connections.

### C. Stale & Duplicate Event Handling
- **Duplicate Check (`seenEventIds`):** Every event carries a unique `eventId`. [`RoomSchedulerWsClient.processIncomingMessage()`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/coworking-room-scheduler/src/realtime/wsClientHelper.js#L105-L162) drops already-processed IDs (`DUPLICATE_EVENT_ID`), keeping replays idempotent.
- **Stale Sequence Guard (`seq <= lastSeq`):** Each room increments a monotonic `seq` counter (`1, 2, 3...`). Out-of-order delayed deliveries with `msg.seq <= lastSeqByRoom.get(roomId)` are rejected (`STALE_SEQUENCE`) so an older `booking.created` packet can never overwrite a newer `booking.cancelled` state.

---

## 4. Verification Evidence

Run live against MongoDB Atlas (`coworking_scheduler_db`):
```bash
cd coworking-room-scheduler
npm run test:ws
npm test
```

![Coworking Realtime WebSockets Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/coworking-room-scheduler/realtime_ws_screenshot.png)
