/**
 * Automated Verification Suite: Day-16 Queue & Background Jobs
 * Context: Food Delivery Dashboard (Order Status & Delivery ETA Notifications)
 *
 * Verifies:
 *  - Immediate HTTP response (`QUEUED` state for UI) decoupled from slow external gateway
 *  - Exponential backoff retries on transient 503 gateway failures
 *  - Dead-Letter Queue (DLQ) escalation after maxAttempts & safe replay endpoint
 *  - Producer-side and Consumer-side Idempotency (zero duplicate customer SMS alerts)
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');
const Order = require('../src/models/Order');
const { deliveryJobQueue, createDeliveryJobQueue } = require('../src/services/deliveryJobQueue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('Food Delivery Dashboard — Background Job Queue, Retries, DLQ & Idempotency', () => {
  let server;
  let baseUrl;
  let origFindOne;
  let memoryOrders;

  before(async () => {
    origFindOne = Order.findOne;
    Order.findOne = async ({ orderId }) => {
      const doc = memoryOrders[orderId];
      if (!doc) return null;
      doc.save = async () => doc;
      return doc;
    };

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => {
    deliveryJobQueue.reset();
    memoryOrders = {
      ord_pizza_101: {
        orderId: 'ord_pizza_101',
        customer: { name: 'Homer Simpson', phone: '+1-555-0147' },
        status: 'PREPARING',
        timeline: [{ status: 'PREPARING', timestamp: new Date(), note: 'In oven' }],
        courier: { name: 'Carlos Ruiz', phone: '+1-555-0819', vehicleType: 'E_BIKE' },
        eta: {
          estimatedDeliveryTime: new Date(Date.now() + 20 * 60000),
          estimatedMinutesRemaining: 20,
          trafficDelayMinutes: 0
        }
      }
    };
  });

  after(async () => {
    deliveryJobQueue.reset();
    Order.findOne = origFindOne;
    if (server) await new Promise((r) => server.close(r));
  });

  it('returns immediate 200 OK with QUEUED job metadata while slow notification runs asynchronously', async () => {
    let gatewayInvocations = 0;
    deliveryJobQueue.setHandler(async (job) => {
      await sleep(30);
      gatewayInvocations += 1;
      return { deliveredTo: job.payload.customerPhone, channel: 'SMS' };
    });

    const res = await fetch(`${baseUrl}/api/orders/ord_pizza_101/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'OUT_FOR_DELIVERY', note: 'Picked up' })
    });
    const json = await res.json();

    assert.equal(res.status, 200);
    assert.equal(json.data.currentStatus, 'OUT_FOR_DELIVERY');
    assert.equal(json.data.notificationJob.status, 'QUEUED');
    assert.match(json.data.notificationJob.uiMessage, /queued/i);

    const jobId = json.data.notificationJob.jobId;
    await sleep(80);

    const pollRes = await fetch(`${baseUrl}/api/orders/jobs/${jobId}`);
    const pollJson = await pollRes.json();
    assert.equal(pollRes.status, 200);
    assert.equal(pollJson.data.status, 'COMPLETED');
    assert.equal(pollJson.data.attempts, 1);
    assert.equal(gatewayInvocations, 1);
  });

  it('retries transient failures with exponential backoff and completes on recovery', async () => {
    const queue = createDeliveryJobQueue({ baseBackoffMs: 15, jitterMaxMs: 5, maxAttempts: 3 });
    assert.ok(queue.computeBackoffMs(2) > queue.computeBackoffMs(1) - 10);

    let callCount = 0;
    queue.setHandler(async () => {
      callCount += 1;
      if (callCount < 3) {
        throw new Error('503 SMS Gateway Timeout');
      }
      return { delivered: true };
    });

    const { job } = queue.enqueue({
      type: 'ETA_DELAY_NOTIFICATION',
      idempotencyKey: 'ord_pizza_101:retry_test',
      payload: { orderId: 'ord_pizza_101', estimatedMinutesRemaining: 25 }
    });

    await sleep(120);
    const done = queue.getJob(job.jobId);
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.attempts, 3);
    assert.equal(done.attemptHistory.length, 3);
    assert.equal(done.attemptHistory[0].outcome, 'FAILED');
    assert.equal(done.attemptHistory[1].outcome, 'FAILED');
    assert.equal(done.attemptHistory[2].outcome, 'SUCCESS');
    queue.reset();
  });

  it('escalates permanently failing jobs to Dead-Letter Queue (DLQ) and supports replay after recovery', async () => {
    let providerHealthy = false;
    deliveryJobQueue.setHandler(async () => {
      if (!providerHealthy) {
        throw new Error('503 Push Provider Outage');
      }
      return { replayedSuccessfully: true };
    });

    const res = await fetch(`${baseUrl}/api/orders/ord_pizza_101/eta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        estimatedMinutesRemaining: 22,
        trafficDelayMinutes: 8,
        delayReason: 'Bridge lane closure'
      })
    });
    const jobId = (await res.json()).data.notificationJob.jobId;

    // Wait for 3 attempts with default 25ms base backoff (~25 + 50ms)
    await sleep(180);

    const dlqRes = await fetch(`${baseUrl}/api/orders/jobs/dlq`);
    const dlqJson = await dlqRes.json();
    assert.equal(dlqRes.status, 200);
    assert.equal(dlqJson.count, 1);
    assert.equal(dlqJson.data[0].jobId, jobId);
    assert.equal(dlqJson.data[0].status, 'DEAD_LETTERED');
    assert.equal(dlqJson.data[0].attempts, 3);

    // Recover downstream provider and replay from DLQ
    providerHealthy = true;
    const replayRes = await fetch(`${baseUrl}/api/orders/jobs/dlq/${jobId}/replay`, { method: 'POST' });
    assert.equal(replayRes.status, 200);
    await sleep(50);

    const afterReplay = await (await fetch(`${baseUrl}/api/orders/jobs/${jobId}`)).json();
    assert.equal(afterReplay.data.status, 'COMPLETED');
    assert.equal((await (await fetch(`${baseUrl}/api/orders/jobs/dlq`)).json()).count, 0);
  });

  it('enforces producer and consumer idempotency so duplicate triggers never send duplicate customer SMS', async () => {
    let smsSentCount = 0;
    deliveryJobQueue.setHandler(async () => {
      smsSentCount += 1;
      return { sent: true };
    });

    const sharedKey = 'ord_pizza_101:eta:custom_key_42';
    const r1 = await fetch(`${baseUrl}/api/orders/ord_pizza_101/eta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': sharedKey },
      body: JSON.stringify({ estimatedMinutesRemaining: 18, trafficDelayMinutes: 2 })
    });
    const j1 = await r1.json();

    // Duplicate retry request with identical X-Idempotency-Key
    const r2 = await fetch(`${baseUrl}/api/orders/ord_pizza_101/eta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': sharedKey },
      body: JSON.stringify({ estimatedMinutesRemaining: 18, trafficDelayMinutes: 2 })
    });
    const j2 = await r2.json();

    assert.equal(j1.data.notificationJob.deduplicated, false);
    assert.equal(j2.data.notificationJob.deduplicated, true);
    assert.equal(j2.data.notificationJob.jobId, j1.data.notificationJob.jobId);

    await sleep(50);
    assert.equal(smsSentCount, 1, 'Gateway must be invoked strictly once for duplicate requests');

    const orderJobs = await (await fetch(`${baseUrl}/api/orders/ord_pizza_101/jobs`)).json();
    assert.equal(orderJobs.count, 1);
  });
});
