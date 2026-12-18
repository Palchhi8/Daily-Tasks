const { observability } = require('../services/observabilityService');

function requestLoggerMiddleware(req, res, next) {
  const startHrTime = process.hrtime();
  const correlationId = req.correlationId || req.id;

  observability.emitLog('INFO', 'http_request_started', {
    correlationId,
    requestId: req.id,
    method: req.method,
    path: req.originalUrl
  });

  res.on('finish', () => {
    const elapsedHrTime = process.hrtime(startHrTime);
    const durationMs = Number((elapsedHrTime[0] * 1000 + elapsedHrTime[1] / 1e6).toFixed(2));
    observability.recordHttpRequest({
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs,
      correlationId,
      requestId: req.id
    });
  });

  next();
}

module.exports = requestLoggerMiddleware;
