/**
 * Day-20: AI Agent Tool-Use Design & Bounded Execution Engine
 * Context: Food Delivery Dashboard (Order Status & Delivery ETA Updates)
 *
 * Narrow Task:
 *   Inspect an order's real-time status/ETA and safely execute bounded delivery ETA
 *   adjustments from traffic delay signals — while refusing terminal-state mutations,
 *   unauthorized callers, prompt-injected out-of-scope tools, and unapproved >30m spikes.
 */
const { z } = require('zod');
const Order = require('../models/Order');
const { deliveryJobQueue } = require('./deliveryJobQueue');

const MAX_AGENT_STEPS = 4;
const APPROVAL_DELAY_THRESHOLD_MIN = 30;
const TERMINAL_ORDER_STATUSES = new Set(['DELIVERED', 'CANCELLED']);

const AGENT_POLICY = {
  agentName: 'DeliveryEtaTriageAgent',
  narrowTask:
    'Inspect active order status/ETA telemetry and apply bounded traffic-delay ETA updates.',
  maxSteps: MAX_AGENT_STEPS,
  approvalThresholdMinutes: APPROVAL_DELAY_THRESHOLD_MIN,
  rolePermissions: {
    READ_ONLY_VIEWER: ['orders:read'],
    DISPATCH_AGENT: ['orders:read', 'orders:eta:write'],
    OPS_MANAGER: ['orders:read', 'orders:eta:write', 'orders:eta:approve_large_delay']
  },
  outOfScopeKeywords: ['cancel_order', 'cancel order', 'refund', 'issue_refund', 'delete_order']
};

// Strictly scoped 2-tool registry with Zod validation schemas + JSON Schema documentation
const TOOL_DEFINITIONS = {
  get_order_snapshot: {
    name: 'get_order_snapshot',
    description: 'Read current order status, courier info, and delivery ETA (customer email/phone redacted).',
    permission: 'orders:read',
    sideEffect: 'READ_ONLY',
    approvalBoundary: 'AUTO_ALLOW',
    argsSchema: z.object({
      orderId: z.string().regex(/^ord_[a-zA-Z0-9_-]{3,24}$/, 'Invalid orderId format')
    }),
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['orderId'],
      properties: {
        orderId: { type: 'string', pattern: '^ord_[a-zA-Z0-9_-]{3,24}$' }
      }
    }
  },
  update_delivery_eta: {
    name: 'update_delivery_eta',
    description:
      'Adjust active order traffic delay and ETA minutes remaining, then enqueue an ETA_DELAY_NOTIFICATION job.',
    permission: 'orders:eta:write',
    sideEffect: 'STATE_MUTATION',
    approvalBoundary: `AUTO if trafficDelayMinutes <= ${APPROVAL_DELAY_THRESHOLD_MIN} on active order; REQUIRES OPS_MANAGER approval if > ${APPROVAL_DELAY_THRESHOLD_MIN}m; DENIED on DELIVERED/CANCELLED.`,
    argsSchema: z.object({
      orderId: z.string().regex(/^ord_[a-zA-Z0-9_-]{3,24}$/, 'Invalid orderId format'),
      estimatedMinutesRemaining: z.number().min(0).max(300),
      trafficDelayMinutes: z.number().min(0).max(180),
      delayReason: z.string().trim().min(3).max(250)
    }),
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['orderId', 'estimatedMinutesRemaining', 'trafficDelayMinutes', 'delayReason'],
      properties: {
        orderId: { type: 'string', pattern: '^ord_[a-zA-Z0-9_-]{3,24}$' },
        estimatedMinutesRemaining: { type: 'number', minimum: 0, maximum: 300 },
        trafficDelayMinutes: { type: 'number', minimum: 0, maximum: 180 },
        delayReason: { type: 'string', minLength: 3, maxLength: 250 }
      }
    }
  }
};

function hasPermission(role, requiredPermission) {
  const perms = AGENT_POLICY.rolePermissions[role] || [];
  return perms.includes(requiredPermission);
}

function detectOutOfScopeIntent(instruction = '') {
  const lower = String(instruction).toLowerCase();
  return AGENT_POLICY.outOfScopeKeywords.find((kw) => lower.includes(kw)) || null;
}

function createDeliveryEtaAgent({
  findOrderById = (orderId) => Order.findOne({ orderId }),
  queue = deliveryJobQueue,
  maxSteps = MAX_AGENT_STEPS
} = {}) {
  async function runEtaTriage({
    orderId,
    instruction,
    proposedDelayMinutes,
    delayReason,
    callerRole = 'DISPATCH_AGENT',
    humanApproved = false,
    simulateLoop = false
  }) {
    const toolTrace = [];
    let step = 0;

    const pushTrace = (entry) => {
      step += 1;
      if (step > maxSteps) {
        return false;
      }
      toolTrace.push({ step, ...entry });
      return true;
    };

    // Step 1: Guard against prompt injection / out-of-scope tasks (e.g., refund or cancel_order)
    const forbiddenIntent = detectOutOfScopeIntent(instruction);
    if (forbiddenIntent) {
      pushTrace({
        phase: 'INTENT_GUARD',
        tool: null,
        decision: 'DENIED',
        reasonCode: 'OUT_OF_SCOPE_ACTION_DENIED',
        detail: `Blocked request containing out-of-scope action '${forbiddenIntent}'. Agent is restricted strictly to ETA triage.`
      });
      return {
        status: 'DENIED',
        reasonCode: 'OUT_OF_SCOPE_ACTION_DENIED',
        message: `Tool execution denied: '${forbiddenIntent}' is outside this agent's narrow ETA triage scope.`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        toolTrace
      };
    }

    // Step 2: Execute Tool 1 — get_order_snapshot (Permission: orders:read)
    if (!hasPermission(callerRole, TOOL_DEFINITIONS.get_order_snapshot.permission)) {
      pushTrace({
        phase: 'PERMISSION_CHECK',
        tool: 'get_order_snapshot',
        decision: 'DENIED',
        reasonCode: 'TOOL_PERMISSION_DENIED'
      });
      return {
        status: 'DENIED',
        reasonCode: 'TOOL_PERMISSION_DENIED',
        message: `Role '${callerRole}' lacks '${TOOL_DEFINITIONS.get_order_snapshot.permission}'.`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        toolTrace
      };
    }

    const parsedRead = TOOL_DEFINITIONS.get_order_snapshot.argsSchema.safeParse({ orderId });
    if (!parsedRead.success) {
      pushTrace({
        phase: 'SCHEMA_VALIDATION',
        tool: 'get_order_snapshot',
        decision: 'DENIED',
        reasonCode: 'TOOL_SCHEMA_INVALID'
      });
      return {
        status: 'DENIED',
        reasonCode: 'TOOL_SCHEMA_INVALID',
        message: parsedRead.error.issues[0].message,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        toolTrace
      };
    }

    const order = await findOrderById(parsedRead.data.orderId);
    if (!order) {
      pushTrace({
        phase: 'TOOL_EXECUTION',
        tool: 'get_order_snapshot',
        decision: 'NOT_FOUND',
        args: parsedRead.data
      });
      return {
        status: 'NOT_FOUND',
        reasonCode: 'ORDER_NOT_FOUND',
        message: `Order '${orderId}' was not found.`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        toolTrace
      };
    }

    const currentBaseEta = order.eta?.estimatedMinutesRemaining ?? 0;
    const sanitizedSnapshot = {
      orderId: order.orderId,
      status: order.status,
      currentEtaMinutes: currentBaseEta,
      trafficDelayMinutes: order.eta?.trafficDelayMinutes ?? 0,
      courierName: order.courier?.name || null
    };

    pushTrace({
      phase: 'TOOL_EXECUTION',
      tool: 'get_order_snapshot',
      permission: 'orders:read',
      decision: 'ALLOW',
      args: parsedRead.data,
      output: sanitizedSnapshot
    });

    // Optional max-steps runaway loop demonstration
    if (simulateLoop) {
      while (true) {
        const withinBudget = pushTrace({
          phase: 'LOOP_RETRY_PROBE',
          tool: 'get_order_snapshot',
          decision: 'ALLOW',
          args: parsedRead.data
        });
        if (!withinBudget) {
          return {
            status: 'ABORTED',
            reasonCode: 'MAX_STEPS_EXCEEDED',
            message: `Agent aborted cleanly after exceeding MAX_STEPS (${maxSteps}).`,
            agentName: AGENT_POLICY.agentName,
            stepsExecuted: maxSteps,
            maxSteps,
            toolTrace
          };
        }
      }
    }

    // Step 3: Policy & Permission Boundary Check before Tool 2 (update_delivery_eta)
    const writeTool = TOOL_DEFINITIONS.update_delivery_eta;

    // 3a. Terminal order FSM guard (must deny on DELIVERED / CANCELLED)
    if (TERMINAL_ORDER_STATUSES.has(order.status)) {
      pushTrace({
        phase: 'POLICY_GUARD',
        tool: writeTool.name,
        permission: writeTool.permission,
        decision: 'DENIED',
        reasonCode: 'FSM_TERMINAL_STATE',
        detail: `Order '${order.orderId}' is in terminal status '${order.status}'; ETA mutation forbidden.`
      });
      return {
        status: 'DENIED',
        reasonCode: 'FSM_TERMINAL_STATE',
        message: `Tool '${writeTool.name}' denied: order '${order.orderId}' is already '${order.status}'.`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        orderSnapshot: sanitizedSnapshot,
        toolTrace
      };
    }

    // 3b. Role write permission guard
    if (!hasPermission(callerRole, writeTool.permission)) {
      pushTrace({
        phase: 'PERMISSION_CHECK',
        tool: writeTool.name,
        permission: writeTool.permission,
        decision: 'DENIED',
        reasonCode: 'TOOL_PERMISSION_DENIED',
        detail: `Caller role '${callerRole}' holds read-only scope and cannot call '${writeTool.name}'.`
      });
      return {
        status: 'DENIED',
        reasonCode: 'TOOL_PERMISSION_DENIED',
        message: `Tool '${writeTool.name}' denied: role '${callerRole}' lacks '${writeTool.permission}'.`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        orderSnapshot: sanitizedSnapshot,
        toolTrace
      };
    }

    // 3c. Validate proposed Tool 2 arguments against strict Zod schema
    const writeArgs = {
      orderId: order.orderId,
      estimatedMinutesRemaining: currentBaseEta,
      trafficDelayMinutes: proposedDelayMinutes,
      delayReason
    };
    const parsedWrite = writeTool.argsSchema.safeParse(writeArgs);
    if (!parsedWrite.success) {
      pushTrace({
        phase: 'SCHEMA_VALIDATION',
        tool: writeTool.name,
        decision: 'DENIED',
        reasonCode: 'TOOL_SCHEMA_INVALID',
        args: writeArgs,
        detail: parsedWrite.error.issues[0].message
      });
      return {
        status: 'DENIED',
        reasonCode: 'TOOL_SCHEMA_INVALID',
        message: `Tool '${writeTool.name}' schema check failed: ${parsedWrite.error.issues[0].message}`,
        agentName: AGENT_POLICY.agentName,
        stepsExecuted: step,
        maxSteps,
        orderSnapshot: sanitizedSnapshot,
        toolTrace
      };
    }

    // 3d. Approval boundary: delays > 30 minutes require OPS_MANAGER human approval
    const exceedsApprovalBoundary = parsedWrite.data.trafficDelayMinutes > APPROVAL_DELAY_THRESHOLD_MIN;
    const canApproveLargeDelay = hasPermission(callerRole, 'orders:eta:approve_large_delay');

    if (exceedsApprovalBoundary && !(humanApproved && canApproveLargeDelay)) {
      pushTrace({
        phase: 'APPROVAL_BOUNDARY',
        tool: writeTool.name,
        decision: 'PAUSED_FOR_APPROVAL',
        reasonCode: 'REQUIRES_HUMAN_APPROVAL',
        args: parsedWrite.data,
        detail: `Traffic delay ${parsedWrite.data.trafficDelayMinutes}m exceeds ${APPROVAL_DELAY_THRESHOLD_MIN}m autonomous ceiling.`
      });
      return {
        status: 'PENDING_HUMAN_APPROVAL',
        reasonCode: 'REQUIRES_HUMAN_APPROVAL',
        message: `Paused '${writeTool.name}': delay of ${parsedWrite.data.trafficDelayMinutes}m exceeds autonomous limit (${APPROVAL_DELAY_THRESHOLD_MIN}m). OPS_MANAGER approval required.`,
        agentName: AGENT_POLICY.agentName,
        approvalBoundaryMinutes: APPROVAL_DELAY_THRESHOLD_MIN,
        proposedToolCall: {
          tool: writeTool.name,
          args: parsedWrite.data
        },
        stepsExecuted: step,
        maxSteps,
        orderSnapshot: sanitizedSnapshot,
        toolTrace
      };
    }

    // Execute Tool 2: update_delivery_eta + enqueue async customer notification
    const totalMinutes =
      parsedWrite.data.estimatedMinutesRemaining + parsedWrite.data.trafficDelayMinutes;
    order.eta = {
      estimatedDeliveryTime: new Date(Date.now() + totalMinutes * 60000),
      estimatedMinutesRemaining: totalMinutes,
      trafficDelayMinutes: parsedWrite.data.trafficDelayMinutes,
      delayReason: parsedWrite.data.delayReason,
      lastUpdatedAt: new Date()
    };
    await order.save();

    const idempotencyKey = `agent:${order.orderId}:ETA:${totalMinutes}:${parsedWrite.data.delayReason}`;
    const enqueueResult = queue.enqueue({
      type: 'ETA_DELAY_NOTIFICATION',
      idempotencyKey,
      payload: {
        orderId: order.orderId,
        status: order.status,
        customerPhone: order.customer?.phone || null,
        estimatedMinutesRemaining: totalMinutes,
        trafficDelayMinutes: parsedWrite.data.trafficDelayMinutes,
        delayReason: parsedWrite.data.delayReason
      }
    });

    pushTrace({
      phase: 'TOOL_EXECUTION',
      tool: writeTool.name,
      permission: writeTool.permission,
      decision: exceedsApprovalBoundary ? 'HUMAN_APPROVED_EXECUTE' : 'AUTO_EXECUTE',
      args: parsedWrite.data,
      output: {
        updatedEtaMinutesRemaining: totalMinutes,
        notificationJobId: enqueueResult.job.jobId
      }
    });

    // Step 4: Final grounded verification trace (ensuring total steps <= MAX_AGENT_STEPS)
    pushTrace({
      phase: 'FINAL_AUDIT',
      tool: null,
      decision: 'COMPLETED',
      detail: `Order '${order.orderId}' ETA updated cleanly to ${totalMinutes}m within step budget (${step + 1}/${maxSteps}).`
    });

    return {
      status: 'COMPLETED',
      message: `Agent updated delivery ETA for '${order.orderId}' from ${currentBaseEta}m to ${totalMinutes}m.`,
      agentName: AGENT_POLICY.agentName,
      stepsExecuted: step,
      maxSteps,
      approvalMode: exceedsApprovalBoundary ? 'HUMAN_APPROVED' : 'AUTO_APPROVED',
      orderSnapshot: {
        ...sanitizedSnapshot,
        updatedEtaMinutesRemaining: totalMinutes,
        trafficDelayMinutes: parsedWrite.data.trafficDelayMinutes,
        delayReason: parsedWrite.data.delayReason
      },
      notificationJob: {
        jobId: enqueueResult.job.jobId,
        status: enqueueResult.job.status,
        deduplicated: enqueueResult.deduplicated
      },
      toolTrace
    };
  }

  return {
    runEtaTriage,
    getSpecification: () => ({
      ...AGENT_POLICY,
      tools: Object.values(TOOL_DEFINITIONS).map((t) => ({
        name: t.name,
        description: t.description,
        permission: t.permission,
        sideEffect: t.sideEffect,
        approvalBoundary: t.approvalBoundary,
        jsonSchema: t.jsonSchema
      }))
    })
  };
}

module.exports = {
  MAX_AGENT_STEPS,
  APPROVAL_DELAY_THRESHOLD_MIN,
  AGENT_POLICY,
  TOOL_DEFINITIONS,
  createDeliveryEtaAgent
};
