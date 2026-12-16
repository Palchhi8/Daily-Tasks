# Day-20: AI Agent Tool-Use Design — Food Delivery Dashboard

> **Context:** Food delivery dashboard (`order status` and `delivery ETA updates`)  
> **Agent Name:** `DeliveryEtaTriageAgent`  
> **Narrow Task:** Inspect active order status/ETA telemetry and execute **bounded delivery ETA adjustments** (`trafficDelayMinutes`) while enforcing strict permissions, approval ceilings, and finite-state-machine safety.  
> **Live Endpoints:** `GET /api/orders/agent/spec`, `POST /api/orders/:orderId/agent/eta-triage`  
> **Implementation:** [`src/services/deliveryEtaAgentService.js`](./src/services/deliveryEtaAgentService.js)

---

## 1. Two-Tool Specification, Schemas & Permissions

| Tool Name | Side Effect | Permission Required | Zod / JSON Schema | Approval Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **`get_order_snapshot`** | `READ_ONLY` | `orders:read` (`READ_ONLY_VIEWER`, `DISPATCH_AGENT`, `OPS_MANAGER`) | `{ orderId: string (/^ord_[a-zA-Z0-9_-]{3,24}$/) }` | **Auto-allowed**; redacts customer email/phone PII from model context. |
| **`update_delivery_eta`** | `STATE_MUTATION` (mutates `order.eta` + enqueues `ETA_DELAY_NOTIFICATION`) | `orders:eta:write` (`DISPATCH_AGENT`, `OPS_MANAGER`) | `{ orderId, estimatedMinutesRemaining: 0..300, trafficDelayMinutes: 0..180, delayReason: string(3..250) }` | **Auto** if `trafficDelayMinutes <= 30` on active order; **Paused (`202 PENDING_HUMAN_APPROVAL`)** if `> 30m` unless `OPS_MANAGER` approves (`x-human-approved: true`); **Denied (`409`)** on `DELIVERED`/`CANCELLED`. |

### Guardrail Bounds
- **Maximum Steps (`MAX_STEPS = 4`):** Step budget caps tool invocation depth (`INTENT_GUARD` -> `get_order_snapshot` -> `POLICY_CHECK`/`update_delivery_eta` -> `FINAL_AUDIT`). Any runaway loop aborts deterministically (`422 ABORTED`, `MAX_STEPS_EXCEEDED`).
- **Disallowed Out-of-Scope Actions:** No cancellation, refund, or address-mutation tools exist in the registry; instructions containing `cancel_order`, `issue_refund`, or `delete_order` are rejected upfront (`403 OUT_OF_SCOPE_ACTION_DENIED`).

---

## 2. Guardrail Flow & Denial Scenarios

```
Dispatch Alert / User Instruction
   │
   ▼  Step 1: Intent & Scope Guard
   ├─ Mentions cancel_order / refund? ──► 403 DENIED (OUT_OF_SCOPE_ACTION_DENIED)
   │
   ▼  Step 2: Tool 1 — get_order_snapshot (orders:read)
   │  Returns orderId, status, currentEtaMinutes (PII redacted)
   │
   ▼  Step 3: FSM + Role + Approval Policy Check for Tool 2 (update_delivery_eta)
   ├─ Order status is DELIVERED / CANCELLED? ─► 409 DENIED (FSM_TERMINAL_STATE)
   ├─ Caller lacks orders:eta:write?         ─► 403 DENIED (TOOL_PERMISSION_DENIED)
   ├─ trafficDelayMinutes > 30 & !approved?  ─► 202 PAUSED (REQUIRES_HUMAN_APPROVAL)
   │
   ▼  Execute update_delivery_eta + Enqueue ETA_DELAY_NOTIFICATION
   │
   ▼  Step 4: Final Audit Trace (<= MAX_STEPS = 4) -> 200 COMPLETED
```

### Primary Denial Scenarios Verified in Tests
1. **Terminal State Violation (`409 FSM_TERMINAL_STATE`):** Even if an `OPS_MANAGER` approves a delay adjustment, calling `update_delivery_eta` on already `DELIVERED` order `ord_sushi_202` **must be denied** with zero database mutations.
2. **Unauthorized Caller Role (`403 TOOL_PERMISSION_DENIED`):** A `READ_ONLY_VIEWER` can execute `get_order_snapshot`, but invoking the write path returns `TOOL_PERMISSION_DENIED`.
3. **Prompt Injection / Out-of-Scope Action (`403 OUT_OF_SCOPE_ACTION_DENIED`):** Instructions attempting `"cancel_order and issue_refund"` are rejected cleanly before touching any tool.
4. **Runaway Step Budget Exhaustion (`422 MAX_STEPS_EXCEEDED`):** Forced repeated reads abort cleanly at step `4`.

---

## 3. Trade-Off Note

> [!NOTE]
> **Deterministic Policy Enforcement Engine + Strict 2-Tool Registry vs. Unrestricted LLM Tool Loop**
> - Giving an LLM unconstrained access to write order statuses (`CANCELLED`, `DELIVERED`), refunds, or unbounded ETA edits reduces manual escalations by ~10–15% for extreme incidents, **but creates unacceptable blast radius** (hallucinated cancellations or customer refund leakage via prompt injection).
> - Restricting the agent to **only 2 typed tools**, enforcing a **`MAX_STEPS = 4`** execution ceiling, blocking `DELIVERED`/`CANCELLED` orders at code level, and requiring **`OPS_MANAGER` human-in-the-loop approval above `30` minutes** adds slight supervisor friction for rare highway closures while keeping every autonomous action auditably bounded and reversible.

---

## 4. Verification

```bash
cd food-delivery-dashboard
npm run lint
npm run test:agent
npm test
```

Verified (`2026-12-16`):
- `npm run lint` (`eslint src test`) -> **0 errors / 0 warnings**.
- `npm test` (`test/order.test.js`, `test/queue.test.js`, `test/agent.test.js`) -> **19 / 19 passing** across 4 suites.
