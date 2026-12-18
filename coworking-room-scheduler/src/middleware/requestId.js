const crypto = require('crypto');

function requestIdMiddleware(req, res, next) {
  const correlationId =
    req.headers['x-correlation-id'] ||
    req.headers['x-request-id'] ||
    crypto.randomUUID();

  req.id = correlationId;
  req.correlationId = correlationId;
  res.setHeader('X-Request-Id', correlationId);
  res.setHeader('X-Correlation-Id', correlationId);
  next();
}

module.exports = requestIdMiddleware;
