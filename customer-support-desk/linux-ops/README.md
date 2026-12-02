# Day-8 — Linux Troubleshooting: Customer Support Desk SLA Worker

A reproducible Linux (Alpine / WSL2 kernel `6.18.58.1-microsoft-standard-WSL2 x86_64`) operations lab diagnosing and resolving **port binding (`EADDRINUSE`)** and **least-privilege file permission (`EACCES`)** incidents on a **Customer Support Desk** ticket priority, assignment, and SLA tracking worker.

---

## 1. The 5 Linux Troubleshooting Commands Used

| Inspection Domain | Command Executed | What It Revealed in Context |
| :--- | :--- | :--- |
| **1. Processes** | `ps aux \| grep -E 'PID\|node'` | Identified orphaned `legacy-sla-poller.js` running as `root` under `PID 14`. |
| **2. Disk** | `df -h / /var/log/support-desk /var/lib/support-desk` | Confirmed `overlay` filesystem at `1%` utilization (`947.6G` free), ruling out `ENOSPC` disk exhaustion before troubleshooting logs/audit writes. |
| **3. Ports** | `ss -tulpn \| grep -E 'State\|5050'` | Proved `0.0.0.0:5050` was in `LISTEN` state held by `users:(("node",pid=14,fd=18))`, explaining why `sla-worker-api.js` crashed on startup. |
| **4. Permissions** | `ls -la /var/log/support-desk /var/lib/support-desk` | Revealed `/var/lib/support-desk/sla-audit.log` had `-rw-r----- root:root` permissions, locking out the unprivileged `supportdesk` (`UID 1001`) service account. |
| **5. Logs** | `tail -n 10 /var/log/support-desk/sla-worker.log` | Showed both `[WARN] [PID:14] Legacy orphaned SLA poller holding 0.0.0.0:5050` and `[FATAL] [PID:22] Cannot bind Support Desk SLA service to port 5050: EADDRINUSE`. |

---

## 2. Port Conflict Walkthrough (`EADDRINUSE` on `:5050`)

1. **Symptom:** Starting [`sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js) as the non-root `supportdesk` user exited immediately with code `1` (`EADDRINUSE: address already in use 0.0.0.0:5050`), preventing support agents from reading live SLA timers.
2. **Root Cause:** `ss -tulpn` mapped socket `0.0.0.0:5050` to `PID 14`, and `ps aux` confirmed it was an orphaned [`legacy-sla-poller.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/legacy-sla-poller.js) instance.
3. **Resolution & Verification:**
   ```bash
   kill -TERM 14
   ss -tulpn | grep ':5050' || echo "Port 5050 is FREE"
   su -s /bin/sh supportdesk -c "node /opt/support-desk/sla-worker-api.js &"
   curl -s http://127.0.0.1:5050/api/tickets/sla-status
   ```
   `sla-worker-api.js` (`PID 46`, `UID 1001`) bound cleanly to `0.0.0.0:5050` and returned `200 OK` with live ticket SLA metrics (`TKT-1042`, `CRITICAL`, `14m` remaining).

---

## 3. Compact Implementation Note & Edge Case

### Implementation Note
- **Least-Privilege Service Isolation:** Rather than running the Support Desk SLA API as `root` (which masks permission bugs and increases blast radius if compromised), we run it as dedicated unprivileged user `supportdesk` (`UID 1001`) on unprivileged port `5050`.
- **Write-Before-Mutate Atomicity:** In [`sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js#L68-L85), ticket assignment writes the compliance audit entry to `/var/lib/support-desk/sla-audit.log` *before* mutating in-memory ticket fields. This prevents split-brain state where the dashboard displays a new assignee even though the audit write failed.

### Edge Case Demonstrated: Port Binds (`200 OK` on Reads), Yet Ticket Assignment Fails (`500 EACCES`)
- **Scenario:** After freeing port `5050`, `/health` and `GET /api/tickets/sla-status` both succeeded (`200 OK`). However, assigning `CRITICAL` ticket `TKT-1043` via `POST /api/tickets/assign` failed with `HTTP 500`:
  ```json
  {"success":false,"error":"EACCES","message":"EACCES: permission denied, open '/var/lib/support-desk/sla-audit.log'"}
  ```
- **Why It Happens in Production:** An engineer ran a manual debug command as `root`, creating `/var/lib/support-desk/sla-audit.log` owned by `root:root` with mode `0640`. Because `sla-worker-api.js` runs as `supportdesk` (`UID 1001`), reads succeed while audit writes hit `EACCES`.
- **Fix:** Restore ownership without elevating the service to `root`:
  ```bash
  chown supportdesk:supportdesk /var/lib/support-desk/sla-audit.log && chmod 0644 /var/lib/support-desk/sla-audit.log
  ```
  Re-running `POST /api/tickets/assign` then returned `HTTP 200` and recorded `{"ticketId":"TKT-1043","previousAssignee":"Unassigned","newAssignee":"Devon Brooks","priority":"CRITICAL"}`.

---

## 4. Reproduce Locally

```bash
cd customer-support-desk/linux-ops
docker build -t support-desk-linux-ops .
docker run --rm support-desk-linux-ops
```

![Linux Troubleshooting Lab Output](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/linux_troubleshooting_screenshot.png)
