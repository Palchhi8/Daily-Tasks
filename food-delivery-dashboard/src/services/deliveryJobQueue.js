/**
 * Asynchronous Background Job Queue & Worker for Food Delivery Dashboard
 * Handles customer status/ETA notifications & external routing dispatches asynchronously
 * with idempotency deduplication, exponential backoff + jitter, and a Dead-Letter Queue (DLQ).
 */
const crypto = require('crypto');

function createDeliveryJobQueue(options = {}) {
  const baseBackoffMs = options.baseBackoffMs ?? 25;
  const maxAttempts = options.maxAttempts ?? 3;
  const jitterMaxMs = options.jitterMaxMs ?? 10;

  // Pluggable external notification/routing handler (simulated Twilio/FCM/Maps gateway)
  let workerHandler =
    options.handler ||
    (async (job) => {
      return {
        providerMessageId: `msg_${crypto.randomBytes(4).toString('hex')}`,
        deliveredTo: job.payload.customerPhone || 'push-token',
        processedAt: new Date().toISOString()
      };
    });

  const jobsById = new Map();
  const jobIdByIdempotencyKey = new Map();
  const processedGatewayKeys = new Set(); // Consumer-level idempotency ledger
  const deadLetterQueue = [];
  const pendingTimers = new Set();

  function setHandler(fn) {
    workerHandler = fn;
  }

  function computeBackoffMs(attemptNumber) {
    const exp = baseBackoffMs * Math.pow(2, Math.max(0, attemptNumber - 1));
    const jitter = jitterMaxMs > 0 ? Math.floor(Math.random() * jitterMaxMs) : 0;
    return exp + jitter;
  }

  function scheduleProcessing(job, delayMs = 0) {
    const timer = setTimeout(async () => {
      pendingTimers.delete(timer);
      await processJob(job.jobId);
    }, delayMs);
    // Allow process to exit cleanly if only background timers remain during tests
    if (typeof timer.unref === 'function') timer.unref();
    pendingTimers.add(timer);
  }

  /**
   * Enqueues an asynchronous notification/ETA job with strict producer idempotency.
   */
  function enqueue({ type, idempotencyKey, payload, customMaxAttempts }) {
    if (!idempotencyKey) {
      throw new Error('idempotencyKey is required for background delivery jobs.');
    }

    // Producer-side Idempotency: return existing job if already queued/completed
    const existingId = jobIdByIdempotencyKey.get(idempotencyKey);
    if (existingId && jobsById.has(existingId)) {
      const existing = jobsById.get(existingId);
      return {
        enqueued: false,
        deduplicated: true,
        job: structuredClone(existing)
      };
    }

    const jobId = `job_${crypto.randomBytes(4).toString('hex')}`;
    const job = {
      jobId,
      type,
      idempotencyKey,
      payload: structuredClone(payload),
      status: 'QUEUED',
      uiMessage: 'Order saved. Customer notification queued in background.',
      attempts: 0,
      maxAttempts: customMaxAttempts || maxAttempts,
      attemptHistory: [],
      result: null,
      lastError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    jobsById.set(jobId, job);
    jobIdByIdempotencyKey.set(idempotencyKey, jobId);

    // Dispatch asynchronously on next tick so HTTP API returns immediately
    scheduleProcessing(job, 0);

    return {
      enqueued: true,
      deduplicated: false,
      job: structuredClone(job)
    };
  }

  /**
   * Executes one attempt of a background job with consumer-side idempotency,
   * exponential backoff retries, and Dead-Letter Queue escalation.
   */
  async function processJob(jobId) {
    const job = jobsById.get(jobId);
    if (!job || job.status === 'COMPLETED' || job.status === 'DEAD_LETTERED') {
      return job || null;
    }

    job.status = 'PROCESSING';
    job.attempts += 1;
    job.updatedAt = new Date().toISOString();
    job.uiMessage = `Delivering customer alert (Attempt ${job.attempts}/${job.maxAttempts})...`;

    try {
      // Consumer-side Idempotency Check: never send duplicate SMS/Push twice for the same key!
      if (processedGatewayKeys.has(job.idempotencyKey)) {
        job.status = 'COMPLETED';
        job.uiMessage = 'Notification verified idempotently (already delivered).';
        job.updatedAt = new Date().toISOString();
        return job;
      }

      const result = await workerHandler(job);
      processedGatewayKeys.add(job.idempotencyKey);

      job.status = 'COMPLETED';
      job.result = result;
      job.uiMessage = 'Customer notification delivered.';
      job.updatedAt = new Date().toISOString();
      job.attemptHistory.push({
        attempt: job.attempts,
        outcome: 'SUCCESS',
        at: job.updatedAt
      });
      return job;
    } catch (err) {
      const failedAt = new Date().toISOString();
      job.lastError = err.message;
      job.attemptHistory.push({
        attempt: job.attempts,
        outcome: 'FAILED',
        error: err.message,
        at: failedAt
      });

      const retryable = err.retryable !== false;
      if (retryable && job.attempts < job.maxAttempts) {
        const delayMs = computeBackoffMs(job.attempts);
        job.status = 'RETRY_SCHEDULED';
        job.nextRetryDelayMs = delayMs;
        job.uiMessage = `Gateway transient failure. Retry ${job.attempts + 1}/${job.maxAttempts} scheduled in ${delayMs}ms.`;
        job.updatedAt = failedAt;
        scheduleProcessing(job, delayMs);
      } else {
        // Exhausted retries (or non-retryable error) -> Move to Dead-Letter Queue
        job.status = 'DEAD_LETTERED';
        job.uiMessage = 'Delivery notification failed permanently; escalated to Ops Dead-Letter Queue.';
        job.failedAt = failedAt;
        job.updatedAt = failedAt;
        deadLetterQueue.push(structuredClone(job));
      }
      return job;
    }
  }

  /**
   * Replays a dead-lettered job once the downstream notification/maps provider recovers.
   */
  function replayDeadLetter(jobId) {
    const dlqIdx = deadLetterQueue.findIndex((j) => j.jobId === jobId);
    if (dlqIdx === -1) return null;

    deadLetterQueue.splice(dlqIdx, 1);
    const job = jobsById.get(jobId);
    if (!job) return null;

    job.status = 'QUEUED';
    job.attempts = 0;
    job.lastError = null;
    job.uiMessage = 'Replayed from Dead-Letter Queue; queued for delivery.';
    job.updatedAt = new Date().toISOString();
    scheduleProcessing(job, 0);
    return structuredClone(job);
  }

  function getJob(jobId) {
    const j = jobsById.get(jobId);
    return j ? structuredClone(j) : null;
  }

  function getJobsForOrder(orderId) {
    return Array.from(jobsById.values())
      .filter((j) => j.payload?.orderId === orderId)
      .map((j) => structuredClone(j));
  }

  function getDeadLetterQueue() {
    return deadLetterQueue.map((j) => structuredClone(j));
  }

  function reset() {
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    jobsById.clear();
    jobIdByIdempotencyKey.clear();
    processedGatewayKeys.clear();
    deadLetterQueue.length = 0;
  }

  return {
    enqueue,
    processJob,
    replayDeadLetter,
    getJob,
    getJobsForOrder,
    getDeadLetterQueue,
    setHandler,
    reset,
    computeBackoffMs
  };
}

// Shared singleton queue used by Express routes
const deliveryJobQueue = createDeliveryJobQueue();

module.exports = {
  createDeliveryJobQueue,
  deliveryJobQueue
};
