# Day-12 — Security Review & Threat Model: Customer Support Desk

Security audit, threat model, and remediation for the **Customer Support Desk** (`ticket priority`, `assignment`, and `SLA tracking`) spanning the React dashboard ([`src/`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/src)) and backend SLA worker API ([`linux-ops/sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js)).

---

## 1. Threat Model (5 Assets, 3 Threats & Mitigations)

### 5 Critical Assets
1. **SLA Compliance & Priority Integrity (`CRITICAL`/`HIGH`/`MEDIUM`/`LOW`):** Determines 1h/4h/12h/48h response deadlines and contractual penalties.
2. **Customer PII & Tenant Incident Subjects:** Customer contact emails (`ops@acmecorp.com`, `security@fintechglobal.io`), account tiers (`ENTERPRISE`), and outage descriptions.
3. **Ticket Assignment & Escalation State:** Controls which engineer owns active customer incidents and prevents unauthorized ticket hijacking.
4. **Immutable Audit & Operations Logs (`/var/lib/support-desk/sla-audit.log`, `sla-worker.log`):** Compliance evidence recording who escalated, downgraded, or reassigned incidents.
5. **Authentication Signing Secrets (`SUPPORT_DESK_AUTH_SECRET`):** HMAC-SHA256 secret used to authenticate support desk API tokens.

### 3 Prioritized Threats & Mitigations

| Threat | Attack Vector in Support Desk | Mitigation Implemented |
| :--- | :--- | :--- |
| **1. Broken Access Control & SLA Breach Masking** | Unauthenticated attackers or rogue `AGENT`/`VIEWER` accounts reassign active incidents or downgrade `CRITICAL` (1h SLA) tickets to `LOW` (48h SLA) to hide SLA breaches. | Added HMAC-SHA256 Bearer auth (`crypto.timingSafeEqual`), role tiering (`VIEWER`/`AGENT`/`SUPERVISOR`/`ADMIN`), and an explicit `SLA_DOWNGRADE_FORBIDDEN` check blocking non-supervisors from lowering priority. |
| **2. Log Injection (CRLF) & Unbounded Payload DoS** | Injecting `\n[INFO] SPOOFED ADMIN OVERRIDE` inside `assignee` or sending unrecognized `priority` enums / multi-MB JSON bodies to corrupt audit logs or crash the worker. | Enforced `TICKET_ID_REGEX`, `ASSIGNEE_REGEX`, `containsControlChars()` rejection (`400 INVALID_ASSIGNEE`), strict `ALLOWED_PRIORITIES` enum check, log sanitization (`sanitizeLogValue`), and `64KB` body cap (`413`). |
| **3. Sensitive-Data & Internal Path Exposure** | Unauthenticated `GET /api/tickets/sla-status` or raw `err.message` on disk/permission failures (`EACCES: open '/var/lib/support-desk/...'`) exposing PII and server layout. | Masked customer emails (`op***@acmecorp.com`) for non-`ADMIN` callers and replaced raw OS `err.message` HTTP outputs with sanitized correlation references (`requestId`). |

---

## 2. Four-Area Security Audit Findings

| Security Area | Scope Inspected | Finding & Action Taken |
| :--- | :--- | :--- |
| **Injection** | [`src/`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/src) & [`sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js) | React JSX has zero `dangerouslySetInnerHTML`/`eval`/`innerHTML` (auto-escaped). **Fixed** CRLF log injection & unvalidated `priority`/`assignee` in `POST /api/tickets/assign`. |
| **Broken Access Control** | [`sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js) | **Fixed:** Previously had zero auth on `/api/tickets/*`. Now requires verified Bearer tokens (`401`), blocks `VIEWER` mutations (`403`), blocks agent ticket stealing (`REASSIGN_FORBIDDEN`), and blocks SLA downgrades (`SLA_DOWNGRADE_FORBIDDEN`). |
| **Sensitive-Data Exposure** | [`sla-worker-api.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/linux-ops/sla-worker-api.js) | **Fixed:** Added `maskEmail()` for non-`ADMIN` reads, added `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`, and stripped filesystem paths from `500` responses. |
| **Secrets Handling** | [`customer-support-desk/`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk) | Verified zero hardcoded secrets in `src/` or `linux-ops/`. **Fixed** [`.gitignore`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/.gitignore) to blacklist `.env` / `.env.*` (`!.env.example`), added [`.env.example`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/.env.example), and used CSPRNG runtime fallback if `SUPPORT_DESK_AUTH_SECRET` is unset in dev. |

---

## 3. Compact Implementation Note & Edge Case

### Implementation Note
- Authentication uses stateless HMAC-SHA256 tokens verified with `crypto.timingSafeEqual` so signature validation runs in constant time without side-channel leakage.
- Error handling follows a dual-channel design: internal filesystem errors (`EACCES` / `ENOENT`) are logged only to the server stream tagged with `requestId`, while the HTTP response reveals only a safe reference token.

### Edge Case Demonstrated: Agent Self-Claim Allowed vs. Priority Downgrade Blocked
- An `AGENT` (`Devon Brooks`) legitimately **claiming unassigned ticket `TKT-1043`** receives **`200 OK`**.
- However, when that same `AGENT` attempts to **downgrade `TKT-1043` from `HIGH` (42m SLA left) to `LOW` (48h SLA)** to mask an impending breach—or reassign Maya Patel's ticket `TKT-1042`—the server rejects both with **`403 Forbidden`** (`SLA_DOWNGRADE_FORBIDDEN` / `REASSIGN_FORBIDDEN`), whereas a `SUPERVISOR` is permitted (`200 OK`).

---

## 4. Verification Evidence

Run security and state suites:
```bash
cd customer-support-desk
npm run lint
npm test
```

![Customer Support Desk Security Review Output](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/customer-support-desk/security_review_screenshot.png)
