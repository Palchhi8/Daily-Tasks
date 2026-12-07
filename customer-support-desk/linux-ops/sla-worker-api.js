/**
 * Customer Support Desk — Hardened SLA Tracking & Ticket Assignment API
 * Security Controls (Day-12 Hardening):
 *  - Authentication & RBAC (HMAC-SHA256 bearer token + constant-time verify; VIEWER / AGENT / SUPERVISOR / ADMIN)
 *  - SLA Tamper Guard (prevents non-supervisors from downgrading CRITICAL/HIGH priority to dodge SLA breach)
 *  - Input Validation & Log Injection Defense (strict priority enum, regex & control-char rejection, 64KB cap)
 *  - Sensitive-Data Protection (masks customer emails on reads; hides internal file paths/stacks on 500 errors)
 *  - Secrets Hygiene (reads SUPPORT_DESK_AUTH_SECRET from env; generates ephemeral runtime secret in dev if unset)
 */
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const ALLOWED_PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const PRIORITY_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const ALLOWED_ROLES = ['VIEWER', 'AGENT', 'SUPERVISOR', 'ADMIN'];
const MAX_BODY_BYTES = 64 * 1024; // 64KB body cap against memory DoS
const TICKET_ID_REGEX = /^TKT-[0-9]{3,6}$/;
const ASSIGNEE_REGEX = /^[a-zA-Z0-9 ._-]{2,60}$/;

function resolveAuthSecret() {
  if (process.env.SUPPORT_DESK_AUTH_SECRET && process.env.SUPPORT_DESK_AUTH_SECRET.length >= 16) {
    return process.env.SUPPORT_DESK_AUTH_SECRET;
  }
  // Never hardcode a static secret in source: generate an ephemeral CSPRNG key for isolated dev/tests
  return crypto.randomBytes(32).toString('hex');
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return '***';
  const [local, domain] = email.split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

function containsControlChars(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function sanitizeLogValue(value) {
  const str = String(value ?? '');
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : str[i];
  }
  return out;
}

function signAuthToken(claims, secret) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      name: claims.name,
      role: claims.role,
      exp: claims.exp || Date.now() + 3600 * 1000
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAuthToken(authHeader, secret) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { valid: false, status: 401, code: 'AUTH_REQUIRED', message: 'Authorization Bearer token required.' };
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, status: 401, code: 'INVALID_TOKEN', message: 'Malformed authentication token.' };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');

  const sigBufA = Buffer.from(providedSig, 'utf8');
  const sigBufB = Buffer.from(expectedSig, 'utf8');
  if (sigBufA.length !== sigBufB.length || !crypto.timingSafeEqual(sigBufA, sigBufB)) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', message: 'Invalid token signature.' };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, status: 401, code: 'INVALID_TOKEN', message: 'Invalid token payload.' };
  }

  if (!claims.exp || Date.now() > claims.exp) {
    return { valid: false, status: 401, code: 'TOKEN_EXPIRED', message: 'Authentication token expired.' };
  }
  if (!ALLOWED_ROLES.includes(claims.role)) {
    return { valid: false, status: 403, code: 'INVALID_ROLE', message: 'Unrecognized role claim.' };
  }

  return { valid: true, user: claims };
}

function createInitialTickets() {
  return [
    {
      ticketId: 'TKT-1042',
      subject: 'Production Checkout 502 Bad Gateway',
      customerEmail: 'ops@acmecorp.com',
      priority: 'CRITICAL',
      assignee: 'Maya Patel',
      slaMinutesRemaining: 14,
      status: 'OPEN'
    },
    {
      ticketId: 'TKT-1043',
      subject: 'SSO SAML Token Expiry for Enterprise Tenant',
      customerEmail: 'security@fintechglobal.io',
      priority: 'HIGH',
      assignee: 'Unassigned',
      slaMinutesRemaining: 42,
      status: 'OPEN'
    }
  ];
}

function createSupportDeskServer(options = {}) {
  const logFile = options.logFile || process.env.SLA_LOG_FILE || '/var/log/support-desk/sla-worker.log';
  const auditFile = options.auditFile || process.env.SLA_AUDIT_FILE || '/var/lib/support-desk/sla-audit.log';
  const authSecret = options.authSecret || resolveAuthSecret();
  const tickets = createInitialTickets();

  function appendLog(level, requestId, message) {
    const safeMsg = sanitizeLogValue(message);
    const line = `[${new Date().toISOString()}] [${level}] [REQ:${requestId}] [PID:${process.pid}] ${safeMsg}\n`;
    try {
      fs.appendFileSync(logFile, line, 'utf8');
    } catch (err) {
      if (!options.quiet) console.error(`[LOG WRITE ERROR] ${err.code || err.message}`);
    }
    if (!options.quiet) console.log(line.trimEnd());
  }

  function sendJson(res, statusCode, payload, requestId) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(payload));
  }

  const server = http.createServer((req, res) => {
    const requestId = req.headers['x-request-id'] || crypto.randomUUID();

    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(
        res,
        200,
        { status: 'healthy', service: 'support-desk-sla-api', pid: process.pid, requestId },
        requestId
      );
    }

    // Enforce authentication for all /api/tickets/* endpoints
    const auth = verifyAuthToken(req.headers.authorization, authSecret);
    if (!auth.valid) {
      appendLog('WARN', requestId, `Rejected unauthenticated/invalid request: ${auth.code}`);
      return sendJson(res, auth.status, { success: false, error: auth.code, message: auth.message, requestId }, requestId);
    }

    if (req.method === 'GET' && req.url === '/api/tickets/sla-status') {
      appendLog('INFO', requestId, `User '${auth.user.sub}' (${auth.user.role}) fetched SLA queue`);
      const sanitizedTickets = tickets.map((t) => ({
        ticketId: t.ticketId,
        subject: t.subject,
        customerEmail: auth.user.role === 'ADMIN' ? t.customerEmail : maskEmail(t.customerEmail),
        priority: t.priority,
        assignee: t.assignee,
        slaMinutesRemaining: t.slaMinutesRemaining,
        status: t.status
      }));
      return sendJson(res, 200, { success: true, count: sanitizedTickets.length, tickets: sanitizedTickets }, requestId);
    }

    if (req.method === 'POST' && req.url === '/api/tickets/assign') {
      // VIEWER cannot mutate tickets
      if (auth.user.role === 'VIEWER') {
        return sendJson(
          res,
          403,
          { success: false, error: 'FORBIDDEN', message: 'VIEWER role lacks permission to assign or reprioritize tickets.', requestId },
          requestId
        );
      }

      let totalBytes = 0;
      const chunks = [];
      let aborted = false;

      req.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          aborted = true;
          sendJson(res, 413, { success: false, error: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 64KB limit.', requestId }, requestId);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;

        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { success: false, error: 'INVALID_JSON', message: 'Malformed JSON body.', requestId }, requestId);
        }

        const { ticketId, assignee, priority } = payload;

        // Input validation & CRLF log-injection protection
        if (typeof ticketId !== 'string' || !TICKET_ID_REGEX.test(ticketId)) {
          return sendJson(res, 400, { success: false, error: 'INVALID_TICKET_ID', message: "ticketId must match 'TKT-<digits>'.", requestId }, requestId);
        }

        if (assignee !== undefined) {
          if (typeof assignee !== 'string' || containsControlChars(assignee) || !ASSIGNEE_REGEX.test(assignee)) {
            appendLog('WARN', requestId, `Blocked invalid/CRLF assignee input from user '${auth.user.sub}'`);
            return sendJson(
              res,
              400,
              { success: false, error: 'INVALID_ASSIGNEE', message: 'assignee contains disallowed control characters or invalid format.', requestId },
              requestId
            );
          }
        }

        if (priority !== undefined) {
          if (typeof priority !== 'string' || !ALLOWED_PRIORITIES.includes(priority)) {
            return sendJson(
              res,
              400,
              { success: false, error: 'INVALID_PRIORITY', message: `priority must be one of: ${ALLOWED_PRIORITIES.join(', ')}`, requestId },
              requestId
            );
          }
        }

        const ticket = tickets.find((t) => t.ticketId === ticketId);
        if (!ticket) {
          return sendJson(res, 404, { success: false, error: 'NOT_FOUND', message: 'Ticket not found.', requestId }, requestId);
        }

        // Authorization Edge Case (BAC): Agents can claim unassigned tickets for themselves,
        // but CANNOT reassign someone else's ticket or downgrade priority to dodge SLA breach!
        const isSupervisorOrAdmin = auth.user.role === 'SUPERVISOR' || auth.user.role === 'ADMIN';
        if (!isSupervisorOrAdmin) {
          if (assignee && ticket.assignee !== 'Unassigned' && ticket.assignee !== auth.user.name) {
            return sendJson(
              res,
              403,
              { success: false, error: 'REASSIGN_FORBIDDEN', message: 'Only SUPERVISOR/ADMIN can reassign another agent ticket.', requestId },
              requestId
            );
          }
          if (assignee && assignee !== auth.user.name) {
            return sendJson(
              res,
              403,
              { success: false, error: 'ASSIGN_FORBIDDEN', message: 'AGENT role can only claim unassigned tickets for themselves.', requestId },
              requestId
            );
          }
          if (priority && PRIORITY_RANK[priority] < PRIORITY_RANK[ticket.priority]) {
            return sendJson(
              res,
              403,
              { success: false, error: 'SLA_DOWNGRADE_FORBIDDEN', message: 'Only SUPERVISOR/ADMIN can downgrade ticket priority (prevents SLA breach masking).', requestId },
              requestId
            );
          }
        }

        const previousAssignee = ticket.assignee;
        const previousPriority = ticket.priority;
        const nextAssignee = assignee || ticket.assignee;
        const nextPriority = priority || ticket.priority;

        const auditEntry =
          JSON.stringify({
            timestamp: new Date().toISOString(),
            requestId,
            actor: auth.user.sub,
            actorRole: auth.user.role,
            ticketId: ticket.ticketId,
            previousAssignee,
            newAssignee: nextAssignee,
            previousPriority,
            newPriority: nextPriority,
            slaMinutesRemaining: ticket.slaMinutesRemaining
          }) + '\n';

        try {
          fs.appendFileSync(auditFile, auditEntry, 'utf8');
        } catch (err) {
          // Sensitive-Data Exposure Defense: log internal EACCES/path internally, return sanitized error to HTTP caller!
          appendLog('ERROR', requestId, `Audit persistence failure (${err.code}): ${err.message}`);
          return sendJson(
            res,
            500,
            {
              success: false,
              error: 'AUDIT_WRITE_FAILED',
              message: `Audit persistence temporarily unavailable. Contact ops with reference '${requestId}'.`,
              requestId
            },
            requestId
          );
        }

        ticket.assignee = nextAssignee;
        ticket.priority = nextPriority;
        appendLog('INFO', requestId, `Actor '${auth.user.sub}' updated ${ticket.ticketId} (${ticket.priority}) -> ${ticket.assignee}`);

        return sendJson(res, 200, { success: true, requestId, ticket }, requestId);
      });
      return;
    }

    return sendJson(res, 404, { success: false, error: 'NOT_FOUND', message: 'Endpoint not found.', requestId }, requestId);
  });

  return { server, tickets, authSecret };
}

if (require.main === module) {
  const PORT = parseInt(process.env.PORT || '5050', 10);
  const { server } = createSupportDeskServer();
  server.on('error', (err) => {
    console.error(`[FATAL] Cannot bind Support Desk SLA service to port ${PORT}: ${err.code} (${err.message})`);
    process.exit(1);
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[INFO] Hardened Support Desk SLA Worker listening on 0.0.0.0:${PORT}`);
  });
}

module.exports = {
  createSupportDeskServer,
  signAuthToken,
  verifyAuthToken,
  maskEmail,
  sanitizeLogValue,
  containsControlChars,
  ALLOWED_PRIORITIES
};
