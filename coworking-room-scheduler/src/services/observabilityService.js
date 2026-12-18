/**
 * Day-22: Observability Service (Structured Logs, 3 Key Metrics, Alert Rule)
 * Context: Coworking Room Scheduler (resource booking & overlap prevention)
 */
const MAX_LOG_BUFFER = 500;
const OVERLAP_P95_THRESHOLD_MS = 250;
const CONFLICT_STORM_RATE_PCT = 40;
const SERVER_ERROR_THRESHOLD = 1;

function percentile(values, p) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function createObservabilityService() {
  const logs = [];
  const metrics = {
    httpRequestsTotal: 0,
    httpByStatusFamily: { '2xx': 0, '4xx': 0, '5xx': 0 },
    bookingAttemptsTotal: 0,
    bookingConfirmedTotal: 0,
    bookingOverlapConflictsTotal: 0,
    bookingConflictsByRoom: {},
    overlapCheckDurationsMs: []
  };

  function emitLog(level, event, fields = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service: 'coworking-room-scheduler',
      event,
      correlationId: fields.correlationId || 'none',
      requestId: fields.requestId || fields.correlationId || 'none',
      ...fields
    };

    logs.push(entry);
    if (logs.length > MAX_LOG_BUFFER) {
      logs.shift();
    }

    if (process.env.OBS_SILENT !== 'true') {
      const serialized = JSON.stringify(entry);
      if (level === 'ERROR') {
        console.error(serialized);
      } else if (level === 'WARN') {
        console.warn(serialized);
      } else {
        console.log(serialized);
      }
    }

    return entry;
  }

  function recordHttpRequest({ method, path, statusCode, durationMs, correlationId, requestId }) {
    metrics.httpRequestsTotal += 1;
    if (statusCode >= 500) metrics.httpByStatusFamily['5xx'] += 1;
    else if (statusCode >= 400) metrics.httpByStatusFamily['4xx'] += 1;
    else metrics.httpByStatusFamily['2xx'] += 1;

    const level = statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO';
    emitLog(level, 'http_request_completed', {
      correlationId,
      requestId,
      method,
      path,
      statusCode,
      durationMs: Number(durationMs)
    });
  }

  function recordOverlapCheck({ roomId, durationMs, hasConflict, conflictCount = 0, correlationId }) {
    const rounded = Number(durationMs.toFixed(2));
    metrics.overlapCheckDurationsMs.push(rounded);
    if (metrics.overlapCheckDurationsMs.length > 500) {
      metrics.overlapCheckDurationsMs.shift();
    }

    const level = rounded > OVERLAP_P95_THRESHOLD_MS ? 'WARN' : 'INFO';
    emitLog(level, 'overlap_check_completed', {
      correlationId,
      roomId,
      durationMs: rounded,
      hasConflict,
      conflictCount,
      slowQueryDetected: rounded > OVERLAP_P95_THRESHOLD_MS
    });
  }

  function recordBookingOutcome({ roomId, bookingId = null, outcome, correlationId }) {
    metrics.bookingAttemptsTotal += 1;
    if (outcome === 'CONFIRMED') {
      metrics.bookingConfirmedTotal += 1;
      emitLog('INFO', 'booking_confirmed', { correlationId, roomId, bookingId });
    } else if (outcome === 'CONFLICT') {
      metrics.bookingOverlapConflictsTotal += 1;
      metrics.bookingConflictsByRoom[roomId] = (metrics.bookingConflictsByRoom[roomId] || 0) + 1;
      emitLog('WARN', 'booking_overlap_conflict', { correlationId, roomId });
    }
  }

  function getMetricsSnapshot() {
    const samples = metrics.overlapCheckDurationsMs;
    const count = samples.length;
    const sumMs = samples.reduce((acc, v) => acc + v, 0);
    const avgMs = count > 0 ? Number((sumMs / count).toFixed(2)) : 0;
    const p95Ms = percentile(samples, 95);
    const maxMs = count > 0 ? Math.max(...samples) : 0;

    const conflictRatePct =
      metrics.bookingAttemptsTotal > 0
        ? Number(
            ((metrics.bookingOverlapConflictsTotal / metrics.bookingAttemptsTotal) * 100).toFixed(2)
          )
        : 0;

    return {
      // Key Metric 1: Overlap Interval Query Latency
      booking_overlap_check_duration_ms: {
        count,
        avgMs,
        p95Ms,
        maxMs,
        thresholdMs: OVERLAP_P95_THRESHOLD_MS
      },
      // Key Metric 2: Double-Booking / Overlap Conflict Rate
      booking_overlap_conflicts_total: {
        totalAttempts: metrics.bookingAttemptsTotal,
        confirmedCount: metrics.bookingConfirmedTotal,
        conflictCount: metrics.bookingOverlapConflictsTotal,
        conflictRatePct,
        byRoom: { ...metrics.bookingConflictsByRoom }
      },
      // Key Metric 3: API Error & Throughput Summary
      api_http_requests_total: {
        total: metrics.httpRequestsTotal,
        byStatusFamily: { ...metrics.httpByStatusFamily }
      }
    };
  }

  function evaluateAlerts() {
    const snapshot = getMetricsSnapshot();
    const overlapLatency = snapshot.booking_overlap_check_duration_ms;
    const conflicts = snapshot.booking_overlap_conflicts_total;
    const errors5xx = snapshot.api_http_requests_total.byStatusFamily['5xx'];

    const latencyBreached =
      overlapLatency.count >= 3 && overlapLatency.p95Ms > OVERLAP_P95_THRESHOLD_MS;
    const conflictStorm =
      conflicts.totalAttempts >= 4 && conflicts.conflictRatePct > CONFLICT_STORM_RATE_PCT;
    const serverErrorsPresent = errors5xx >= SERVER_ERROR_THRESHOLD;

    const triggeredReasons = [];
    if (latencyBreached) {
      triggeredReasons.push(
        `Overlap check p95 latency (${overlapLatency.p95Ms}ms) exceeded ${OVERLAP_P95_THRESHOLD_MS}ms SLA`
      );
    }
    if (conflictStorm) {
      triggeredReasons.push(
        `Overlap conflict rate (${conflicts.conflictRatePct}%) exceeded ${CONFLICT_STORM_RATE_PCT}% threshold`
      );
    }
    if (serverErrorsPresent) {
      triggeredReasons.push(`API returned ${errors5xx} 5xx server error(s)`);
    }

    const firing = triggeredReasons.length > 0;
    const suspiciousCorrelationIds = [
      ...new Set(
        logs
          .filter(
            (l) =>
              l.level === 'ERROR' ||
              l.slowQueryDetected === true ||
              l.event === 'booking_overlap_conflict'
          )
          .map((l) => l.correlationId)
          .filter((id) => id && id !== 'none')
      )
    ];

    return {
      alertName: 'RoomSchedulerOverlapLatencyAndConflictAlert',
      state: firing ? 'FIRING' : 'OK',
      severity: firing ? 'CRITICAL' : 'NONE',
      triggeredReasons,
      triggerCorrelationIds: suspiciousCorrelationIds.slice(-10),
      runbook:
        '1. Filter structured logs by triggerCorrelationIds -> 2. Check overlap_check_completed durationMs & roomId -> 3. Verify MongoDB compound index {roomId,status,startTime,endTime}.',
      evaluatedAt: new Date().toISOString(),
      metrics: snapshot
    };
  }

  function queryLogs({ correlationId = null, event = null, level = null, limit = 50 } = {}) {
    return logs
      .filter((entry) => {
        if (correlationId && entry.correlationId !== correlationId) return false;
        if (event && entry.event !== event) return false;
        if (level && entry.level !== String(level).toUpperCase()) return false;
        return true;
      })
      .slice(-Math.min(200, Math.max(1, limit)));
  }

  function reset() {
    logs.length = 0;
    metrics.httpRequestsTotal = 0;
    metrics.httpByStatusFamily = { '2xx': 0, '4xx': 0, '5xx': 0 };
    metrics.bookingAttemptsTotal = 0;
    metrics.bookingConfirmedTotal = 0;
    metrics.bookingOverlapConflictsTotal = 0;
    metrics.bookingConflictsByRoom = {};
    metrics.overlapCheckDurationsMs = [];
  }

  return {
    emitLog,
    recordHttpRequest,
    recordOverlapCheck,
    recordBookingOutcome,
    getMetricsSnapshot,
    evaluateAlerts,
    queryLogs,
    reset
  };
}

const observability = createObservabilityService();

module.exports = {
  OVERLAP_P95_THRESHOLD_MS,
  CONFLICT_STORM_RATE_PCT,
  createObservabilityService,
  observability
};
