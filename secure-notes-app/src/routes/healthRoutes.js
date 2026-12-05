const express = require('express');
const router = express.Router();
const { isDbConnected } = require('../config/db');
const { isRedisReady } = require('../config/redis');

/**
 * Health check endpoint used by Docker Compose and container orchestrators
 * GET /health and GET /api/health
 */
function healthHandler(req, res) {
  const dbStatus = isDbConnected();
  const redisStatus = isRedisReady();

  if (!dbStatus) {
    return res.status(503).json({
      status: 'unhealthy',
      service: 'secure-notes-app',
      uptimeSeconds: Math.floor(process.uptime()),
      database: 'disconnected',
      redis: redisStatus ? 'connected' : 'disconnected',
      timestamp: new Date().toISOString()
    });
  }

  res.status(200).json({
    status: 'healthy',
    service: 'secure-notes-app',
    uptimeSeconds: Math.floor(process.uptime()),
    database: 'connected',
    redis: redisStatus ? 'connected' : 'degraded-bypass',
    timestamp: new Date().toISOString()
  });
}

router.get('/health', healthHandler);

module.exports = { router, healthHandler };
