const express = require('express');
const router = express.Router();
const { isDbConnected } = require('../config/db');

/**
 * Health check endpoint used by Docker Compose and container orchestrators
 * GET /health and GET /api/health
 */
function healthHandler(req, res) {
  const dbStatus = isDbConnected();

  if (!dbStatus) {
    return res.status(503).json({
      status: 'unhealthy',
      service: 'secure-notes-app',
      uptimeSeconds: Math.floor(process.uptime()),
      database: 'disconnected',
      timestamp: new Date().toISOString()
    });
  }

  res.status(200).json({
    status: 'healthy',
    service: 'secure-notes-app',
    uptimeSeconds: Math.floor(process.uptime()),
    database: 'connected',
    timestamp: new Date().toISOString()
  });
}

router.get('/health', healthHandler);

module.exports = { router, healthHandler };
