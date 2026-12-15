const express = require('express');
const authRoutes = require('./routes/authRoutes');
const noteRoutes = require('./routes/noteRoutes');
const { router: ragRoutes, ragService } = require('./routes/ragRoutes');
const { router: healthRoutes, healthHandler } = require('./routes/healthRoutes');

const app = express();

app.use(express.json());

// Root and Health endpoints for Docker health checks
app.get('/health', healthHandler);
app.use('/api', healthRoutes);

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/rag', ragRoutes);

app.locals.ragService = ragService;

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'NotFound',
    message: `Endpoint '${req.method} ${req.url}' does not exist.`
  });
});

// Centralized error boundary
app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err);
  res.status(err.statusCode || 500).json({
    success: false,
    error: err.statusCode === 400 ? 'BadRequest' : 'InternalServerError',
    message: err.message || 'An unexpected error occurred.'
  });
});

module.exports = app;
