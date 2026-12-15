const express = require('express');
const fs = require('fs');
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

function createQaRouter(qaService, attachmentStorage = null, semanticSearchService = null) {
  const router = express.Router();

  // GET /api/questions/search?q=...&topK=5&onlyAccepted=true&tag=express
  // Mounted before /:questionId so static "search" path is not captured as a questionId.
  router.get('/search', async (req, res, next) => {
    try {
      if (!semanticSearchService) {
        return res.status(501).json({
          success: false,
          requestId: req.id,
          code: 'NOT_IMPLEMENTED',
          message: 'Semantic search service is not configured.'
        });
      }

      const rawTopK = req.query.topK !== undefined ? Number(req.query.topK) : 5;
      const topK = Number.isFinite(rawTopK) && rawTopK >= 1 ? Math.min(20, Math.floor(rawTopK)) : 5;
      const onlyAccepted = String(req.query.onlyAccepted || '').toLowerCase() === 'true';
      const tag = req.query.tag ? String(req.query.tag).trim() : null;
      const actingRole = req.headers['x-user-role']
        ? String(req.headers['x-user-role']).toUpperCase()
        : 'MEMBER';

      const result = await semanticSearchService.search({
        query: req.query.q ? String(req.query.q) : '',
        topK,
        onlyAccepted,
        tag,
        actingRole
      });

      return res.status(200).json({ success: true, requestId: req.id, data: result });
    } catch (err) {
      return next(err);
    }
  });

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

  // POST /api/questions/:questionId/attachments?answerId=...
  router.post(
    '/:questionId/attachments',
    requireAuth,
    async (req, res, next) => {
      try {
        if (!attachmentStorage) {
          throw new AppError('Attachment storage is not configured.', 500, 'STORAGE_NOT_CONFIGURED');
        }

        const questionId = req.params.questionId;
        const answerId = req.query.answerId ? String(req.query.answerId) : null;
        const declaredMime = req.headers['content-type'];
        const rawDisplayName = req.headers['x-file-name'];

        const metadata = await attachmentStorage.ingestUploadStream({
          req,
          declaredMime,
          rawDisplayName,
          preCheckFn: () =>
            qaService.assertCanAttachFile({
              questionId,
              answerId,
              actingUserId: req.user.id,
              actingRole: req.user.role
            })
        });

        let savedRecord;
        try {
          savedRecord = qaService.attachFileMetadata({
            questionId,
            answerId,
            uploaderId: req.user.id,
            metadata
          });
        } catch (dbErr) {
          attachmentStorage.deleteObject(metadata.storageKey);
          throw dbErr;
        }

        // Expose only safe metadata (never raw internal filesystem paths)
        const publicAttachment = { ...savedRecord };
        delete publicAttachment.storageKey;
        res.status(201).json({
          success: true,
          requestId: req.id,
          data: publicAttachment
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/questions/:questionId/attachments/:attachmentId
  router.get('/:questionId/attachments/:attachmentId', (req, res, next) => {
    try {
      if (!attachmentStorage) {
        throw new AppError('Attachment storage is not configured.', 500, 'STORAGE_NOT_CONFIGURED');
      }

      const role = (req.headers['x-user-role'] || 'MEMBER').toUpperCase();
      const attachment = qaService.authorizeAttachmentDownload({
        questionId: req.params.questionId,
        attachmentId: req.params.attachmentId,
        actingRole: role
      });

      const objectPath = attachmentStorage.resolveVerifiedObjectPath(attachment.storageKey);

      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${attachment.displayName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cache-Control', 'private, no-store');

      fs.createReadStream(objectPath).pipe(res);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createQaRouter };
