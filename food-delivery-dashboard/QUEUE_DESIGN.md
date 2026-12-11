# Day-16 — Queue & Background Jobs: Food Delivery Dashboard

Asynchronous **Customer Delivery Status & ETA Notification Dispatch Queue** (`src/services/deliveryJobQueue.js`) decoupled from `PATCH /api/orders/:orderId/status` and `PATCH /api/orders/:orderId/eta`.

---

## 1. Asynchronous Flow & Job Lifecycle

```mermaid
flowchart LR
    API[PATCH /api/orders/:id/status or /eta] -->|1. Save to DB| DB[(MongoDB Order)]
    API -->|2. Enqueue + Idempotency Key| Queue[Delivery Job Queue]
    API -->|3. Return 200 OK < 15ms| UI[Dashboard sees QUEUED badge]
    Queue --> Worker[Async Worker]
    Worker -->|Success| Done[COMPLETED<br>UI: Customer notified]
    Worker -->|503 / Timeout| Retry{attempts < 3?}
    Retry -->|Yes: Exp Backoff + Jitter| Queue
    Retry -->|No| DLQ[[Dead-Letter Queue]]
    DLQ -->|Ops Replay POST /jobs/dlq/:id/replay| Queue
```

---

## 2. Job Specification

### A. Job Payload Contract
```json
{
  "jobId": "job_059287d6",
  "type": "DELIVERY_STATUS_NOTIFICATION",
  "idempotencyKey": "ord_pizza_101:OUT_FOR_DELIVERY:tl4",
  "payload": {
    "orderId": "ord_pizza_101",
    "previousStatus": "PREPARING",
    "newStatus": "OUT_FOR_DELIVERY",
    "customerPhone": "+1-555-0147",
    "estimatedMinutesRemaining": 20,
    "courierName": "Carlos Ruiz"
  },
  "attempts": 0,
  "maxAttempts": 3,
  "status": "QUEUED"
}
```

### B. Retries & Exponential Backoff
- Transient gateway errors (`503`, `429`, timeouts) reschedule automatically with exponential backoff plus random jitter: `delay = baseBackoffMs * 2^(attempts - 1) + jitter`.
- Each attempt is logged in `attemptHistory` (`{ attempt, outcome, error, at }`).

### C. Dead-Letter Handling (`DLQ`)
- After `3` failed attempts (`attempts >= maxAttempts`) or on a non-retryable validation failure, the job moves to **`DEAD_LETTERED`** inside `deadLetterQueue`.
- Dispatchers inspect failed notifications via `GET /api/orders/jobs/dlq` and safely trigger recovery via `POST /api/orders/jobs/dlq/:jobId/replay`.

### D. Idempotency (Producer + Consumer)
- **Producer-Side:** Enqueueing twice with the same `X-Idempotency-Key` (or `(orderId, status, timelineLength)`) returns `{ deduplicated: true, jobId }` without queueing a second job.
- **Consumer-Side:** `processedGatewayKeys` tracks completed `idempotencyKey`s so crash-recovery replays never send duplicate SMS/push messages to the customer.

### E. What the User Sees While Processing
- Restaurant/driver callers receive `200 OK` immediately (`~1–21ms`) containing `notificationJob.status: "QUEUED"` and `uiMessage: "Order saved. Customer notification queued in background."`.
- Polling `GET /api/orders/jobs/:jobId` or `GET /api/orders/:orderId/jobs` displays live progress badges:
  - `QUEUED` → *"Order saved. Customer notification queued in background."*
  - `PROCESSING` → *"Delivering customer alert (Attempt 1/3)..."*
  - `RETRY_SCHEDULED` → *"Gateway transient failure. Retry 2/3 scheduled..."*
  - `COMPLETED` → *"Customer notification delivered."*
  - `DEAD_LETTERED` → *"Delivery notification failed permanently; escalated to Ops Dead-Letter Queue."*

---

## 3. Trade-Off Note

> [!NOTE]
> ### Eventual Notification Consistency + In-Process Queue vs. Synchronous Call / External Broker
> - **Why Async vs. Synchronous SMS/Maps:** Calling Twilio/FCM inside `PATCH /status` would block the restaurant tablet and risk failing valid order status updates whenever external providers have latency spikes (`503`). Decoupling guarantees fast, reliable order state persistence while trading immediate notification delivery for **eventual consistency** (typically `<100ms`, or retry/DLQ on outage).
> - **In-Memory Queue vs. External Redis/BullMQ Broker:** This implementation uses an in-process queue (`deliveryJobQueue.js`) with clean adapter boundaries so local dev & GitHub Actions CI run zero-dependency tests in `1.3s`. The trade-off is that un-persisted in-flight jobs would be lost on process crash—in multi-replica production, swap the storage backing of `createDeliveryJobQueue` to **Redis Streams / BullMQ** while keeping the exact same idempotency keys and DLQ contract.

---

## 4. Verification Evidence (`npm run lint && npm test`)

- **ESLint (`npm run lint`):** `0` errors, `0` warnings.
- **Test Suite (`npm test`):** **15/15 tests passing** across 3 suites in `1289ms` (`11` order/validation tests + `4` background queue tests covering async `QUEUED`, exponential retries, `DLQ` replay, and idempotency).

![Background Job Queue Verification Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/queue_jobs_screenshot.png)
