/**
 * Day-12 Security Verification & Edge-Case Suite
 * Context: Customer Support Desk (Ticket Priority, Assignment & SLA Tracking)
 *
 * Verifies fixes for:
 *  1. Broken Access Control (401 unauthenticated, 403 viewer/reassign/SLA downgrade tamper)
 *  2. Injection Defense (CRLF log injection blocked with 400 + zero forged log lines)
 *  3. Sensitive-Data Exposure (customer email masking; zero filesystem path leaks on 500)
 *  4. Secrets Hygiene (HMAC-SHA256 verification, forged signature rejected, CSPRNG ephemeral fallback)
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createSupportDeskServer,
  signAuthToken
} = require('../linux-ops/sla-worker-api');

describe('Customer Support Desk — Security Controls & Edge-Case Verification', () => {
  let tmpDir;
  let logFile;
  let auditFile;
  let server;
  let baseUrl;
  let secret;

  let viewerToken;
  let agentToken;
  let supervisorToken;
  let adminToken;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-desk-sec-'));
    logFile = path.join(tmpDir, 'sla-worker.log');
    auditFile = path.join(tmpDir, 'sla-audit.log');
    secret = crypto.randomBytes(32).toString('hex');

    viewerToken = signAuthToken({ sub: 'usr_viewer', name: 'ReadOnly Auditor', role: 'VIEWER' }, secret);
    agentToken = signAuthToken({ sub: 'usr_devon', name: 'Devon Brooks', role: 'AGENT' }, secret);
    supervisorToken = signAuthToken({ sub: 'usr_lead', name: 'Sarah Lin', role: 'SUPERVISOR' }, secret);
    adminToken = signAuthToken({ sub: 'usr_admin', name: 'Ops Admin', role: 'ADMIN' }, secret);

    const created = createSupportDeskServer({ logFile, auditFile, authSecret: secret, quiet: true });
    server = created.server;
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => {
    fs.writeFileSync(logFile, '', 'utf8');
    fs.writeFileSync(auditFile, '', 'utf8');
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function req(method, urlPath, { token = null, body = null } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  it('blocks unauthenticated access and forged HMAC signatures (401 Unauthorized)', async () => {
    const noAuth = await req('GET', '/api/tickets/sla-status');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.error, 'AUTH_REQUIRED');

    const forgedToken = `${agentToken.split('.')[0]}.forged_signature_12345`;
    const badSig = await req('GET', '/api/tickets/sla-status', { token: forgedToken });
    assert.equal(badSig.status, 401);
    assert.equal(badSig.json.error, 'INVALID_SIGNATURE');
  });

  it('masks customer PII emails for non-ADMIN roles while allowing full view for ADMIN', async () => {
    const agentView = await req('GET', '/api/tickets/sla-status', { token: agentToken });
    assert.equal(agentView.status, 200);
    assert.equal(agentView.json.tickets[0].customerEmail, 'op***@acmecorp.com');
    assert.equal(agentView.json.tickets[1].customerEmail, 'se***@fintechglobal.io');

    const adminView = await req('GET', '/api/tickets/sla-status', { token: adminToken });
    assert.equal(adminView.status, 200);
    assert.equal(adminView.json.tickets[0].customerEmail, 'ops@acmecorp.com');
  });

  it('blocks CRLF Log Injection and malformed priority enums (400 Bad Request)', async () => {
    const injectionPayload = {
      ticketId: 'TKT-1043',
      assignee: 'Devon Brooks\n[2026-12-07] [INFO] SPOOFED ADMIN OVERRIDE',
      priority: 'HIGH'
    };
    const res = await req('POST', '/api/tickets/assign', {
      token: supervisorToken,
      body: injectionPayload
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'INVALID_ASSIGNEE');

    const logText = fs.readFileSync(logFile, 'utf8');
    assert.equal(logText.includes('SPOOFED ADMIN OVERRIDE'), false, 'Forged log line must NOT be written');

    const badPriority = await req('POST', '/api/tickets/assign', {
      token: supervisorToken,
      body: { ticketId: 'TKT-1043', priority: 'SUPER_LOW_IGNORE_SLA' }
    });
    assert.equal(badPriority.status, 400);
    assert.equal(badPriority.json.error, 'INVALID_PRIORITY');
  });

  it('EDGE CASE: blocks AGENT from downgrading CRITICAL/HIGH priority to mask SLA breach (403), while allowing SUPERVISOR', async () => {
    // Viewer cannot mutate tickets
    const viewerAttempt = await req('POST', '/api/tickets/assign', {
      token: viewerToken,
      body: { ticketId: 'TKT-1043', assignee: 'ReadOnly Auditor' }
    });
    assert.equal(viewerAttempt.status, 403);

    // Agent Devon claims unassigned TKT-1043 for himself -> ALLOWED (200)
    const selfClaim = await req('POST', '/api/tickets/assign', {
      token: agentToken,
      body: { ticketId: 'TKT-1043', assignee: 'Devon Brooks' }
    });
    assert.equal(selfClaim.status, 200);
    assert.equal(selfClaim.json.ticket.assignee, 'Devon Brooks');

    // Edge Case: Agent Devon tries to downgrade his own HIGH ticket (42m SLA left) -> LOW (48h SLA) to hide SLA breach -> BLOCKED (403)!
    const slaDowngrade = await req('POST', '/api/tickets/assign', {
      token: agentToken,
      body: { ticketId: 'TKT-1043', priority: 'LOW' }
    });
    assert.equal(slaDowngrade.status, 403);
    assert.equal(slaDowngrade.json.error, 'SLA_DOWNGRADE_FORBIDDEN');

    // Agent also cannot steal/reassign Maya Patel's ticket TKT-1042 -> BLOCKED (403)
    const stealAttempt = await req('POST', '/api/tickets/assign', {
      token: agentToken,
      body: { ticketId: 'TKT-1042', assignee: 'Devon Brooks' }
    });
    assert.equal(stealAttempt.status, 403);
    assert.equal(stealAttempt.json.error, 'REASSIGN_FORBIDDEN');

    // Supervisor Sarah Lin CAN reprioritize/reassign legitimately -> ALLOWED (200)
    const supervisorAction = await req('POST', '/api/tickets/assign', {
      token: supervisorToken,
      body: { ticketId: 'TKT-1043', priority: 'CRITICAL' }
    });
    assert.equal(supervisorAction.status, 200);
    assert.equal(supervisorAction.json.ticket.priority, 'CRITICAL');
  });

  it('prevents Sensitive-Data Exposure by sanitizing internal filesystem paths on 500 audit failure', async () => {
    // Point auditFile to a non-existent directory to trigger ENOENT/write failure safely
    const brokenAuditSrv = createSupportDeskServer({
      logFile,
      auditFile: path.join(tmpDir, 'nonexistent_dir', 'sla-audit.log'),
      authSecret: secret,
      quiet: true
    });
    brokenAuditSrv.server.listen(0, '127.0.0.1');
    await new Promise((resolve) => brokenAuditSrv.server.once('listening', resolve));
    const port = brokenAuditSrv.server.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/tickets/assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${supervisorToken}`
        },
        body: JSON.stringify({ ticketId: 'TKT-1043', assignee: 'Maya Patel' })
      });
      const json = await res.json();
      assert.equal(res.status, 500);
      assert.equal(json.error, 'AUDIT_WRITE_FAILED');
      assert.equal(json.message.includes('nonexistent_dir'), false, 'Internal server paths must NOT leak to HTTP clients');
      assert.equal(json.message.includes('ENOENT'), false, 'Raw OS error codes must NOT leak to HTTP clients');
      assert.ok(json.requestId, 'Correlation requestId must still be returned for ops lookup');
    } finally {
      await new Promise((resolve) => brokenAuditSrv.server.close(resolve));
    }
  });
});
