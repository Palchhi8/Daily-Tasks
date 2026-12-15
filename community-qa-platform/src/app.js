const express = require('express');
const crypto = require('crypto');
const AppError = require('./errors/AppError');
const { createQaService } = require('./services/qaService');
const { createAttachmentStorage } = require('./services/attachmentStorageService');
const { createSemanticSearchService } = require('./services/semanticSearchService');
const { createQaRouter } = require('./routes/qaRoutes');

const DEFAULT_SEED_QUESTIONS = [
  {
    id: 'q_101',
    title: 'How should we prevent connection pool leaks in Express + Mongoose?',
    body: 'Under heavy API traffic our Node.js service opens new MongoDB connections on every HTTP request until maxPoolSize is exhausted.',
    tags: ['express', 'mongoose', 'mongodb', 'database'],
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
  },
  {
    id: 'q_102',
    title: 'Why does SAML SSO redirect back to /login in an endless loop behind Nginx?',
    body: 'Users authenticate with Okta IdP successfully, but our Express callback immediately bounces them back to login without a session.',
    tags: ['sso', 'saml', 'oauth', 'nginx', 'auth'],
    authorId: 'user_dev_bob',
    moderationStatus: 'ACTIVE',
    moderationReason: null,
    score: 7,
    votes: {},
    acceptedAnswerId: 'ans_201',
    answers: [
      {
        id: 'ans_201',
        authorId: 'user_sec_priya',
        body: 'Enable app.set("trust proxy", 1) in Express and mark session cookies SameSite=None; Secure so the HTTPS session cookie survives cross-origin POST callbacks from the identity provider behind your reverse proxy.',
        moderationStatus: 'ACTIVE',
        moderationReason: null,
        score: 12,
        votes: {},
        isAccepted: true
      },
      {
        id: 'ans_202',
        authorId: 'user_dev_carol',
        body: 'Also verify that the clock skew between the Nginx container and Okta SAML assertion NotBefore timestamp is under 30 seconds.',
        moderationStatus: 'ACTIVE',
        moderationReason: null,
        score: 2,
        votes: {},
        isAccepted: false
      }
    ]
  },
  {
    id: 'q_103',
    title: 'How do we guarantee idempotent voting and single accepted answer integrity?',
    body: 'Users double-clicking upvote buttons or two simultaneous requests could skew answer scores or accept multiple answers at once.',
    tags: ['voting', 'moderation', 'qa-rules', 'concurrency'],
    authorId: 'user_dev_carol',
    moderationStatus: 'ACTIVE',
    moderationReason: null,
    score: 9,
    votes: {},
    acceptedAnswerId: 'ans_301',
    answers: [
      {
        id: 'ans_301',
        authorId: 'user_asker_alice',
        body: 'Key votes by userId inside a map or compound unique index so casting the same vote value twice is a no-op, and clear previous isAccepted flags in an atomic transaction before marking the newly accepted answer.',
        moderationStatus: 'ACTIVE',
        moderationReason: null,
        score: 8,
        votes: {},
        isAccepted: true
      }
    ]
  }
];

function createApp(customService = null, storageOptions = {}) {
  const qaService = customService || createQaService(DEFAULT_SEED_QUESTIONS);
  const attachmentStorage = createAttachmentStorage(storageOptions);
  const semanticSearchService = createSemanticSearchService(qaService);
  const app = express();

  app.use((req, res, next) => {
    const requestId = req.headers['x-request-id'] || crypto.randomUUID();
    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  app.use(express.json());
  app.use('/api/questions', createQaRouter(qaService, attachmentStorage, semanticSearchService));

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
  app.locals.semanticSearchService = semanticSearchService;
  return app;
}

module.exports = { createApp, DEFAULT_SEED_QUESTIONS };
