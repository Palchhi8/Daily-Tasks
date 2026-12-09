const express = require('express');
const crypto = require('crypto');
const AppError = require('./errors/AppError');
const { createQaService } = require('./services/qaService');
const { createAttachmentStorage } = require('./services/attachmentStorageService');
const { createQaRouter } = require('./routes/qaRoutes');

const DEFAULT_SEED_QUESTIONS = [
  {
    id: 'q_101',
    title: 'How should we prevent connection pool leaks in Express + Mongoose?',
    authorId: 'user_asker_alice',
    moderationStatus: 'ACTIVE',
    moderationReason: null,
    score: 4,
    votes: {},
    acceptedAnswerId: null,
    answers: [
      {
        id: 'ans_1',
        authorId: 'user_dev_bob',
        body: 'Reuse a singleton Mongoose connection at startup instead of connecting per request.',
        moderationStatus: 'ACTIVE',
        moderationReason: null,
        score: 3,
        votes: {},
        isAccepted: false
      },
      {
        id: 'ans_2',
        authorId: 'user_dev_carol',
        body: 'Ensure graceful SIGTERM shutdown calls mongoose.connection.close().',
        moderationStatus: 'ACTIVE',
        moderationReason: null,
        score: 2,
        votes: {},
        isAccepted: false
      }
    ]
  }
];

function createApp(customService = null, storageOptions = {}) {
  const qaService = customService || createQaService(DEFAULT_SEED_QUESTIONS);
  const attachmentStorage = createAttachmentStorage(storageOptions);
  const app = express();

  app.use((req, res, next) => {
    const requestId = req.headers['x-request-id'] || crypto.randomUUID();
    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  app.use(express.json());
  app.use('/api/questions', createQaRouter(qaService, attachmentStorage));

  app.use((req, res, next) => {
    next(AppError.notFound(`Endpoint '${req.method} ${req.originalUrl}' does not exist.`, 'ROUTE_NOT_FOUND'));
  });

  app.use((err, req, res, next) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      statusCode,
      code: err.code || 'INTERNAL_ERROR',
      message: err.message || 'Internal Server Error',
      details: err.details || undefined,
      requestId: req.id
    });
  });

  app.locals.qaService = qaService;
  app.locals.attachmentStorage = attachmentStorage;
  return app;
}

module.exports = { createApp, DEFAULT_SEED_QUESTIONS };
