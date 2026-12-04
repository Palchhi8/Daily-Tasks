const express = require('express');
const { z } = require('zod');
const AppError = require('../errors/AppError');

const voteSchema = z.object({
  value: z.union([z.literal(1), z.literal(-1)], {
    message: 'vote value must be 1 or -1'
  })
});

const acceptSchema = z.object({
  answerId: z.string().min(1, { message: 'answerId is required' })
});

const moderateSchema = z.object({
  answerId: z.string().optional(),
  status: z.enum(['ACTIVE', 'LOCKED', 'HIDDEN', 'REMOVED']),
  reason: z.string().min(3).max(200).optional()
});

function requireAuth(req, res, next) {
  const userId = req.headers['x-user-id'];
  const role = (req.headers['x-user-role'] || 'MEMBER').toUpperCase();

  if (!userId || typeof userId !== 'string') {
    return next(AppError.unauthorized('Missing x-user-id authentication header.', 'AUTH_REQUIRED'));
  }

  req.user = { id: userId, role };
  next();
}

function validateBody(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues || [];
      return next(AppError.badRequest('Request body validation failed', 'VALIDATION_ERROR', issues));
    }
    req.body = parsed.data;
    next();
  };
}

function createQaRouter(qaService) {
  const router = express.Router();

  // GET /api/questions/:questionId
  router.get('/:questionId', (req, res, next) => {
    try {
      const question = qaService.getQuestion(req.params.questionId);
      res.status(200).json({ success: true, requestId: req.id, data: question });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/questions/:questionId/answers/:answerId/vote
  router.post(
    '/:questionId/answers/:answerId/vote',
    requireAuth,
    validateBody(voteSchema),
    (req, res, next) => {
      try {
        const result = qaService.castVote({
          questionId: req.params.questionId,
          answerId: req.params.answerId,
          userId: req.user.id,
          value: req.body.value
        });
        res.status(200).json({ success: true, requestId: req.id, data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/questions/:questionId/accept
  router.post(
    '/:questionId/accept',
    requireAuth,
    validateBody(acceptSchema),
    (req, res, next) => {
      try {
        const result = qaService.acceptAnswer({
          questionId: req.params.questionId,
          answerId: req.body.answerId,
          actingUserId: req.user.id
        });
        res.status(200).json({ success: true, requestId: req.id, data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/questions/:questionId/moderate
  router.patch(
    '/:questionId/moderate',
    requireAuth,
    validateBody(moderateSchema),
    (req, res, next) => {
      try {
        const result = qaService.moderatePost({
          questionId: req.params.questionId,
          answerId: req.body.answerId || null,
          actorRole: req.user.role,
          targetStatus: req.body.status,
          reason: req.body.reason
        });
        res.status(200).json({ success: true, requestId: req.id, data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = { createQaRouter };
