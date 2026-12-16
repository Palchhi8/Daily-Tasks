# Food Delivery Dashboard API: Middleware, Validation & Live MongoDB Atlas

An Express.js REST API built for a **Food Delivery Dashboard** managing **real-time order status tracking** and **dynamic delivery ETA updates**.

**Database:** Live MongoDB Atlas Cloud Cluster (`cluster0.kwbl0mw.mongodb.net` / Database: `food_delivery_db`) via Mongoose.

---

## 1. Quick Start & Setup

### Prerequisites
- Node.js (v18.x or v20.x+)
- npm (v9.x+)

### Installation & Run
```bash
# Navigate to the project directory
cd food-delivery-dashboard

# Install dependencies (Express, Mongoose, Zod, Dotenv)
npm install

# Start the API server on port 3000 (connects to MongoDB Atlas)
npm start

# Run the automated demonstration test suite against MongoDB Atlas
npm test
```

### Environment Configuration (`.env`)
The service connects to your MongoDB Atlas cluster using `.env`:
```env
PORT=3000
MONGO_URI=mongodb+srv://jainpalchhi2k6_db_user:TeCS9Z2UAj3GKlQg@cluster0.kwbl0mw.mongodb.net/food_delivery_db?retryWrites=true&w=majority
NODE_ENV=development
```

---

## 2. Architecture & Middleware Decisions

```
Incoming Request
      │
      ▼
┌────────────────────────────────────────────────────────┐
│ 1. Request ID Middleware (src/middleware/requestId.js) │
│    - Accepts or creates UUID v4 via crypto.randomUUID  │
│    - Attaches req.id and sets X-Request-Id header      │
└──────────────────────────┬─────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────┐
│ 2. Structured Logger (src/middleware/requestLogger.js) │
│    - Tags logs with [req.id] for distributed tracing   │
│    - Hooks res.on('finish') to log latency ms & status │
└──────────────────────────┬─────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────┐
│ 3. Express Body Parser (express.json())                │
└──────────────────────────┬─────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────┐
│ 4. Zod Validation Middleware (src/middleware/validate) │
│    - Validates req.params and req.body against schema  │
│    - Rejects invalid data with detailed field issues   │
└──────────────────────────┬─────────────────────────────┘
                           ▼
┌────────────────────────────────────────────────────────┐
│ 5. Order Controller & State Machine                    │
│    - Enforces Finite State Machine (PLACED -> ... )    │
│    - Dynamic ETA calculation (traffic + GPS updates)   │
│    - Atomic persistence in MongoDB Atlas               │
└──────────────────────────┬─────────────────────────────┘
                           ▼ (errors caught via next(err))
┌────────────────────────────────────────────────────────┐
│ 6. Centralized Error Handler (src/middleware/error...) │
│    - Unifies 400 Validation, 404 Not Found, 409, 500   │
│    - Standardized RFC 7807-compatible error envelopes  │
└────────────────────────────────────────────────────────┘
```

### 2.1 Custom Request ID Middleware (`src/middleware/requestId.js`)
- Generates a cryptographically secure UUID v4 using Node.js built-in `crypto.randomUUID()`.
- Supports distributed tracing by adopting any existing incoming `X-Request-Id` header (from API gateways or load balancers).
- Sets `X-Request-Id` on the outgoing response header.

### 2.2 Custom Structured Request Logger (`src/middleware/requestLogger.js`)
- Correlates all log lines by `[${req.id}]` across high-concurrency environments.
- Uses high-resolution timers (`process.hrtime()`) on `res.on('finish')` to log HTTP method, path, response status, and duration in milliseconds.

### 2.3 Declarative Input Validation (`src/middleware/validate.js` + Zod)
- Built a reusable higher-order middleware `validate(schema, 'body'|'params'|'query')`.
- Formats field-level validation errors into clean `{ field, message, rule }` objects.
- Forwards validation failures to `next(AppError.badRequest(...))` to maintain a single error handling path.

### 2.4 Centralized Error Handling (`src/middleware/errorHandler.js` + `AppError.js`)
- Standardizes all error responses (400, 404, 409, 500) into a consistent JSON envelope containing `success: false`, `statusCode`, `message`, `requestId`, and `timestamp`.
- Catches Express body-parser malformed JSON errors as 400 Bad Request.
- Shields sensitive internal stack traces from clients in production.

---

## 3. Finite State Machine for Order Lifecycle

To prevent invalid transitions (e.g., trying to re-cook an already delivered pizza):

```
[PLACED] ──► [CONFIRMED] ──► [PREPARING] ──► [OUT_FOR_DELIVERY] ──► [DELIVERED] (Terminal)
   │               │               │                  │
   └───────────────┴───────────────┴──────────────────┴────────────► [CANCELLED] (Terminal)
```

Attempts to transition from a terminal state (`DELIVERED` or `CANCELLED`) automatically return **409 Conflict**.

---

## 4. Endpoints Implemented

| Method | Endpoint | Purpose | Key Validations & Rules |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/orders/:orderId` | Live Order Tracking & ETA | Validates `orderId` regex (`^ord_[a-zA-Z0-9_-]{3,24}$`). Returns current status, timeline, courier, and ETA. |
| `PATCH` | `/api/orders/:orderId/status` | Update Order Status | Validates status enum, courier info (for `OUT_FOR_DELIVERY`), and enforces state machine transitions. Auto-resets ETA to 0 on delivery. |
| `PATCH` | `/api/orders/:orderId/eta` | Update Delivery ETA | Validates non-negative minutes ($0 \le \text{mins} \le 300$), non-negative traffic delay, and GPS latitude ($-90 \le \text{lat} \le 90$) / longitude ($-180 \le \text{lon} \le 180$). |

---

## 5. Architectural Trade-Off Note

> [!NOTE]
> ### 1. Hybrid State-and-Timeline vs Pure Event-Sourcing
> In food delivery platforms, consumer dashboards poll or listen for current order status and ETA.  
> - **Pure Event-Sourcing Approach:** Storing only discrete events (`OrderPlaced`, `StatusChanged`, `EtaAdjusted`) requires folding/aggregating the event stream on every dashboard read, adding CPU and latency overhead.  
> - **Chosen Hybrid Approach:** We maintain the latest state (`status`, `eta`, `courier`) directly on the root `Order` document for instant $O(1)$ single-document reads, while appending historical transitions into an embedded `timeline` array.  
> - **Trade-Off:** This slightly increases document write payload on each status update, but ensures sub-millisecond query responses for mobile dashboards and driver apps without requiring heavy stream aggregation.

> [!TIP]
> ### 2. Declarative Middleware Validation vs Database Schema Constraints
> - **Validation in Express Middleware (Zod):** Evaluates incoming payloads at the application boundary before any controller logic or database roundtrips occur.  
> - **Trade-Off:** Handling validation in Express middleware adds a few microseconds of CPU time in Node.js, but prevents invalid traffic from ever touching MongoDB Atlas, saving network bandwidth and cluster connection pool slots.

---

## 6. Demonstrated Test Output & Verification

Running `npm test` automatically exercises the following 10 test scenarios:

| # | Test Scenario | HTTP Status | Middleware / Logic Exercised |
| :---: | :--- | :---: | :--- |
| **1** | Fetch Live Order Tracking & Initial ETA | `200 OK` | Route retrieval from MongoDB Atlas + `X-Request-Id` |
| **2** | Status: `PREPARING` $\rightarrow$ `OUT_FOR_DELIVERY` | `200 OK` | State machine transition + courier GPS logging |
| **3** | Dynamic ETA Update with Traffic Delays | `200 OK` | Computes updated delivery timestamp and delay reason |
| **4** | Status: `OUT_FOR_DELIVERY` $\rightarrow$ `DELIVERED` | `200 OK` | Terminal state transition; ETA auto-resets to 0 mins |
| **5** | State Machine Violation on Terminal State | `409 Conflict` | Rejects modifying already `DELIVERED` order |
| **6** | Invalid Status Enum (`COOKING_IN_OVEN`) | `400 Bad Request` | Zod validation: rejects unrecognized enum value |
| **7** | Malformed Order ID Format | `400 Bad Request` | Regex param validation: `orderId` format check |
| **8** | Non-Existent Order ID | `404 Not Found` | Operational domain check via `AppError.notFound` |
| **9** | Negative ETA & Invalid GPS Coordinates | `400 Bad Request` | Multi-field validation: negative minutes & out-of-range coords |
| **10**| Undefined Route Catch-All | `404 Not Found` | Centralized 404 middleware with standardized error envelope |

- **Screenshot File:** [food_delivery_test_screenshot.png](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/food_delivery_test_screenshot.png)

---

## 7. Day-7 — GitHub Actions CI Pipeline

**Workflow File:** [`.github/workflows/food-delivery-ci.yml`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/.github/workflows/food-delivery-ci.yml)

### 7.1 Pipeline Triggers & Stages
- **Triggers:** Executes automatically on every `push` or `pull_request` targeting `main` or any `Day-*` branch.
- **Pipeline Steps:**
  1. `actions/checkout@v4` — Checks out the commit under review.
  2. `actions/setup-node@v4` — Sets up Node.js 20 with npm cache keyed on `food-delivery-dashboard/package-lock.json`.
  3. `npm ci` — Reproducibly installs exact lockfile dependencies inside `food-delivery-dashboard`.
  4. `npm run lint` — Runs ESLint (`eslint src test`) via [`eslint.config.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/eslint.config.js) to enforce code quality (`eqeqeq`, `prefer-const`, `no-var`, `no-unused-vars`).
  5. `npm test` (Unit & In-Memory Integration) — Runs [`test/order.test.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/test/order.test.js) via `node --test` (11 assertions across Zod validators, order FSM, and Express routes).
  6. `npm test` (MongoDB Service Container) — Spins up an ephemeral `mongo:7.0` Docker service container (`CI_MONGODB_URI=mongodb://127.0.0.1:27017/food_delivery_ci_db`) to verify live Mongoose queries without exposing MongoDB Atlas credentials.

### 7.2 Failing-Test Scenario & How CI Blocks Bad Changes
To prove how CI prevents broken **order status** or **delivery ETA** logic from reaching production, run `npm run ci:fail-demo` ([`test/simulate_ci_failure.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/test/simulate_ci_failure.js)):

1. **Simulated Bad Commit:** Removes `.min(0)` from `estimatedMinutesRemaining` in [`src/validators/orderValidators.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/src/validators/orderValidators.js), allowing negative delivery ETAs (e.g., `-15` minutes) to pass API validation.
2. **CI Detection:**
   - `npm run lint` passes (syntax is valid).
   - `npm test` executes `test/order.test.js` and **fails 2 tests** (Exit Code `1`):
     - `✖ rejects negative delivery ETA and out-of-range traffic delays` (`AssertionError: true !== false`)
     - `✖ blocks negative delivery ETA payloads with 400 validation error` (`AssertionError: 200 !== 400`)
3. **Merge Protection:** Because GitHub Actions exits with status code `1` on any failing step, the PR check turns red (**`✖`**). With branch protection requiring `Lint & Test Order Status / ETA API` to pass, GitHub physically blocks merging the bad PR into `main`.

### 7.3 CI Pipeline Trade-Off Note

> [!NOTE]
> ### Trade-Off: Ephemeral CI MongoDB Service Container + In-Memory Tests vs. Shared MongoDB Atlas
> - **Option A (Shared MongoDB Atlas in CI):** Pointing GitHub Actions at our live Atlas cluster would risk race conditions across concurrent PR runs, require storing DB secrets in repository settings, and fail on forks without secrets.
> - **Chosen Approach (Dual Mode: Fast In-Memory Stub + Ephemeral `mongo:7.0` Service Container):**
>   - Developers get sub-2-second local feedback (`npm test`) using an isolated in-memory Order stub.
>   - GitHub Actions spins up a clean `mongo:7.0` container per workflow run (`CI_MONGODB_URI`) so real Mongoose persistence, timeline appends, and `409 Conflict` FSM updates are verified end-to-end.
> - **Trade-Off:** Spinning up the `mongo:7.0` service container adds ~8–12 seconds to CI runner boot time, but guarantees 100% deterministic, zero-secret, zero-cross-PR-contamination verification.

### 7.4 CI Verification Screenshot
![CI Pipeline Verification](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/ci_pipeline_verification_screenshot.png)

---

## 8. Day-16 — Background Job Queue (Customer Notifications & ETA Alerts)

Order status (`PATCH /api/orders/:orderId/status`) and ETA updates (`PATCH /api/orders/:orderId/eta`) enqueue asynchronous customer notification jobs (`DELIVERY_STATUS_NOTIFICATION`, `ETA_DELAY_NOTIFICATION`) with exponential backoff retries, Dead-Letter Queue (`GET /api/orders/jobs/dlq`, `POST /api/orders/jobs/dlq/:jobId/replay`), and producer/consumer idempotency:

```bash
npm run test:queue
```

See job payload schemas, UI processing states, trade-off note, and test evidence in [QUEUE_DESIGN.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/QUEUE_DESIGN.md).

---

## 9. Day-20 — AI Agent Tool-Use Design (Bounded Delivery ETA Triage)

`DeliveryEtaTriageAgent` (`GET /api/orders/agent/spec`, `POST /api/orders/:orderId/agent/eta-triage`) exposes **2 strictly scoped Zod-validated tools** (`get_order_snapshot` [`orders:read`] and `update_delivery_eta` [`orders:eta:write`]), enforces `MAX_STEPS = 4`, pauses delays `> 30` minutes for `OPS_MANAGER` approval, and denies terminal-state (`DELIVERED`/`CANCELLED`), read-only, and prompt-injected out-of-scope requests:

```bash
npm run test:agent
```

![AI Agent Tool-Use Design Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/agent_tool_use_screenshot.png)

See tool schemas, permissions, denial scenarios, and the architectural trade-off note in [AGENT_DESIGN.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/food-delivery-dashboard/AGENT_DESIGN.md).
