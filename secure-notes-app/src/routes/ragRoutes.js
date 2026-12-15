const express = require('express');
const { z } = require('zod');
const { authenticateToken } = require('../middleware/auth');
const { createRagService } = require('../services/ragService');

const ragService = createRagService();

const askSchema = z.object({
  query: z.string().trim().min(3, 'Query must be at least 3 characters').max(500),
  topK: z.number().int().min(1).max(6).optional().default(3)
});

const router = express.Router();

// GET /api/rag/docs — inspect indexed knowledge base document metadata (protected)
router.get('/docs', authenticateToken, (req, res) => {
  const isAdmin = req.user && req.user.role === 'ADMIN';
  const docs = ragService
    .getCorpusSummary()
    .filter((d) => d.classification !== 'ADMIN_ONLY' || isAdmin);

  return res.status(200).json({
    success: true,
    count: docs.length,
    docs
  });
});

// POST /api/rag/ask — retrieve top matching chunks & generate a grounded security answer
router.post('/ask', authenticateToken, async (req, res, next) => {
  try {
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Invalid RAG query payload',
        details: parsed.error.issues
      });
    }

    const result = await ragService.ask({
      query: parsed.data.query,
      topK: parsed.data.topK,
      actingRole: (req.user && req.user.role) || 'USER'
    });

    return res.status(200).json({
      success: true,
      data: result
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = { router, ragService };
