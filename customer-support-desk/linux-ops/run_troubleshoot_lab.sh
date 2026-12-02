#!/bin/bash
set -u

LOG_FILE="/var/log/support-desk/sla-worker.log"
AUDIT_FILE="/var/lib/support-desk/sla-audit.log"

echo "============================================================================"
echo "  DAY-8: LINUX TROUBLESHOOTING LAB — CUSTOMER SUPPORT DESK SLA WORKER"
echo "============================================================================"
echo "Kernel: $(uname -srm)"
echo ""

# ----------------------------------------------------------------------------
# Setup: Launch orphaned legacy poller on port 5050 + create root-owned audit file
# ----------------------------------------------------------------------------
touch "$LOG_FILE"
chown supportdesk:supportdesk "$LOG_FILE"

# Simulate Edge Case precondition: root previously ran manual diagnostic creating root-owned audit file
touch "$AUDIT_FILE"
chown root:root "$AUDIT_FILE"
chmod 0640 "$AUDIT_FILE"

# Launch rogue legacy poller holding 0.0.0.0:5050
node /opt/support-desk/legacy-sla-poller.js &
LEGACY_PID=$!
sleep 1

echo "► SCENARIO 1: Attempt to start Support Desk SLA API on port 5050 (Fails!)"
su -s /bin/sh supportdesk -c "node /opt/support-desk/sla-worker-api.js" || echo "-> Startup exited with non-zero code (Port Bind Failure)"
echo ""

echo "============================================================================"
echo "  5 LINUX DIAGNOSTIC COMMANDS EXECUTED"
echo "============================================================================"

echo ""
echo "[Command 1 — Processes] $ ps aux | grep -E 'PID|node'"
ps aux | grep -E 'PID|node' | grep -v grep

echo ""
echo "[Command 2 — Disk Capacity] $ df -h / /var/log/support-desk /var/lib/support-desk"
df -h / /var/log/support-desk /var/lib/support-desk

echo ""
echo "[Command 3 — Listening Ports & Sockets] $ ss -tulpn | grep -E 'State|5050'"
ss -tulpn | grep -E 'State|5050'

echo ""
echo "[Command 4 — File Permissions & Ownership] $ ls -la /var/log/support-desk /var/lib/support-desk"
ls -la /var/log/support-desk /var/lib/support-desk

echo ""
echo "[Command 5 — Service Logs] $ tail -n 10 /var/log/support-desk/sla-worker.log"
tail -n 10 "$LOG_FILE"

echo ""
echo "============================================================================"
echo "  TROUBLESHOOTING PORT BIND FAILURE (EADDRINUSE)"
echo "============================================================================"
CONFLICT_PID=$(ss -tulpn | grep ':5050' | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1)
echo "Detected conflicting process holding port 5050 -> PID: $CONFLICT_PID"
echo "$ kill -TERM $CONFLICT_PID"
kill -TERM "$CONFLICT_PID"
sleep 1

echo "Verifying port 5050 is now free:"
ss -tulpn | grep ':5050' || echo "-> Port 5050 is FREE (0 listeners)"

echo ""
echo "Starting sla-worker-api.js as unprivileged user 'supportdesk'..."
su -s /bin/sh supportdesk -c "node /opt/support-desk/sla-worker-api.js &"
sleep 1

echo "Checking port 5050 listener:"
ss -tulpn | grep -E 'State|5050'

echo ""
echo "Testing SLA read endpoint (GET /api/tickets/sla-status):"
curl -s http://127.0.0.1:5050/api/tickets/sla-status
echo ""

echo ""
echo "============================================================================"
echo "  EDGE CASE DEMONSTRATION: EACCES ON SLA AUDIT LOG DESPITE PORT BIND SUCCESS"
echo "============================================================================"
echo "Assigning CRITICAL ticket TKT-1043 while audit file is root-owned (0640 root:root):"
curl -s -w "\nHTTP Status: %{http_code}\n" -X POST http://127.0.0.1:5050/api/tickets/assign \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TKT-1043","assignee":"Devon Brooks","priority":"CRITICAL"}'

echo ""
echo "Inspecting error log & permissions:"
tail -n 3 "$LOG_FILE"
ls -la "$AUDIT_FILE"

echo ""
echo "Applying least-privilege ownership fix:"
echo "$ chown supportdesk:supportdesk $AUDIT_FILE && chmod 0644 $AUDIT_FILE"
chown supportdesk:supportdesk "$AUDIT_FILE"
chmod 0644 "$AUDIT_FILE"
ls -la "$AUDIT_FILE"

echo ""
echo "Re-testing ticket assignment after permission fix:"
curl -s -w "\nHTTP Status: %{http_code}\n" -X POST http://127.0.0.1:5050/api/tickets/assign \
  -H "Content-Type: application/json" \
  -d '{"ticketId":"TKT-1043","assignee":"Devon Brooks","priority":"CRITICAL"}'

echo ""
echo "Audit log contents ($AUDIT_FILE):"
cat "$AUDIT_FILE"

# Clean shutdown of daemon inside ephemeral lab container
SLA_PID=$(ps aux | grep 'sla-worker-api.js' | grep -v grep | awk '{print $2}')
[ -n "$SLA_PID" ] && kill -TERM "$SLA_PID"
echo ""
echo "============================================================================"
echo "  ALL LINUX TROUBLESHOOTING & EDGE CASE CHECKS COMPLETED SUCCESSFULLY!"
echo "============================================================================"
