const express = require('express');
const { observability } = require('../services/observabilityService');

const router = express.Router();

// GET /api/observability/metrics — expose 3 core metrics (overlap latency, conflict rate, HTTP volume/5xx)
router.get('/metrics', (req, res) => {
  res.status(200).json({
    success: true,
    correlationId: req.correlationId || req.id,
    data: observability.getMetricsSnapshot()
  });
});

// GET /api/observability/alerts — live evaluation of SLA latency & conflict storm alerts
router.get('/alerts', (req, res) => {
  const alertReport = observability.evaluateAlerts();
  res.status(200).json({
    success: true,
    correlationId: req.correlationId || req.id,
    data: alertReport
  });
});

// GET /api/observability/logs?correlationId=...&event=...&level=...
router.get('/logs', (req, res) => {
  const records = observability.queryLogs({
    correlationId: req.query.correlationId || null,
    event: req.query.event || null,
    level: req.query.level || null,
    limit: req.query.limit ? Number(req.query.limit) : 50
  });

  res.status(200).json({
    success: true,
    correlationId: req.correlationId || req.id,
    count: records.length,
    data: records
  });
});

module.exports = router;
