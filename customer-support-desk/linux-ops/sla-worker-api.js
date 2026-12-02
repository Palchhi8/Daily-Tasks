/**
 * Customer Support Desk — SLA Tracking & Ticket Assignment API
 * Runs on Linux (default PORT=5050) and logs SLA events + ticket assignments.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '5050', 10);
const LOG_FILE = process.env.SLA_LOG_FILE || '/var/log/support-desk/sla-worker.log';
const AUDIT_FILE = process.env.SLA_AUDIT_FILE || '/var/lib/support-desk/sla-audit.log';

const tickets = [
  {
    ticketId: 'TKT-1042',
    subject: 'Production Checkout 502 Bad Gateway',
    priority: 'CRITICAL',
    assignee: 'Maya Patel',
    slaMinutesRemaining: 14,
    status: 'OPEN'
  },
  {
    ticketId: 'TKT-1043',
    subject: 'SSO SAML Token Expiry for Enterprise Tenant',
    priority: 'HIGH',
    assignee: 'Unassigned',
    slaMinutesRemaining: 42,
    status: 'OPEN'
  }
];

function appendLog(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] [PID:${process.pid}] ${message}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (err) {
    console.error(`[LOG WRITE ERROR] ${err.message}`);
  }
  console.log(line.trimEnd());
}

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    return res.end(JSON.stringify({ status: 'healthy', service: 'support-desk-sla-api', pid: process.pid, port: PORT }));
  }

  if (req.method === 'GET' && req.url === '/api/tickets/sla-status') {
    appendLog('INFO', 'Fetched SLA priority queue for support desk dashboard');
    res.writeHead(200);
    return res.end(JSON.stringify({ success: true, count: tickets.length, tickets }));
  }

  if (req.method === 'POST' && req.url === '/api/tickets/assign') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const ticket = tickets.find((t) => t.ticketId === payload.ticketId);
        if (!ticket) {
          res.writeHead(404);
          return res.end(JSON.stringify({ success: false, error: 'Ticket not found' }));
        }

        const previousAssignee = ticket.assignee;
        const nextAssignee = payload.assignee || ticket.assignee;
        const nextPriority = payload.priority || ticket.priority;

        // Write compliance audit entry BEFORE mutating in-memory ticket state (prevents partial drift on EACCES)
        const auditEntry = JSON.stringify({
          timestamp: new Date().toISOString(),
          ticketId: ticket.ticketId,
          previousAssignee,
          newAssignee: nextAssignee,
          priority: nextPriority,
          slaMinutesRemaining: ticket.slaMinutesRemaining
        }) + '\n';

        fs.appendFileSync(AUDIT_FILE, auditEntry, 'utf8');

        ticket.assignee = nextAssignee;
        ticket.priority = nextPriority;
        appendLog('INFO', `Assigned ${ticket.ticketId} (${ticket.priority}) -> ${ticket.assignee}`);

        res.writeHead(200);
        return res.end(JSON.stringify({ success: true, ticket, auditFile: AUDIT_FILE }));
      } catch (err) {
        appendLog('ERROR', `Failed ticket assignment/audit write: ${err.code || 'ERR'} - ${err.message}`);
        res.writeHead(500);
        return res.end(
          JSON.stringify({
            success: false,
            error: err.code || 'INTERNAL_ERROR',
            message: err.message
          })
        );
      }
    });
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ success: false, error: 'Not Found' }));
});

server.on('error', (err) => {
  appendLog('FATAL', `Cannot bind Support Desk SLA service to port ${PORT}: ${err.code} (${err.message})`);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  appendLog('INFO', `Customer Support Desk SLA Worker listening on 0.0.0.0:${PORT} (UID:${process.getuid()})`);
});
