const express = require('express');
const validate = require('../middleware/validate');
const {
  orderParamsSchema,
  orderStatusUpdateSchema,
  orderEtaUpdateSchema,
  agentTriageSchema
} = require('../validators/orderValidators');
const {
  getOrder,
  updateOrderStatus,
  updateOrderEta,
  getOrderJobs,
  getJobById,
  getDeadLetterJobs,
  replayDeadLetterJob,
  getAgentSpec,
  runEtaTriageAgent
} = require('../controllers/orderController');

const router = express.Router();

/**
 * Day-20: AI Agent Tool Specification Inspection
 */
router.get('/agent/spec', getAgentSpec);

/**
 * Background Job & Dead-Letter Queue (DLQ) Inspection Routes
 */
router.get('/jobs/dlq', getDeadLetterJobs);
router.post('/jobs/dlq/:jobId/replay', replayDeadLetterJob);
router.get('/jobs/:jobId', getJobById);

router.get(
  '/:orderId/jobs',
  validate(orderParamsSchema, 'params'),
  getOrderJobs
);

/**
 * Route: GET /api/orders/:orderId
 * Retrieves real-time delivery order details, timeline, and current ETA.
 */
router.get(
  '/:orderId',
  validate(orderParamsSchema, 'params'),
  getOrder
);

/**
 * Route: PATCH /api/orders/:orderId/status
 * Updates order status through state machine validation (PLACED -> CONFIRMED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED).
 */
router.patch(
  '/:orderId/status',
  validate(orderParamsSchema, 'params'),
  validate(orderStatusUpdateSchema, 'body'),
  updateOrderStatus
);

/**
 * Route: PATCH /api/orders/:orderId/eta
 * Updates remaining delivery ETA, traffic delay factors, and live courier coordinates.
 */
router.patch(
  '/:orderId/eta',
  validate(orderParamsSchema, 'params'),
  validate(orderEtaUpdateSchema, 'body'),
  updateOrderEta
);

/**
 * Route: POST /api/orders/:orderId/agent/eta-triage
 * Bounded AI agent workflow for inspecting an order and executing approved ETA adjustments.
 */
router.post(
  '/:orderId/agent/eta-triage',
  validate(orderParamsSchema, 'params'),
  validate(agentTriageSchema, 'body'),
  runEtaTriageAgent
);

module.exports = router;
