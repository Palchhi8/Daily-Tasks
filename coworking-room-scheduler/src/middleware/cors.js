/**
 * Explicit CORS Middleware for Coworking Room Scheduler
 * Enforces an origin allowlist and handles browser preflight (OPTIONS) requests
 * for authenticated booking endpoints carrying Authorization & Content-Type headers.
 */
const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'https://scheduler.coworking.io'
];

function getAllowedOrigins() {
  if (process.env.CORS_ALLOWED_ORIGINS) {
    return process.env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  const allowedOrigins = getAllowedOrigins();

  // Always signal caches that response headers depend on Origin
  res.setHeader('Vary', 'Origin');

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  // Handle CORS Preflight cleanly before reaching route handlers / 404 boundary
  if (req.method === 'OPTIONS') {
    if (origin && !allowedOrigins.includes(origin)) {
      return res.status(403).json({
        success: false,
        error: 'CORSOriginDenied',
        message: `Origin '${origin}' is not permitted by Coworking Scheduler CORS policy.`,
        requestId: req.id
      });
    }
    return res.status(204).end();
  }

  next();
}

module.exports = { corsMiddleware, getAllowedOrigins, DEFAULT_ALLOWED_ORIGINS };
